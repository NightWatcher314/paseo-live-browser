import { onTextChange } from '../shared/i18n';
import { t } from '../shared/text';
import path from 'node:path';
import { readPageInputSchema, type BrowserActivity, type BrowserReading, type BrowserReadInput, type BrowserSession } from '../shared/browser';
import { DEFAULT_RUNTIME_SETTINGS, type BrowserEngine, type ProfileMode } from '../shared/fork-settings';
import { bridgeScript } from './bridge-source';
import { BrowserTasks } from './browser-task';
import { ControlGate, controlSocketPath } from './gate';
import { readPageContent } from './reading';
import { withoutCredentials } from './navigation';
import { browserEngineFromEnv, adoptLegacyData, defaultDataRoot, defaultRuntimeRoot } from './runtime';
import { BUDGETS, type Budgets } from './budgets';
import { ensurePrivateDirectory } from './private-files';
import { powershell, type PowerShell } from './windows-process';
import { resolveExecutable } from './chromium-executable';
import { activePage, activityPage, agentBusy, documentScope, finishActivity, inputScope, invalidateView, isHibernated, newLiveSession, pageId, requirePage, safeId, touch, viewerCount, type LiveSession } from './live-session';
import { SessionStore, type SessionStoreHost } from './session-store';
import { ProfileStorage } from './profile-storage';
import { ProfileRuntimes, type ProfileRuntimesHost } from './profile-runtimes';
import { Pages, type PagesHost } from './pages';
import { Dialogs, type DialogsHost } from './dialogs';
import { Screencast, type ScreencastHost } from './screencast';
import { ControlMode, type ControlModeHost } from './control-mode';
import { ManualActions, type ManualActionsHost } from './manual-actions';
import { SessionLifecycle, type SessionLifecycleHost } from './lifecycle';
import { Orphans, type OrphansHost } from './orphans';
import { Profiles, type ProfilesHost } from './profiles';
import { Downloads, type DownloadsHost } from './downloads';
import { Diagnostics, type BrowserDiagnostics, type DiagnosticsHost } from './diagnostics';
import { AgentCalls, type AgentCallsHost } from './agent-calls';
import { ControlRoutes, type ControlRoutesHost } from './control-routes';

export { normalizeNavigationUrl } from './navigation';
export { safeFailure, withoutAddresses } from './live-session';
export { isFreshState } from './session-store';
export type { BrowserDiagnostics } from './diagnostics';
/** budgets, now and powershell exist for tests: shorter limits, an injected clock for lease expiry and a stand-in for PowerShell (the Windows process check). */
export type BrowserManagerOptions={runtimeRoot?:string;dataRoot?:string;executablePath?:string;engine?:BrowserEngine;profileMode?:ProfileMode;homeUrl?:string;idleTimeoutMs?:number;maxConcurrentBrowsers?:number;maintenanceIntervalMs?:number;budgets?:Partial<Budgets>;now?:()=>number;powershell?:PowerShell};
/** Everything the parts of the manager ask of it and of each other: each part declares the share it uses (its *Host type). */
type ManagerContext=SessionStoreHost&ProfileRuntimesHost&PagesHost&DialogsHost&ScreencastHost&ControlModeHost&ManualActionsHost&SessionLifecycleHost
 &OrphansHost&ProfilesHost&DownloadsHost&DiagnosticsHost&AgentCallsHost&ControlRoutesHost;

/**
 * The plugin's browsers, one session per workspace. This class keeps the workspace registry, the configuration and the
 * control gate, and wires the parts that do the work; its public methods are what the plugin entry, the service and the
 * tests use.
 */
export class BrowserManager{
 readonly tasks=new BrowserTasks(this);
 readonly runtimeRoot:string;readonly dataRoot:string;readonly bridgePath:string;readonly socketPath:string;readonly sharedStatePath:string;readonly profilesDir:string;
 private stopText:()=>void;
 private sessions=new Map<string,LiveSession>();private retired=new Set<string>();
 private gate?:ControlGate;private gateStarting?:Promise<void>;private readonly adoptsLegacyData:boolean;
 private disposed=false;private executableOverride?:string;private engine:BrowserEngine;private profileMode:ProfileMode;private homeUrl:string;
 private idleTimeoutMs:number;private maxConcurrentBrowsers:number;private maintenanceIntervalMs:number;private lastArtifactCleanAt=0;
 private maintenanceTimer?:ReturnType<typeof setInterval>;
 private readonly budgets:Budgets;private readonly now:()=>number;private readonly powershell:PowerShell;
 /** Workspace directories from the daemon, for session.json: the bridge confines file uploads to them. */
 private workspaceDirectories=new Map<string,string>();
 /** Workspace names from the daemon, saved with the state so a gone workspace's leftovers can be told apart. */
 private workspaceLabels=new Map<string,string>();
 private agentActivityListeners=new Set<(event:{workspaceId:string;generation:number})=>void>();
 private readonly store:SessionStore;private readonly storage:ProfileStorage;private readonly runtimes:ProfileRuntimes;
 private readonly pages:Pages;private readonly dialogs:Dialogs;private readonly screencast:Screencast;private readonly controlMode:ControlMode;
 private readonly manual:ManualActions;private readonly lifecycle:SessionLifecycle;private readonly orphans:Orphans;private readonly profiles:Profiles;
 private readonly downloads:Downloads;private readonly diagnosis:Diagnostics;private readonly agentCalls:AgentCalls;private readonly routes:ControlRoutes;
 constructor(options:BrowserManagerOptions={}){
  this.stopText=onTextChange(()=>{for(const session of this.sessions.values()){session.health=null;void this.lifecycle.writeMetadata(session).catch(()=>{});}});
  this.runtimeRoot=options.runtimeRoot??defaultRuntimeRoot();
  this.dataRoot=options.dataRoot??defaultDataRoot();this.adoptsLegacyData=!options.dataRoot&&!process.env.PASEO_LIVE_BROWSER_DATA;this.bridgePath=path.join(this.dataRoot,'mcp-bridge.mjs');
  this.socketPath=controlSocketPath(this.dataRoot);this.sharedStatePath=path.join(this.dataRoot,'shared-state.json');this.profilesDir=path.join(this.dataRoot,'.profiles');
  this.executableOverride=options.executablePath??process.env.PASEO_LIVE_BROWSER_EXECUTABLE;
  this.engine=options.engine??browserEngineFromEnv()??'headless-shell';
  this.profileMode=options.profileMode??'shared';
  this.homeUrl=options.homeUrl??'';
  this.idleTimeoutMs=Math.max(0,options.idleTimeoutMs??DEFAULT_RUNTIME_SETTINGS.idleTimeoutMinutes*60_000);
  this.maxConcurrentBrowsers=Math.max(0,options.maxConcurrentBrowsers??DEFAULT_RUNTIME_SETTINGS.maxConcurrentBrowsers);
  this.maintenanceIntervalMs=Math.max(50,options.maintenanceIntervalMs??60_000);
  this.budgets={...BUDGETS,...options.budgets};this.now=options.now??Date.now;this.powershell=options.powershell??powershell;
  // Getters: the parts always see the current configuration, and each other once all are built.
  const self=this;
  const context:ManagerContext={
   runtimeRoot:this.runtimeRoot,budgets:this.budgets,powershell:this.powershell,tasks:this.tasks,
   sessions:this.sessions,retired:this.retired,workspaceDirectories:this.workspaceDirectories,workspaceLabels:this.workspaceLabels,
   get disposed(){return self.disposed;},get gate(){return self.gate;},get homeUrl(){return self.homeUrl;},get engine(){return self.engine;},
   get profileMode(){return self.profileMode;},get idleTimeoutMs(){return self.idleTimeoutMs;},get maxConcurrentBrowsers(){return self.maxConcurrentBrowsers;},
   now:()=>self.now(),executable:()=>self.executable(),resolveExecutable:()=>self.resolveExecutable(),
   session:(workspaceId:string,allowRetired?:boolean)=>self.session(workspaceId,allowRetired),state:(workspaceId:string,cached?:boolean)=>self.state(workspaceId,cached),
   read:(workspaceId,input,source)=>self.read(workspaceId,input,source),diagnostics:(workspaceId,source)=>self.diagnostics(workspaceId,source),
   setWorkspaceDirectory:(workspaceId,directory)=>self.setWorkspaceDirectory(workspaceId,directory),ensureGate:()=>self.ensureGate(),
   endInputStream:session=>self.endInputStream(session),notifyAgentActivity:session=>self.notifyAgentActivity(session),
   get store(){return self.store;},get storage(){return self.storage;},get runtimes(){return self.runtimes;},get pages(){return self.pages;},
   get dialogs(){return self.dialogs;},get screencast(){return self.screencast;},get controlMode(){return self.controlMode;},
   get lifecycle(){return self.lifecycle;},get orphans(){return self.orphans;},get profiles(){return self.profiles;},
   get downloads(){return self.downloads;},get agentCalls(){return self.agentCalls;},
  };
  this.store=new SessionStore(this.dataRoot,context);
  this.storage=new ProfileStorage(this.profilesDir,this.sharedStatePath,(file,content)=>this.store.atomicPrivate(file,content));
  this.runtimes=new ProfileRuntimes(context);this.pages=new Pages(context);this.dialogs=new Dialogs(context);this.screencast=new Screencast(context);
  this.controlMode=new ControlMode(context);this.manual=new ManualActions(context);this.lifecycle=new SessionLifecycle(context);
  this.orphans=new Orphans(context);this.profiles=new Profiles(context);this.downloads=new Downloads(context);this.diagnosis=new Diagnostics(context);
  this.agentCalls=new AgentCalls(context);this.routes=new ControlRoutes(context);
 }
 setRuntimeConfig(config:{engine?:BrowserEngine;profileMode?:ProfileMode;homeUrl?:string;idleTimeoutMinutes?:number;maxConcurrentBrowsers?:number}):void{
  if(config.engine)this.engine=config.engine;
  if(config.profileMode)this.profileMode=config.profileMode;
  if(config.homeUrl!==undefined)this.homeUrl=config.homeUrl;
  let lifecycleChanged=false;
  if(typeof config.idleTimeoutMinutes==='number'&&Number.isFinite(config.idleTimeoutMinutes)&&config.idleTimeoutMinutes>=0){
   this.idleTimeoutMs=Math.round(config.idleTimeoutMinutes*60_000);lifecycleChanged=true;
  }
  if(typeof config.maxConcurrentBrowsers==='number'&&Number.isFinite(config.maxConcurrentBrowsers)&&config.maxConcurrentBrowsers>=0){
   this.maxConcurrentBrowsers=Math.floor(config.maxConcurrentBrowsers);lifecycleChanged=true;
  }
  if(lifecycleChanged&&!this.disposed)void this.lifecycle.sweepIdleSessions().catch(()=>{});
 }
 onAgentActivity(listener:(event:{workspaceId:string;generation:number})=>void):()=>void{
  this.agentActivityListeners.add(listener);
  return ()=>{this.agentActivityListeners.delete(listener);};
 }
 private notifyAgentActivity(session:LiveSession):void{
  if(this.disposed||session.status!=='running')return;
  const event={workspaceId:session.workspaceId,generation:session.generation};
  for(const listener of [...this.agentActivityListeners]){try{listener(event);}catch{}}
 }
 async prepareBridge():Promise<void>{await this.ensureGate();}
 /** Called with the daemon's workspace descriptor whenever the panel or a restore confirms a workspace. */
 setWorkspaceDirectory(workspaceId:string,directory:string,label?:string|null):void{
  safeId(workspaceId);
  const name=label?.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,160);if(name)this.workspaceLabels.set(workspaceId,name);
  if(!path.isAbsolute(directory)||this.workspaceDirectories.get(workspaceId)===directory)return;
  this.workspaceDirectories.set(workspaceId,directory);
  const session=this.sessions.get(workspaceId);
  if(session){
   session.mcpHost?.setWorkspaceDirectory(directory);
   if(session.status==='running'&&!session.stopping)void this.lifecycle.writeMetadata(session).catch(()=>{});
  }
 }
 metadataPath(workspaceId:string):string{return this.store.metadataPath(workspaceId);}
 downloadsDir(workspaceId:string):string{return this.store.downloadsDir(workspaceId);}
 private session(workspaceId:string,allowRetired=false):LiveSession{
  safeId(workspaceId);if(this.retired.has(workspaceId)&&!allowRetired)throw new Error(t('serverError.workspaceArchived'));let session=this.sessions.get(workspaceId);
  if(!session){session=newLiveSession(workspaceId);this.sessions.set(workspaceId,session);}return session;
 }
 /** In-memory snapshot for archive checks. Never load saved sessions, inspect pages or wake idle browsers. */
 activeWorkspaceIds():string[]{
  const ids:string[]=[];
  for(const [id,session] of this.sessions){
   if(session.stopping||this.retired.has(id))continue;
   if(session.status==='running'||session.status==='starting'||session.status==='recovering'||session.starting||session.recoveryTimer)ids.push(id);
  }
  return ids;
 }
 /** Only an explicit archive review needs the same orphan check used by retireWorkspace.
  * Check the selected IDs in small batches, without loading or restoring a session. */
 async archiveProtectedIds(verify:readonly string[]):Promise<string[]>{
  const active=new Set(this.activeWorkspaceIds());
  const pending=[...new Set(verify)].filter(id=>!active.has(id)&&!this.retired.has(id)&&!this.sessions.get(id)?.stopping);
  for(let i=0;i<pending.length;i+=8){
   await Promise.all(pending.slice(i,i+8).map(async id=>{
    if(await this.orphans.ownedProcessId(id))active.add(id);
   }));
  }
  // A browser may have started during the filesystem check.
  for(const id of this.activeWorkspaceIds())active.add(id);
  return [...active];
 }
 enforceConcurrencyCap(...args:Parameters<SessionLifecycle['enforceConcurrencyCap']>){return this.lifecycle.enforceConcurrencyCap(...args);}
 sweepIdleSessions(){return this.lifecycle.sweepIdleSessions();}
 restore(...args:Parameters<SessionLifecycle['restore']>){return this.lifecycle.restore(...args);}
 start(...args:Parameters<SessionLifecycle['start']>){return this.lifecycle.start(...args);}
 ensureStartedForAgent(...args:Parameters<SessionLifecycle['ensureStartedForAgent']>){return this.lifecycle.ensureStartedForAgent(...args);}
 retireWorkspace(...args:Parameters<SessionLifecycle['retireWorkspace']>){return this.lifecycle.retireWorkspace(...args);}
 unretire(...args:Parameters<SessionLifecycle['unretire']>){return this.lifecycle.unretire(...args);}
 listOrphans(...args:Parameters<Orphans['listOrphans']>){return this.orphans.listOrphans(...args);}
 deleteOrphan(...args:Parameters<Orphans['deleteOrphan']>){return this.orphans.deleteOrphan(...args);}
 stopOrphan(...args:Parameters<Orphans['stopOrphan']>){return this.orphans.stopOrphan(...args);}
 manageDownloads(...args:Parameters<Downloads['manageDownloads']>){return this.downloads.manageDownloads(...args);}
 saveSharedState(...args:Parameters<Profiles['saveSharedState']>){return this.profiles.saveSharedState(...args);}
 applySharedState(...args:Parameters<Profiles['applySharedState']>){return this.profiles.applySharedState(...args);}
 listProfiles(...args:Parameters<Profiles['listProfiles']>){return this.profiles.listProfiles(...args);}
 manageProfile(...args:Parameters<Profiles['manageProfile']>){return this.profiles.manageProfile(...args);}
 sharedStateStatus(){return this.profiles.sharedStateStatus();}
 frame(...args:Parameters<Screencast['frame']>){return this.screencast.frame(...args);}
 streamFrames(...args:Parameters<Screencast['streamFrames']>){return this.screencast.streamFrames(...args);}
 frameFeedback(...args:Parameters<Screencast['feedback']>){return this.screencast.feedback(...args);}
 action(...args:Parameters<ManualActions['action']>){return this.manual.action(...args);}
 input(...args:Parameters<ManualActions['input']>){return this.manual.input(...args);}
 private resolveExecutable(){return resolveExecutable(this.executableOverride,this.engine,()=>this.runtimes.playwright().chromium.executablePath());}
 private async executable():Promise<string>{return (await this.resolveExecutable()).path;}
 private async ensureGate():Promise<void>{
  if(this.disposed)throw new Error(t('serverError.pluginClosing'));if(this.gate)return;if(this.gateStarting)return this.gateStarting;
  this.gateStarting=(async()=>{
   if(this.adoptsLegacyData)await adoptLegacyData(this.runtimeRoot,this.dataRoot);
   await ensurePrivateDirectory(this.dataRoot,t('runtime.dataDirectory'));
   const gate=new ControlGate(this.socketPath);await gate.start((request,response)=>{void this.routes.handleControl(request,response);});this.gate=gate;
   await this.store.atomicPrivate(this.bridgePath,bridgeScript(this.runtimeRoot,this.budgets));
   this.lastArtifactCleanAt=this.now();
   this.maintenanceTimer=setInterval(()=>{
    void this.lifecycle.sweepIdleSessions().catch(()=>{});
    if(this.now()-this.lastArtifactCleanAt>=5*60_000){
     this.lastArtifactCleanAt=this.now();
     for(const session of this.sessions.values())void this.store.cleanArtifacts(session).catch(()=>{});
    }
   },this.maintenanceIntervalMs);this.maintenanceTimer.unref?.();
  })();try{await this.gateStarting;}finally{this.gateStarting=undefined;}
 }
 /** Live input queued against the page as it was must not continue after this change. */
 private endInputStream(session:LiveSession):void{session.inputEpoch++;invalidateView(session);this.screencast.wake(session.workspaceId);}
 setAgentAvailability(workspaceId:string,availability:BrowserSession['agentAvailability']):void{this.session(workspaceId).agentAvailability=availability;}
 async state(workspaceId:string,cached=false):Promise<BrowserSession>{
  const session=this.session(workspaceId);await this.store.load(session);await this.pages.syncPages(session);const active=activePage(session);
  // Titles and the viewport are read in parallel, each with its own time limit, so a page stuck in a script cannot hold up polling.
  const [tabs,size]=await Promise.all([Promise.all([...session.pages.entries()].filter(([,page])=>!page.isClosed()).map(async([id,page])=>{const saved=session.pageState.get(id),title=cached?saved?.title??'':await this.pages.pageTitle(session,id,page);if(saved)saved.title=title;return {id,title,url:withoutCredentials(page.url()),active:id===session.activeId,pinned:saved?.pinned??false};})),active&&!cached&&!session.dialog?this.pages.viewport(active,session):null]);
  const selected=tabs.find(tab=>tab.active);if(size){session.width=size.width;session.height=size.height;}
  return {workspaceId,status:session.status,hibernated:isHibernated(session),title:selected?.title??t('serverText.browserName'),url:selected?.url??'',mode:session.mode,autoReturnAt:session.handoff?.deadline??null,activeTabId:session.activeId,viewRevision:session.viewRevision,inputScope:inputScope(session),documentScope:documentScope(session),inputSeqFloor:session.inputSeqFloor,devicePreset:session.devicePreset,viewerCount:viewerCount(session,this.now()),dialog:session.dialog,agentAvailability:session.agentAvailability,profileName:this.profiles.effectiveProfileName(session),forkedFrom:session.forkedFrom,width:session.width,height:session.height,tabs,agentId:session.agentId,error:session.error,agentBusy:agentBusy(session,this.now()),settings:{...session.settings},runtime:{recoveryCount:session.recoveryCount,lastRecoveredAt:session.lastRecoveredAt,lastFailure:session.lastFailure,artifactBytes:session.artifactBytes,artifactCount:session.artifactCount,cleanedArtifacts:session.cleanedArtifacts,uptimeSeconds:session.uptimeStart?Math.max(0,Math.floor((Date.now()-session.uptimeStart)/1000)):0},health:session.health,activity:session.activity.snapshot()};
 }
 async read(workspaceId:string,input:Omit<BrowserReadInput,'workspaceId'>,source:BrowserActivity['source']='manual'):Promise<BrowserReading>{
  const session=this.session(workspaceId),tabId=input.tabId??session.activeId,activityId=session.activity.start(source,'browser_read_page',activityPage(session,tabId));touch(session,this.now());
  try{const result=await this.performRead(workspaceId,input);await finishActivity(session,activityId,false,tabId);return result;}
  catch(error){await finishActivity(session,activityId,true,tabId);throw error;}
 }
 private async performRead(workspaceId:string,input:Omit<BrowserReadInput,'workspaceId'>):Promise<BrowserReading>{
  const session=this.session(workspaceId);if(session.status!=='running')throw new Error(t('serverError.startFirst'));await this.pages.syncPages(session);const parsed=readPageInputSchema.parse({...input,workspaceId});const page=parsed.tabId?requirePage(session,parsed.tabId):activePage(session);if(!page)throw new Error(t('serverError.noReadableTab'));const id=pageId(session,page)!;return readPageContent(page,id,parsed,this.runtimeRoot,this.budgets.pageReadMs);
 }
 async diagnostics(workspaceId:string,source:BrowserActivity['source']='manual'):Promise<BrowserDiagnostics>{
  const session=this.session(workspaceId),tabId=session.activeId,activityId=session.activity.start(source,'browser_diagnostics',activityPage(session,tabId));touch(session,this.now());
  try{const result=await this.diagnosis.performDiagnostics(workspaceId);await finishActivity(session,activityId,false,tabId);result.session.activity=session.activity.snapshot();return result;}
  catch(error){await finishActivity(session,activityId,true,tabId);throw error;}
 }
 async setAgentId(workspaceId:string,agentId:string|null):Promise<void>{const session=this.session(workspaceId);session.agentId=agentId;await this.store.atomicPrivate(path.join(path.dirname(this.store.metadataPath(workspaceId)),'agent.json'),JSON.stringify({agentId})+'\n');}
 async getAgentId(workspaceId:string):Promise<string|null>{const session=this.session(workspaceId);await this.store.load(session);return session.agentId;}
 async close():Promise<void>{this.disposed=true;this.screencast.close();this.stopText();if(this.maintenanceTimer)clearInterval(this.maintenanceTimer);
  await this.tasks.close();
  this.runtimes.clearHolds();
  // A session that never ran in this process has nothing to stop: writing its state would recreate a removed directory.
  await Promise.allSettled([...this.sessions.values()].filter(session=>session.child||session.starting||session.recoveryTimer||session.status!=='idle').map(async session=>{if(session.recoveryTimer)clearTimeout(session.recoveryTimer);session.stopping=true;await session.starting?.catch(()=>{});await this.lifecycle.stopSession(session,true);}));
  await Promise.allSettled([...this.runtimes.values()].map(runtime=>this.runtimes.releaseIfUnused(runtime)));
  await this.gate?.close();this.gate=undefined;}
}
