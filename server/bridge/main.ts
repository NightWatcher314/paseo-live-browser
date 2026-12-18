import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { BROWSER_RESUME_TOOL, BROWSER_TASK_TOOL } from '../browser-task-tools';
import type { BridgeText } from '../bridge-source';
import { controlSocketPath } from '../gate';
import { applySnapshotFilter, BATCH_ALLOWED_TOOLS, decorateToolCatalog, extractSnapshotFilter, FILE_TOOLS, normalizeMcpToolArgs, READONLY_TOOLS, RESPONSE_PARTS, UNSAFE_TOOLS, WRITE_TOOLS, type McpToolDefinition, type SnapshotFilterOptions } from '../inprocess-mcp';
import { runBatch, validateBatch } from '../mcp-steps';
import { isBrowserCommandLine, ownedCommandLineScript, powershell } from '../windows-process';
import { serverInstructions, staticToolCatalog } from './catalog';
import { addMessages, budgets, mcpEnvironment, runtimeRoot, text } from './config';
import { matchTab, sameUrl, tabEntries } from './tabs';

// What arrives over stdio, from Playwright MCP and from the plugin's control socket is checked where it is used.
type Id = string | number;
type Payload = Record<string, any>;
type Message = { jsonrpc?: string; id?: Id; method?: string; params?: Payload; result?: unknown; error?: { message?: string } };
/** session.json, written by the plugin (BrowserManager.writeMetadata). */
type Session = {
 workspaceId: string; token: string; cdpEndpoint: string; artifactDir: string; mcpMode?: string; text?: Record<string, string>;
 profileDir?: unknown; mcpCli?: unknown; workspaceDirectory?: unknown; browserPid?: unknown; epoch?: unknown;
};
type Pending = { resolve: (result: Payload) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type McpChild = ChildProcessByStdio<Writable, Readable, Readable>;
type Delegation = { id: string; controller: AbortController; result?: Promise<Payload>; expiry?: NodeJS.Timeout; requestId?: Id };

const metadataPath=process.argv[2];
if(!metadataPath) throw new Error(text('metadataRequired'));
// The plugin's control socket for its data directory, two levels above this workspace's session.json (server/gate.ts).
const dataRoot=resolve(dirname(dirname(metadataPath)));
// Started through a linked path (the pre-1.2 <runtime>/visual), the plugin names Profiles by the real one.
const realDataRoot=(()=>{try{return realpathSync(dataRoot);}catch{return dataRoot;}})();
const gateSocket=controlSocketPath(dataRoot);
const cliArgs=process.argv.slice(3);
const lazyMode=cliArgs.includes('--lazy');
function cliFlag(name:string){const index=cliArgs.indexOf(name);return index>=0&&index+1<cliArgs.length?cliArgs[index+1]:undefined;}
const lazyWorkspaceId=cliFlag('--workspace')||basename(dirname(metadataPath));
const lazyWorkspaceDir=cliFlag('--cwd');
const taskParent=process.env.PASEO_LIVE_BROWSER_DELEGATE;
const workerId=process.env.PASEO_LIVE_BROWSER_WORKER;
const delegating=Boolean(taskParent&&!workerId);
function withDelegation(catalog:{tools:McpToolDefinition[]}){
 return delegating?{...catalog,tools:[...catalog.tools,BROWSER_TASK_TOOL,BROWSER_RESUME_TOOL]}:catalog;
}
// What Playwright MCP writes (screenshots, request and console files, downloads) is for the daemon user alone, whatever
// umask the Agent was started with.
process.umask(0o077);
const owner=randomUUID();
let metadata:Session|undefined;
let child:McpChild|undefined;
let ending=false;
let sequence=0;
let initializeParams:Payload|undefined;
let initialized=false;
let tabSnapshot=new Map<number,unknown>();
const pending=new Map<string,Pending>();
let queue=Promise.resolve();
let lastChildActivityAt=0;
let childReaper:NodeJS.Timeout|undefined;
const envIdleMs=Number(process.env.PASEO_LIVE_BROWSER_MCP_IDLE_MS);
const childIdleMs=Number.isFinite(envIdleMs)&&envIdleMs>=0?envIdleMs:300000;
const childCheckMs=childIdleMs>0?Math.max(100,Math.min(30000,Math.floor(childIdleMs/2))):30000;
// The project's React Native globals declare an AbortSignal without the parts of it Node has.
const Signals=AbortSignal as typeof AbortSignal&{timeout(ms:number):AbortSignal;any(signals:AbortSignal[]):AbortSignal&{throwIfAborted():void}};
const errorCode=(error:unknown)=>(error as {code?:unknown}|null|undefined)?.code;
function stopChildReaper(){if(childReaper){clearInterval(childReaper);childReaper=undefined;}}
function reapIdleChild(){
 if(!child||pending.size>0)return;
 const victim=child;
 child=undefined;
 stopChildReaper();
 victim.kill('SIGTERM');
}
function ensureChildReaper(){
 if(childReaper||ending)return;
 childReaper=setInterval(()=>{
  if(ending||!child){stopChildReaper();return;}
  if(pending.size>0)return;
  if(childIdleMs>0&&Date.now()-lastChildActivityAt>=childIdleMs){reapIdleChild();return;}
  if(metadata)void browserRunning(metadata).then(alive=>{if(!alive&&!ending&&child&&pending.size===0)reapIdleChild();}).catch(()=>{});
 },childCheckMs);
 childReaper.unref?.();
}
function send(value:object){if(!ending)process.stdout.write(JSON.stringify(value)+'\n');}
// The plugin writes these files itself: never follow a symbolic link, never block on a FIFO, never read a large file.
async function readJson<T>(file:string,maxBytes:number):Promise<T>{
 const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const info=await handle.stat();if(!info.isFile()||info.size>maxBytes)throw new Error(text('invalidSessionFile'));
  const buffer=Buffer.alloc(maxBytes+1);const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
  if(bytesRead>maxBytes)throw new Error(text('sessionTooLarge'));
  return JSON.parse(buffer.subarray(0,bytesRead).toString('utf8'));
 }finally{await handle.close();}
}
const notRunning=()=>Object.assign(new Error(text('notRunning')),{code:'ENOENT'});
// Windows has no /proc: PowerShell prints the process's command line, and only when the process belongs to this user
// (server/windows-process.ts, which the plugin's own check uses too).
// PowerShell often needs a second or more to start, and one tool call reads session.json several times. So a browser found
// running is not asked about again for budgets.processCheckMs after the answer, and only while session.json describes the
// same browser session: the same process id, token and epoch (the plugin gives every browser it starts a new token and
// epoch). The time is short because Windows reuses process ids, and this process has no cheap way to see whether the id
// still belongs to the process PowerShell looked at. Only a positive answer is kept: a refusal, a failure or a timeout is
// asked again on the next call, and a process that is gone drops the answer at once (browserRunning signals the process on
// every call, before this).
let confirmedBrowser={session:'',at:0};
function expectedProfileDir(value:Session){
 if(typeof value.profileDir==='string'&&isAbsolute(value.profileDir)){
  if(inside(dataRoot,value.profileDir)||inside(realDataRoot,value.profileDir))return value.profileDir;
 }
 return join(dirname(metadataPath),'profile');
}
async function windowsBrowserRunning(value:Session,pid:number){
 const session=JSON.stringify([pid,value.token,value.epoch]),age=Date.now()-confirmedBrowser.at;
 if(confirmedBrowser.session===session&&age>=0&&age<budgets.processCheckMs)return true;
 if(!isBrowserCommandLine(await powershell(ownedCommandLineScript(pid)),expectedProfileDir(value)))return false;
 confirmedBrowser={session,at:Date.now()};return true;
}
// A session.json left by a crash, a kill or a reboot names ports anyone may hold now. It counts only while the Chromium it
// records still runs as this user with this workspace's Profile (the plugin's own check); Chromium may rewrite its argv to
// one space-separated process title.
async function browserRunning(value:Session){
 const pid=value.browserPid;if(typeof pid!=='number'||!Number.isInteger(pid)||pid<1)return false;
 try{
  process.kill(pid,0);
  if(process.platform==='win32')return await windowsBrowserRunning(value,pid);
  const info=await lstat('/proc/'+pid);if(process.getuid&&info.uid!==process.getuid())return false;
  const command=await readFile('/proc/'+pid+'/cmdline','utf8'),args=command.split('\0'),spaced=' '+command.replace(/\0/g,' ')+' ';
  return ['--user-data-dir='+expectedProfileDir(value),'--remote-debugging-address=127.0.0.1'].every(argument=>args.includes(argument)||spaced.includes(' '+argument+' '));
 }catch{confirmedBrowser={session:'',at:0};return false;}
}
async function readMetadata(){
 let value:Session;
 // Metadata includes bounded user translations (up to 4,000 characters per bridge message).
 try{value=await readJson<Session>(metadataPath,1048576);}
 catch(error){if(errorCode(error)==='ENOENT')throw notRunning();throw error;}
 if(value.text&&typeof value.text==='object')addMessages(value.text);
 const cdp=new URL(value.cdpEndpoint);if(cdp.protocol!=='http:'||cdp.hostname!=='127.0.0.1')throw new Error(text('loopbackRequired'));
 if(!await browserRunning(value))throw notRunning();
 return value;
}
// Saved intent next to the connection file: running, and not already out of automatic recovery attempts.
async function restoring(){
 try{const saved=await readJson<Payload>(join(dirname(metadataPath),'state.json'),1048576);const recent=Array.isArray(saved.recoveryAttempts)?saved.recoveryAttempts.filter(time=>typeof time==='number'&&Date.now()-time<300000).length:0;return saved.desiredRunning===true&&recent<3;}
 catch{return false;}
}
// After a plugin reload or daemon restart the panel plugin restores browsers in the background, and an Agent
// session may start first. Wait a bounded time for the connection file instead of failing MCP startup.
async function awaitMetadata(timeoutMs:number){
 const deadline=Date.now()+timeoutMs;
 for(;;){
  try{return await readMetadata();}
  catch(error){if(errorCode(error)!=='ENOENT'||Date.now()>=deadline||!(await restoring()))throw error;await new Promise(resolve=>setTimeout(resolve,250));}
 }
}
function inside(root:string,file:string){const path=relative(root,file);return path!==''&&path!=='..'&&!path.startsWith('..'+sep)&&!isAbsolute(path);}
// Only node_modules/@playwright/mcp/cli.js inside the runtime directory is started, whatever session.json says.
async function mcpCli(value:unknown){
 const expected=join(runtimeRoot,'node_modules','@playwright','mcp','cli.js');
 let real,wanted,root;
 try{[real,wanted,root]=await Promise.all([realpath(typeof value==='string'&&value?value:expected),realpath(expected),realpath(runtimeRoot)]);}
 catch{throw new Error(text('mcpMissing'));}
 if(real!==wanted||!inside(root,real))throw new Error(text('mcpScriptRejected'));
 return real;
}
// The workspace directory is Playwright MCP's file root and the only place uploads may come from.
async function workspaceRoot(){
 const value=metadata?.workspaceDirectory;if(typeof value!=='string'||!isAbsolute(value))return null;
 try{const real=await realpath(value);return (await stat(real)).isDirectory()?real:null;}catch{return null;}
}
function childEnvironment(){
 const names=new Set(mcpEnvironment.names),env:Record<string,string>={};
 for(const [key,value] of Object.entries(process.env))if(value!==undefined&&(names.has(key)||mcpEnvironment.prefixes.some(prefix=>key.startsWith(prefix))))env[key]=value;
 if(process.versions.electron)env.ELECTRON_RUN_AS_NODE='1';
 return env;
}
async function launch(value:Session){
 const cli=await mcpCli(value.mcpCli);
 const previous=child;
 child=undefined;
 previous?.kill('SIGTERM');
 metadata=value;
 const cwd=await workspaceRoot();
 // The CDP address goes in the environment, which only the daemon user can read, not on the command line every local
 // account can list. (The port itself stays unauthenticated on 127.0.0.1; see the README's security notes.)
 const processChild=spawn(process.execPath,[cli,'--headless','--idle-timeout','0','--no-webmcp','--output-dir',value.artifactDir,'--timeout-action','15000','--timeout-navigation','45000'],{stdio:['pipe','pipe','pipe'],env:{...childEnvironment(),PLAYWRIGHT_MCP_CDP_ENDPOINT:value.cdpEndpoint},...(cwd?{cwd}:{})});
 child=processChild;
 lastChildActivityAt=Date.now();
 ensureChildReaper();
 processChild.stderr.on('data',chunk=>process.stderr.write(chunk));
 const output=createInterface({input:processChild.stdout});
 output.on('line',line=>{
  if(processChild!==child)return;
  let value:Message;try{value=JSON.parse(line);}catch{return;}
  const item=pending.get(value.id as string);
  if(item){clearTimeout(item.timer);pending.delete(value.id as string);lastChildActivityAt=Date.now();value.error?item.reject(new Error(value.error.message||text('callFailed'))):item.resolve(value.result as Payload);}
  else send(value);
 });
 function stopped(){if(processChild!==child)return;child=undefined;stopChildReaper();for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error(text('mcpExited')));}pending.clear();output.close();}
 processChild.on('error',error=>{process.stderr.write(error.message+'\n');stopped();});
 processChild.on('exit',stopped);
}
function callChild(method:string,params:Payload|undefined,timeoutMs:number):Promise<Payload>{
 const target=child;
 if(!target)return Promise.reject(new Error(text('mcpUnavailable')));
 lastChildActivityAt=Date.now();
 const id='live-browser-internal-'+(++sequence);
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{pending.delete(id);reject(new Error(text('toolTimeout')));child?.kill('SIGTERM');},timeoutMs);
  pending.set(id,{resolve,reject,timer});target.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
 });
}
// One POST to the plugin over its control socket. No socket, or nobody answering on it, means the plugin is not running.
function gateCall(route:string,body:object,{token,signal,timeoutMs,failure='controlFailed'}:{token?:string;signal?:AbortSignal;timeoutMs:number;failure?:keyof BridgeText}):Promise<Payload>{
 return new Promise((resolve,reject)=>{
  const request=httpRequest({socketPath:gateSocket,path:'/'+route,method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},signal:signal||Signals.timeout(timeoutMs)},response=>{
   let raw='';response.setEncoding('utf8');
   response.on('data',chunk=>{raw+=chunk;});
   response.on('error',reject);
   response.on('end',()=>{let data;try{data=JSON.parse(raw);}catch{data=null;}if(response.statusCode===200)resolve(data);else reject(new Error(data?.error||text(failure)));});
  });
  request.on('error',error=>reject(errorCode(error)==='ENOENT'||errorCode(error)==='ECONNREFUSED'?new Error(text('gateUnavailable')):error));
  request.end(JSON.stringify(body));
 });
}
function ensureWorkspaceStarted(){
 return gateCall('ensure',{workspaceId:lazyWorkspaceId,...(lazyWorkspaceDir?{workspaceDirectory:lazyWorkspaceDir}:{})},{timeoutMs:30000});
}
async function ensureChild(){
 let fresh;
 try{fresh=await awaitMetadata(lazyMode?1500:5000);}
 catch(error){
  if(!lazyMode||errorCode(error)!=='ENOENT')throw error;
  await ensureWorkspaceStarted();
  fresh=await awaitMetadata(15000);
 }
 if(child&&fresh.cdpEndpoint===metadata?.cdpEndpoint&&fresh.workspaceDirectory===metadata?.workspaceDirectory){metadata=fresh;return;}
 await launch(fresh);
 if(initializeParams){await callChild('initialize',initializeParams,budgets.mcpCallMs);if(initialized)child!.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');}
}
// Each route has its own wait, a little longer than the server spends on it, so a lease is never left with nobody holding it.
const controlTimeouts:Record<string,number>={read:budgets.readMs,diagnostics:budgets.readMs,tabs:budgets.tabsMs};
async function control(action:string,extra:Payload={}){
 const fresh=await readMetadata();
 return gateCall(action,{...extra,workspaceId:fresh.workspaceId,owner,pid:process.pid},{token:fresh.token,timeoutMs:controlTimeouts[action]||budgets.controlMs});
}
const idleToolList=()=>({tools:staticToolCatalog()});
const lazyIdleResults:Record<string,()=>object>={
 'tools/list':idleToolList,
 'resources/list':()=>({resources:[]}),
 'resources/templates/list':()=>({resourceTemplates:[]}),
 'prompts/list':()=>({prompts:[]}),
 'ping':()=>({}),
};
function textResult(value:unknown){return {content:[{type:'text',text:typeof value==='string'?value:JSON.stringify(value,null,2)}]};}
function refusal(id:Id|undefined,message:string){send({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:message}]}});}
const toolCatalog=(result:Payload)=>({...result,tools:decorateToolCatalog(result.tools||[])});
function rememberTabs(result:Payload){const tabs:Payload[]=result.tabs||result.session?.tabs||[];tabSnapshot=new Map(tabs.map((tab,index)=>[index,tab.id]));return result;}
// Every path must be a regular file (not a symbolic link) whose real path is inside the workspace directory.
// Relative paths are read from the workspace directory, as Playwright MCP does. The checked real paths are what MCP receives.
async function workspaceFiles(paths:unknown){
 if(!Array.isArray(paths))throw new Error(text('pathsArray'));
 const root=await workspaceRoot();
 if(!root)throw new Error(text('workspaceMissing'));
 const checked=[];
 for(const item of paths){
  if(typeof item!=='string'||!item||item.includes('\u0000'))throw new Error(text('invalidUploadPath'));
  const candidate=resolve(root,item);
  let info;try{info=await lstat(candidate);}catch{throw new Error(text('uploadMissing',{path:item}));}
  if(info.isSymbolicLink())throw new Error(text('uploadSymlink',{path:item}));
  if(!info.isFile())throw new Error(text('uploadNotRegular',{path:item}));
  const real=await realpath(candidate);
  if(!inside(root,real))throw new Error(text('uploadOutside',{path:item}));
  checked.push(real);
 }
 return checked;
}
function withoutRoots(params:Payload|undefined){const capabilities={...(params&&params.capabilities||{})};delete capabilities.roots;return {...params,capabilities};}
async function selectActiveTabForLease(leaseId:unknown){
 const selected=await control('validate',{leaseId});
 if(!Number.isInteger(selected.activeIndex)||selected.activeIndex<0)throw new Error(text('targetClosed'));
 // Populate Playwright MCP's lazy tab list before selecting an existing CDP target.
 const listing=await callChild('tools/call',{name:'browser_tabs',arguments:{action:'list'}},budgets.mcpInternalMs);
 if(listing.isError)throw new Error(text('tabsUnreadable'));
 const target=(selected.targets||[]).find((item:Payload)=>item&&item.id===selected.activeTargetId);
 const matched=matchTab(tabEntries(listing),target);
 if(matched.kind==='ambiguous')throw new Error(text('ambiguousTab'));
 if(matched.kind==='missing')throw new Error(text('tabNotListed'));
 const selection=await callChild('tools/call',{name:'browser_tabs',arguments:{action:'select',index:matched.kind==='match'?matched.index:selected.activeIndex}},budgets.mcpInternalMs);
 if(selection.isError)throw new Error(text('selectionFailed',{error:(selection.content||[]).filter((item:Payload)=>item.type==='text').map((item:Payload)=>item.text).join('\n')}));
 if(matched.kind==='match'){
  const relisting=await callChild('tools/call',{name:'browser_tabs',arguments:{action:'list'}},budgets.mcpInternalMs);
  if(relisting.isError)throw new Error(text('tabsUnreadable'));
  const current=tabEntries(relisting).find(item=>item.current);
  if(!current||current.index!==matched.index||!sameUrl(current.url,target.url)||(matched.title!==undefined&&current.title!==matched.title))throw new Error(text('tabsChanged'));
 }
 return selected;
}
async function fetchLiveToolsFromGate(){
 try{
  const data=await gateCall('mcp/tools',{},{timeoutMs:5000});
  return Array.isArray(data?.tools)?{tools:data.tools as McpToolDefinition[]}:null;
 }catch{return null;}
}
async function ensureSessionMetadata(){
 try{return await awaitMetadata(lazyMode?1500:5000);}
 catch(error){
  if(!lazyMode||errorCode(error)!=='ENOENT')throw error;
  await ensureWorkspaceStarted();
  return awaitMetadata(15000);
 }
}
async function callInProcessMcp(fresh:Session,name:string,args:Payload,signal?:AbortSignal){
 const timeoutMs=name==='browser_batch'&&Array.isArray(args?.steps)?Math.max(budgets.mcpCallMs+5000,args.steps.length*15000+30000):budgets.mcpCallMs+5000;
 return gateCall('mcp/call',{workspaceId:fresh.workspaceId,owner,pid:process.pid,name,arguments:args,workerId,...(name==='browser_task'||name==='browser_resume'?{taskParent}:{})},{token:fresh.token,signal,timeoutMs,failure:'callFailed'});
}
// MCP clients can end a call after one minute. Keep one request open to the daemon and
// let this bridge collect it in short waits, without replaying the task or its writes.
let delegation:Delegation|undefined;
async function browserTask(message:Message,args:Payload){
 if(!delegating)return refusal(message.id,text('unsupportedTool',{name:'browser_task'}));
 if(args.taskId!==undefined){
  if(!delegation||args.taskId!==delegation.id||Object.keys(args).some(key=>key!=='taskId'&&key!=='cancel')||
     (args.cancel!==undefined&&typeof args.cancel!=='boolean'))return refusal(message.id,'Unknown browser task or invalid continuation. Do not repeat any writes.');
  if(args.cancel)delegation.controller.abort();
 }else{
  if(delegation)return refusal(message.id,'Collect the current browser task first with taskId '+delegation.id+'.');
  const controller=new AbortController();
  const signal=Signals.any([controller.signal,Signals.timeout(510000)]);
  const run=async()=>{
   const fresh=await ensureSessionMetadata();
   signal.throwIfAborted();
   if(fresh.mcpMode!=='inprocess')throw new Error('browser_task requires the in-process Live Browser runtime.');
   return callInProcessMcp(fresh,'browser_task',args,signal);
  };
  const job:Delegation={id:randomUUID(),controller};
  delegation=job;
  job.result=run().catch(error=>({isError:true,...textResult(signal.aborted?'Browser task stopped. Check the page before retrying.':error.message||text('callFailed'))}))
   .finally(()=>{job.expiry=setTimeout(()=>{if(delegation===job)delegation=undefined;},120000);job.expiry.unref();});
 }
 const job=delegation;
 job.requestId=message.id;
 let timer:NodeJS.Timeout|undefined;
 try{
  const wait=new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),budgets.taskWaitMs);});
  const result=await Promise.race([job.result,wait]);
  if(result){
   clearTimeout(job.expiry);delegation=undefined;
   send({jsonrpc:'2.0',id:message.id,result});
  }else{
   send({jsonrpc:'2.0',id:message.id,result:textResult({status:'running',taskId:job.id,next:'Call browser_task with only this taskId to wait for the result.'})});
  }
 }finally{clearTimeout(timer);job.requestId=undefined;}
}
function answerIdle(message:Message&{method:string},live:{tools:McpToolDefinition[]}|null){
 if(message.method==='tools/list'){
  send({jsonrpc:'2.0',id:message.id,result:withDelegation(live||idleToolList())});
 }else{
  send(Object.hasOwn(lazyIdleResults,message.method)
   ?{jsonrpc:'2.0',id:message.id,result:lazyIdleResults[message.method]()}
   :{jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Method not found'}});
 }
}
async function handle(message:Message){
 if(!message.method){child?.stdin.write(JSON.stringify(message)+'\n');return;}
 if(message.method==='initialize'){
  // Playwright MCP resolves and confines file names against its working directory, the workspace; not the client's roots.
  initializeParams=withoutRoots(message.params);
  if(lazyMode){
   send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:initializeParams?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'live-browser',version:'1.1.0'},instructions:serverInstructions(delegating)}});
   return;
  }
  const fresh=await awaitMetadata(Number(process.env.PASEO_LIVE_BROWSER_BRIDGE_WAIT_MS)||20000);
  metadata=fresh;
  if(fresh.mcpMode==='inprocess'){
   send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:initializeParams?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'live-browser',version:'1.1.0'},instructions:serverInstructions(delegating)}});
   return;
  }
  await launch(fresh);
  const result=await callChild(message.method,initializeParams,budgets.mcpCallMs);
  send({jsonrpc:'2.0',id:message.id,result:{...result,instructions:serverInstructions(delegating)+'\n'+(result.instructions||'')}});return;
 }
 if(message.method==='notifications/roots/list_changed')return;
 if(message.method!=='tools/call'){
  if(message.method==='notifications/initialized'){
   initialized=true;
   if((lazyMode&&!child)||metadata?.mcpMode==='inprocess')return;
  }
  if(metadata?.mcpMode==='inprocess'){
   if(message.id!==undefined)answerIdle(message as Message&{method:string},message.method==='tools/list'?await fetchLiveToolsFromGate():null);
   return;
  }
  // MCP clients probe and list (server/discover, tools/list, resources/list, ping…) when an Agent starts. Only a tool call
  // is real browser use, so while the browser is not running every other request is answered here instead of starting it
  // (which would also open the workspace tab).
  if(lazyMode&&!child){
   let running=false;
   let fresh:Session|null=null;
   try{fresh=await readMetadata();running=true;}catch{}
   if(!running||fresh?.mcpMode==='inprocess'){
    if(fresh)metadata=fresh;
    if(message.id!==undefined)answerIdle(message as Message&{method:string},message.method==='tools/list'&&running&&fresh?.mcpMode==='inprocess'?await fetchLiveToolsFromGate():null);
    return;
   }
  }
  await ensureChild();
  if(message.id!==undefined){const result=await callChild(message.method,message.params,budgets.mcpCallMs);send({jsonrpc:'2.0',id:message.id,result:message.method==='tools/list'?toolCatalog(result):result});}
  else child!.stdin.write(JSON.stringify(message)+'\n');
  return;
 }
 const name=message.params?.name;
 const args:Payload=message.params?.arguments||{};
 if(name==='browser_task')return browserTask(message,args);
 if(name==='browser_resume'){
  if(!delegating||Object.keys(args).length)return refusal(message.id,text('unsupportedTool',{name}));
  // Resuming must never start or wake a browser before the server checks the handoff.
  try{
   const fresh=await readMetadata();
   if(fresh.mcpMode!=='inprocess')return refusal(message.id,text('unsupportedTool',{name}));
   send({jsonrpc:'2.0',id:message.id,result:await callInProcessMcp(fresh,name,args)});
  }catch(error){refusal(message.id,error instanceof Error?error.message:text('controlFailed'));}
  return;
 }
 // In-process control plane: zero @playwright/mcp child processes, zero URL/title tab guessing.
 if(lazyMode||metadata?.mcpMode==='inprocess'){
  try{
   const fresh=await ensureSessionMetadata();
   if(fresh.mcpMode==='inprocess'){
    metadata=fresh;
    const result=await callInProcessMcp(fresh,name,args);
    send({jsonrpc:'2.0',id:message.id,result});
    return;
   }
  }catch(error){
   if(metadata?.mcpMode==='inprocess'||lazyMode){refusal(message.id,error instanceof Error?error.message:text('callFailed'));return;}
  }
 }
 if(name==='browser_handle_dialog'){
  try{if(lazyMode)await ensureChild();const value=await control('dialog',{accept:args.accept,promptText:args.promptText,dialogId:args.dialogId});send({jsonrpc:'2.0',id:message.id,result:textResult(value)});}
  catch(error){refusal(message.id,(error as Error).message||text('dialogFailed'));}
  return;
 }
 if(name==='browser_diagnostics'||name==='browser_read_page'){
  try{if(lazyMode)await ensureChild();const value=await control(name==='browser_diagnostics'?'diagnostics':'read',{...args,toolName:name});send({jsonrpc:'2.0',id:message.id,result:textResult(value)});}
  catch(error){refusal(message.id,(error as Error).message||text('inspectionFailed'));}
  return;
 }
 if(name==='browser_profile'){
  try{if(lazyMode)await ensureChild();const value=await control('profile',{action:args.action||'list',profileName:args.name,reload:args.reload,toolName:name});send({jsonrpc:'2.0',id:message.id,result:textResult(value)});}
  catch(error){refusal(message.id,(error as Error).message||text('profileFailed'));}
  return;
 }
 if(name==='browser_downloads'){
  try{if(lazyMode)await ensureChild();const value=await control('downloads',{action:args.action||'list',filename:args.filename,destRelativePath:args.destRelativePath,toolName:name});send({jsonrpc:'2.0',id:message.id,result:textResult(value)});}
  catch(error){refusal(message.id,(error as Error).message||text('downloadsFailed'));}
  return;
 }
 if(name==='browser_batch'){
  let lease:Payload|undefined;
  try{
   validateBatch(args,BATCH_ALLOWED_TOOLS,text('batchInvalid'),name=>text('batchUnsupportedTool',{name}));
   await ensureChild();
   lease=await control('acquire',{write:true,toolName:'browser_batch'});
   const {leaseId}=lease;
   const selected=await selectActiveTabForLease(leaseId);
   const validate=async(extra:Payload)=>{
    const view=await control('validate',{leaseId,...extra});
    if(view.activeTargetId!==selected.activeTargetId||view.activeIndex!==selected.activeIndex||view.epoch!==selected.epoch)throw new Error(text('tabsChanged'));
    return view;
   };
   const result=await runBatch(args,async(tool,input)=>{
    let forwarded=normalizeMcpToolArgs(tool,input);
    const validated=await validate(tool==='browser_navigate'?{url:forwarded.url}:{});
    if(tool==='browser_navigate'){
     if(typeof validated.url!=='string')throw new Error(text('unconfirmedNavigation'));
     forwarded={...forwarded,url:validated.url};
    }
    if(tool==='browser_read_page'){
     if(forwarded.tabId!==undefined&&forwarded.tabId!==selected.activeTargetId)throw new Error(text('tabsChanged'));
     return textResult(await control('read',{...forwarded,tabId:selected.activeTargetId,toolName:tool}));
    }
    const {forwarded:stepArgs,snapshotOpts}=tool==='browser_snapshot'?extractSnapshotFilter(forwarded):{forwarded,snapshotOpts:null};
    const raw=await callChild('tools/call',{name:tool,arguments:stepArgs},budgets.mcpCallMs);
    return snapshotOpts&&!raw.isError?applySnapshotFilter(raw,snapshotOpts):raw;
   });
   await validate({});
   await control('release',{leaseId,failed:result.isError===true});lease=undefined;
   send({jsonrpc:'2.0',id:message.id,result});
  }catch(error){refusal(message.id,error instanceof Error?error.message:text('callFailed'));}
  finally{if(lease)await control('release',{leaseId:lease.leaseId,failed:true}).catch(()=>{});}
  return;
 }
 if(name==='browser_close'||name==='browser_install'){refusal(message.id,text('panelManaged'));return;}
 if(UNSAFE_TOOLS.has(name)){refusal(message.id,text('unsafeTool'));return;}
 if(!READONLY_TOOLS.has(name)&&!WRITE_TOOLS.has(name)){refusal(message.id,text('unsupportedTool',{name:String(name)}));return;}
 if(name==='browser_network_request'&&!RESPONSE_PARTS.has(args.part)){refusal(message.id,text('requestDetailsBlocked'));return;}
 const write=!READONLY_TOOLS.has(name)&&!(name==='browser_tabs'&&args.action==='list');
 let lease:Payload|undefined;
 try{
  await ensureChild();
  let forwarded=normalizeMcpToolArgs(name,args);
  let snapshotOpts:SnapshotFilterOptions|null=null;
  if(name==='browser_snapshot')({forwarded,snapshotOpts}=extractSnapshotFilter(forwarded));
  if(FILE_TOOLS.has(name)&&forwarded.paths!==undefined)forwarded={...forwarded,paths:await workspaceFiles(forwarded.paths)};
  let tabId=args.tabId;
  if(name==='browser_tabs'&&['select','close'].includes(args.action)&&args.index!==undefined&&!tabId){
   if(!Number.isInteger(args.index)||!tabSnapshot.has(args.index))throw new Error(text('unconfirmedTabIndex'));
   tabId=tabSnapshot.get(args.index);
  }
  // The server checks the address with the panel's rules and returns the normalized one; MCP only ever gets that.
  lease=await control('acquire',{write,toolName:name,...(name==='browser_navigate'?{url:args.url}:{}),...(name==='browser_tabs'?{tabAction:args.action}:{}),...(tabId?{tabId}:{}),createTab:name==='browser_tabs'&&args.action==='new',closeTab:name==='browser_tabs'&&args.action==='close'});
  if(name==='browser_navigate'){if(typeof lease.url!=='string')throw new Error(text('unconfirmedNavigation'));forwarded={...forwarded,url:lease.url};}
  if(name==='browser_tabs'){
   const result=await control('tabs',{leaseId:lease.leaseId,action:args.action,tabId,url:args.url,output:args.output});
   await control('release',{leaseId:lease.leaseId,failed:false});lease=undefined;
   send({jsonrpc:'2.0',id:message.id,result:textResult(rememberTabs(result))});return;
  }
  const selected=await selectActiveTabForLease(lease.leaseId);
  const validated=await control('validate',{leaseId:lease.leaseId});
  if(validated.activeTargetId!==selected.activeTargetId||validated.activeIndex!==selected.activeIndex)throw new Error(text('tabsChanged'));
  const rawResult=await callChild(message.method,{...message.params,arguments:forwarded},budgets.mcpCallMs);
  const result=snapshotOpts&&rawResult.isError!==true?applySnapshotFilter(rawResult,snapshotOpts):rawResult;
  await control('release',{leaseId:lease.leaseId,failed:result.isError===true});lease=undefined;
  send({jsonrpc:'2.0',id:message.id,result});
 }catch(error){refusal(message.id,error instanceof Error?error.message:text('callFailed'));}
 finally{if(lease)await control('release',{leaseId:lease.leaseId,failed:true}).catch(()=>{});}
}
const input=createInterface({input:process.stdin});
input.on('line',line=>{
 let value:Message;try{value=JSON.parse(line);}catch{return;}
 // Replies to child-initiated requests must not sit behind the request waiting on them.
 if(!value.method){child?.stdin.write(JSON.stringify(value)+'\n');return;}
 if(value.method==='notifications/cancelled'&&delegation&&delegation.requestId===value.params?.requestId){
  delegation.controller.abort();return;
 }
 queue=queue.then(()=>handle(value)).catch(error=>{if(value.id!==undefined)send({jsonrpc:'2.0',id:value.id,error:{code:-32603,message:error.message}});});
});
async function shutdown(){if(ending)return;ending=true;delegation?.controller.abort();stopChildReaper();child?.kill('SIGTERM');await control('disconnect').catch(()=>{});input.close();}
input.on('close',()=>{void shutdown();});
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>{void shutdown().finally(()=>process.exit(0));});
