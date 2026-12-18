import { t } from '../shared/text';
import { copyFile, lstat, mkdir, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserActivity } from '../shared/browser';
import type { BrowserDownload } from './browser-types';
import { ensurePrivateDirectory } from './private-files';
import { activityPage, finishActivity, safeId, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';

export type DownloadsHost={session(workspaceId:string):LiveSession;workspaceDirectories:ReadonlyMap<string,string>;store:Pick<SessionStore,'downloadsDir'>};
/** Files a workspace's pages download, kept in its downloads folder until listed, copied into the workspace or cleared. */
export class Downloads{
 constructor(private readonly host:DownloadsHost){}
 async handlePageDownload(session:LiveSession,download:BrowserDownload):Promise<void>{
  try{
   const rawName=path.basename(download.suggestedFilename()||`download-${Date.now()}`);
   const safeName=rawName.replace(/[\u0000-\u001f/\\]/g,'_').trim()||`download-${Date.now()}`;
   const dir=this.host.store.downloadsDir(session.workspaceId);
   await ensurePrivateDirectory(dir,t('runtime.artifactDirectory'));
   await download.saveAs(path.join(dir,safeName));
  }catch{}
 }
 async manageDownloads(workspaceId:string,input:{action:string;filename?:string;destRelativePath?:string},source:BrowserActivity['source']='manual'):Promise<Record<string,unknown>>{
  safeId(workspaceId);
  const session=this.host.session(workspaceId);
  const dir=this.host.store.downloadsDir(workspaceId);
  await ensurePrivateDirectory(dir,t('runtime.artifactDirectory'));
  const action=input.action||'list';
  const activityId=session.activity.start(source,'browser_downloads',activityPage(session,session.activeId));
  try{
   if(action==='list'){
    const entries=await readdir(dir,{withFileTypes:true}).catch(()=>[]);
    const items:Array<{filename:string;path:string;size:number;modifiedAt:number;inProgress:boolean}>=[];
    for(const entry of entries){
     if(!entry.isFile()||entry.isSymbolicLink())continue;
     const full=path.join(dir,entry.name);
     const info=await lstat(full).catch(()=>null);
     if(!info||!info.isFile()||info.isSymbolicLink())continue;
     items.push({filename:entry.name,path:full,size:info.size,modifiedAt:Math.round(info.mtimeMs),inProgress:/\.(?:crdownload|tmp|part)$/i.test(entry.name)});
    }
    items.sort((a,b)=>b.modifiedAt-a.modifiedAt);
    await finishActivity(session,activityId,false,session.activeId);
    return {downloadsDir:dir,items};
   }
   if(action==='copy_to_workspace'){
    const name=typeof input.filename==='string'?input.filename.trim():'';
    if(!name||path.basename(name)!==name||name==='.'||name==='..')throw new Error('Invalid download filename.');
    const src=path.join(dir,name);
    const info=await lstat(src).catch(()=>null);
    if(!info||!info.isFile()||info.isSymbolicLink())throw new Error(`Downloaded file not found: ${name}`);
    if(/\.(?:crdownload|tmp|part)$/i.test(name))throw new Error(`Download is still in progress: ${name}`);
    const wsDir=this.host.workspaceDirectories.get(workspaceId);
    if(!wsDir||!path.isAbsolute(wsDir))throw new Error(t('bridge.workspaceMissing'));
    const rel=(typeof input.destRelativePath==='string'&&input.destRelativePath.trim())?input.destRelativePath.trim():path.join('downloads',name);
    if(path.isAbsolute(rel))throw new Error('Destination path must be relative to the workspace directory.');
    const resolvedWs=await realpath(wsDir);
    const inside=(file:string)=>file!==resolvedWs&&file.startsWith(`${resolvedWs}${path.sep}`);
    const dest=path.resolve(resolvedWs,rel);
    if(!inside(dest))throw new Error('Destination path escapes workspace directory.');
    await mkdir(path.dirname(dest),{recursive:true});
    // A linked folder inside the workspace may lead outside it, as for uploads: check where the copy really lands.
    const target=path.join(await realpath(path.dirname(dest)),path.basename(dest));
    if(!inside(target)||(await lstat(target).catch(()=>null))?.isSymbolicLink())throw new Error('Destination path escapes workspace directory.');
    await copyFile(src,target);
    await finishActivity(session,activityId,false,session.activeId);
    return {ok:true,copiedTo:dest,size:info.size};
   }
   if(action==='clear'){
    const entries=await readdir(dir,{withFileTypes:true}).catch(()=>[]);
    let removed=0;
    for(const entry of entries){
     if(entry.isFile()&&!entry.isSymbolicLink()){await unlink(path.join(dir,entry.name)).catch(()=>{});removed++;}
    }
    await finishActivity(session,activityId,false,session.activeId);
    return {ok:true,removed};
   }
   throw new Error(`Unsupported downloads action: ${action}`);
  }catch(error){
   await finishActivity(session,activityId,true,session.activeId);
   throw error;
  }
 }
}
