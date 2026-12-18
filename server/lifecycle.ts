import { t } from '../shared/text';
import { randomBytes } from 'node:crypto';
import { access, lstat, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserSession } from '../shared/browser';
import type { BrowserContext, BrowserPage as Page } from './browser-types';
import type { BrowserTasks } from './browser-task';
import { bridgeMessages } from './bridge-source';
import { withTimeout } from './budgets';
import type { ControlGate } from './gate';
import { createWorkspaceScopedContext } from './inprocess-mcp';
import { restorableUrl } from './navigation';
import { ensurePrivateDirectory } from './private-files';
import { DEFAULT_PROFILE_NAME, ISOLATED_PROFILE_NAME, agentBusy, safeFailure, safeId, touch, viewerCount, type LiveSession, type ProfileRuntime } from './live-session';
import type { SessionStore } from './session-store';
import type { ProfileStorage } from './profile-storage';
import type { ProfileRuntimes } from './profile-runtimes';
import type { Pages } from './pages';
import type { Profiles } from './profiles';
import type { Orphans } from './orphans';
import type { ControlMode } from './control-mode';

export type SessionLifecycleHost={
 readonly runtimeRoot:string;readonly disposed:boolean;readonly gate:ControlGate|undefined;readonly idleTimeoutMs:number;readonly maxConcurrentBrowsers:number;
 now():number;sessions:Map<string,LiveSession>;retired:Set<string>;workspaceDirectories:Map<string,string>;tasks:Pick<BrowserTasks,'busy'|'cancel'>;
 session(workspaceId:string,allowRetired?:boolean):LiveSession;state(workspaceId:string):Promise<BrowserSession>;
 ensureGate():Promise<void>;endInputStream(session:LiveSession):void;notifyAgentActivity(session:LiveSession):void;
 store:SessionStore;storage:Pick<ProfileStorage,'profileDataDir'>;runtimes:Pick<ProfileRuntimes,'getOrStart'|'releaseIfUnused'|'hasHold'>;
 pages:Pick<Pages,'createOwnedPage'|'trackPage'|'loadNewTabPage'|'isHomeUrl'>;profiles:Pick<Profiles,'effectiveProfileName'|'applyPendingStorageStateIfAny'>;
 orphans:Pick<Orphans,'ownedProcessId'|'stopOwnedProcess'>;controlMode:Pick<ControlMode,'finishHandoff'>;
};
/**
 * Starting and stopping each workspace's browser: boot into its Profile's Chromium, stop (closing only its own tabs),
 * recover after a crash, restore after a reload, hibernate idle browsers and retire archived workspaces.
 */
export class SessionLifecycle{
 private retiring=new Map<string,Promise<void>>();private restoring?:Promise<void>;private sweepTask?:Promise<{hibernated:number;evicted:number}>;
 constructor(private readonly host:SessionLifecycleHost){}
 /** session.json: everything the Agent bridge needs, with a token that only works for this workspace's browser. */
 async writeMetadata(session:LiveSession):Promise<void>{
  if(!session.cdpEndpoint||!this.host.gate||!session.token)return;
  const profileDir=session.runtime?.profileDir??this.host.storage.profileDataDir(this.host.profiles.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.host.profiles.effectiveProfileName(session));
  const inprocessAvailable=await access(path.join(this.host.runtimeRoot,'node_modules/@playwright/mcp/index.js')).then(()=>true,()=>false);
  await this.host.store.atomicPrivate(this.host.store.metadataPath(session.workspaceId),JSON.stringify({version:2,...(inprocessAvailable?{mcpMode:'inprocess'}:{}),text:bridgeMessages(),workspaceId:session.workspaceId,token:session.token.toString('hex'),cdpEndpoint:session.cdpEndpoint,profileDir,mcpCli:path.join(this.host.runtimeRoot,'node_modules/@playwright/mcp/cli.js'),artifactDir:this.host.store.artifactDir(session.workspaceId),workspaceDirectory:this.host.workspaceDirectories.get(session.workspaceId)??null,browserPid:session.child?.pid,epoch:session.epoch})+'\n');
 }
 async boot(session:LiveSession,recovery=false):Promise<void>{
  await this.host.ensureGate();if(this.host.disposed||this.host.retired.has(session.workspaceId)||!session.desiredRunning)return;session.status=recovery?'recovering':'starting';session.error=null;session.stopping=false;session.health=null;session.generation++;const generation=session.generation;
  const stopped=()=>this.host.disposed||this.host.retired.has(session.workspaceId)||generation!==session.generation||session.stopping||!session.desiredRunning;
  const directory=path.dirname(this.host.store.metadataPath(session.workspaceId));
  await ensurePrivateDirectory(this.host.runtimeRoot,t('runtime.runtimeDirectory'));await ensurePrivateDirectory(directory,t('runtime.workspaceDirectory'));await ensurePrivateDirectory(this.host.store.artifactDir(session.workspaceId),t('runtime.artifactDirectory'));await ensurePrivateDirectory(this.host.store.downloadsDir(session.workspaceId),t('runtime.artifactDirectory'));
  if(stopped())return;
  const hadSavedTabs=session.savedTabs.length>0;
  const savedTabs=hadSavedTabs?session.savedTabs.slice(0,session.settings.maxTabs):[{url:'about:blank',demo:true,pinned:false,active:true}];
  const effectiveProfile=this.host.profiles.effectiveProfileName(session);
  // Explicit "isolated" profile (or fork) uses an ephemeral incognito context inside the shared Chrome;
  // host-level profileMode="isolated" (no explicit session.profileName) gives each workspace its own persistent profile dir.
  const useIncognito=session.profileName===ISOLATED_PROFILE_NAME;
  const useWorkspacePersistent=!useIncognito&&effectiveProfile===ISOLATED_PROFILE_NAME;
  const hostProfile=useIncognito?DEFAULT_PROFILE_NAME:useWorkspacePersistent?`ws:${session.workspaceId}`:effectiveProfile;
  const customProfileDir=useWorkspacePersistent?path.join(directory,'profile'):undefined;
  let runtime:ProfileRuntime|undefined;
  let isolatedContext:BrowserContext|undefined;
  try{
   const abortLaunch=()=>stopped()&&!this.host.runtimes.hasHold(hostProfile)&&![...this.host.sessions.values()].some(other=>other.workspaceId!==session.workspaceId&&!this.host.retired.has(other.workspaceId)&&other.desiredRunning&&!other.stopping);
   runtime=await this.host.runtimes.getOrStart(hostProfile,customProfileDir,abortLaunch);
   if(stopped()){await this.host.runtimes.releaseIfUnused(runtime);return;}
   runtime.workspaces.add(session.workspaceId);
   let context:BrowserContext;
   if(useIncognito){
    if(typeof runtime.browser.newContext!=='function')throw new Error(t('runtime.persistentSessionMissing'));
    isolatedContext=await runtime.browser.newContext();
    isolatedContext.setDefaultTimeout(15000);isolatedContext.setDefaultNavigationTimeout(30000);
    isolatedContext.on('dialog',()=>{});
    isolatedContext.on('page',page=>{if(generation===session.generation&&!session.stopping)void this.host.pages.trackPage(session,page).catch(()=>{});});
    context=isolatedContext;
    if(session.pendingForkCookies?.length&&typeof context.addCookies==='function'){
     await context.addCookies(session.pendingForkCookies).catch(()=>{});
     session.pendingForkCookies=undefined;
    }
   }else{
    context=runtime.context;
   }
   session.runtime=runtime;session.isolatedContext=isolatedContext;session.browser=runtime.browser;session.context=context;session.child=runtime.child;session.cdpEndpoint=runtime.cdpEndpoint;session.browserVersion=runtime.browserVersion;session.sandbox=runtime.sandbox;
   session.scopedContext=createWorkspaceScopedContext(context,()=>[...session.pages.values()],session.pageEmitter,()=>this.host.pages.createOwnedPage(session));
   await this.host.profiles.applyPendingStorageStateIfAny(session.workspaceId,context).catch(()=>{});
   if(stopped()){await this.stopSession(session,false);return;}
   let activeId:string|null=null;
   for(let index=0;index<savedTabs.length;index++){
    if(stopped())return;
    const saved=savedTabs[index];
    let page:Page;
    if(index===0&&!isolatedContext&&!runtime.claimedInitialPage&&runtime.context.pages().length>0){
     runtime.claimedInitialPage=true;
     page=runtime.context.pages()[0];
     runtime.pageOwners.set(page,session.workspaceId);
    }else{
     page=await this.host.pages.createOwnedPage(session);
    }
    const id=await this.host.pages.trackPage(session,page);const state=session.pageState.get(id)!;state.pinned=saved.pinned;
    if(!hadSavedTabs||saved.demo){await this.host.pages.loadNewTabPage(session,page,id);}
    else{const url=restorableUrl(saved.url);if(url){try{await page.goto(url,{waitUntil:'domcontentloaded',timeout:20000});}catch(error){state.requestFailure=safeFailure(error);state.url=url;session.lastFailure=state.requestFailure;}}}
    if(saved.active)activeId=id;
   }
   if(stopped())return;
   if(activeId)session.activeId=activeId;session.status='running';session.uptimeStart=Date.now();touch(session,this.host.now());session.epoch++;
   if(recovery){session.recoveryCount++;session.lastRecoveredAt=Date.now();}
   // A fresh control token for every start: the previous one stops working with the previous browser.
   session.token=randomBytes(32);
   await this.writeMetadata(session);
   if(stopped()){if(this.host.retired.has(session.workspaceId))await unlink(this.host.store.metadataPath(session.workspaceId)).catch(()=>{});return;}
   await this.host.store.persist(session);if(stopped())return;await this.host.store.cleanArtifacts(session);
  }catch(error){
   if(isolatedContext)await isolatedContext.close?.().catch(()=>{});
   if(runtime){
    runtime.workspaces.delete(session.workspaceId);
    await this.host.runtimes.releaseIfUnused(runtime).catch(()=>{});
   }
   if(this.host.disposed||generation!==session.generation||!session.desiredRunning)return;
   session.lastFailure=safeFailure(error);session.error=session.lastFailure;session.status='error';session.stopping=true;throw error;
  }
 }
 scheduleRecovery(session:LiveSession):void{
  if(this.host.disposed||!session.desiredRunning||!session.settings.autoRecover||session.recoveryTimer||session.starting)return;
  session.recoveryAttempts=session.recoveryAttempts.filter(time=>Date.now()-time<300_000);
  if(session.recoveryAttempts.length>=3){session.status='error';session.error=t('runtime.recoveryLimit');void this.host.store.persist(session).catch(()=>{});return;}
  const delay=[1000,3000,8000][session.recoveryAttempts.length];session.recoveryAttempts.push(Date.now());session.status='recovering';void this.host.store.persist(session).catch(()=>{});
  session.recoveryTimer=setTimeout(()=>{session.recoveryTimer=undefined;if(this.host.disposed||!session.desiredRunning||!session.settings.autoRecover)return;session.starting=(async()=>{try{await this.stopSession(session,true);await this.boot(session,true);}catch(error){session.status='error';session.error=safeFailure(error);}})();void session.starting.finally(()=>{session.starting=undefined;if(session.status!=='running')this.scheduleRecovery(session);}).catch(()=>{});},delay);session.recoveryTimer.unref?.();
 }
 async restore(validWorkspaceIds:string[]):Promise<void>{
  if(this.host.disposed)return;if(this.restoring)return this.restoring;const allowed=new Set(validWorkspaceIds.filter(id=>/^[A-Za-z0-9_-]{1,120}$/.test(id)));
  this.restoring=(async()=>{let entries;try{entries=await readdir(this.host.store.dataRoot,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
   await this.host.store.removeFreshFolders(entries.filter(entry=>entry.isDirectory()&&!entry.isSymbolicLink()).map(entry=>entry.name));
   for(const entry of entries){if(this.host.disposed)break;if(!entry.isDirectory()||entry.isSymbolicLink()||!allowed.has(entry.name)||this.host.retired.has(entry.name))continue;const session=this.host.session(entry.name);await this.host.store.load(session);
    // A session.json left by a crash, a kill or a reboot names ports anyone may hold now: it goes before an Agent bridge can
    // use it. Kept only while its recorded Chromium still runs (a killed plugin's orphan, stopped by archiving or orphan cleanup).
    const idle=()=>!session.child&&!session.starting&&!session.recoveryTimer&&session.status!=='running';
    if(idle()&&!await this.host.orphans.ownedProcessId(entry.name)&&idle())await unlink(this.host.store.metadataPath(entry.name)).catch(()=>{});
    if(!session.desiredRunning||session.status==='running'||session.starting||session.recoveryTimer)continue;
    // A browser left on nothing but the homepage has nothing to bring back: it starts again when someone uses it.
    const homeOnly=!session.savedTabs.length||session.savedTabs.every(tab=>tab.demo||!tab.url||tab.url==='about:blank'||this.host.pages.isHomeUrl(tab.url));
    if(homeOnly){session.desiredRunning=false;await this.host.store.persist(session).catch(()=>{});continue;}
    // Lazy restore: keep savedTabs and desiredRunning in memory as hibernated until a viewer opens the panel or an Agent calls live_browser.
    session.recoveryAttempts=session.recoveryAttempts.filter(time=>Date.now()-time<300_000);
   }
  })();try{await this.restoring;}finally{this.restoring=undefined;}
 }
 async start(workspaceId:string):Promise<BrowserSession>{
  const requireActive=()=>{if(this.host.disposed)throw new Error(t('serverError.pluginClosing'));if(this.host.retired.has(workspaceId))throw new Error(t('serverError.workspaceArchived'));};
  requireActive();const session=this.host.session(workspaceId);await this.host.store.load(session);requireActive();session.desiredRunning=true;touch(session,this.host.now());
  if(session.recoveryTimer){clearTimeout(session.recoveryTimer);session.recoveryTimer=undefined;}
  if(session.starting)await session.starting;
  else if(session.status!=='running'){
   await this.enforceConcurrencyCap(workspaceId);
   requireActive();
   session.recoveryAttempts=[];
   session.starting=(async()=>{if(session.child)await this.stopSession(session,true);try{await this.boot(session);}catch(error){session.status='error';session.error=safeFailure(error);await this.host.store.persist(session);throw error;}})();
   try{await session.starting;}finally{session.starting=undefined;}
  }
  requireActive();touch(session,this.host.now());await this.host.store.persist(session);return this.host.state(workspaceId);
 }
 /** Lazy-starts a workspace browser on demand from an attached main Agent without overriding an already-running manual session. */
 async ensureStartedForAgent(workspaceId:string):Promise<{ok:true;workspaceId:string;mode:BrowserSession['mode'];metadataPath:string}>{
  if(this.host.disposed)throw new Error(t('serverError.pluginClosing'));
  if(this.host.retired.has(workspaceId))throw new Error(t('serverError.workspaceArchived'));
  const session=this.host.session(workspaceId);await this.host.store.load(session);
  const wasIdle=session.status==='idle'&&!session.starting;
  if(session.status!=='running')await this.start(workspaceId);
  touch(session,this.host.now());
  if(wasIdle&&session.status==='running'&&session.mode!=='agent'){session.mode='agent';this.host.endInputStream(session);await this.host.store.persist(session);}
  this.host.notifyAgentActivity(session);
  return {ok:true,workspaceId,mode:session.mode,metadataPath:this.host.store.metadataPath(workspaceId)};
 }
 async stopSession(session:LiveSession,preserveDesired:boolean):Promise<void>{
  this.host.controlMode.finishHandoff(session);session.manualSince=undefined;
  this.host.tasks.cancel(session.workspaceId);
  if(session.recoveryTimer){clearTimeout(session.recoveryTimer);session.recoveryTimer=undefined;}if(session.persistTimer){clearTimeout(session.persistTimer);session.persistTimer=undefined;}
  this.host.store.rememberTabs(session);session.stopping=true;if(!preserveDesired)session.desiredRunning=false;session.activity.failRunning(true);session.leases.clear();let persistenceError:unknown;try{await this.host.store.persist(session);}catch(error){persistenceError=error;}
  const mcpHost=session.mcpHost;session.mcpHost=undefined;
  const runtime=session.runtime,isolatedContext=session.isolatedContext,ownedPages=[...session.pages.entries()];
  session.generation++;this.host.endInputStream(session);session.token=null;session.viewers.clear();session.sandbox=null;
  if(mcpHost)await withTimeout(mcpHost.close().catch(()=>{}),3000,()=>undefined);
  if(isolatedContext){
   await withTimeout(isolatedContext.close?.().catch(()=>{})??Promise.resolve(),3000,()=>undefined);
  }else if(runtime&&!runtime.stopping){
   // Close only this workspace's tabs; leave the shared ProfileRuntime alive for any other active workspaces.
   for(const [id] of ownedPages)runtime.tabOwners.delete(id);
   await withTimeout(Promise.allSettled(ownedPages.map(([,page])=>page.isClosed()?Promise.resolve():page.close().catch(()=>{}))),3000,()=>undefined);
  }
  if(runtime){
   runtime.workspaces.delete(session.workspaceId);
   await this.host.runtimes.releaseIfUnused(runtime).catch(()=>{});
  }
  session.runtime=undefined;session.isolatedContext=undefined;session.scopedContext=undefined;session.browser=undefined;session.context=undefined;session.child=undefined;session.pages.clear();session.pageState.clear();session.pageCdp.clear();session.pendingDialogs.clear();session.dialog=null;session.dialogHandle=undefined;session.dialogWatch?.close();session.dialogWatch=undefined;session.watchedDialogs.clear();session.pendingPages.clear();session.trackTail=Promise.resolve();session.activeId=null;session.lastFrame=undefined;session.status='idle';session.error=null;session.health=null;session.uptimeStart=null;await unlink(this.host.store.metadataPath(session.workspaceId)).catch(()=>{});if(persistenceError)throw persistenceError;
 }
 private isSessionProtected(session:LiveSession):boolean{return this.host.tasks.busy(session.workspaceId)||agentBusy(session,this.host.now())||viewerCount(session,this.host.now())>0||session.manualOps>0||Boolean(session.starting)||session.stopping;}
 private async hibernateSession(session:LiveSession):Promise<boolean>{
  if(this.host.disposed||session.status!=='running'||this.isSessionProtected(session))return false;
  try{await this.stopSession(session,true);return true;}catch{return false;}
 }
 /** Hibernate least-recently-used idle browsers when running count exceeds maxConcurrentBrowsers. */
 async enforceConcurrencyCap(excludeWorkspaceId?:string):Promise<number>{
  if(this.host.disposed||this.host.maxConcurrentBrowsers<=0)return 0;
  const active=[...this.host.sessions.values()].filter(s=>s.workspaceId!==excludeWorkspaceId&&!s.stopping&&(s.status==='running'||Boolean(s.starting)));
  const limit=excludeWorkspaceId?this.host.maxConcurrentBrowsers-1:this.host.maxConcurrentBrowsers;
  const excess=active.length-limit;
  if(excess<=0)return 0;
  const victims=active.filter(s=>s.status==='running'&&!this.isSessionProtected(s)).sort((a,b)=>a.lastActiveAt-b.lastActiveAt);
  let evicted=0;
  for(const victim of victims){
   if(evicted>=excess||this.host.disposed)break;
   if(await this.hibernateSession(victim))evicted++;
  }
  return evicted;
 }
 /** Hibernate idle running browsers past idleTimeoutMs, then enforce the LRU concurrency cap. */
 async sweepIdleSessions():Promise<{hibernated:number;evicted:number}>{
  if(this.host.disposed)return {hibernated:0,evicted:0};
  if(this.sweepTask)return this.sweepTask;
  this.sweepTask=(async()=>{
   let hibernated=0;
   if(this.host.idleTimeoutMs>0){
    const now=this.host.now();
    for(const session of [...this.host.sessions.values()]){
     if(this.host.disposed)break;
     if(session.status!=='running'||this.isSessionProtected(session))continue;
     if(session.lastActiveAt>0&&now-session.lastActiveAt>=this.host.idleTimeoutMs){
      if(await this.hibernateSession(session))hibernated++;
     }
    }
   }
   const evicted=await this.enforceConcurrencyCap();
   return {hibernated,evicted};
  })();
  try{return await this.sweepTask;}finally{this.sweepTask=undefined;}
 }
 /** Retire independently of manual/Agent mode: an archived workspace can no longer own a running browser. */
 async retireWorkspace(workspaceId:string):Promise<void>{
  safeId(workspaceId);const pending=this.retiring.get(workspaceId);if(pending)return pending;
  const session=this.host.session(workspaceId,true);this.host.retired.add(workspaceId);
  const operation=(async()=>{
   await this.host.store.load(session);const orphanPid=session.child?null:await this.host.orphans.ownedProcessId(workspaceId);
   // A workspace that never had a browser leaves nothing behind: stopping would write a state file for it.
   const untouched=!orphanPid&&!session.child&&!session.starting&&!session.recoveryTimer&&session.status==='idle'&&!await lstat(this.host.store.statePath(workspaceId)).then(()=>true,()=>false);
   session.desiredRunning=false;session.stopping=true;session.token=null;session.leases.clear();
   if(orphanPid)await this.host.orphans.stopOwnedProcess(workspaceId,orphanPid);
   if(!untouched)await this.stopSession(session,false);
   await withTimeout(session.starting?.catch(()=>{})??Promise.resolve(),5000,()=>undefined);
   await session.artifactTask?.catch(()=>{});await session.persistTail;
   this.host.sessions.delete(workspaceId);this.host.workspaceDirectories.delete(workspaceId);
  })();this.retiring.set(workspaceId,operation);
  try{await operation;}finally{this.retiring.delete(workspaceId);}
 }
 /** A restored workspace keeps its id (the daemon unarchives the same record), so its browser may start again with its saved state and Profile. */
 async unretire(workspaceId:string):Promise<void>{safeId(workspaceId);await this.retiring.get(workspaceId)?.catch(()=>{});this.host.retired.delete(workspaceId);}
 /** Its Profile's Chromium exited: the session lets go of everything it had there, and recovers if that was not asked for. */
 runtimeExited(s:LiveSession,failure:string|null):void{
  const mcpHost=s.mcpHost;s.mcpHost=undefined;void mcpHost?.close().catch(()=>{});
  s.activity.failRunning();s.runtime=undefined;s.isolatedContext=undefined;s.scopedContext=undefined;s.child=undefined;s.browser=undefined;s.context=undefined;s.pages.clear();s.pageState.clear();s.pageCdp.clear();s.pendingDialogs.clear();s.dialog=null;s.dialogHandle=undefined;s.dialogWatch=undefined;s.watchedDialogs.clear();s.pendingPages.clear();s.trackTail=Promise.resolve();s.activeId=null;s.lastFrame=undefined;s.leases.clear();s.health=null;s.uptimeStart=null;
  if(failure&&!s.stopping){
   s.status='error';s.lastFailure=failure;s.error=s.lastFailure;
   void this.host.store.persist(s).catch(()=>{});
   if(!s.starting)this.scheduleRecovery(s);
  }
 }
}
