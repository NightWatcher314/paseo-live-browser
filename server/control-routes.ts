import { t } from '../shared/text';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { readPageInputSchema, type BrowserActivity, type BrowserReading, type BrowserReadInput } from '../shared/browser';
import type { BrowserTasks } from './browser-task';
import { withTimeout, type Budgets } from './budgets';
import { getLiveToolCatalog } from './inprocess-mcp';
import { normalizeNavigationUrl } from './navigation';
import { DEFAULT_PROFILE_NAME, ISOLATED_PROFILE_NAME, activePage, activityPage, agentBusy, finishActivity, normalizeProfileName, pageId, purgeLeases, requirePage, revokeLease, safeFailure, safeId, touch, type ControlInput, type Lease, type LiveSession } from './live-session';
import { MANUAL_READ, MANUAL_REFUSED_READS, type AgentCalls } from './agent-calls';
import type { SessionStore } from './session-store';
import type { ProfileRuntimes } from './profile-runtimes';
import type { Pages } from './pages';
import type { Dialogs } from './dialogs';
import type { ControlMode } from './control-mode';
import type { SessionLifecycle } from './lifecycle';
import type { Profiles } from './profiles';
import type { Downloads } from './downloads';
import type { BrowserDiagnostics } from './diagnostics';

export type ControlRoutesHost={
 readonly runtimeRoot:string;readonly budgets:Budgets;now():number;sessions:ReadonlyMap<string,LiveSession>;
 tasks:Pick<BrowserTasks,'busy'|'canResume'|'observe'|'permits'|'run'>;
 setWorkspaceDirectory(workspaceId:string,directory:string):void;endInputStream(session:LiveSession):void;notifyAgentActivity(session:LiveSession):void;
 read(workspaceId:string,input:Omit<BrowserReadInput,'workspaceId'>,source:BrowserActivity['source']):Promise<BrowserReading>;
 diagnostics(workspaceId:string,source:BrowserActivity['source']):Promise<BrowserDiagnostics>;
 store:Pick<SessionStore,'persist'>;runtimes:Pick<ProfileRuntimes,'hold'|'release'>;pages:Pick<Pages,'syncPages'>;
 agentCalls:Pick<AgentCalls,'handleInProcessMcpCall'|'leaseView'|'changeTabs'>;controlMode:Pick<ControlMode,'changeMode'>;
 dialogs:Pick<Dialogs,'handleDialog'>;lifecycle:Pick<SessionLifecycle,'ensureStartedForAgent'>;
 profiles:Pick<Profiles,'manageProfile'>;downloads:Pick<Downloads,'manageDownloads'>;
};
/**
 * The plugin's Unix socket control endpoint (served by ControlGate). The MCP bridge of each Agent asks it to start the
 * workspace's browser, run tool calls and hold leases; the SSO helper asks for a Profile's CDP endpoint.
 */
export class ControlRoutes{
 constructor(private readonly host:ControlRoutesHost){}
 /** The workspace browser a control token belongs to. Each running browser has its own token, compared in constant time. */
 private sessionForToken(header:string|undefined):LiveSession|undefined{
  const match=/^Bearer ([0-9a-f]{64})$/.exec(header??'');if(!match)return undefined;
  const given=Buffer.from(match[1],'hex');let found:LiveSession|undefined;
  for(const session of this.host.sessions.values())if(session.token&&timingSafeEqual(session.token,given))found=session;
  return found;
 }
 /** Server work behind one control request ends before the bridge stops waiting, so the bridge always gets an answer. */
 private serverWork<T>(operation:Promise<T>):Promise<T>{return withTimeout(operation,this.host.budgets.controlServerMs,()=>{throw new Error(t('serverError.unresponsive'));});}
 async handleControl(request:IncomingMessage,response:ServerResponse):Promise<void>{
  const reply=(status:number,value:unknown)=>{if(response.destroyed)return;response.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});response.end(JSON.stringify(value));};
  try{
   if(request.method==='POST'&&request.url==='/ensure'){
    let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>32768){reply(413,{error:t('serverError.requestTooLarge')});return;}}
    const input=JSON.parse(body) as ControlInput;
    const workspaceId=safeId(String(input.workspaceId??''));
    if(typeof input.workspaceDirectory==='string'&&path.isAbsolute(input.workspaceDirectory))this.host.setWorkspaceDirectory(workspaceId,input.workspaceDirectory);
    reply(200,await this.host.lifecycle.ensureStartedForAgent(workspaceId));return;
   }
   if(request.method==='POST'&&request.url==='/mcp/tools'){
    reply(200,{tools:await getLiveToolCatalog(this.host.runtimeRoot)});return;
   }
   if(request.method==='POST'&&request.url==='/profile-cdp'){
    let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>32768){reply(413,{error:t('serverError.requestTooLarge')});return;}}
    const input=body?JSON.parse(body) as ControlInput:{};
    const profileName=input.profileName?normalizeProfileName(input.profileName):DEFAULT_PROFILE_NAME;
    if(profileName===ISOLATED_PROFILE_NAME)throw new Error('Cannot request persistent CDP for "isolated" profile.');
    const {runtime,holdId}=await this.host.runtimes.hold(profileName);
    reply(200,{ok:true,profileName,cdpEndpoint:runtime.cdpEndpoint,wsEndpoint:runtime.wsEndpoint,profileDir:runtime.profileDir,browserPid:runtime.child.pid,holdId});return;
   }
   if(request.method==='POST'&&request.url==='/profile-cdp/release'){
    let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>32768){reply(413,{error:t('serverError.requestTooLarge')});return;}}
    const input=body?JSON.parse(body) as ControlInput:{};
    await this.host.runtimes.release(input.holdId);
    reply(200,{ok:true});return;
   }
   const session=request.method==='POST'?this.sessionForToken(request.headers.authorization):undefined;
   if(!session){reply(401,{error:t('serverError.unauthorized')});return;}
   let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>1_048_576){reply(413,{error:t('serverError.requestTooLarge')});return;}}
   const input=JSON.parse(body) as ControlInput;
   // A token only works for its own workspace's browser.
   if(input.workspaceId!==session.workspaceId){reply(403,{error:t('serverError.forbidden')});return;}
   if(session.status!=='running'||session.stopping){reply(409,{error:t('serverError.notReady')});return;}
   if(!input.owner||typeof input.owner!=='string'||!Number.isInteger(input.pid)||input.pid!<=0){reply(400,{error:t('serverError.invalidOwner')});return;}
   purgeLeases(session,this.host.now());touch(session,this.host.now());const route=request.url;
   if(route==='/mcp/call'&&input.name==='browser_resume'){
    const since=session.manualSince;
    const available=()=>session.mode==='manual'&&session.manualSince===since&&!session.dialog&&!session.manualOps&&
      !session.stopping&&session.status==='running'&&!agentBusy(session,this.host.now());
    if(input.workerId||!input.taskParent||!since||!available()||
       !await this.host.tasks.canResume(session.workspaceId,input.taskParent,since)||!available()){
     throw new Error(t('serverError.resumeDenied'));
    }
    this.host.controlMode.changeMode(session,'agent');
    await this.host.store.persist(session);
    reply(200,{content:[{type:'text',text:t('serverError.reviewAfterHandoff')}]});return;
   }
   if(route==='/mcp/call'&&input.name==='browser_task'){
    if(input.workerId||!input.taskParent)throw new Error(t('task.unavailable'));
    if(session.mode!=='agent')throw new Error(t('task.manual'));
    if(agentBusy(session,this.host.now())||session.manualOps>0)throw new Error(t('serverError.otherOperation'));
    const call=new AbortController();
    response.once('close',()=>{if(!response.writableFinished)call.abort();});
    if(response.destroyed)return;
    this.host.notifyAgentActivity(session);
    if(!this.host.tasks.busy(session.workspaceId))session.workerNeedsReview=false;
    reply(200,await this.host.tasks.run(session.workspaceId,input.taskParent,input.arguments,call.signal));
    return;
   }
   if(route!=='/disconnect'&&route!=='/release'&&!this.host.tasks.permits(session.workspaceId,input.workerId)){
    throw new Error(input.workerId?t('task.cancelled'):t('serverError.otherOperation'));
   }
   if(route==='/mcp/call'){
    if(input.workerId&&input.name==='browser_profile'&&!['current','list'].includes(String(input.arguments?.action??'list')))throw new Error(t('task.unavailable'));
    // Wait outside the action lease. Never send a write planned against the pre-takeover page.
    const handoff=session.handoff;
    if(handoff){
     await withTimeout(handoff.finished,15_000,()=>undefined);
     if(response.destroyed)return;
     if(session.mode!=='agent'||session.stopping||session.status!=='running')throw new Error(t('serverError.manualWrite'));
     if(!this.host.tasks.permits(session.workspaceId,input.workerId))throw new Error(t('task.cancelled'));
    }
    const observe=['browser_snapshot','browser_find','browser_read_page','browser_take_screenshot'].includes(input.name??'');
    if(!observe&&(handoff||(input.workerId&&session.workerNeedsReview)))throw new Error(t('serverError.reviewAfterHandoff'));
    const reviewed=session.inputEpoch;
    const result=await this.host.agentCalls.handleInProcessMcpCall(session,input);
    if(input.workerId&&observe&&!result.isError&&session.mode==='agent'&&session.inputEpoch===reviewed)session.workerNeedsReview=false;
    if(input.workerId)this.host.tasks.observe(session.workspaceId,input.workerId,input.name??'',result);
    reply(200,result);return;
   }
   if(route==='/read'){this.host.notifyAgentActivity(session);reply(200,await this.host.read(session.workspaceId,readPageInputSchema.parse({...input,workspaceId:session.workspaceId}),'agent'));return;}
   if(route==='/diagnostics'){this.host.notifyAgentActivity(session);reply(200,await this.host.diagnostics(session.workspaceId,'agent'));return;}
   if(route==='/profile'){
    const profileAction=typeof input.action==='string'?input.action:'list';
    const isWrite=profileAction==='switch'||profileAction==='fork'||profileAction==='clear'||profileAction==='delete';
    if(isWrite&&session.mode!=='agent')throw new Error(t('serverError.manualWrite'));
    this.host.notifyAgentActivity(session);
    reply(200,await this.host.profiles.manageProfile(session.workspaceId,{action:profileAction,name:input.profileName,reload:typeof input.reload==='boolean'?input.reload:undefined},'agent'));
    return;
   }
   if(route==='/downloads'){
    const dlAction=typeof input.action==='string'?input.action:'list';
    const isWrite=dlAction==='copy_to_workspace'||dlAction==='clear';
    if(isWrite&&session.mode!=='agent')throw new Error(t('serverError.manualWrite'));
    this.host.notifyAgentActivity(session);
    reply(200,await this.host.downloads.manageDownloads(session.workspaceId,{action:dlAction,filename:input.filename,destRelativePath:input.destRelativePath},'agent'));
    return;
   }
   if(route==='/dialog'){
    if(session.mode!=='agent')throw new Error(t('serverError.manualDialog'));
    if(typeof input.accept!=='boolean'||(input.promptText!==undefined&&(typeof input.promptText!=='string'||input.promptText.length>10000)))throw new Error(t('serverError.invalidDialog'));
    const pending=session.dialog;if(!pending)throw new Error(t('serverError.noDialog'));
    if(input.dialogId&&input.dialogId!==pending.id)throw new Error(t('serverError.dialogChanged'));
    reply(200,await this.host.dialogs.handleDialog(session,pending.id,input.accept,input.promptText,'agent'));return;
   }
   if(route==='/acquire'){
    if(input.url!==undefined&&typeof input.url!=='string')throw new Error(t('navigation.invalidAddress'));
    // Agent navigation follows the panel's address rules; the bridge hands Playwright MCP only this normalized address.
    const url=input.url!==undefined?normalizeNavigationUrl(input.url):undefined;
    if(input.write&&session.mode!=='agent')throw new Error(t('serverError.manualWrite'));
    const sensitive=typeof input.toolName==='string'&&MANUAL_REFUSED_READS.has(input.toolName);
    if(sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
    if(agentBusy(session,this.host.now())||session.manualOps>0)throw new Error(t('serverError.otherOperation'));
    session.controlPending=true;
    // A bridge that stopped waiting closes its request; it must not be left holding a lease it never received.
    let abandoned=false;response.once('close',()=>{abandoned=true;});
    const lease:Lease={id:randomUUID(),owner:input.owner,pid:input.pid!,write:Boolean(input.write),sensitive,targetId:null,epoch:session.epoch,activityId:'',activityTargetId:null,expiresAt:0};
    const failedActivity=()=>session.activity.finish(session.activity.start('agent',input.toolName,activityPage(session,lease.activityTargetId),input.tabAction),true);
    try{
     let view:Awaited<ReturnType<AgentCalls['leaseView']>>;
     try{
      view=await this.serverWork((async()=>{
       await this.host.pages.syncPages(session);
       if(input.write&&session.mode!=='agent')throw new Error(t('serverError.manualStoppedWrite'));
       if(sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
       if(input.createTab&&session.pages.size>=session.settings.maxTabs)throw new Error(t('serverError.maxTabsAgent',{count:session.settings.maxTabs}));
       const target=input.tabId?requirePage(session,input.tabId):activePage(session);
       if(input.closeTab&&input.tabId&&session.pageState.get(input.tabId)?.pinned)throw new Error(t('serverError.pinnedPanelClose'));
       lease.targetId=target?pageId(session,target):null;lease.activityTargetId=input.createTab?null:lease.targetId;lease.epoch=session.epoch;
       return this.host.agentCalls.leaseView(session,lease);
      })());
     }catch(error){failedActivity();throw error;}
     if(abandoned||response.destroyed){failedActivity();return;}
     lease.activityId=session.activity.start('agent',input.toolName,activityPage(session,lease.activityTargetId),input.tabAction);
     if(lease.write)this.host.endInputStream(session);
     lease.expiresAt=this.host.now()+this.host.budgets.leaseTtlMs;session.leases.set(lease.id,lease);
     this.host.notifyAgentActivity(session);
     response.once('close',()=>{if(!response.writableFinished)revokeLease(session,lease.id);});
     reply(200,{...view,...(url?{url}:{})});
    }finally{session.controlPending=false;}return;
   }
   if(route==='/validate'){
    const lease=input.leaseId?session.leases.get(input.leaseId):undefined;if(!lease||lease.owner!==input.owner)throw new Error(t('serverError.leaseExpired'));
    if(lease.write&&(lease.interrupted||session.mode!=='agent'))throw new Error(t('serverError.manualStoppedWrite'));
    if(lease.sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
    if(input.url!==undefined&&typeof input.url!=='string')throw new Error(t('navigation.invalidAddress'));
    const url=input.url!==undefined?normalizeNavigationUrl(input.url):undefined;
    const view=await this.serverWork(this.host.agentCalls.leaseView(session,lease));
    // Validation comes right before each Playwright MCP call, so it renews the lease for that call.
    lease.expiresAt=this.host.now()+this.host.budgets.leaseTtlMs;reply(200,{...view,...(url?{url}:{})});return;
   }
   if(route==='/tabs'){
    const lease=input.leaseId?session.leases.get(input.leaseId):undefined;if(!lease||lease.owner!==input.owner)throw new Error(t('serverError.leaseExpired'));
    if(input.action!=='list'&&(!lease.write||session.mode!=='agent'))throw new Error(t('serverError.manualStoppedTabs'));
    if(lease.operation)throw new Error(t('serverError.operationRunning'));
    // The lease stays until the tab change itself has finished or timed out, even if the bridge stops waiting.
    const operation=this.host.agentCalls.changeTabs(session,lease,input);lease.operation=operation.then(()=>{},()=>{});
    try{reply(200,await operation);}finally{lease.operation=undefined;lease.expiresAt=this.host.now()+this.host.budgets.leaseTtlMs;}return;
   }
   if(route==='/release'){
    const lease=input.leaseId?session.leases.get(input.leaseId):undefined;
    if(lease?.owner===input.owner){
     if(lease.operation)await lease.operation;
     if(lease.write)this.host.endInputStream(session);
     let failed=input.failed===true;
     try{await this.serverWork((async()=>{
      await this.host.pages.syncPages(session);
      const switching=input.tabId!==undefined||input.tabIndex!==undefined;
      if(switching&&(!lease.write||session.mode!=='agent'))throw new Error(t('serverError.agentSwitchOnly'));
      if(input.tabId){requirePage(session,input.tabId);session.activeId=input.tabId;}
      else if(Number.isInteger(input.tabIndex)){const page=session.context?.pages()[input.tabIndex!];if(!page)throw new Error(t('serverError.selectedTabClosed'));session.activeId=pageId(session,page);}
      session.lastFrame=undefined;await this.host.store.persist(session);
     })());}catch(error){failed=true;throw error;}finally{await finishActivity(session,lease.activityId,failed,lease.activityTargetId);session.leases.delete(lease.id);}
    }
    reply(200,{ok:true});return;
   }
   if(route==='/disconnect'){
    const owned=[...session.leases.values()].filter(lease=>lease.owner===input.owner);
    await Promise.all(owned.map(lease=>lease.operation));for(const lease of owned)revokeLease(session,lease.id);
    reply(200,{ok:true});return;
   }
   reply(404,{error:t('serverError.notFound')});
  }catch(error){reply(409,{error:safeFailure(error)});}
 }
}
