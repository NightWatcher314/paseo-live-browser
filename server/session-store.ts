import { t } from '../shared/text';
import { chmod, lstat, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { browserSettingsSchema } from '../shared/browser';
import { maintainArtifacts } from './artifacts';
import { restorableUrl } from './navigation';
import { ensurePrivateDirectory, readPrivateJson } from './private-files';
import { DEFAULT_SETTINGS, PROFILE_NAME_RE, safeFailure, safeId, type LiveSession, type SavedState } from './live-session';

const AGENT_ID=/^[A-Za-z0-9._:-]{1,128}$/;
/** Saved state equal to what a new session starts with: no tabs, not running, default mode, size, settings and Profile. */
export function isFreshState(saved:Partial<SavedState>):boolean{
 const settings=saved.settings as Record<string,unknown>|undefined;
 return saved.version===2&&saved.desiredRunning===false&&Array.isArray(saved.tabs)&&saved.tabs.length===0&&saved.mode==='manual'
  &&saved.width===1120&&saved.height===720&&(saved.devicePreset===undefined||saved.devicePreset==='custom')
  &&!!settings&&Object.keys(settings).length===Object.keys(DEFAULT_SETTINGS).length&&Object.entries(DEFAULT_SETTINGS).every(([key,value])=>settings[key]===value)
  &&!saved.recoveryCount&&saved.lastFailure==null&&saved.profileName===undefined&&!saved.forkedFrom;
}
export type SessionStoreHost={readonly disposed:boolean;sessions:ReadonlyMap<string,LiveSession>;workspaceLabels:ReadonlyMap<string,string>};
/**
 * Each workspace's folder under the data directory: its saved state (state.json), the Agent bridge's session.json, the
 * remembered Agent id and its artifacts and downloads. Files are written atomically and readable only by the daemon user.
 */
export class SessionStore{
 constructor(readonly dataRoot:string,private readonly host:SessionStoreHost){}
 metadataPath(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'session.json');}
 statePath(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'state.json');}
 artifactDir(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'artifacts');}
 downloadsDir(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'downloads');}
 async load(session:LiveSession):Promise<void>{
  if(session.loading)return session.loading;if(session.loaded)return;
  session.loading=this.loadSavedState(session);
  try{await session.loading;}finally{session.loaded=true;session.loading=undefined;}
 }
 private async loadSavedState(session:LiveSession):Promise<void>{
  try{
   const file=this.statePath(session.workspaceId),info=await lstat(file);if(!info.isFile()||info.isSymbolicLink())return;
   const saved=await readPrivateJson(file,1_048_576) as Partial<SavedState>;
   if(saved.version!==2)return;
   session.desiredRunning=saved.desiredRunning===true;session.mode=saved.mode==='agent'?'agent':'manual';
   session.width=Number.isInteger(saved.width)&&saved.width!>=320&&saved.width!<=2560?saved.width!:1120;
   session.height=Number.isInteger(saved.height)&&saved.height!>=320&&saved.height!<=1600?saved.height!:720;
   session.deviceWidth=session.width;session.deviceHeight=session.height;
   session.devicePreset=saved.devicePreset&&['desktop','iphone','pixel','ipad','custom'].includes(saved.devicePreset)?saved.devicePreset:'custom';
   session.settings=browserSettingsSchema.parse({...DEFAULT_SETTINGS,...saved.settings});
   session.savedTabs=Array.isArray(saved.tabs)?saved.tabs.slice(0,session.settings.maxTabs).flatMap(tab=>{const url=restorableUrl(tab.url);return url||tab.demo?[{url:url??'about:blank',demo:!url,pinned:tab.pinned===true,active:tab.active===true}]:[]}):[];
   session.recoveryCount=Number.isInteger(saved.recoveryCount)&&saved.recoveryCount!>=0?saved.recoveryCount!:0;
   session.lastRecoveredAt=typeof saved.lastRecoveredAt==='number'?saved.lastRecoveredAt:null;session.lastFailure=typeof saved.lastFailure==='string'?safeFailure(saved.lastFailure):null;
   session.recoveryAttempts=Array.isArray(saved.recoveryAttempts)?saved.recoveryAttempts.filter(value=>typeof value==='number'&&Date.now()-value<300_000):[];
   session.label=typeof saved.label==='string'?saved.label.slice(0,160):null;
   if(typeof saved.profileName==='string'&&PROFILE_NAME_RE.test(saved.profileName))session.profileName=saved.profileName;
   session.forkedFrom=typeof saved.forkedFrom==='string'&&PROFILE_NAME_RE.test(saved.forkedFrom)?saved.forkedFrom:null;
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')session.error=t('serverError.savedStateUnreadable');}
  // A small regular file with a well-formed Agent id; anything else is ignored.
  try{const saved=await readPrivateJson(path.join(path.dirname(this.metadataPath(session.workspaceId)),'agent.json'),4096) as {agentId?:unknown};if(typeof saved?.agentId==='string'&&AGENT_ID.test(saved.agentId))session.agentId=saved.agentId;}catch{}
 }
 rememberTabs(session:LiveSession):void{
  if(!session.pages.size)return;
  session.savedTabs=[...session.pages.entries()].flatMap(([id,page])=>{if(page.isClosed())return [];const state=session.pageState.get(id),url=restorableUrl(page.url());return url||state?.demo?[{url:url??'about:blank',demo:!url,pinned:state?.pinned??false,active:id===session.activeId}]:[];});
 }
 async persist(session:LiveSession):Promise<void>{
  if(session.persistTimer){clearTimeout(session.persistTimer);session.persistTimer=undefined;}
  if(!session.stopping)this.rememberTabs(session);
  session.label=this.host.workspaceLabels.get(session.workspaceId)??session.label;
  const saved:SavedState={version:2,desiredRunning:session.desiredRunning,mode:session.mode,width:session.deviceWidth,height:session.deviceHeight,devicePreset:session.devicePreset,tabs:session.savedTabs,settings:session.settings,recoveryCount:session.recoveryCount,lastRecoveredAt:session.lastRecoveredAt,lastFailure:session.lastFailure,recoveryAttempts:session.recoveryAttempts,label:session.label,...(session.profileName?{profileName:session.profileName}:{}),...(session.forkedFrom?{forkedFrom:session.forkedFrom}:{})};
  const content=JSON.stringify(saved)+'\n';const operation=session.persistTail.then(()=>this.atomicPrivate(this.statePath(session.workspaceId),content));session.persistTail=operation.catch(()=>{});await operation;
 }
 schedulePersist(session:LiveSession):void{
  if(this.host.disposed||session.stopping||session.status==='starting'||session.status==='recovering')return;
  if(session.persistTimer)clearTimeout(session.persistTimer);session.persistTimer=setTimeout(()=>{session.persistTimer=undefined;void this.persist(session).catch(()=>{});},250);session.persistTimer.unref?.();
 }
 async atomicPrivate(file:string,content:string):Promise<void>{const directory=path.dirname(file);await ensurePrivateDirectory(directory,directory===this.dataRoot?t('runtime.dataDirectory'):t('runtime.workspaceDirectory'));const tmp=`${file}.${randomUUID()}.tmp`;await writeFile(tmp,content,{mode:0o600});await rename(tmp,file);await chmod(file,0o600);}
 /**
  * A workspace folder that holds only the state a new session starts with changes nothing when it goes. Up to 1.2 archiving
  * wrote one for every archived workspace, also those that never had a browser.
  */
 async removeFreshFolders(names:string[]):Promise<void>{
  for(const name of names){
   if(this.host.disposed)return;if(!/^[A-Za-z0-9_-]{1,120}$/.test(name)||this.host.sessions.has(name))continue;
   const folder=path.join(this.dataRoot,name);
   const contents=await readdir(folder).catch(()=>null);if(contents?.length!==1||contents[0]!=='state.json')continue;
   const saved=await readPrivateJson(path.join(folder,'state.json'),1_048_576).catch(()=>null) as Partial<SavedState>|null;
   if(!saved||!isFreshState(saved)||this.host.sessions.has(name))continue;
   await unlink(path.join(folder,'state.json')).catch(()=>{});
   // A session that started meanwhile writes its state again; the folder then stays.
   await rmdir(folder).catch(()=>{});
  }
 }
 async cleanArtifacts(session:LiveSession):Promise<void>{if(session.artifactTask)return session.artifactTask;session.artifactTask=(async()=>{const result=await maintainArtifacts(this.artifactDir(session.workspaceId),session.settings);session.artifactBytes=result.bytes;session.artifactCount=result.count;session.cleanedArtifacts+=result.cleaned;})().finally(()=>{session.artifactTask=undefined;});return session.artifactTask;}
}
