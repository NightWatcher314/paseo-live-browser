import { t } from '../shared/text';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, readFile, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { BrowserConnection as Browser, BrowserContext, BrowserPage as Page, BrowserStorageState } from './browser-types';
import { withTimeout } from './budgets';
import { watchDialogs } from './dialog-watch';
import { ensurePrivateDirectory } from './private-files';
import { browserProxy, browserSandboxMode, chromiumArguments, chromiumEnvironment, isHeadlessShellPath, missingRuntime } from './runtime';
import { DEFAULT_PROFILE_NAME, agentBusy, normalizeProfileName, safeFailure, sleep, type LiveSession, type ProfileRuntime, type SandboxState } from './live-session';
import type { ProfileStorage } from './profile-storage';
import type { SessionStore } from './session-store';
import type { Pages } from './pages';
import type { Dialogs } from './dialogs';
import type { SessionLifecycle } from './lifecycle';

type PlaywrightRuntime={chromium:{connectOverCDP(endpoint:string,options?:{timeout?:number}):Promise<Browser>;executablePath():string}};
const sandboxFailure=(log:string)=>/No usable sandbox/i.test(log)?t('runtime.sandboxUnavailable'):/Running as root/i.test(log)?t('runtime.sandboxRoot'):t('runtime.sandboxStartFailed');
export type ProfileRuntimesHost={
 readonly runtimeRoot:string;readonly disposed:boolean;sessions:ReadonlyMap<string,LiveSession>;now():number;executable():Promise<string>;
 storage:ProfileStorage;store:Pick<SessionStore,'atomicPrivate'>;pages:Pick<Pages,'trackPage'>;
 dialogs:Pick<Dialogs,'watchedDialogOpened'|'watchedDialogClosed'>;lifecycle:Pick<SessionLifecycle,'runtimeExited'>;
};
/**
 * The running Chromium of each Profile, shared by every workspace that uses it, each in its own tabs. Started on first use,
 * stopped when its last workspace and SSO hold let go of it; its popups and dialogs are given to the workspace they belong to.
 */
export class ProfileRuntimes{
 /** In automatic mode, set once Chromium failed to start with its sandbox and started without it on this host. */
 sandboxUnavailable:string|null=null;
 private running=new Map<string,ProfileRuntime>();private runtimeStarts=new Map<string,Promise<ProfileRuntime>>();private runtimeGeneration=0;
 private ssoHolds=new Map<string,{profileName:string;timer:ReturnType<typeof setTimeout>}>();private runtime?:PlaywrightRuntime;
 constructor(private readonly host:ProfileRuntimesHost){}
 get(profileName:string):ProfileRuntime|undefined{return this.running.get(profileName);}
 has(profileName:string):boolean{return this.running.has(profileName);}
 values():IterableIterator<ProfileRuntime>{return this.running.values();}
 playwright():PlaywrightRuntime{
  if(!this.runtime){
   const load=createRequire(path.join(this.host.runtimeRoot,'package.json'));
   try{this.runtime=load('playwright') as PlaywrightRuntime;}catch(error){if((error as NodeJS.ErrnoException).code==='MODULE_NOT_FOUND')throw new Error(missingRuntime(this.host.runtimeRoot));throw error;}
  }
  return this.runtime;
 }
 private async launchChromium(launch:{executable:string;args:string[];environment:NodeJS.ProcessEnv;activePortFile:string},spawned:ChildProcess[]):Promise<{child:ChildProcess;port:number;browserPath:string;getLaunchError:()=>string|null}>{
  if(this.host.disposed)throw new Error(t('runtime.startStopped'));
  await unlink(launch.activePortFile).catch(()=>{});
  if(this.host.disposed)throw new Error(t('runtime.startStopped'));
  const child=spawn(launch.executable,launch.args,{stdio:['ignore','ignore','pipe'],env:launch.environment});spawned.push(child);
  let launchError:string|null=null,startupLog='',listening=false;
  child.stderr?.on('data',chunk=>{if(!listening)startupLog=(startupLog+chunk.toString()).slice(-3000);});
  child.on('error',error=>{launchError=safeFailure(error);});
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){
   if(launchError)throw new Error(launchError);if(this.host.disposed)throw new Error(t('runtime.startStopped'));
   if(child.exitCode!==null||child.signalCode!==null)throw Object.assign(new Error(startupLog.includes('error while loading shared libraries')?t('runtime.librariesMissing'):t('runtime.startFailed')),{exitedEarly:true,startupLog});
   try{const [line,browserPath='']=(await readFile(launch.activePortFile,'utf8')).split('\n'),candidate=Number(line);if(Number.isInteger(candidate)&&candidate>0&&candidate<65536&&/^\/devtools\/browser\/[\w-]+$/.test(browserPath)){listening=true;return {child,port:candidate,browserPath,getLaunchError:()=>launchError};}}catch{}
   await sleep(100);
  }
  throw new Error(t('runtime.startTimeout'));
 }
 private async migrateLegacyProfileIfNeeded(profileName:string,context:BrowserContext):Promise<void>{
  const marker=path.join(this.host.storage.profilesDir,profileName,'.migrated-v2');
  if(await access(marker).then(()=>true,()=>false))return;
  let legacy:BrowserStorageState|null=null;
  const legacyFile=this.host.storage.profileStatePath(profileName);
  if(await access(legacyFile).then(()=>true,()=>false)){
   legacy=await this.host.storage.readStorageStateFile(legacyFile).catch(()=>null);
  }else if(profileName===DEFAULT_PROFILE_NAME&&await access(this.host.storage.sharedStatePath).then(()=>true,()=>false)){
   legacy=await this.host.storage.readStorageStateFile(this.host.storage.sharedStatePath).catch(()=>null);
  }
  if(legacy?.cookies?.length&&typeof context.addCookies==='function'){
   await context.addCookies(legacy.cookies).catch(()=>{});
  }
  await this.host.store.atomicPrivate(marker,JSON.stringify({migratedAt:Date.now(),cookies:legacy?.cookies?.length??0})+'\n').catch(()=>{});
 }
 private findPopupOwnerWorkspace(runtime:ProfileRuntime,page:Page):Promise<string|null>{
  const existing=runtime.pageOwners.get(page);
  if(existing)return Promise.resolve(existing);
  if(runtime.pendingOwner)return Promise.resolve(runtime.pendingOwner);
  return (async()=>{
   try{
    const opener=await page.opener?.();
    if(opener){
     const owner=runtime.pageOwners.get(opener);
     if(owner&&runtime.workspaces.has(owner))return owner;
    }
   }catch{}
   const busy=[...runtime.workspaces].filter(wsId=>{
    const s=this.host.sessions.get(wsId);
    return s&&s.status==='running'&&!s.isolatedContext&&(agentBusy(s,this.host.now())||s.manualOps>0);
   });
   if(busy.length===1)return busy[0];
   return null;
  })();
 }
 private findDialogOwnerSession(runtime:ProfileRuntime,targetId:string):LiveSession|undefined{
  const byTab=runtime.tabOwners.get(targetId);
  if(byTab){const s=this.host.sessions.get(byTab);if(s&&s.status==='running')return s;}
  const busy=[...runtime.workspaces].map(id=>this.host.sessions.get(id)).filter((s):s is LiveSession=>Boolean(s&&s.status==='running'&&(agentBusy(s,this.host.now())||s.manualOps>0)));
  if(busy.length===1)return busy[0];
  if(runtime.workspaces.size===1){const only=runtime.workspaces.values().next().value;return only?this.host.sessions.get(only):undefined;}
  return undefined;
 }
 async getOrStart(profileName:string,customProfileDir?:string,shouldAbort?:()=>boolean):Promise<ProfileRuntime>{
  const safe=customProfileDir?profileName:normalizeProfileName(profileName);
  const existing=this.running.get(safe);
  if(existing&&!existing.stopping&&existing.child.exitCode===null&&existing.child.signalCode===null)return existing;
  const starting=this.runtimeStarts.get(safe);
  if(starting)return starting;
  const task=(async()=>{
   const profileDir=customProfileDir??this.host.storage.profileDataDir(safe);
   await ensurePrivateDirectory(this.host.runtimeRoot,t('runtime.runtimeDirectory'));
   if(!customProfileDir){
    await ensurePrivateDirectory(this.host.storage.profilesDir,t('runtime.profileDirectory'));
    await ensurePrivateDirectory(path.dirname(profileDir),t('runtime.profileDirectory'));
   }
   await ensurePrivateDirectory(profileDir,t('runtime.profileDirectory'));
   const exists=(file:string)=>access(file).then(()=>true,()=>false),libDirectory=path.join(this.host.runtimeRoot,'lib'),fontsConf=path.join(this.host.runtimeRoot,'fonts.conf');
   const environment=chromiumEnvironment(process.env,{libDirectory:await exists(libDirectory)?libDirectory:undefined,fontsConf:await exists(fontsConf)?fontsConf:undefined});
   const proxy=browserProxy(),mode=browserSandboxMode(),executable=await this.host.executable(),headlessNew=!isHeadlessShellPath(executable),activePortFile=path.join(profileDir,'DevToolsActivePort');
   if(this.host.disposed||shouldAbort?.())throw new Error(t('runtime.startStopped'));
   const attempts=mode==='on'?[true]:mode==='off'||this.sandboxUnavailable?[false]:[true,false];
   const spawned:ChildProcess[]=[];
   try{
    let launched:{child:ChildProcess;port:number;browserPath:string;getLaunchError:()=>string|null}|undefined,sandboxed=false,fallbackReason:string|undefined;
    for(const [index,sandbox] of attempts.entries()){
     if(this.host.disposed||shouldAbort?.())throw new Error(t('runtime.startStopped'));
     try{launched=await this.launchChromium({executable,args:chromiumArguments({profileDir,width:1120,height:720,proxy,sandbox,headlessNew}),environment,activePortFile},spawned);sandboxed=sandbox;break;}
     catch(error){
      const failure=error as Error&{exitedEarly?:boolean;startupLog?:string};
      if(!(sandbox&&mode==='auto'&&failure.exitedEarly&&index<attempts.length-1))throw error;
      fallbackReason=sandboxFailure(failure.startupLog??'');
     }
    }
    if(!launched)throw new Error(t('runtime.startFailed'));
    if(fallbackReason)this.sandboxUnavailable=fallbackReason;
    const sandboxState:SandboxState={enabled:sandboxed,mode,...(!sandboxed&&mode==='auto'&&this.sandboxUnavailable?{fallbackReason:this.sandboxUnavailable}:{})};
    const cdpEndpoint=`http://127.0.0.1:${launched.port}`;
    const wsEndpoint=`ws://127.0.0.1:${launched.port}${launched.browserPath}`;
    const browser=await this.playwright().chromium.connectOverCDP(wsEndpoint,{timeout:15000});
    if(this.host.disposed){await withTimeout(browser.close().catch(()=>{}),3000,()=>undefined);launched.child.kill('SIGTERM');throw new Error(t('runtime.startStopped'));}
    const context=browser.contexts()[0];
    if(!context)throw new Error(t('runtime.persistentSessionMissing'));
    context.setDefaultTimeout(15000);context.setDefaultNavigationTimeout(30000);
    if(!customProfileDir)await this.migrateLegacyProfileIfNeeded(safe,context);
    context.on('dialog',()=>{});
    const generation=++this.runtimeGeneration;
    const runtime:ProfileRuntime={
     profileName:safe,profileDir,child:launched.child,browser,context,cdpEndpoint,wsEndpoint,
     browserVersion:typeof browser.version==='function'?browser.version():'',sandbox:sandboxState,
     generation,stopping:false,workspaces:new Set(),tabOwners:new Map(),pageOwners:new WeakMap(),
     pendingOwner:null,newPageTail:Promise.resolve(),claimedInitialPage:false,
    };
    const watch=await watchDialogs(wsEndpoint,{
     opened:dialog=>{
      if(runtime.stopping||this.host.disposed)return;
      const owner=this.findDialogOwnerSession(runtime,dialog.targetId);
      if(owner)this.host.dialogs.watchedDialogOpened(owner,owner.generation,dialog);
     },
     closed:targetId=>{
      for(const wsId of runtime.workspaces){
       const s=this.host.sessions.get(wsId);
       if(s)this.host.dialogs.watchedDialogClosed(s,targetId);
      }
     },
    });
    runtime.dialogWatch=watch??undefined;
    context.on('page',page=>{
     if(runtime.stopping||this.host.disposed)return;
     void this.findPopupOwnerWorkspace(runtime,page).then(ownerId=>{
      if(!ownerId||runtime.stopping||this.host.disposed)return;
      const owner=this.host.sessions.get(ownerId);
      if(!owner||owner.runtime!==runtime||owner.isolatedContext||owner.stopping)return;
      runtime.pageOwners.set(page,ownerId);
      void this.host.pages.trackPage(owner,page).catch(()=>{});
     }).catch(()=>{});
    });
    launched.child.on('exit',()=>{
     if(this.running.get(safe)===runtime)this.running.delete(safe);
     runtime.dialogWatch?.close();runtime.dialogWatch=undefined;
     const unexpectedly=!runtime.stopping&&!this.host.disposed;
     const attached=[...runtime.workspaces];
     runtime.workspaces.clear();
     for(const wsId of attached){
      const s=this.host.sessions.get(wsId);
      if(!s||s.runtime!==runtime)continue;
      this.host.lifecycle.runtimeExited(s,unexpectedly?launched!.getLaunchError()??t('runtime.processExited'):null);
     }
    });
    this.running.set(safe,runtime);
    return runtime;
   }catch(error){
    for(const child of spawned)child.kill('SIGTERM');
    throw error;
   }
  })();
  this.runtimeStarts.set(safe,task);
  try{return await task;}finally{if(this.runtimeStarts.get(safe)===task)this.runtimeStarts.delete(safe);}
 }
 hasHold(profileName:string):boolean{
  for(const hold of this.ssoHolds.values())if(hold.profileName===profileName)return true;
  return false;
 }
 async releaseIfUnused(runtime:ProfileRuntime):Promise<void>{
  if(runtime.stopping||runtime.workspaces.size>0||this.hasHold(runtime.profileName))return;
  runtime.stopping=true;
  if(this.running.get(runtime.profileName)===runtime)this.running.delete(runtime.profileName);
  runtime.dialogWatch?.close();runtime.dialogWatch=undefined;
  const exited=runtime.child.exitCode===null&&runtime.child.signalCode===null
   ?new Promise<void>(resolve=>runtime.child.once('exit',()=>resolve()))
   :Promise.resolve();
  // Ask Chromium to flush SQLite Cookies/Storage and shut down cleanly via CDP Browser.close before falling back to SIGTERM.
  if(runtime.child.exitCode===null&&runtime.child.signalCode===null&&typeof runtime.browser.newBrowserCDPSession==='function'){
   try{
    const cdp=await withTimeout(runtime.browser.newBrowserCDPSession().catch(()=>null),1500,()=>null);
    if(cdp)await withTimeout(cdp.send('Browser.close').catch(()=>{}),2000,()=>undefined);
   }catch{}
   await Promise.race([exited,sleep(2500)]);
  }
  await withTimeout(runtime.browser.close().catch(()=>{}),3000,()=>undefined);
  if(runtime.child.exitCode===null&&runtime.child.signalCode===null){
   runtime.child.kill('SIGTERM');
   await Promise.race([exited,sleep(3000)]);
   if(runtime.child.exitCode===null&&runtime.child.signalCode===null)runtime.child.kill('SIGKILL');
  }
 }

 /** Keeps a Profile's Chromium running for an outside CDP client (an SSO login) until released, at most two minutes. */
 async hold(profileName:string):Promise<{runtime:ProfileRuntime;holdId:string}>{
  const runtime=await this.getOrStart(profileName);
  const holdId=randomUUID();
  const timer=setTimeout(()=>{
   const h=this.ssoHolds.get(holdId);
   if(h){this.ssoHolds.delete(holdId);const rt=this.running.get(h.profileName);if(rt)void this.releaseIfUnused(rt).catch(()=>{});}
  },120_000);
  timer.unref?.();
  this.ssoHolds.set(holdId,{profileName,timer});
  return {runtime,holdId};
 }
 async release(holdId:string|undefined):Promise<void>{
  const hold=holdId?this.ssoHolds.get(holdId):undefined;
  if(hold){
   clearTimeout(hold.timer);this.ssoHolds.delete(holdId!);
   const rt=this.running.get(hold.profileName);
   if(rt)await this.releaseIfUnused(rt).catch(()=>{});
  }
 }
 clearHolds():void{for(const hold of this.ssoHolds.values())clearTimeout(hold.timer);this.ssoHolds.clear();}
}
