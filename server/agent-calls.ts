import { t } from '../shared/text';
import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readPageInputSchema, type BrowserActivity, type BrowserReading, type BrowserReadInput, type BrowserSession } from '../shared/browser';
import type { BrowserTasks } from './browser-task';
import type { Budgets } from './budgets';
import { BATCH_ALLOWED_TOOLS, FILE_TOOLS, InProcessMcpHost, READONLY_TOOLS, RESPONSE_PARTS, UNSAFE_TOOLS, WRITE_TOOLS, applySnapshotFilter, extractSnapshotFilter, normalizeMcpToolArgs, type McpToolResult } from './inprocess-mcp';
import { runBatch, validateBatch } from './mcp-steps';
import { normalizeNavigationUrl, withoutCredentials } from './navigation';
import { readPageContent } from './reading';
import { activePage, activityPage, agentBusy, finishActivity, pageId, purgeLeases, requirePage, withoutAddresses, type ControlInput, type Lease, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';
import type { Pages } from './pages';
import type { Dialogs } from './dialogs';
import type { Profiles } from './profiles';
import type { Downloads } from './downloads';
import type { BrowserDiagnostics } from './diagnostics';

/**
 * Playwright MCP reads that can carry what the user types or sends while in control: the page structure (its accessibility
 * snapshots show the values of form fields, password fields included), network requests and console messages. While the user
 * is in control they are refused like writes, decided here by tool name, so an Agent session still running an older bridge is
 * covered too. Screenshots, the plugin's reader (form fields left out) and diagnostics stay allowed.
 */
export const MANUAL_REFUSED_READS=new Set(['browser_snapshot','browser_find','browser_wait_for','browser_network_requests','browser_network_request','browser_console_messages']);
export const MANUAL_READ=()=>t('serverError.manualRead');
export type AgentCallsHost={
 readonly runtimeRoot:string;readonly budgets:Budgets;now():number;tasks:Pick<BrowserTasks,'permits'>;workspaceDirectories:ReadonlyMap<string,string>;
 state(workspaceId:string):Promise<BrowserSession>;endInputStream(session:LiveSession):void;notifyAgentActivity(session:LiveSession):void;
 read(workspaceId:string,input:Omit<BrowserReadInput,'workspaceId'>,source:BrowserActivity['source']):Promise<BrowserReading>;
 diagnostics(workspaceId:string,source:BrowserActivity['source']):Promise<BrowserDiagnostics>;
 store:Pick<SessionStore,'artifactDir'|'persist'>;pages:Pick<Pages,'syncPages'|'pageTitle'|'createOwnedPage'|'trackPage'|'loadNewTabPage'>;
 dialogs:Pick<Dialogs,'handleDialog'>;profiles:Pick<Profiles,'manageProfile'>;downloads:Pick<Downloads,'manageDownloads'>;
};
/**
 * The Agent's browser tool calls, run in-process against the workspace's own tabs: each under a lease that the user's
 * takeover interrupts, refused while the user is in control, with tab changes, uploads and batches kept to the workspace.
 */
export class AgentCalls{
 constructor(private readonly host:AgentCallsHost){}
 private async targets(session:LiveSession):Promise<{id:string;index:number;title:string;url:string;active:boolean;pinned:boolean}[]>{await this.host.pages.syncPages(session);const entries=[...session.pages].filter(([,page])=>!page.isClosed());return Promise.all(entries.map(async([id,page],index)=>({id,index,title:await this.host.pages.pageTitle(session,id,page),url:withoutCredentials(page.url()),active:session.activeId===id,pinned:session.pageState.get(id)?.pinned??false})));}
 async leaseView(session:LiveSession,lease:Lease){
  const targets=await this.targets(session);const target=lease.targetId?targets.find(item=>item.id===lease.targetId):null;
  if(lease.targetId&&!target)throw new Error(t('serverError.targetClosed'));
  return {leaseId:lease.id,activeTargetId:lease.targetId,activeIndex:target?.index??-1,epoch:session.epoch,targets,maxTabs:session.settings.maxTabs,tabCount:targets.length};
 }
 private async validateWorkspaceUploadPaths(workspaceId:string,rawPaths:unknown):Promise<string[]>{
  if(!Array.isArray(rawPaths))throw new Error(t('bridge.pathsArray'));
  const dir=this.host.workspaceDirectories.get(workspaceId);
  if(!dir||!path.isAbsolute(dir))throw new Error(t('bridge.workspaceMissing'));
  const root=await realpath(dir);
  const inside=(file:string)=>{const rel=path.relative(root,file);return rel!==''&&rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel);};
  const checked:string[]=[];
  for(const item of rawPaths){
   if(typeof item!=='string'||!item||item.includes('\u0000'))throw new Error(t('bridge.invalidUploadPath'));
   const candidate=path.resolve(root,item);
   let info;try{info=await lstat(candidate);}catch{throw new Error(t('bridge.uploadMissing',{path:item}));}
   if(info.isSymbolicLink())throw new Error(t('bridge.uploadSymlink',{path:item}));
   if(!info.isFile())throw new Error(t('bridge.uploadNotRegular',{path:item}));
   const real=await realpath(candidate);
   if(!inside(real))throw new Error(t('bridge.uploadOutside',{path:item}));
   checked.push(real);
  }
  return checked;
 }
 private ensureMcpHost(session:LiveSession):InProcessMcpHost{
  if(!session.mcpHost){
   session.mcpHost=new InProcessMcpHost(
    this.host.runtimeRoot,
    this.host.store.artifactDir(session.workspaceId),
    this.host.workspaceDirectories.get(session.workspaceId)??null,
    ()=>{if(!session.scopedContext)throw new Error(t('serverError.notReady'));return session.scopedContext;},
   );
  }
  return session.mcpHost;
 }
 private async selectActiveTabInMcp(session:LiveSession,host:InProcessMcpHost):Promise<void>{
  await this.host.pages.syncPages(session);
  const pages=[...session.pages.entries()].filter(([,p])=>!p.isClosed());
  if(!pages.length)throw new Error(t('serverError.targetClosed'));
  const activeIdx=session.activeId?pages.findIndex(([id])=>id===session.activeId):0;
  if(activeIdx<0)throw new Error(t('serverError.targetClosed'));
  await host.selectTabIndex(activeIdx,this.host.budgets.mcpInternalMs);
 }
 private checkBatchLease(session:LiveSession,lease:Lease,workerId?:string):void{
  if(workerId&&!this.host.tasks.permits(session.workspaceId,workerId))throw new Error(t('task.cancelled'));
  if(session.mode!=='agent'||lease.interrupted)throw new Error(t('serverError.manualStoppedWrite'));
  purgeLeases(session,this.host.now());
  if(session.leases.get(lease.id)!==lease||session.stopping)throw new Error(t('serverError.leaseExpired'));
  if(!lease.targetId||session.activeId!==lease.targetId||session.epoch!==lease.epoch)throw new Error(t('bridge.tabsChanged'));
  requirePage(session,lease.targetId);
  lease.expiresAt=this.host.now()+this.host.budgets.leaseTtlMs;
 }
 async handleInProcessMcpCall(session:LiveSession,input:ControlInput):Promise<McpToolResult>{
  const name=typeof input.name==='string'?input.name:'';
  const args=(input.arguments&&typeof input.arguments==='object'&&!Array.isArray(input.arguments))?input.arguments:{};
  const owner=input.owner!;
  const pid=input.pid!;
  const textOut=(val:unknown):McpToolResult=>({content:[{type:'text',text:typeof val==='string'?val:JSON.stringify(val,null,2)}]});
  const failOut=(msg:string):McpToolResult=>({isError:true,content:[{type:'text',text:msg}]});
  try{
   if(name==='browser_handle_dialog'){
    if(session.mode!=='agent')return failOut(t('serverError.manualDialog'));
    if(typeof args.accept!=='boolean'||(args.promptText!==undefined&&(typeof args.promptText!=='string'||args.promptText.length>10000)))return failOut(t('serverError.invalidDialog'));
    const pending=session.dialog;if(!pending)return failOut(t('serverError.noDialog'));
    if(typeof args.dialogId==='string'&&args.dialogId&&args.dialogId!==pending.id)return failOut(t('serverError.dialogChanged'));
    return textOut(await this.host.dialogs.handleDialog(session,pending.id,args.accept,typeof args.promptText==='string'?args.promptText:undefined,'agent'));
   }
   if(name==='browser_read_page'){
    this.host.notifyAgentActivity(session);
    return textOut(await this.host.read(session.workspaceId,readPageInputSchema.parse({...args,workspaceId:session.workspaceId}),'agent'));
   }
   if(name==='browser_diagnostics'){
    this.host.notifyAgentActivity(session);
    return textOut(await this.host.diagnostics(session.workspaceId,'agent'));
   }
   if(name==='browser_profile'){
    const profileAction=typeof args.action==='string'?args.action:'list';
    const isWrite=profileAction==='switch'||profileAction==='fork'||profileAction==='clear'||profileAction==='delete';
    if(isWrite&&session.mode!=='agent')return failOut(t('serverError.manualWrite'));
    this.host.notifyAgentActivity(session);
    return textOut(await this.host.profiles.manageProfile(session.workspaceId,{action:profileAction,name:typeof args.name==='string'?args.name:undefined,reload:typeof args.reload==='boolean'?args.reload:undefined},'agent'));
   }
   if(name==='browser_downloads'){
    const dlAction=typeof args.action==='string'?args.action:'list';
    const isWrite=dlAction==='copy_to_workspace'||dlAction==='clear';
    if(isWrite&&session.mode!=='agent')return failOut(t('serverError.manualWrite'));
    this.host.notifyAgentActivity(session);
    return textOut(await this.host.downloads.manageDownloads(session.workspaceId,{action:dlAction,filename:typeof args.filename==='string'?args.filename:undefined,destRelativePath:typeof args.destRelativePath==='string'?args.destRelativePath:undefined},'agent'));
   }
   if(name==='browser_batch'){
    validateBatch(args,BATCH_ALLOWED_TOOLS,t('bridge.batchInvalid'),name=>t('bridge.batchUnsupportedTool',{name}));
    if(session.mode!=='agent')return failOut(t('serverError.manualWrite'));
    if(agentBusy(session,this.host.now())||session.manualOps>0)return failOut(t('serverError.otherOperation'));
    const lease:Lease={id:randomUUID(),owner,pid,write:true,sensitive:false,targetId:session.activeId,epoch:session.epoch,activityId:'',activityTargetId:session.activeId,expiresAt:this.host.now()+this.host.budgets.leaseTtlMs};
    lease.batch=new AbortController();
    lease.activityId=session.activity.start('agent','browser_batch',activityPage(session,session.activeId));
    this.host.endInputStream(session);
    session.leases.set(lease.id,lease);
    this.host.notifyAgentActivity(session);
    let failedAny=true;
    try{
     const host=this.ensureMcpHost(session);
     await this.selectActiveTabInMcp(session,host);
     const result=await runBatch(args,async(tool,stepInput)=>{
      this.checkBatchLease(session,lease,input.workerId);
      let forwarded=normalizeMcpToolArgs(tool,stepInput);
      if(tool==='browser_read_page'){
       const parsed=readPageInputSchema.safeParse({...forwarded,workspaceId:session.workspaceId});
       if(!parsed.success)return failOut(parsed.error.message);
       if(parsed.data.tabId!==undefined&&parsed.data.tabId!==lease.targetId)return failOut(t('bridge.tabsChanged'));
       try{
        const tabId=lease.targetId!;
        const reading=await readPageContent(requirePage(session,tabId),tabId,parsed.data,this.host.runtimeRoot,this.host.budgets.pageReadMs);
        return textOut(reading);
       }catch(error){return failOut(withoutAddresses(error));}
      }
      if(tool==='browser_navigate'){
       if(typeof forwarded.url!=='string')throw new Error(t('navigation.invalidAddress'));
       forwarded={...forwarded,url:normalizeNavigationUrl(forwarded.url)};
      }
      const {forwarded:stepArgs,snapshotOpts}=tool==='browser_snapshot'?extractSnapshotFilter(forwarded):{forwarded,snapshotOpts:null};
      const raw=await host.callTool(tool,stepArgs,this.host.budgets.mcpCallMs);
      return snapshotOpts&&!raw.isError?applySnapshotFilter(raw,snapshotOpts):raw;
     },lease.batch.signal);
     if(!lease.batch.signal.aborted)this.checkBatchLease(session,lease,input.workerId);
     failedAny=result.isError===true;
     return result;
    }finally{
     session.lastFrame=undefined;
     this.host.endInputStream(session);
     await this.host.store.persist(session).catch(()=>{});
     await finishActivity(session,lease.activityId,failedAny,lease.activityTargetId);
     session.leases.delete(lease.id);
    }
   }
   if(name==='browser_close'||name==='browser_install')return failOut(t('bridge.panelManaged'));
   if(UNSAFE_TOOLS.has(name))return failOut(t('bridge.unsafeTool'));
   if(!READONLY_TOOLS.has(name)&&!WRITE_TOOLS.has(name))return failOut(t('bridge.unsupportedTool',{name}));
   if(name==='browser_network_request'&&!RESPONSE_PARTS.has(String(args.part??'')))return failOut(t('bridge.requestDetailsBlocked'));
   const write=!READONLY_TOOLS.has(name)&&!(name==='browser_tabs'&&args.action==='list');
   const sensitive=MANUAL_REFUSED_READS.has(name);
   if(write&&session.mode!=='agent')return failOut(t('serverError.manualWrite'));
   if(sensitive&&session.mode!=='agent')return failOut(MANUAL_READ());
   if(agentBusy(session,this.host.now())||session.manualOps>0)return failOut(t('serverError.otherOperation'));

   let forwarded=normalizeMcpToolArgs(name,args);
   let snapshotOpts=null;
   if(name==='browser_snapshot'){
    const extracted=extractSnapshotFilter(forwarded);
    forwarded=extracted.forwarded;snapshotOpts=extracted.snapshotOpts;
   }
   if(FILE_TOOLS.has(name)&&forwarded.paths!==undefined){
    forwarded={...forwarded,paths:await this.validateWorkspaceUploadPaths(session.workspaceId,forwarded.paths)};
   }
   if(name==='browser_navigate'){
    if(typeof forwarded.url!=='string')throw new Error(t('navigation.invalidAddress'));
    forwarded={...forwarded,url:normalizeNavigationUrl(forwarded.url)};
   }
   const tabAction=name==='browser_tabs'?String(args.action??''):undefined;
   const createTab=name==='browser_tabs'&&tabAction==='new';
   const closeTab=name==='browser_tabs'&&tabAction==='close';
   let tabId=typeof args.tabId==='string'?args.tabId:undefined;
   if(name==='browser_tabs'&&(tabAction==='select'||tabAction==='close')&&!tabId&&typeof args.index==='number'&&Number.isInteger(args.index)){
    const entries=[...session.pages.keys()];
    if(args.index<0||args.index>=entries.length)return failOut(t('bridge.unconfirmedTabIndex'));
    tabId=entries[args.index];
   }
   await this.host.pages.syncPages(session);
   if(!this.host.tasks.permits(session.workspaceId,input.workerId))return failOut(input.workerId?t('task.cancelled'):t('serverError.otherOperation'));
   if((write||sensitive)&&session.mode!=='agent')return failOut(write?t('serverError.manualWrite'):MANUAL_READ());
   if(createTab&&session.pages.size>=session.settings.maxTabs)return failOut(t('serverError.maxTabsAgent',{count:session.settings.maxTabs}));
   const target=tabId?requirePage(session,tabId):activePage(session);
   if(closeTab&&tabId&&session.pageState.get(tabId)?.pinned)return failOut(t('serverError.pinnedPanelClose'));
   const targetId=target?pageId(session,target):null;
   const lease:Lease={id:randomUUID(),owner,pid,write,sensitive,targetId,epoch:session.epoch,activityId:'',activityTargetId:createTab?null:targetId,expiresAt:this.host.now()+this.host.budgets.leaseTtlMs};
   lease.activityId=session.activity.start('agent',name,activityPage(session,lease.activityTargetId),tabAction);
   if(write)this.host.endInputStream(session);
   session.leases.set(lease.id,lease);
   this.host.notifyAgentActivity(session);
   let failed=false;
   try{
    if(name==='browser_tabs'){
     const tabRes=await this.changeTabs(session,lease,{action:tabAction,tabId,url:args.url,output:args.output});
     return textOut(tabRes);
    }
    const host=this.ensureMcpHost(session);
    await this.selectActiveTabInMcp(session,host);
    if(input.workerId&&!this.host.tasks.permits(session.workspaceId,input.workerId))throw new Error(t('task.cancelled'));
    if(write&&(session.mode!=='agent'||lease.interrupted))throw new Error(t('serverError.manualStoppedWrite'));
    if(sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
    const rawResult=await host.callTool(name,forwarded,this.host.budgets.mcpCallMs);
    const result=snapshotOpts&&rawResult.isError!==true?applySnapshotFilter(rawResult,snapshotOpts):rawResult;
    failed=result.isError===true;
    return result;
   }catch(error){
    failed=true;
    return failOut(error instanceof Error?error.message:t('bridge.callFailed'));
   }finally{
    if(write)this.host.endInputStream(session);
    session.lastFrame=undefined;
    await this.host.store.persist(session).catch(()=>{});
    await finishActivity(session,lease.activityId,failed,lease.activityTargetId);
    session.leases.delete(lease.id);
   }
  }catch(error){
   return failOut(error instanceof Error?error.message:t('bridge.callFailed'));
  }
 }
 /** An Agent's browser_tabs action. A new tab's page gets the same navigation time limit as the bridge budget allows. */
 async changeTabs(session:LiveSession,lease:Lease,input:ControlInput){
  await this.host.pages.syncPages(session);
  session.activity.update(lease.activityId,activityPage(session,lease.activityTargetId),input.action);
  if(input.action==='new'){
   if(input.url!==undefined&&typeof input.url!=='string')throw new Error(t('navigation.invalidAddress'));
   const url=input.url!==undefined?normalizeNavigationUrl(input.url):null;
   if(session.pages.size>=session.settings.maxTabs)throw new Error(t('serverError.maxTabs',{count:session.settings.maxTabs}));
   const page=await this.host.pages.createOwnedPage(session);session.activeId=await this.host.pages.trackPage(session,page);lease.activityTargetId=session.activeId;if(url)await page.goto(url,{waitUntil:'domcontentloaded',timeout:this.host.budgets.tabNavigationMs});else await this.host.pages.loadNewTabPage(session,page,session.activeId);
  }else if(input.action==='select'||input.action==='close'){
   const tabId=input.tabId??(input.action==='close'?lease.targetId:null);
   if(!tabId)throw new Error(t('serverError.tabIdRequired'));const page=requirePage(session,tabId);
   lease.activityTargetId=tabId;
   if(input.action==='select'){session.activeId=tabId;await page.bringToFront();}
   else{if(session.pageState.get(tabId)?.pinned)throw new Error(t('serverError.pinnedPanel'));await page.close();if(!session.pages.size){const created=await this.host.pages.createOwnedPage(session);session.activeId=await this.host.pages.trackPage(session,created);await this.host.pages.loadNewTabPage(session,created,session.activeId);}}
  }else if(input.action!=='list')throw new Error(t('serverError.unsupportedTabAction'));
  if(lease.activityTargetId&&session.pages.has(lease.activityTargetId))session.activity.update(lease.activityId,activityPage(session,lease.activityTargetId),input.action);
  session.lastFrame=undefined;session.health=null;await this.host.store.persist(session);
  const state=await this.host.state(session.workspaceId);
  const tabs=state.tabs.map((tab,index)=>({...tab,index}));
  const {activeTabId,title,url,mode,profileName,width,height}=state;
  return {tabs,session:input.output==='full'?state:{activeTabId,title,url,mode,profileName,width,height}};
 }
}
