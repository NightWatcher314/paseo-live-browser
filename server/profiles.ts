import { t } from '../shared/text';
import { access, readdir, rm, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { BrowserActivity } from '../shared/browser';
import type { BrowserEngine, ProfileMode } from '../shared/fork-settings';
import type { BrowserContext, BrowserCookie, BrowserStorageState } from './browser-types';
import { findSystemChrome } from './chromium-executable';
import { ensurePrivateDirectory } from './private-files';
import { DEFAULT_PROFILE_NAME, ISOLATED_PROFILE_NAME, PROFILE_NAME_RE, activePage, activityPage, finishActivity, invalidateView, normalizeProfileName, safeId, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';
import type { ProfileStorage } from './profile-storage';
import type { ProfileRuntimes } from './profile-runtimes';
import type { SessionLifecycle } from './lifecycle';

export type ProfilesHost={
 readonly runtimeRoot:string;readonly engine:BrowserEngine;readonly profileMode:ProfileMode;
 sessions:ReadonlyMap<string,LiveSession>;workspaceLabels:ReadonlyMap<string,string>;session(workspaceId:string):LiveSession;
 store:Pick<SessionStore,'load'|'persist'|'rememberTabs'|'metadataPath'|'atomicPrivate'>;storage:ProfileStorage;
 runtimes:Pick<ProfileRuntimes,'get'|'has'|'getOrStart'|'releaseIfUnused'>;lifecycle:Pick<SessionLifecycle,'boot'|'stopSession'>;
};
/**
 * Which Profile (logins, cookies, storage) each workspace browses with, and the browser_profile actions: list, switch, fork
 * into a throwaway copy, clear and delete; also the import and export of cookies between Profiles and files.
 */
export class Profiles{
 constructor(private readonly host:ProfilesHost){}
 effectiveProfileName(session:LiveSession):string{
  if(session.profileName&&PROFILE_NAME_RE.test(session.profileName))return session.profileName;
  return this.host.profileMode==='shared'?DEFAULT_PROFILE_NAME:ISOLATED_PROFILE_NAME;
 }
 private async clearSessionStorage(session:LiveSession):Promise<void>{
  if(session.status!=='running'||!session.context)return;
  if(typeof session.context.clearCookies==='function')await session.context.clearCookies();
  for(const page of session.pages.values()){
   if(page.isClosed())continue;
   await page.evaluate('(()=>{try{localStorage.clear();sessionStorage.clear();}catch{}})()').catch(()=>{});
  }
 }
 private async reloadActiveHttpPage(session:LiveSession):Promise<boolean>{
  if(session.status!=='running')return false;
  const page=activePage(session);
  if(!page||page.isClosed())return false;
  const url=page.url();
  if(!url||!/^https?:/i.test(url))return false;
  try{await page.reload({waitUntil:'domcontentloaded'});return true;}catch{return false;}
 }
 async applyPendingStorageStateIfAny(workspaceId:string,context:BrowserContext):Promise<void>{
  if(typeof context.addCookies!=='function')return;
  const pendingFile=path.join(path.dirname(this.host.store.metadataPath(workspaceId)),'pending-storage-state.json');
  if(!await access(pendingFile).then(()=>true,()=>false))return;
  const state=await this.host.storage.readStorageStateFile(pendingFile);
  if(state.cookies.length)await context.addCookies(state.cookies);
  await unlink(pendingFile).catch(()=>{});
 }
 async saveSharedState(workspaceId:string):Promise<{path:string;cookieCount:number;originCount:number}>{
  safeId(workspaceId);
  const session=this.host.session(workspaceId);
  if(session.status!=='running'||!session.context||typeof session.context.storageState!=='function')throw new Error(t('serverError.startFirst'));
  const payload=await this.host.storage.captureStorageState(session.context);
  const targetProfile=this.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.effectiveProfileName(session);
  const savedPath=await this.host.storage.writeProfileState(targetProfile,payload);
  return {path:savedPath,cookieCount:payload.cookies.length,originCount:payload.origins?.length??0};
 }
 async applySharedState(workspaceId:string,sourcePath?:string):Promise<{importedCookies:number;importedOrigins:number}>{
  safeId(workspaceId);
  const session=this.host.session(workspaceId);
  let state:BrowserStorageState|null=null;
  if(sourcePath&&sourcePath.trim()){
   const trimmed=sourcePath.trim();
   const expanded=trimmed.startsWith('~/')?path.join(homedir(),trimmed.slice(2)):trimmed;
   if(!path.isAbsolute(expanded))throw new Error(t('serverError.workspacePathRelative'));
   state=await this.host.storage.readStorageStateFile(path.resolve(expanded));
  }else{
   const targetProfile=this.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.effectiveProfileName(session);
   state=await this.host.storage.readProfileState(targetProfile);
   if(!state)state=await this.host.storage.readStorageStateFile(this.host.storage.sharedStatePath);
  }
  if(session.status==='running'&&session.context&&typeof session.context.addCookies==='function'){
   if(state.cookies.length)await session.context.addCookies(state.cookies);
  }else{
   const pendingFile=path.join(path.dirname(this.host.store.metadataPath(workspaceId)),'pending-storage-state.json');
   await this.host.store.atomicPrivate(pendingFile,JSON.stringify(state)+'\n');
  }
  return {importedCookies:state.cookies.length,importedOrigins:state.origins?.length??0};
 }
 private async readProfileLiveCookies(name:string):Promise<BrowserCookie[]>{
  const safe=normalizeProfileName(name);
  const running=this.host.runtimes.get(safe);
  if(running&&!running.stopping){
   if(typeof running.context.cookies==='function'){
    return this.host.storage.sanitizeCookies(await running.context.cookies().catch(()=>[]));
   }
   const st=await this.host.storage.captureStorageState(running.context).catch(()=>({cookies:[]}));
   return st.cookies;
  }
  const legacy=await this.host.storage.readProfileState(safe).catch(()=>null);
  return legacy?.cookies??[];
 }
 async listProfiles(workspaceId?:string):Promise<{activeProfile:string|null;forkedFrom:string|null;profileMode:ProfileMode;encrypted:boolean;profiles:Array<{name:string;cookieCount:number;originCount:number;updatedAt:number|null;encrypted:boolean;activeInWorkspaces:string[]}>}>{
  const names=new Set<string>([DEFAULT_PROFILE_NAME,ISOLATED_PROFILE_NAME]);
  for(const entry of await readdir(this.host.storage.profilesDir,{withFileTypes:true}).catch(()=>[])){
   if(entry.isDirectory()&&!entry.isSymbolicLink()&&PROFILE_NAME_RE.test(entry.name)){
    names.add(entry.name);
   }else if(entry.isFile()&&entry.name.endsWith('.json')){
    const base=entry.name.slice(0,-5);
    if(PROFILE_NAME_RE.test(base))names.add(base);
   }
  }
  for(const s of this.host.sessions.values())names.add(this.effectiveProfileName(s));
  const encryptionActive=!this.host.storage.profileEncryptionDisabled();
  const profiles:Array<{name:string;cookieCount:number;originCount:number;updatedAt:number|null;encrypted:boolean;activeInWorkspaces:string[]}>=[];
  for(const name of [...names].sort((a,b)=>a===DEFAULT_PROFILE_NAME?-1:b===DEFAULT_PROFILE_NAME?1:a===ISOLATED_PROFILE_NAME?1:b===ISOLATED_PROFILE_NAME?-1:a.localeCompare(b))){
   let cookieCount=0,originCount=0,updatedAt:number|null=null,fileEncrypted=false;
   if(name!==ISOLATED_PROFILE_NAME){
    const running=this.host.runtimes.get(name);
    if(running&&!running.stopping){
     const cookies=await this.readProfileLiveCookies(name);
     cookieCount=cookies.length;
     updatedAt=Date.now();
    }else{
     const dirInfo=await stat(this.host.storage.profileDataDir(name)).catch(()=>null);
     if(dirInfo)updatedAt=Math.round(dirInfo.mtimeMs);
     const legacy=await this.host.storage.readProfileState(name).catch(()=>null);
     if(legacy){
      cookieCount=legacy.cookies.length;originCount=legacy.origins?.length??0;
      if(!updatedAt){
       const info=await stat(this.host.storage.profileStatePath(name)).catch(()=>stat(this.host.storage.sharedStatePath).catch(()=>null));
       if(info)updatedAt=Math.round(info.mtimeMs);
      }
      fileEncrypted=encryptionActive;
     }
    }
   }
   const activeInWorkspaces=[...this.host.sessions.values()].filter(s=>s.status==='running'&&!s.stopping&&this.effectiveProfileName(s)===name).map(s=>s.workspaceId);
   profiles.push({name,cookieCount,originCount,updatedAt,encrypted:fileEncrypted,activeInWorkspaces});
  }
  const activeSession=workspaceId?this.host.session(workspaceId):null;
  const activeProfile=activeSession?this.effectiveProfileName(activeSession):null;
  const forkedFrom=activeSession?activeSession.forkedFrom:null;
  return {activeProfile,forkedFrom,profileMode:this.host.profileMode,encrypted:encryptionActive,profiles};
 }
 private async switchRunningProfile(session:LiveSession,targetProfile:string,forkedFrom:string|null,forkCookies:BrowserCookie[]|undefined,reload:boolean):Promise<boolean>{
  const activeUrl=activePage(session)?.url()??'';
  const wasHttp=Boolean(activeUrl&&/^https?:/i.test(activeUrl));
  const preservedMode=session.mode;
  this.host.store.rememberTabs(session);
  await this.host.lifecycle.stopSession(session,true);
  session.profileName=targetProfile;
  session.forkedFrom=forkedFrom;
  session.pendingForkCookies=forkCookies;
  session.mode=preservedMode;
  session.desiredRunning=true;
  await this.host.lifecycle.boot(session);
  return reload&&wasHttp;
 }
 async manageProfile(workspaceId:string,input:{action:string;name?:string;reload?:boolean},source:BrowserActivity['source']='manual'):Promise<Record<string,unknown>>{
  safeId(workspaceId);
  const session=this.host.session(workspaceId);
  await this.host.store.load(session);
  const action=input.action||'list';
  const activityId=session.activity.start(source,'browser_profile',activityPage(session,session.activeId));
  try{
   if(action==='list'||action==='current'){
    const listed=await this.listProfiles(workspaceId);
    await finishActivity(session,activityId,false,session.activeId);
    return listed;
   }
   if(action==='switch'){
    const targetName=normalizeProfileName(input.name);
    const previousProfile=this.effectiveProfileName(session);
    let reloaded=false;
    if(session.status==='running'&&previousProfile!==targetName){
     reloaded=await this.switchRunningProfile(session,targetName,null,undefined,input.reload!==false);
    }else{
     session.profileName=targetName;
     session.forkedFrom=null;
     if(targetName!==ISOLATED_PROFILE_NAME)await ensurePrivateDirectory(this.host.storage.profileDataDir(targetName),t('runtime.profileDirectory'));
     await this.host.store.persist(session);
     if(session.status==='running'&&input.reload!==false)reloaded=await this.reloadActiveHttpPage(session);
    }
    const importedCookies=targetName===ISOLATED_PROFILE_NAME?0:(await this.readProfileLiveCookies(targetName)).length;
    invalidateView(session);
    await finishActivity(session,activityId,false,session.activeId);
    return {ok:true,previousProfile,activeProfile:targetName,forkedFrom:null,importedCookies,importedOrigins:0,reloaded};
   }
   if(action==='fork'){
    const sourceName=input.name?normalizeProfileName(input.name):DEFAULT_PROFILE_NAME;
    if(sourceName===ISOLATED_PROFILE_NAME)throw new Error('Cannot fork from "isolated" profile.');
    const previousProfile=this.effectiveProfileName(session);
    // Capture live cookies from source profile (reusing active runtime if running, otherwise reading native/legacy state).
    let cookies=await this.readProfileLiveCookies(sourceName);
    if(!cookies.length&&!this.host.runtimes.has(sourceName)&&await access(this.host.storage.profileDataDir(sourceName)).then(()=>true,()=>false)){
     const rt=await this.host.runtimes.getOrStart(sourceName);
     try{cookies=await this.readProfileLiveCookies(sourceName);}finally{await this.host.runtimes.releaseIfUnused(rt).catch(()=>{});}
    }
    let reloaded=false;
    if(session.status==='running'){
     reloaded=await this.switchRunningProfile(session,ISOLATED_PROFILE_NAME,sourceName,cookies,input.reload!==false);
    }else{
     session.profileName=ISOLATED_PROFILE_NAME;
     session.forkedFrom=sourceName;
     session.pendingForkCookies=cookies;
     await this.host.store.persist(session);
    }
    invalidateView(session);
    await finishActivity(session,activityId,false,session.activeId);
    return {ok:true,previousProfile,activeProfile:ISOLATED_PROFILE_NAME,forkedFrom:sourceName,importedCookies:cookies.length,importedOrigins:0,reloaded};
   }
   if(action==='clear'){
    const activeProfile=this.effectiveProfileName(session);
    await this.clearSessionStorage(session);
    session.forkedFrom=null;
    const reloaded=input.reload!==false?await this.reloadActiveHttpPage(session):false;
    invalidateView(session);
    await finishActivity(session,activityId,false,session.activeId);
    return {ok:true,clearedProfile:activeProfile,reloaded};
   }
   if(action==='delete'){
    const targetName=normalizeProfileName(input.name);
    if(targetName===DEFAULT_PROFILE_NAME||targetName===ISOLATED_PROFILE_NAME)throw new Error(`Cannot delete built-in profile "${targetName}".`);
    const inUse=[...this.host.sessions.values()].some(s=>s.status==='running'&&!s.stopping&&this.effectiveProfileName(s)===targetName);
    if(inUse)throw new Error(`Profile "${targetName}" is currently active in a running workspace. Switch away first.`);
    const rt=this.host.runtimes.get(targetName);
    if(rt)await this.host.runtimes.releaseIfUnused(rt);
    await rm(path.join(this.host.storage.profilesDir,targetName),{recursive:true,force:true}).catch(()=>{});
    await unlink(this.host.storage.profileStatePath(targetName)).catch((err:NodeJS.ErrnoException)=>{if(err.code!=='ENOENT')throw err;});
    await finishActivity(session,activityId,false,session.activeId);
    return {ok:true,deletedProfile:targetName};
   }
   throw new Error(`Unsupported profile action: ${action}`);
  }catch(error){
   await finishActivity(session,activityId,true,session.activeId);
   throw error;
  }
 }
 async sharedStateStatus():Promise<{exists:boolean;path:string;updatedAt:number|null;cookieCount:number;originCount:number;engine:BrowserEngine;profileMode:ProfileMode;systemChromePath:string|null;fontsConfPath:string;hasFontsConf:boolean;runningWorkspaces:{id:string;label:string}[]}>{
  const fontsConfPath=path.join(this.host.runtimeRoot,'fonts.conf');
  const [hasFontsConf,systemChromePath]=await Promise.all([access(fontsConfPath).then(()=>true,()=>false),findSystemChrome()]);
  const displayPath=this.host.storage.profileDataDir(DEFAULT_PROFILE_NAME);
  let exists=false,updatedAt:number|null=null,cookieCount=0,originCount=0;
  try{
   const running=this.host.runtimes.get(DEFAULT_PROFILE_NAME);
   if(running&&!running.stopping){
    exists=true;
    cookieCount=(await this.readProfileLiveCookies(DEFAULT_PROFILE_NAME)).length;
    updatedAt=Date.now();
   }else{
    const dirInfo=await stat(displayPath).catch(()=>null);
    if(dirInfo){exists=true;updatedAt=Math.round(dirInfo.mtimeMs);}
    const legacy=await this.host.storage.readProfileState(DEFAULT_PROFILE_NAME).catch(()=>null);
    if(legacy){exists=true;cookieCount=legacy.cookies.length;originCount=legacy.origins?.length??0;}
   }
  }catch{}
  const runningWorkspaces=[...this.host.sessions.values()].filter(item=>item.status==='running'&&!item.stopping).map(item=>({id:item.workspaceId,label:this.host.workspaceLabels.get(item.workspaceId)??item.label??item.workspaceId}));
  return {exists,path:displayPath,updatedAt,cookieCount,originCount,engine:this.host.engine,profileMode:this.host.profileMode,systemChromePath,fontsConfPath,hasFontsConf,runningWorkspaces};
 }
}
