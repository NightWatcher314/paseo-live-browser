import { t } from '../shared/text';
import { bridgeBudgets, BUDGETS } from './budgets';
import { MCP_ENVIRONMENT } from './runtime';

/**
 * The MCP bridge an Agent runs, written into the plugin's data directory so plugin bundling need not retain source files.
 * runtimeRoot is baked in: the bridge starts Playwright MCP only from that runtime directory.
 */
export function bridgeScript(runtimeRoot:string):string{
 // Replacer functions: a "$" in a path must not be read as a replacement pattern.
 return bridgeSource
  .replace('__LIVE_BROWSER_RUNTIME_ROOT__',()=>JSON.stringify(runtimeRoot))
  .replace('__LIVE_BROWSER_BUDGETS__',()=>JSON.stringify(bridgeBudgets(BUDGETS)))
  .replace('__LIVE_BROWSER_MCP_ENVIRONMENT__',()=>JSON.stringify(MCP_ENVIRONMENT))
  .replace('__LIVE_BROWSER_TEXT__',()=>JSON.stringify(bridgeMessages()));
}

/** Resolved when the bridge starts and on every language change in its session metadata. */
export const bridgeMessages=()=>({
 metadataRequired:t('bridge.metadataRequired'),
 invalidSessionFile:t('bridge.invalidSessionFile'),
 sessionTooLarge:t('bridge.sessionTooLarge'),
 notRunning:t('bridge.notRunning'),
 loopbackRequired:t('bridge.loopbackRequired'),
 mcpMissing:t('bridge.mcpMissing'),
 mcpScriptRejected:t('bridge.mcpScriptRejected'),
 callFailed:t('bridge.callFailed'),
 mcpExited:t('bridge.mcpExited'),
 mcpUnavailable:t('bridge.mcpUnavailable'),
 toolTimeout:t('bridge.toolTimeout'),
 controlFailed:t('bridge.controlFailed'),
 pathsArray:t('bridge.pathsArray'),
 workspaceMissing:t('bridge.workspaceMissing'),
 invalidUploadPath:t('bridge.invalidUploadPath'),
 dialogFailed:t('bridge.dialogFailed'),
 inspectionFailed:t('bridge.inspectionFailed'),
 panelManaged:t('bridge.panelManaged'),
 unsafeTool:t('bridge.unsafeTool'),
 requestDetailsBlocked:t('bridge.requestDetailsBlocked'),
 unconfirmedTabIndex:t('bridge.unconfirmedTabIndex'),
 unconfirmedNavigation:t('bridge.unconfirmedNavigation'),
 targetClosed:t('bridge.targetClosed'),
 tabsUnreadable:t('bridge.tabsUnreadable'),
 tabsChanged:t('bridge.tabsChanged'),
 ambiguousTab:t('bridge.ambiguousTab'),
 tabNotListed:t('bridge.tabNotListed'),
 uploadMissing:t('bridge.uploadMissing'),
 uploadSymlink:t('bridge.uploadSymlink'),
 uploadNotRegular:t('bridge.uploadNotRegular'),
 uploadOutside:t('bridge.uploadOutside'),
 unsupportedTool:t('bridge.unsupportedTool'),
 selectionFailed:t('bridge.selectionFailed'),
 batchInvalid:t('bridge.batchInvalid'),
 batchUnsupportedTool:t('bridge.batchUnsupportedTool'),
 profileFailed:t('bridge.profileFailed'),
 downloadsFailed:t('bridge.downloadsFailed'),
});

export const bridgeSource = String.raw`import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath,stat} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';

const runtimeRoot=__LIVE_BROWSER_RUNTIME_ROOT__;
const budgets=__LIVE_BROWSER_BUDGETS__;
const mcpEnvironment=__LIVE_BROWSER_MCP_ENVIRONMENT__;
let messages=__LIVE_BROWSER_TEXT__;
function text(id,params={}){return (messages[id]||id).replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g,(whole,key)=>Object.hasOwn(params,key)?String(params[key]??''):whole);}
const metadataPath=process.argv[2];
if(!metadataPath) throw new Error(text('metadataRequired'));
const cliArgs=process.argv.slice(3);
const lazyMode=cliArgs.includes('--lazy');
function cliFlag(name){const index=cliArgs.indexOf(name);return index>=0&&index+1<cliArgs.length?cliArgs[index+1]:undefined;}
const lazyWorkspaceId=cliFlag('--workspace')||basename(dirname(metadataPath));
const lazyWorkspaceDir=cliFlag('--cwd');
// What Playwright MCP writes (screenshots, request and console files, downloads) is for the daemon user alone, whatever
// umask the Agent was started with.
process.umask(0o077);
const owner=randomUUID();
let metadata;
let child;
let ending=false;
let sequence=0;
let initializeParams;
let initialized=false;
let tabSnapshot=new Map();
const pending=new Map();
let queue=Promise.resolve();
let lastChildActivityAt=0;
let childReaper;
const envIdleMs=Number(process.env.PASEO_LIVE_BROWSER_MCP_IDLE_MS);
const childIdleMs=Number.isFinite(envIdleMs)&&envIdleMs>=0?envIdleMs:300000;
const childCheckMs=childIdleMs>0?Math.max(100,Math.min(30000,Math.floor(childIdleMs/2))):30000;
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
function send(value){if(!ending)process.stdout.write(JSON.stringify(value)+'\n');}
// The plugin writes these files itself: never follow a symbolic link, never block on a FIFO, never read a large file.
async function readJson(file,maxBytes){
 const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const info=await handle.stat();if(!info.isFile()||info.size>maxBytes)throw new Error(text('invalidSessionFile'));
  const buffer=Buffer.alloc(maxBytes+1);const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
  if(bytesRead>maxBytes)throw new Error(text('sessionTooLarge'));
  return JSON.parse(buffer.subarray(0,bytesRead).toString('utf8'));
 }finally{await handle.close();}
}
function notRunning(){const missing=new Error(text('notRunning'));missing.code='ENOENT';return missing;}
// Windows has no /proc: PowerShell prints the process's command line, and only when the process belongs to this user (same
// SID). The script and the argument rule are those of the plugin's server/windows-process.ts: a space or a tab outside "…"
// ends an argument, and the quotes themselves are dropped.
// PowerShell often needs a second or more to start, and one tool call reads session.json several times. So a browser found
// running is not asked about again for budgets.processCheckMs after the answer, and only while session.json describes the
// same browser session: the same process id, token and epoch (the plugin gives every browser it starts a new token and
// epoch). The time is short because Windows reuses process ids, and this process has no cheap way to see whether the id
// still belongs to the process PowerShell looked at. Only a positive answer is kept: a refusal, a failure or a timeout is
// asked again on the next call, and a process that is gone drops the answer at once (browserRunning signals the process on
// every call, before this).
let confirmedBrowser={session:'',at:0};
function windowsArguments(commandLine){return (commandLine.match(/(?:[^" \t\r\n]+|"[^"]*")+/g)||[]).map(argument=>argument.replace(/"/g,''));}
function expectedProfileDir(value){
 if(typeof value?.profileDir==='string'&&isAbsolute(value.profileDir)){
  const dataRoot=dirname(dirname(metadataPath));
  if(inside(dataRoot,value.profileDir))return value.profileDir;
 }
 return join(dirname(metadataPath),'profile');
}
async function windowsBrowserRunning(value){
 const pid=value.browserPid,session=JSON.stringify([pid,value.token,value.epoch]),age=Date.now()-confirmedBrowser.at;
 if(confirmedBrowser.session===session&&age>=0&&age<budgets.processCheckMs)return true;
 const ps=join(process.env.SystemRoot||process.env.SYSTEMROOT||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const query="$p=Get-CimInstance Win32_Process -Filter 'ProcessId="+pid+"'; if($p -and (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value){[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Write($p.CommandLine)}";
 const {stdout}=await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-Command',query],{windowsHide:true,timeout:5000});
 const args=windowsArguments(stdout);
 if(!args.includes('--user-data-dir='+expectedProfileDir(value))||!args.includes('--remote-debugging-address=127.0.0.1'))return false;
 confirmedBrowser={session,at:Date.now()};return true;
}
// A session.json left by a crash, a kill or a reboot names ports anyone may hold now. It counts only while the Chromium it
// records still runs as this user with this workspace's Profile (the plugin's own check); Chromium may rewrite its argv to
// one space-separated process title.
async function browserRunning(value){
 const pid=value.browserPid;if(!Number.isInteger(pid)||pid<1)return false;
 try{
  process.kill(pid,0);
  if(process.platform==='win32')return await windowsBrowserRunning(value);
  const info=await lstat('/proc/'+pid);if(process.getuid&&info.uid!==process.getuid())return false;
  const command=await readFile('/proc/'+pid+'/cmdline','utf8'),args=command.split('\0'),spaced=' '+command.replace(/\0/g,' ')+' ';
  return ['--user-data-dir='+expectedProfileDir(value),'--remote-debugging-address=127.0.0.1'].every(argument=>args.includes(argument)||spaced.includes(' '+argument+' '));
 }catch{confirmedBrowser={session:'',at:0};return false;}
}
async function readMetadata(){
 let value;
 // Metadata includes bounded user translations (up to 4,000 characters per bridge message).
 try{value=await readJson(metadataPath,1048576);}
 catch(error){if(error&&error.code==='ENOENT')throw notRunning();throw error;}
 if(value.text&&typeof value.text==='object')messages={...messages,...value.text};
 for(const key of ['endpoint','cdpEndpoint']){const url=new URL(value[key]);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1')throw new Error(text('loopbackRequired'));}
 if(!await browserRunning(value))throw notRunning();
 return value;
}
// Saved intent next to the connection file: running, and not already out of automatic recovery attempts.
async function restoring(){
 try{const saved=await readJson(join(dirname(metadataPath),'state.json'),1048576);const recent=Array.isArray(saved.recoveryAttempts)?saved.recoveryAttempts.filter(time=>typeof time==='number'&&Date.now()-time<300000).length:0;return saved.desiredRunning===true&&recent<3;}
 catch{return false;}
}
// After a plugin reload or daemon restart the panel plugin restores browsers in the background, and an Agent
// session may start first. Wait a bounded time for the connection file instead of failing MCP startup.
async function awaitMetadata(timeoutMs){
 const deadline=Date.now()+timeoutMs;
 for(;;){
  try{return await readMetadata();}
  catch(error){if(!error||error.code!=='ENOENT'||Date.now()>=deadline||!(await restoring()))throw error;await new Promise(resolve=>setTimeout(resolve,250));}
 }
}
function inside(root,file){const path=relative(root,file);return path!==''&&path!=='..'&&!path.startsWith('..'+sep)&&!isAbsolute(path);}
// Only node_modules/@playwright/mcp/cli.js inside the runtime directory is started, whatever session.json says.
async function mcpCli(value){
 const expected=join(runtimeRoot,'node_modules','@playwright','mcp','cli.js');
 let real,wanted,root;
 try{[real,wanted,root]=await Promise.all([realpath(typeof value==='string'&&value?value:expected),realpath(expected),realpath(runtimeRoot)]);}
 catch{throw new Error(text('mcpMissing'));}
 if(real!==wanted||!inside(root,real))throw new Error(text('mcpScriptRejected'));
 return real;
}
// The workspace directory is Playwright MCP's file root and the only place uploads may come from.
async function workspaceRoot(){
 const value=metadata&&metadata.workspaceDirectory;if(typeof value!=='string'||!isAbsolute(value))return null;
 try{const real=await realpath(value);return (await stat(real)).isDirectory()?real:null;}catch{return null;}
}
function childEnvironment(){
 const names=new Set(mcpEnvironment.names),env={};
 for(const [key,value] of Object.entries(process.env))if(value!==undefined&&(names.has(key)||mcpEnvironment.prefixes.some(prefix=>key.startsWith(prefix))))env[key]=value;
 if(process.versions.electron)env.ELECTRON_RUN_AS_NODE='1';
 return env;
}
async function launch(value){
 const cli=await mcpCli(value.mcpCli);
 const previous=child;
 child=undefined;
 previous?.kill('SIGTERM');
 metadata=value;
 const cwd=await workspaceRoot();
 // The CDP address goes in the environment, which only the daemon user can read, not on the command line every local
 // account can list. (The port itself stays unauthenticated on 127.0.0.1; see the README's security notes.)
 const processChild=spawn(process.execPath,[cli,'--headless','--idle-timeout','0','--no-webmcp','--output-dir',metadata.artifactDir,'--timeout-action','15000','--timeout-navigation','45000'],{stdio:['pipe','pipe','pipe'],env:{...childEnvironment(),PLAYWRIGHT_MCP_CDP_ENDPOINT:metadata.cdpEndpoint},...(cwd?{cwd}:{})});
 child=processChild;
 lastChildActivityAt=Date.now();
 ensureChildReaper();
 processChild.stderr.on('data',chunk=>process.stderr.write(chunk));
 const output=createInterface({input:processChild.stdout});
 output.on('line',line=>{
  if(processChild!==child)return;
  let value;try{value=JSON.parse(line);}catch{return;}
  const item=pending.get(value.id);
  if(item){clearTimeout(item.timer);pending.delete(value.id);lastChildActivityAt=Date.now();value.error?item.reject(new Error(value.error.message||text('callFailed'))):item.resolve(value.result);}
  else send(value);
 });
 function stopped(){if(processChild!==child)return;child=undefined;stopChildReaper();for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error(text('mcpExited')));}pending.clear();output.close();}
 processChild.on('error',error=>{process.stderr.write(error.message+'\n');stopped();});
 processChild.on('exit',stopped);
}
function callChild(method,params,timeoutMs){
 if(!child)return Promise.reject(new Error(text('mcpUnavailable')));
 lastChildActivityAt=Date.now();
 const id='live-browser-internal-'+(++sequence);
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{pending.delete(id);reject(new Error(text('toolTimeout')));child?.kill('SIGTERM');},timeoutMs);
  pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
 });
}
async function ensureWorkspaceStarted(){
 const gateFile=join(dirname(dirname(metadataPath)),'gate.json');
 const gate=await readJson(gateFile,65536);
 const endpointUrl=new URL(gate.endpoint);
 if(endpointUrl.protocol!=='http:'||endpointUrl.hostname!=='127.0.0.1')throw new Error(text('loopbackRequired'));
 const response=await fetch(gate.endpoint+'/ensure',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+gate.token},body:JSON.stringify({workspaceId:lazyWorkspaceId,...(lazyWorkspaceDir?{workspaceDirectory:lazyWorkspaceDir}:{})}),signal:AbortSignal.timeout(30000)});
 const data=await response.json();
 if(!response.ok)throw new Error(data.error||text('controlFailed'));
 return data;
}
async function ensureChild(){
 let fresh;
 try{fresh=await awaitMetadata(lazyMode?1500:5000);}
 catch(error){
  if(!lazyMode||!error||error.code!=='ENOENT')throw error;
  await ensureWorkspaceStarted();
  fresh=await awaitMetadata(15000);
 }
 if(child&&fresh.cdpEndpoint===metadata?.cdpEndpoint&&fresh.endpoint===metadata?.endpoint&&fresh.workspaceDirectory===metadata?.workspaceDirectory){metadata=fresh;return;}
 await launch(fresh);
 if(initializeParams){await callChild('initialize',initializeParams,budgets.mcpCallMs);if(initialized)child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');}
}
// Each route has its own wait, a little longer than the server spends on it, so a lease is never left with nobody holding it.
const controlTimeouts={read:budgets.readMs,diagnostics:budgets.readMs,tabs:budgets.tabsMs};
async function control(action,extra={}){
 const fresh=await readMetadata();
 const response=await fetch(fresh.endpoint+'/'+action,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+fresh.token},body:JSON.stringify({...extra,workspaceId:fresh.workspaceId,owner,pid:process.pid}),signal:AbortSignal.timeout(controlTimeouts[action]||budgets.controlMs)});
 const data=await response.json(); if(!response.ok)throw new Error(data.error||text('controlFailed')); return data;
}
// Playwright MCP 0.0.82 tools the shared browser offers. Any other tool, including ones a later MCP adds, is refused.
const readonlyTools=new Set(['browser_snapshot','browser_find','browser_wait_for','browser_take_screenshot','browser_console_messages','browser_network_requests','browser_network_request']);
const writeTools=new Set(['browser_navigate','browser_navigate_back','browser_click','browser_type','browser_fill_form','browser_press_key','browser_select_option','browser_hover','browser_drag','browser_drop','browser_file_upload','browser_handle_dialog','browser_evaluate','browser_resize','browser_emulate_media','browser_tabs']);
// These read local files and hand them to the page.
const fileTools=new Set(['browser_file_upload','browser_drop']);
// A request's own headers and body are never offered: they carry submitted passwords and page-set Authorization headers, and
// Playwright MCP keeps every request of a tab until it navigates that tab itself. Its full details view lists the headers too.
const responseParts=new Set(['response-headers','response-body']);
// Arbitrary Node.js in the Playwright MCP process is not a browsing tool: it would outlive manual takeover and act as the daemon user.
const unsafeTools=new Set(['browser_run_code_unsafe','browser_run_code']);
const serverInstructions='This MCP controls the shared browser running on the Linux server, visible in the Paseo Live Browser panel where the user can watch and take over at any time. Prefer live_browser over CLI browsers for web browsing, debugging, login flows, and UI verification. Workspaces share the "default" profile automatically; switch to "isolated" or use browser_profile(action:"fork") when testing logged-out states or separate accounts. On complex pages, use browser_find({text|regex}) or browser_snapshot({interactiveOnly:true,filter:"<keyword>"}) for compact refs, browser_read_page for article text, browser_batch for multi-step sequences, and browser_diagnostics for network/login issues. For browser_take_screenshot, omit filename or pass a relative path inside the workspace (never /tmp). Manual takeover blocks writes and reading page structure/network/console: inspect with browser_take_screenshot and wait for the user, never bypass with shell or another browser. Request headers and bodies are blocked; browser_network_request accepts part "response-headers" or "response-body". Missing explicit tab targets fail instead of selecting another page. File uploads must be regular files inside the workspace directory.';
const batchAllowedTools=new Set(['browser_navigate','browser_navigate_back','browser_click','browser_type','browser_fill_form','browser_press_key','browser_select_option','browser_hover','browser_find','browser_wait_for','browser_evaluate','browser_snapshot','browser_take_screenshot']);
const snapshotFilterProperties={
 interactiveOnly:{type:'boolean',description:'Keep only interactive controls (button, link, textbox, checkbox, radio, combobox, tab, menuitem, etc.) and drop wrapper noise.'},
 filter:{type:'string',maxLength:200,description:'Case-insensitive substring filter over snapshot lines (keeps matching lines with their refs).'},
 maxLines:{type:'integer',minimum:10,maximum:2000,description:'Optional maximum number of YAML snapshot lines to return.'},
};
const extraTools=[
 {name:'browser_read_page',description:'Read the current or explicit shared tab as clean article Markdown or visible text, optionally filtered by literal text. No navigation or modification. Reports truncation and extraction method.',inputSchema:{type:'object',properties:{tabId:{type:'string'},mode:{type:'string',enum:['article','visible'],default:'article'},selector:{type:'string',maxLength:500},query:{type:'string',maxLength:200},maxChars:{type:'integer',minimum:500,maximum:60000,default:16000}},additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false}},
 {name:'browser_diagnostics',description:'Inspect shared browser/runtime and visible network/login signals. Does not navigate, refresh or expose cookies. Accessible pages do not prove successful authentication.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false}},
 {name:'browser_profile',description:'Inspect, switch, or fork the host-level browser profile bound to this workspace. Workspaces share the "default" profile automatically unless switched to another named profile (e.g. "work", "clean") or "isolated". Actions: list/current (read-only), switch (saves current profile, loads target profile, optionally reloads active page), fork (copies a read-only snapshot from name/default into an isolated session that never writes back), clear (clears current profile state), delete (removes an unused named profile).',inputSchema:{type:'object',properties:{action:{type:'string',enum:['list','current','switch','fork','clear','delete'],default:'list'},name:{type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',description:'Target profile name for switch/delete, or source profile name for fork (defaults to "default").'},reload:{type:'boolean',default:true,description:'For switch/fork: reload the active HTTP(S) tab after applying the profile (default true).'}},required:['action'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false}},
 {name:'browser_downloads',description:'List files downloaded by the shared browser in this workspace, copy a completed download into the workspace directory, or clear old downloads.',inputSchema:{type:'object',properties:{action:{type:'string',enum:['list','copy_to_workspace','clear'],default:'list'},filename:{type:'string',maxLength:255,description:'Filename from list to copy into the workspace.'},destRelativePath:{type:'string',maxLength:512,description:'Optional destination path relative to the workspace root (defaults to downloads/<filename>).'}},required:['action'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false}},
 {name:'browser_batch',description:'Execute an ordered sequence of shared-browser steps in one tool call while re-validating lease and manual takeover before every step. Stops immediately on takeover or error (unless stopOnError is false). Set finalSnapshot to true or a filter object ({interactiveOnly, filter, maxLines}) to capture a browser_snapshot at the end.',inputSchema:{type:'object',properties:{steps:{type:'array',minItems:1,maxItems:30,items:{type:'object',properties:{tool:{type:'string',enum:[...batchAllowedTools]},arguments:{type:'object'},delayMs:{type:'integer',minimum:0,maximum:10000}},required:['tool'],additionalProperties:false}},stopOnError:{type:'boolean',default:true},finalSnapshot:{anyOf:[{type:'boolean'},{type:'object',properties:snapshotFilterProperties,additionalProperties:false}],default:false}},required:['steps'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false}},
];
const lazyIdleResults={
 'tools/list':()=>({tools:staticToolCatalog()}),
 'resources/list':()=>({resources:[]}),
 'resources/templates/list':()=>({resourceTemplates:[]}),
 'prompts/list':()=>({prompts:[]}),
 'ping':()=>({}),
};
function staticToolCatalog(){
 const base=[
  {name:'browser_navigate',description:'Navigate the shared browser tab to an HTTP(S) URL.',inputSchema:{type:'object',properties:{url:{type:'string'}},required:['url'],additionalProperties:false}},
  {name:'browser_navigate_back',description:'Go back to the previous page.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'browser_snapshot',description:'Capture accessibility snapshot of the current page. Pass interactiveOnly: true or filter: "<keyword>" on large pages for compact, targeted refs.',inputSchema:{type:'object',properties:{target:{type:'string',description:'Optional target element ref from snapshot or unique selector.'},filename:{type:'string',description:'Optional relative path inside workspace to save snapshot.'},depth:{type:'number',description:'Limit depth of snapshot tree.'},boxes:{type:'boolean',description:'Include bounding box coordinates.'},...snapshotFilterProperties},additionalProperties:false}},
  {name:'browser_click',description:'Perform click on a web page element.',inputSchema:{type:'object',properties:{element:{type:'string'},target:{type:'string',description:'Exact target element ref from page snapshot, or unique element selector.'},doubleClick:{type:'boolean'},button:{type:'string',enum:['left','right','middle']},modifiers:{type:'array',items:{type:'string',enum:['Alt','Control','ControlOrMeta','Meta','Shift']}}},required:['target'],additionalProperties:false}},
  {name:'browser_type',description:'Type text into an editable element.',inputSchema:{type:'object',properties:{element:{type:'string'},target:{type:'string',description:'Exact target element ref from page snapshot, or unique element selector.'},text:{type:'string'},submit:{type:'boolean'},slowly:{type:'boolean'}},required:['target','text'],additionalProperties:false}},
  {name:'browser_fill_form',description:'Fill multiple form fields.',inputSchema:{type:'object',properties:{fields:{type:'array',items:{type:'object',properties:{element:{type:'string'},target:{type:'string'},name:{type:'string'},type:{type:'string',enum:['textbox','checkbox','radio','combobox','slider']},value:{type:'string'}},required:['target','name','type','value'],additionalProperties:false}}},required:['fields'],additionalProperties:false}},
  {name:'browser_press_key',description:'Press a key on the keyboard.',inputSchema:{type:'object',properties:{key:{type:'string'}},required:['key'],additionalProperties:false}},
  {name:'browser_select_option',description:'Select an option in a dropdown.',inputSchema:{type:'object',properties:{element:{type:'string'},target:{type:'string'},values:{type:'array',items:{type:'string'}}},required:['target','values'],additionalProperties:false}},
  {name:'browser_hover',description:'Hover over an element on the page.',inputSchema:{type:'object',properties:{element:{type:'string'},target:{type:'string'}},required:['target'],additionalProperties:false}},
  {name:'browser_drag',description:'Perform drag and drop between two elements.',inputSchema:{type:'object',properties:{startElement:{type:'string'},startTarget:{type:'string'},endElement:{type:'string'},endTarget:{type:'string'}},required:['startTarget','endTarget'],additionalProperties:false}},
  {name:'browser_drop',description:'Drop files or MIME-typed data onto an element (regular files inside workspace only).',inputSchema:{type:'object',properties:{element:{type:'string'},target:{type:'string'},paths:{type:'array',items:{type:'string'}},data:{type:'object',additionalProperties:{type:'string'}}},required:['target'],additionalProperties:false}},
  {name:'browser_file_upload',description:'Upload one or multiple regular files inside the workspace directory.',inputSchema:{type:'object',properties:{paths:{type:'array',items:{type:'string'}}},additionalProperties:false}},
  {name:'browser_handle_dialog',description:'Respond to the pending shared-page dialog. It stays open until explicitly accepted or dismissed; manual takeover blocks Agent responses.',inputSchema:{type:'object',properties:{accept:{type:'boolean'},promptText:{type:'string'},dialogId:{type:'string'}},required:['accept'],additionalProperties:false}},
  {name:'browser_evaluate',description:'Evaluate a JavaScript function on the current page or element.',inputSchema:{type:'object',properties:{element:{type:'string'},target:{type:'string'},function:{type:'string'},filename:{type:'string'}},required:['function'],additionalProperties:false}},
  {name:'browser_find',description:'Search the accessibility snapshot of the current page for text or regex, returning matching nodes with refs.',inputSchema:{type:'object',properties:{text:{type:'string',description:'Plain text substring search (case-insensitive). Provide either text or regex.'},regex:{type:'string',description:'Regular expression search (e.g. "/save/i"). Provide either text or regex.'}},additionalProperties:false}},
  {name:'browser_wait_for',description:'Wait for text to appear/disappear or a time in seconds to pass.',inputSchema:{type:'object',properties:{time:{type:'number'},text:{type:'string'},textGone:{type:'string'}},additionalProperties:false}},
  {name:'browser_take_screenshot',description:'Take a screenshot of the current page. Omit filename or use a relative path inside the workspace (do not pass /tmp paths).',inputSchema:{type:'object',properties:{element:{type:'string'},target:{type:'string'},type:{type:'string',enum:['png','jpeg','webp']},filename:{type:'string',description:'Optional relative path inside the workspace; omit to save in artifacts automatically.'},fullPage:{type:'boolean'},scale:{type:'string',enum:['css','device'],default:'css'}},required:['scale'],additionalProperties:false}},
  {name:'browser_console_messages',description:'Return console messages from the current page.',inputSchema:{type:'object',properties:{level:{type:'string',enum:['error','warning','info','debug'],default:'info'},all:{type:'boolean'},filename:{type:'string'}},required:['level'],additionalProperties:false}},
  {name:'browser_network_requests',description:'List network requests from the current page.',inputSchema:{type:'object',properties:{static:{type:'boolean',default:false},filter:{type:'string'},filename:{type:'string'}},required:['static'],additionalProperties:false}},
  {name:'browser_network_request',description:'Inspect response headers or body of a network request.',inputSchema:{type:'object',properties:{index:{type:'integer',minimum:1},part:{type:'string',enum:['response-headers','response-body']},filename:{type:'string'}},required:['index','part'],additionalProperties:false}},
  {name:'browser_resize',description:'Resize the browser viewport.',inputSchema:{type:'object',properties:{width:{type:'number'},height:{type:'number'}},required:['width','height'],additionalProperties:false}},
  {name:'browser_emulate_media',description:'Emulate CSS media features.',inputSchema:{type:'object',properties:{colorScheme:{anyOf:[{type:'string',enum:['light','dark']},{type:'null'}]},reducedMotion:{anyOf:[{type:'string',enum:['reduce','no-preference']},{type:'null'}]},forcedColors:{anyOf:[{type:'string',enum:['active','none']},{type:'null'}]},contrast:{anyOf:[{type:'string',enum:['more','no-preference']},{type:'null'}]},media:{anyOf:[{type:'string',enum:['screen','print']},{type:'null'}]}},additionalProperties:false}},
  {name:'browser_tabs',description:'List, create, select or close shared tabs. Prefer stable tabId from list for select/close. Index refers to the last listed snapshot; closed targets fail rather than selecting another page.',inputSchema:{type:'object',properties:{action:{type:'string',enum:['list','new','close','select']},index:{type:'number'},tabId:{type:'string',description:'Stable tab ID from browser_tabs list; preferred over index'},url:{type:'string'}},required:['action'],additionalProperties:false}},
 ];
 return [...base,...extraTools];
}
const targetRefTools=new Set(['browser_click','browser_type','browser_hover','browser_select_option','browser_drop','browser_evaluate','browser_take_screenshot','browser_snapshot']);
function extractSnapshotFilter(rawArgs){
 if(!rawArgs||typeof rawArgs!=='object')return {forwarded:rawArgs,snapshotOpts:null};
 if(rawArgs.interactiveOnly===undefined&&rawArgs.filter===undefined&&rawArgs.maxLines===undefined)return {forwarded:rawArgs,snapshotOpts:null};
 const snapshotOpts={interactiveOnly:rawArgs.interactiveOnly===true,filter:rawArgs.filter,maxLines:rawArgs.maxLines};
 const rest={...rawArgs};delete rest.interactiveOnly;delete rest.filter;delete rest.maxLines;
 return {forwarded:rest,snapshotOpts};
}
function normalizeToolArgs(name,rawArgs){
 const input=rawArgs&&typeof rawArgs==='object'?{...rawArgs}:{};
 if(targetRefTools.has(name)&&typeof input.ref==='string'&&input.target===undefined){input.target=input.ref;delete input.ref;}
 if(name==='browser_drag'){
  if(typeof input.startRef==='string'&&input.startTarget===undefined){input.startTarget=input.startRef;delete input.startRef;}
  if(typeof input.endRef==='string'&&input.endTarget===undefined){input.endTarget=input.endRef;delete input.endRef;}
 }
 if(name==='browser_fill_form'&&Array.isArray(input.fields)){
  input.fields=input.fields.map(field=>{
   if(!field||typeof field!=='object')return field;
   if(typeof field.ref==='string'&&field.target===undefined){const copy={...field,target:field.ref};delete copy.ref;return copy;}
   return field;
  });
 }
 if(name==='browser_find'&&typeof input.query==='string'&&input.text===undefined&&input.regex===undefined){
  input.text=input.query;delete input.query;
 }
 if(name==='browser_console_messages'){
  if(input.onlyErrors!==undefined){if(input.level===undefined)input.level=input.onlyErrors?'error':'info';delete input.onlyErrors;}
  if(input.level===undefined)input.level='info';
 }
 if(name==='browser_network_requests'&&input.static===undefined){input.static=false;}
 if(name==='browser_take_screenshot'){
  if('raw' in input)delete input.raw;
  if(input.scale===undefined)input.scale='css';
 }
 return input;
}
function textResult(value){return {content:[{type:'text',text:typeof value==='string'?value:JSON.stringify(value,null,2)}]};}
function refusal(id,text){send({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text}]}});}
function toolCatalog(result){return {...result,tools:[...(result.tools||[]).filter(t=>readonlyTools.has(t.name)||writeTools.has(t.name)).map(tool=>tool.name==='browser_handle_dialog'?{...tool,description:'Respond to the pending shared-page dialog. It stays open until explicitly accepted or dismissed; manual takeover blocks Agent responses.',inputSchema:{type:'object',properties:{accept:{type:'boolean'},promptText:{type:'string'},dialogId:{type:'string'}},required:['accept'],additionalProperties:false}}:tool.name==='browser_tabs'?{...tool,description:'List, create, select or close shared tabs. Prefer stable tabId from list for select/close. Index refers to the last listed snapshot; closed targets fail rather than selecting another page.',inputSchema:{...tool.inputSchema,properties:{...tool.inputSchema.properties,tabId:{type:'string',description:'Stable tab ID from browser_tabs list; preferred over index'}}}}:tool.name==='browser_snapshot'?{...tool,description:'Capture accessibility snapshot of the current page. Pass interactiveOnly: true or filter: "<keyword>" on large pages for compact, targeted refs.',inputSchema:{...tool.inputSchema,properties:{...(tool.inputSchema&&tool.inputSchema.properties?tool.inputSchema.properties:{}),...snapshotFilterProperties}}}:tool.name==='browser_take_screenshot'?{...tool,description:'Take a screenshot of the current page. Omit filename or use a relative path inside the workspace (do not pass /tmp paths).'}:tool),...extraTools]};}
const INTERACTIVE_ROLE_RE=/^\s*-\s+(?:button|link|textbox|searchbox|combobox|checkbox|radio|switch|tab|menuitem|option|slider|spinbutton|listbox|treeitem|dialog|alert|heading)\b/i;
const FENCE=String.fromCharCode(96,96,96);
const YAML_FENCE_RE=new RegExp(FENCE+'yaml\\n([\\s\\S]*?)'+FENCE,'g');
function filterSnapshotYaml(yamlText,opts){
 const lines=yamlText.split('\n');
 const interactiveOnly=opts.interactiveOnly===true;
 const filterText=typeof opts.filter==='string'?opts.filter.trim().toLowerCase():'';
 const maxLines=typeof opts.maxLines==='number'&&Number.isFinite(opts.maxLines)?Math.max(10,Math.min(2000,Math.floor(opts.maxLines))):0;
 if(!interactiveOnly&&!filterText&&!maxLines)return yamlText;
 const kept=[];
 for(const line of lines){
  const hasRef=/\[ref=[^\]]+\]/.test(line);
  const isInteractive=INTERACTIVE_ROLE_RE.test(line)||/\[cursor=pointer\]/.test(line);
  if(interactiveOnly&&!(isInteractive&&hasRef)&&!(isInteractive&&/:\s*\S/.test(line)))continue;
  if(filterText&&!line.toLowerCase().includes(filterText))continue;
  kept.push(interactiveOnly?line.replace(/^\s+/,'  '):line);
 }
 const total=kept.length;
 const sliced=maxLines&&total>maxLines?kept.slice(0,maxLines):kept;
 const header='# filtered snapshot: '+sliced.length+'/'+lines.length+' lines'+(interactiveOnly?' (interactiveOnly)':'')+(filterText?' (filter='+JSON.stringify(filterText)+')':'')+(maxLines&&total>maxLines?' ('+(total-maxLines)+' more matched lines omitted)':'');
 return sliced.length?[header,...sliced].join('\n'):header+'\n# (no matching elements)';
}
function applySnapshotFilter(result,opts){
 if(!result||!Array.isArray(result.content))return result;
 if(!opts||(!opts.interactiveOnly&&!opts.filter&&!opts.maxLines))return result;
 return {...result,content:result.content.map(part=>{
  if(!part||part.type!=='text'||typeof part.text!=='string')return part;
  const replaced=part.text.replace(YAML_FENCE_RE,(_whole,body)=>FENCE+'yaml\n'+filterSnapshotYaml(body,opts)+'\n'+FENCE);
  return {...part,text:replaced===part.text&&part.text.includes('[ref=')?filterSnapshotYaml(part.text,opts):replaced};
 })};
}
function rememberTabs(result){const tabs=result.tabs||result.session?.tabs||[];tabSnapshot=new Map(tabs.map((tab,index)=>[index,tab.id]));return result;}
// Playwright MCP numbers tabs in its own page-discovery order, which need not match the plugin's page order. Its
// browser_tabs list renders "- <index>: (current)? [title](url)" and may append " [crashed]" and
// " [isolatedContext: ...]" (renderTabsMarkdown). Titles and URLs are not escaped.
function parseTabLine(line){
 const head=/^- (\d+):( \(current\))? \[/.exec(line.replace(/\r$/,''));
 if(!head)return undefined;
 let body=line.replace(/\r$/,'').slice(head[0].length);
 const isolated=/ \[isolatedContext: [^\]]*\]$/.exec(body);
 if(isolated)body=body.slice(0,isolated.index);
 if(body.endsWith(' [crashed]'))body=body.slice(0,-' [crashed]'.length);
 // The closing ")" is the last one, so a URL may contain ")". The title/URL split is the last "](", so a title may contain "](".
 if(!body.endsWith(')'))return undefined;
 const inner=body.slice(0,-1),split=inner.lastIndexOf('](');
 if(split<0)return undefined;
 return {index:Number(head[1]),current:Boolean(head[2]),title:inner.slice(0,split),url:inner.slice(split+2)};
}
function tabEntries(result){
 const text=(result.content||[]).filter(item=>item&&item.type==='text').map(item=>item.text).join('\n'),tabs=[];
 for(const line of text.split('\n')){const tab=parseTabLine(line);if(tab)tabs.push(tab);}
 return tabs;
}
function withoutTrailingSlash(value){return value.endsWith('/')?value.slice(0,-1):value;}
function sameUrl(left,right){return left===right||withoutTrailingSlash(left)===withoutTrailingSlash(right);}
// Exact URL first, then one trailing slash. Several matches are not guessed: the first can still be the wrong
// same-URL tab, and the later (current) check would pass. A title that belongs to exactly one of them tells them
// apart. No parsed list at all (the bridge-policy stand-in answers with JSON) stays unparsed so the raw index remains.
function matchTab(tabs,target){
 if(!tabs.length)return {kind:'unparsed'};
 if(!target||typeof target.url!=='string')return {kind:'missing'};
 const url=target.url;
 const exact=tabs.filter(tab=>tab.url===url);
 const chosen=exact.length?exact:tabs.filter(tab=>withoutTrailingSlash(tab.url)===withoutTrailingSlash(url));
 if(chosen.length===1)return {kind:'match',index:chosen[0].index};
 if(!chosen.length)return {kind:'missing'};
 const title=typeof target.title==='string'?target.title:undefined;
 const titled=title===undefined?[]:chosen.filter(tab=>tab.title===title);
 if(titled.length===1)return {kind:'match',index:titled[0].index,title};
 return {kind:'ambiguous'};
}
// Every path must be a regular file (not a symbolic link) whose real path is inside the workspace directory.
// Relative paths are read from the workspace directory, as Playwright MCP does. The checked real paths are what MCP receives.
async function workspaceFiles(paths){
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
function withoutRoots(params){const capabilities={...(params&&params.capabilities||{})};delete capabilities.roots;return {...params,capabilities};}
async function selectActiveTabForLease(leaseId){
 const selected=await control('validate',{leaseId});
 if(!Number.isInteger(selected.activeIndex)||selected.activeIndex<0)throw new Error(text('targetClosed'));
 // Populate Playwright MCP's lazy tab list before selecting an existing CDP target.
 const listing=await callChild('tools/call',{name:'browser_tabs',arguments:{action:'list'}},budgets.mcpInternalMs);
 if(listing.isError)throw new Error(text('tabsUnreadable'));
 const target=(selected.targets||[]).find(item=>item&&item.id===selected.activeTargetId);
 const matched=matchTab(tabEntries(listing),target);
 if(matched.kind==='ambiguous')throw new Error(text('ambiguousTab'));
 if(matched.kind==='missing')throw new Error(text('tabNotListed'));
 const selection=await callChild('tools/call',{name:'browser_tabs',arguments:{action:'select',index:matched.kind==='match'?matched.index:selected.activeIndex}},budgets.mcpInternalMs);
 if(selection.isError)throw new Error(text('selectionFailed',{error:(selection.content||[]).filter(item=>item.type==='text').map(item=>item.text).join('\n')}));
 if(matched.kind==='match'){
  const relisting=await callChild('tools/call',{name:'browser_tabs',arguments:{action:'list'}},budgets.mcpInternalMs);
  if(relisting.isError)throw new Error(text('tabsUnreadable'));
  const current=tabEntries(relisting).find(item=>item.current);
  if(!current||current.index!==matched.index||!sameUrl(current.url,target.url)||(matched.title!==undefined&&current.title!==matched.title))throw new Error(text('tabsChanged'));
 }
 return selected;
}
function extractResultText(result){
 return (result&&Array.isArray(result.content)?result.content:[]).filter(item=>item&&item.type==='text').map(item=>item.text).join('\n');
}
async function fetchLiveToolsFromGate(){
 try{
  const gateFile=join(dirname(dirname(metadataPath)),'gate.json');
  const gate=await readJson(gateFile,65536);
  const endpointUrl=new URL(gate.endpoint);
  if(endpointUrl.protocol!=='http:'||endpointUrl.hostname!=='127.0.0.1')return null;
  const response=await fetch(gate.endpoint+'/mcp/tools',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+gate.token},body:'{}',signal:AbortSignal.timeout(5000)});
  if(!response.ok)return null;
  const data=await response.json();
  return Array.isArray(data?.tools)?{tools:data.tools}:null;
 }catch{return null;}
}
async function ensureSessionMetadata(){
 try{return await awaitMetadata(lazyMode?1500:5000);}
 catch(error){
  if(!lazyMode||!error||error.code!=='ENOENT')throw error;
  await ensureWorkspaceStarted();
  return awaitMetadata(15000);
 }
}
async function callInProcessMcp(fresh,name,args){
 const timeoutMs=name==='browser_batch'&&Array.isArray(args?.steps)?Math.max(budgets.mcpCallMs+5000,args.steps.length*15000+30000):budgets.mcpCallMs+5000;
 const response=await fetch(fresh.endpoint+'/mcp/call',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+fresh.token},body:JSON.stringify({workspaceId:fresh.workspaceId,owner,pid:process.pid,name,arguments:args}),signal:AbortSignal.timeout(timeoutMs)});
 const data=await response.json();
 if(!response.ok)throw new Error(data?.error||text('callFailed'));
 return data;
}
async function handle(message){
 if(!message.method){child?.stdin.write(JSON.stringify(message)+'\n');return;}
 if(message.method==='initialize'){
  // Playwright MCP resolves and confines file names against its working directory, the workspace; not the client's roots.
  initializeParams=withoutRoots(message.params);
  if(lazyMode){
   send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:initializeParams?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'live-browser',version:'1.0.0'},instructions:serverInstructions}});
   return;
  }
  const fresh=await awaitMetadata(Number(process.env.PASEO_LIVE_BROWSER_BRIDGE_WAIT_MS)||20000);
  metadata=fresh;
  if(fresh.mcpMode==='inprocess'){
   send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:initializeParams?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'live-browser',version:'1.0.0'},instructions:serverInstructions}});
   return;
  }
  await launch(fresh);
  const result=await callChild(message.method,initializeParams,budgets.mcpCallMs);
  send({jsonrpc:'2.0',id:message.id,result:{...result,instructions:serverInstructions+'\n'+(result.instructions||'')}});return;
 }
 if(message.method==='notifications/roots/list_changed')return;
 if(message.method!=='tools/call'){
  if(message.method==='notifications/initialized'){
   initialized=true;
   if((lazyMode&&!child)||metadata?.mcpMode==='inprocess')return;
  }
  if(metadata?.mcpMode==='inprocess'){
   if(message.id!==undefined){
    if(message.method==='tools/list'){
     const live=await fetchLiveToolsFromGate();
     send({jsonrpc:'2.0',id:message.id,result:live||lazyIdleResults['tools/list']()});
    }else{
     send(Object.hasOwn(lazyIdleResults,message.method)
      ?{jsonrpc:'2.0',id:message.id,result:lazyIdleResults[message.method]()}
      :{jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Method not found'}});
    }
   }
   return;
  }
  // MCP clients probe and list (server/discover, tools/list, resources/list, ping…) when an Agent starts. Only a tool call
  // is real browser use, so while the browser is not running every other request is answered here instead of starting it
  // (which would also open the workspace tab).
  if(lazyMode&&!child){
   let running=false;
   let fresh=null;
   try{fresh=await readMetadata();running=true;}catch{}
   if(!running||fresh?.mcpMode==='inprocess'){
    if(fresh)metadata=fresh;
    if(message.id!==undefined){
     if(message.method==='tools/list'){
      const live=running&&fresh?.mcpMode==='inprocess'?await fetchLiveToolsFromGate():null;
      send({jsonrpc:'2.0',id:message.id,result:live||lazyIdleResults['tools/list']()});
     }else{
      send(Object.hasOwn(lazyIdleResults,message.method)
       ?{jsonrpc:'2.0',id:message.id,result:lazyIdleResults[message.method]()}
       :{jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Method not found'}});
     }
    }
    return;
   }
  }
  await ensureChild();
  if(message.id!==undefined){const result=await callChild(message.method,message.params,budgets.mcpCallMs);send({jsonrpc:'2.0',id:message.id,result:message.method==='tools/list'?toolCatalog(result):result});}
  else child.stdin.write(JSON.stringify(message)+'\n');
  return;
 }
 const name=message.params?.name;
 const args=message.params?.arguments||{};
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
  catch(error){refusal(message.id,error.message||text('dialogFailed'));}
  return;
 }
 if(name==='browser_diagnostics'||name==='browser_read_page'){
  try{if(lazyMode)await ensureChild();const value=await control(name==='browser_diagnostics'?'diagnostics':'read',{...args,toolName:name});send({jsonrpc:'2.0',id:message.id,result:textResult(value)});}
  catch(error){refusal(message.id,error.message||text('inspectionFailed'));}
  return;
 }
 if(name==='browser_profile'){
  try{if(lazyMode)await ensureChild();const value=await control('profile',{action:args.action||'list',profileName:args.name,reload:args.reload,toolName:name});send({jsonrpc:'2.0',id:message.id,result:textResult(value)});}
  catch(error){refusal(message.id,error.message||text('profileFailed'));}
  return;
 }
 if(name==='browser_downloads'){
  try{if(lazyMode)await ensureChild();const value=await control('downloads',{action:args.action||'list',filename:args.filename,destRelativePath:args.destRelativePath,toolName:name});send({jsonrpc:'2.0',id:message.id,result:textResult(value)});}
  catch(error){refusal(message.id,error.message||text('downloadsFailed'));}
  return;
 }
 if(name==='browser_batch'){
  const steps=args.steps;
  if(!Array.isArray(steps)||steps.length<1||steps.length>30){refusal(message.id,text('batchInvalid'));return;}
  for(const step of steps){
   if(!step||typeof step!=='object'||typeof step.tool!=='string'||!batchAllowedTools.has(step.tool)){refusal(message.id,text('batchUnsupportedTool',{name:String(step&&step.tool)}));return;}
   if(step.arguments!==undefined&&(typeof step.arguments!=='object'||step.arguments===null||Array.isArray(step.arguments))){refusal(message.id,text('batchInvalid'));return;}
  }
  const stopOnError=args.stopOnError!==false;
  let lease;
  try{
   await ensureChild();
   lease=await control('acquire',{write:true,toolName:'browser_batch'});
   const selected=await selectActiveTabForLease(lease.leaseId);
   const results=[];
   let failedAny=false;
   for(let index=0;index<steps.length;index++){
    const step=steps[index];
    let stepArgs=normalizeToolArgs(step.tool,step.arguments);
    let stepSnapOpts=null;
    if(step.tool==='browser_snapshot'){
     const extracted=extractSnapshotFilter(stepArgs);
     stepArgs=extracted.forwarded;stepSnapOpts=extracted.snapshotOpts;
    }
    const validated=await control('validate',{leaseId:lease.leaseId,...(step.tool==='browser_navigate'?{url:stepArgs.url}:{})});
    if(validated.activeTargetId!==selected.activeTargetId||validated.activeIndex!==selected.activeIndex)throw new Error(text('tabsChanged'));
    if(step.tool==='browser_navigate'){
     if(typeof validated.url!=='string')throw new Error(text('unconfirmedNavigation'));
     stepArgs={...stepArgs,url:validated.url};
    }
    const rawStepResult=await callChild('tools/call',{name:step.tool,arguments:stepArgs},budgets.mcpCallMs);
    const stepResult=stepSnapOpts&&rawStepResult.isError!==true?applySnapshotFilter(rawStepResult,stepSnapOpts):rawStepResult;
    const ok=stepResult.isError!==true;
    const rawText=extractResultText(stepResult);
    results.push({index,tool:step.tool,ok,output:rawText.length>4000?rawText.slice(0,4000)+'…':rawText});
    if(!ok){failedAny=true;if(stopOnError)break;}
    const delay=typeof step.delayMs==='number'&&Number.isFinite(step.delayMs)?Math.max(0,Math.min(10000,Math.floor(step.delayMs))):0;
    if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
   }
   let finalSnapshotText;
   const wantsFinalSnapshot=args.finalSnapshot===true||(args.finalSnapshot&&typeof args.finalSnapshot==='object'&&!Array.isArray(args.finalSnapshot));
   if(wantsFinalSnapshot&&!(failedAny&&stopOnError)){
    const validated=await control('validate',{leaseId:lease.leaseId});
    if(validated.activeTargetId!==selected.activeTargetId||validated.activeIndex!==selected.activeIndex)throw new Error(text('tabsChanged'));
    const snap=await callChild('tools/call',{name:'browser_snapshot',arguments:{}},budgets.mcpCallMs);
    const finalOpts=typeof args.finalSnapshot==='object'?extractSnapshotFilter(args.finalSnapshot).snapshotOpts:null;
    const filteredSnap=finalOpts&&snap.isError!==true?applySnapshotFilter(snap,finalOpts):snap;
    finalSnapshotText=extractResultText(filteredSnap);
   }
   await control('release',{leaseId:lease.leaseId,failed:failedAny});lease=undefined;
   const payload={ok:!failedAny,completedSteps:results.length,totalSteps:steps.length,steps:results,...(finalSnapshotText!==undefined?{finalSnapshot:finalSnapshotText}:{})};
   send({jsonrpc:'2.0',id:message.id,result:{...(failedAny?{isError:true}:{}),content:[{type:'text',text:JSON.stringify(payload,null,2)}]}});
  }catch(error){refusal(message.id,error instanceof Error?error.message:text('callFailed'));}
  finally{if(lease)await control('release',{leaseId:lease.leaseId,failed:true}).catch(()=>{});}
  return;
 }
 if(name==='browser_close'||name==='browser_install'){refusal(message.id,text('panelManaged'));return;}
 if(unsafeTools.has(name)){refusal(message.id,text('unsafeTool'));return;}
 if(!readonlyTools.has(name)&&!writeTools.has(name)){refusal(message.id,text('unsupportedTool',{name:String(name)}));return;}
 if(name==='browser_network_request'&&!responseParts.has(args.part)){refusal(message.id,text('requestDetailsBlocked'));return;}
 const write=!readonlyTools.has(name)&&!(name==='browser_tabs'&&args.action==='list');
 let lease;
 try{
  await ensureChild();
  let forwarded=normalizeToolArgs(name,args);
  let snapshotOpts=null;
  if(name==='browser_snapshot'){
   const extracted=extractSnapshotFilter(forwarded);
   forwarded=extracted.forwarded;snapshotOpts=extracted.snapshotOpts;
  }
  if(fileTools.has(name)&&forwarded.paths!==undefined)forwarded={...forwarded,paths:await workspaceFiles(forwarded.paths)};
  let tabId=args.tabId;
  if(name==='browser_tabs'&&['select','close'].includes(args.action)&&args.index!==undefined&&!tabId){
   if(!Number.isInteger(args.index)||!tabSnapshot.has(args.index))throw new Error(text('unconfirmedTabIndex'));
   tabId=tabSnapshot.get(args.index);
  }
  // The server checks the address with the panel's rules and returns the normalized one; MCP only ever gets that.
  lease=await control('acquire',{write,toolName:name,...(name==='browser_navigate'?{url:args.url}:{}),...(name==='browser_tabs'?{tabAction:args.action}:{}),...(tabId?{tabId}:{}),createTab:name==='browser_tabs'&&args.action==='new',closeTab:name==='browser_tabs'&&args.action==='close'});
  if(name==='browser_navigate'){if(typeof lease.url!=='string')throw new Error(text('unconfirmedNavigation'));forwarded={...forwarded,url:lease.url};}
  if(name==='browser_tabs'){
   const result=await control('tabs',{leaseId:lease.leaseId,action:args.action,tabId,url:args.url});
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
 let value;try{value=JSON.parse(line);}catch{return;}
 // Replies to child-initiated requests must not sit behind the request waiting on them.
 if(!value.method){child?.stdin.write(JSON.stringify(value)+'\n');return;}
 queue=queue.then(()=>handle(value)).catch(error=>{if(value.id!==undefined)send({jsonrpc:'2.0',id:value.id,error:{code:-32603,message:error.message}});});
});
async function shutdown(){if(ending)return;ending=true;stopChildReaper();child?.kill('SIGTERM');await control('disconnect').catch(()=>{});input.close();}
input.on('close',()=>{void shutdown();});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{void shutdown().finally(()=>process.exit(0));});
`;
