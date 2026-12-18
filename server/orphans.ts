import { t } from '../shared/text';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserOrphan } from '../shared/browser';
import { readPrivateJson } from './private-files';
import { isBrowserCommandLine, ownedCommandLineScript, type PowerShell } from './windows-process';
import { safeId, sleep, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';
import type { ProfileRuntimes } from './profile-runtimes';
import type { SessionLifecycle } from './lifecycle';

export type OrphansHost={
 readonly powershell:PowerShell;sessions:ReadonlyMap<string,LiveSession>;store:Pick<SessionStore,'dataRoot'|'load'|'metadataPath'|'statePath'>;
 runtimes:Pick<ProfileRuntimes,'values'>;lifecycle:Pick<SessionLifecycle,'retireWorkspace'>;
};
/**
 * What is left of workspaces that are gone: a Chromium a killed plugin left running, or a saved Profile and files. A process
 * counts as the plugin's own only by the exact Profile argument recorded in its private session.json.
 */
export class Orphans{
 constructor(private readonly host:OrphansHost){}
 /** Only an exact Profile argument from a private session.json may identify an old plugin-owned process. */
 async ownedProcessId(workspaceId:string):Promise<number|null>{
  try{
   const metadata=await readPrivateJson(this.host.store.metadataPath(workspaceId),1_048_576) as {browserPid?:unknown;profileDir?:unknown};
   const pid=metadata.browserPid;if(typeof pid!=='number'||!Number.isInteger(pid)||pid<1)return null;
   for(const rt of this.host.runtimes.values())if(rt.child.pid===pid&&!rt.stopping)return null;
   const expectedDir=typeof metadata.profileDir==='string'&&path.isAbsolute(metadata.profileDir)?metadata.profileDir:path.join(path.dirname(this.host.store.metadataPath(workspaceId)),'profile');
   // Windows has no /proc: PowerShell prints the command line, and only for a process of the current user. The bridge's check is the same.
   if(process.platform==='win32'){process.kill(pid,0);return isBrowserCommandLine(await this.host.powershell(ownedCommandLineScript(pid)),expectedDir)?pid:null;}
   const info=await lstat(`/proc/${pid}`);if(process.getuid&&info.uid!==process.getuid())return null;
   const command=await readFile(`/proc/${pid}/cmdline`,'utf8'),args=command.split('\0'),profile=`--user-data-dir=${expectedDir}`;
   // Chromium may rewrite argv to one space-separated process title; the full Profile value must still match.
   const has=(argument:string)=>args.includes(argument)||` ${command.replace(/\0/g,' ')} `.includes(` ${argument} `);
   return has(profile)&&has('--remote-debugging-address=127.0.0.1')?pid:null;
  }catch{return null;}
 }
 async stopOwnedProcess(workspaceId:string,pid:number):Promise<void>{
  // PID reuse cannot authorize stopping an unrelated process.
  if(await this.ownedProcessId(workspaceId)!==pid)return;
  try{process.kill(pid,'SIGTERM');}catch{return;}
  for(let attempt=0;attempt<20;attempt++){await sleep(100);if(await this.ownedProcessId(workspaceId)!==pid)return;}
  if(await this.ownedProcessId(workspaceId)===pid)try{process.kill(pid,'SIGKILL');}catch{}
 }
 async listOrphans(validWorkspaceIds:string[]):Promise<BrowserOrphan[]>{
  const valid=new Set(validWorkspaceIds),ids=new Set(this.host.sessions.keys());
  for(const entry of await readdir(this.host.store.dataRoot,{withFileTypes:true}).catch(()=>[]))if(entry.isDirectory()&&!entry.isSymbolicLink()&&/^[A-Za-z0-9_-]{1,120}$/.test(entry.name))ids.add(entry.name);
  const items:BrowserOrphan[]=[];
  for(const workspaceId of ids){
   if(valid.has(workspaceId))continue;
   const live=this.host.sessions.get(workspaceId);if(live)await this.host.store.load(live);
   let desiredRunning=live?.desiredRunning??false;
   if(!live)try{desiredRunning=(await readPrivateJson(this.host.store.statePath(workspaceId),1_048_576) as {desiredRunning?:boolean}).desiredRunning===true;}catch{}
   const pid=live?.child?.pid??await this.ownedProcessId(workspaceId),data=await this.savedData(workspaceId);
   const details={label:data?.label??live?.label??null,profileBytes:data?.bytes??null,lastUsedAt:data?.lastUsedAt??null};
   if(desiredRunning||pid||live?.starting||live?.recoveryTimer)items.push({workspaceId,kind:'process',status:live?.status??(pid?'running':'idle'),pid:pid??null,desiredRunning,...details});
   else if(data)items.push({workspaceId,kind:'profile',status:'idle',pid:null,desiredRunning:false,...details});
  }
  return items;
 }
 /** Size and last use of what is kept for a workspace (Profile, state, files), without following links; null when nothing is left. */
 private async savedData(workspaceId:string):Promise<{bytes:number;lastUsedAt:number;label:string|null}|null>{
  const root=path.join(this.host.store.dataRoot,safeId(workspaceId)),info=await lstat(root).catch(()=>null);
  if(!info||!info.isDirectory()||info.isSymbolicLink())return null;
  let bytes=0,seen=0,lastUsedAt=info.mtimeMs,label:string|null=null;const pending=[root];
  while(pending.length&&seen<50_000){
   const directory=pending.pop()!,entries=await readdir(directory,{withFileTypes:true}).catch(()=>[]);
   for(const entry of entries){seen++;const file=path.join(directory,entry.name);if(entry.isDirectory())pending.push(file);else if(entry.isFile())bytes+=(await lstat(file).catch(()=>null))?.size??0;}
  }
  try{lastUsedAt=(await lstat(this.host.store.statePath(workspaceId))).mtimeMs;const saved=await readPrivateJson(this.host.store.statePath(workspaceId),1_048_576) as {label?:unknown};if(typeof saved.label==='string')label=saved.label.slice(0,160);}catch{}
  return {bytes,lastUsedAt:Math.round(lastUsedAt),label};
 }
 /** Deletes everything kept for a workspace that is gone: its Profile (logins, cookies, cache), saved tabs and files. Never for a current workspace. */
 async deleteOrphan(workspaceId:string,validWorkspaceIds:string[]):Promise<void>{
  safeId(workspaceId);if(validWorkspaceIds.includes(workspaceId))throw new Error(t('serverError.workspaceStillAvailable'));
  if(!(await this.listOrphans(validWorkspaceIds)).some(item=>item.workspaceId===workspaceId))return;
  await this.host.lifecycle.retireWorkspace(workspaceId);
  if(await this.ownedProcessId(workspaceId))throw new Error(t('serverError.browserStillRunning'));
  const root=path.join(this.host.store.dataRoot,workspaceId),info=await lstat(root).catch(()=>null);
  if(!info||!info.isDirectory()||info.isSymbolicLink())return;
  await rm(root,{recursive:true,force:true});
 }
 async stopOrphan(workspaceId:string,validWorkspaceIds:string[]):Promise<void>{
  if(validWorkspaceIds.includes(workspaceId))throw new Error(t('serverError.stopInPanel'));
  if(!(await this.listOrphans(validWorkspaceIds)).some(item=>item.workspaceId===workspaceId))return;
  await this.host.lifecycle.retireWorkspace(workspaceId);
 }
}
