import { onTextChange } from '../shared/i18n';
import { t } from '../shared/text';
import { spawn, type ChildProcess } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import type { BrowserConnection as Browser, BrowserContext, BrowserCookie, BrowserDownload, BrowserPage as Page, BrowserCDPSession, BrowserDialog as PageDialog, BrowserFrame, BrowserStorageState } from './browser-types';
import { browserSettingsSchema, readPageInputSchema, type BrowserAction, type BrowserFrameQuality, type BrowserFrameResult, type BrowserSession, type BrowserSettings, type BrowserHealth, type BrowserReading, type BrowserReadInput, type BrowserActivity, type BrowserTarget, type BrowserDialog, type BrowserDevicePreset, type BrowserOrphan, type BrowserInputEvent, type BrowserInputRequest, type BrowserInputResult } from '../shared/browser';
import { DEFAULT_RUNTIME_SETTINGS, resolveHomeUrl, type BrowserEngine, type ProfileMode } from '../shared/fork-settings';
import { bridgeScript, bridgeMessages } from './bridge-source';
import { needsManualControl, temporaryHandoff, type Handoff } from './handoff';
import { BrowserTasks } from './browser-task';
import { ControlGate, controlSocketPath } from './gate';
import { maintainArtifacts } from './artifacts';
import { readPageContent } from './reading';
import { BrowserActivityLog, type ActivityPage } from './activity';
import { applyDeviceEmulation } from './device-emulation';
import { DEVICE_PRESETS } from '../shared/devices';
import { STALE_CONFIRMATION, assertManualTarget, needsManualTarget } from './manual-target';
import { captureBrowserFrame, frameScale, type FrameLimits } from './frame';
import type { FrameFeedback, FrameStreamInput } from '../shared/screencast';
import { StreamPacing } from './stream-pacing';
import { FrameOutbox } from './frame-outbox';
import { contentRevision, sessionRevision } from './revision';
import { fitPageWidth } from './page-fit';
import { browserEngineFromEnv, browserProxy, browserSandboxMode, chromiumArguments, chromiumEnvironment, adoptLegacyData, defaultDataRoot, defaultRuntimeRoot, fullChromiumExecutables, headlessShellExecutable, isHeadlessShellPath, missingChromium, missingRuntime, systemChromeCandidates, type SandboxMode } from './runtime';
import { BUDGETS, withTimeout, type Budgets } from './budgets';
import { normalizeNavigationUrl, restorableUrl, withoutCredentials } from './navigation';
import { ensurePrivateDirectory, readPrivateJson } from './private-files';
import { watchDialogs, type DialogWatch, type WatchedDialog } from './dialog-watch';
import { isBrowserCommandLine, ownedCommandLineScript, powershell, type PowerShell } from './windows-process';
import { runBatch, validateBatch } from './mcp-steps';
import { BATCH_ALLOWED_TOOLS, FILE_TOOLS, InProcessMcpHost, READONLY_TOOLS, RESPONSE_PARTS, UNSAFE_TOOLS, WRITE_TOOLS, applySnapshotFilter, createWorkspaceScopedContext, extractSnapshotFilter, getLiveToolCatalog, normalizeMcpToolArgs, type McpToolResult } from './inprocess-mcp';

export { normalizeNavigationUrl } from './navigation';
type PlaywrightRuntime={chromium:{connectOverCDP(endpoint:string,options?:{timeout?:number}):Promise<Browser>;executablePath():string}};
/**
 * expiresAt: revoked when not renewed in time. operation: an Agent tab change in progress; the lease outlives it.
 * sensitive: a read that can carry what the user types or sends while in control (see MANUAL_REFUSED_READS).
 */
type Lease={id:string;owner:string;pid:number;write:boolean;sensitive:boolean;interrupted?:boolean;batch?:AbortController;targetId:string|null;epoch:number;activityId:string;activityTargetId:string|null;expiresAt:number;operation?:Promise<void>};
/** The Chromium that is running: whether its sandbox is on, and why not. */
type SandboxState={enabled:boolean;mode:SandboxMode;fallbackReason?:string};
type SavedTab={url:string;demo:boolean;pinned:boolean;active:boolean};
/**
 * loaderId: the main frame's current document; a same-document navigation (history API, fragment) keeps it.
 * frames: the document of every child frame in the tab's own renderer process (frame id → loaderId), to notice a frame that
 * loads a new one. remote: frames in another process (site isolation), each watched through a CDP session on its own target,
 * with the loaders of the frames in it; remoteChecks: such sessions being set up.
 * opened: how often the page replaced its own document in place (document.open(), a javascript: URL), part of documentScope.
 * replaced: frames whose document.open() was just handled, so the 'init' lifecycle event that follows is not counted again.
 * commits: called when the main frame commits a new document (a pending screenshot must start again).
 */
type RemoteFrame={cdp:BrowserCDPSession;frames:Map<string,string>;replaced:Set<string>};
type PageState={documentKey?:string;loaderId?:string;mainFrameId?:string;opened:number;frames:Map<string,string>;replaced:Set<string>;remote:Map<BrowserFrame,RemoteFrame>;remoteChecks:Set<Promise<void>>;commits:Set<()=>void>;url:string;title:string;demo:boolean;pinned:boolean;httpStatus:number|null;requestFailure:string|null};
type FrameTree={frame:{id?:string;loaderId:string;url:string;urlFragment?:string};childFrames?:FrameTree[]};
/** Frame id → loader for every frame in these trees. */
function loadersIn(nodes:FrameTree[]|undefined,into=new Map<string,string>()):Map<string,string>{for(const node of nodes??[]){if(node.frame.id&&node.frame.loaderId)into.set(node.frame.id,node.frame.loaderId);loadersIn(node.childFrames,into);}return into;}
type ControlInput={workspaceId?:string;workspaceDirectory?:string;owner?:string;pid?:number;write?:boolean;leaseId?:string;tabId?:string;tabIndex?:number;createTab?:boolean;closeTab?:boolean;mode?:string;selector?:string;query?:string;maxChars?:number;action?:string;output?:unknown;profileName?:string;reload?:boolean;filename?:string;destRelativePath?:string;url?:unknown;toolName?:string;tabAction?:string;failed?:boolean;dialogId?:string;accept?:boolean;promptText?:string;name?:string;arguments?:Record<string,unknown>;holdId?:string;taskParent?:string;workerId?:string};
/** label: the workspace's name when it was last seen, so its leftovers stay recognisable after the workspace is gone. */
type SavedState={version:2;desiredRunning:boolean;mode:BrowserSession['mode'];width:number;height:number;tabs:SavedTab[];settings:BrowserSettings;recoveryCount:number;lastRecoveredAt:number|null;lastFailure:string|null;recoveryAttempts:number[];devicePreset?:BrowserDevicePreset|'custom';label?:string|null;profileName?:string;forkedFrom?:string|null};
/** One shared native Chromium instance per named profile (e.g. "default"). Multiple workspaces share it via isolated tab groups. */
type ProfileRuntime={
 profileName:string;profileDir:string;child:ChildProcess;browser:Browser;context:BrowserContext;
 cdpEndpoint:string;wsEndpoint:string;browserVersion:string;sandbox:SandboxState;generation:number;stopping:boolean;
 workspaces:Set<string>;tabOwners:Map<string,string>;pageOwners:WeakMap<Page,string>;
 pendingOwner:string|null;newPageTail:Promise<void>;claimedInitialPage:boolean;dialogWatch?:DialogWatch;
};
type LiveSession={
 handoff?:Handoff;manualSince?:number;workerNeedsReview?:boolean;
 workspaceId:string;status:BrowserSession['status'];mode:BrowserSession['mode'];width:number;height:number;agentId:string|null;error:string|null;
 runtime?:ProfileRuntime;isolatedContext?:BrowserContext;scopedContext?:BrowserContext;pageEmitter:EventEmitter;mcpHost?:InProcessMcpHost;
 browser?:Browser;context?:BrowserContext;child?:ChildProcess;cdpEndpoint?:string;
 pages:Map<string,Page>;pageState:Map<string,PageState>;pendingPages:Map<Page,Promise<string>>;trackTail:Promise<void>;activeId:string|null;
 starting?:Promise<void>;loading?:Promise<void>;tail:Promise<void>;persistTail:Promise<void>;loaded:boolean;desiredRunning:boolean;settings:BrowserSettings;savedTabs:SavedTab[];
 frameTask?:Promise<BrowserFrameResult['frame']>;resizing?:Promise<void>;lastFrame?:NonNullable<BrowserFrameResult['frame']>;frameKey?:string;frameTabId?:string;
 leases:Map<string,Lease>;controlPending:boolean;manualOps:number;stopping:boolean;generation:number;epoch:number;health:BrowserHealth|null;uptimeStart:number|null;lastActiveAt:number;
 token:Buffer|null;sandbox:SandboxState|null;viewRevision:string;devicePreset:BrowserDevicePreset|'custom';deviceWidth:number;deviceHeight:number;pageCdp:Map<string,BrowserCDPSession>;viewers:Map<string,number>;dialog:BrowserDialog|null;dialogHandle?:PageDialog;pendingDialogs:Map<string,{snapshot:BrowserDialog;handle:PageDialog;watched?:boolean}>;dialogWaiters:Set<()=>void>;agentAvailability?:BrowserSession['agentAvailability'];
 /** dialogWatch: see dialog-watch.ts. watchedDialogs: the dialog it last saw open in each target; watched pending dialogs came from it. */
 dialogWatch?:DialogWatch;watchedDialogs:Map<string,WatchedDialog>;
 /**
  * inputEpoch: bumped by everything that ends a viewer's live input stream (Agent turns, dialogs, tab changes, a new document
  * in any frame, another viewer's input). inputStream: who sent live input last, and its last batch. inputSeqs: the last
  * batch of each recent viewer, so a viewer's older batch is refused even after another viewer typed in between.
  * inputSeqFloor: the highest last batch of viewers dropped from inputSeqs; a viewer not remembered must send above it.
  */
 inputEpoch:number;inputStream:{viewerId:string;seq:number}|null;inputSeqs:Map<string,number>;inputSeqFloor:number;browserVersion:string;label:string|null;
 activity:BrowserActivityLog;recoveryCount:number;lastRecoveredAt:number|null;lastFailure:string|null;recoveryAttempts:number[];recoveryTimer?:ReturnType<typeof setTimeout>;
 persistTimer?:ReturnType<typeof setTimeout>;profileName?:string;forkedFrom:string|null;pendingForkCookies?:BrowserCookie[];artifactTask?:Promise<void>;artifactBytes:number;artifactCount:number;cleanedArtifacts:number;
};
/** budgets, now and powershell exist for tests: shorter limits, an injected clock for lease expiry and a stand-in for PowerShell (the Windows process check). */
const BLANK_PAGE='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title></title>';
export type BrowserManagerOptions={runtimeRoot?:string;dataRoot?:string;executablePath?:string;engine?:BrowserEngine;profileMode?:ProfileMode;homeUrl?:string;idleTimeoutMs?:number;maxConcurrentBrowsers?:number;maintenanceIntervalMs?:number;budgets?:Partial<Budgets>;now?:()=>number;powershell?:PowerShell};
export type BrowserDiagnostics={session:BrowserSession;checks:{name:string;status:'ok'|'warning'|'error';detail:string}[];health:BrowserHealth};
const DEFAULT_SETTINGS:BrowserSettings={autoRecover:true,maxTabs:20,maxArtifactMB:256,artifactMaxAgeHours:48};
/** Saved state equal to what a new session starts with: no tabs, not running, default mode, size, settings and Profile. */
export function isFreshState(saved:Partial<SavedState>):boolean{
 const settings=saved.settings as Record<string,unknown>|undefined;
 return saved.version===2&&saved.desiredRunning===false&&Array.isArray(saved.tabs)&&saved.tabs.length===0&&saved.mode==='manual'
  &&saved.width===1120&&saved.height===720&&(saved.devicePreset===undefined||saved.devicePreset==='custom')
  &&!!settings&&Object.keys(settings).length===Object.keys(DEFAULT_SETTINGS).length&&Object.entries(DEFAULT_SETTINGS).every(([key,value])=>settings[key]===value)
  &&!saved.recoveryCount&&saved.lastFailure==null&&saved.profileName===undefined&&!saved.forkedFrom;
}
const FRAME_QUALITY:Record<BrowserFrameQuality,{quality:number;cache:number}>={smooth:{quality:55,cache:80},balanced:{quality:75,cache:120},sharp:{quality:90,cache:180}};
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
/** How long a dialog seen by the dialog watch waits for Playwright's own report, and at most for pages still being tracked, before the watch's is shown (watchedDialogOpened). */
const WATCHED_DIALOG_MS=1000,WATCHED_DIALOG_TRACKING_MS=5000;
const safeId=(id:string)=>{if(!/^[A-Za-z0-9_-]{1,120}$/.test(id))throw new Error(t('serverError.invalidWorkspace'));return id;};
/** A message without page addresses: any `scheme://…` (query, fragment and redirect target included) becomes [网页地址]. */
export const withoutAddresses=(error:unknown)=>(error instanceof Error?error.message:String(error??'')).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi,()=>t('serverError.redactedAddress'))||t('serverError.operationFailed');
/** An error as the panel, the Agent and saved state see it: common failures in words, page addresses replaced, at most 220 characters. */
export const safeFailure=(error:unknown)=>{
 const text=error instanceof Error?error.message:String(error??'');
 if(/ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN/i.test(text))return t('serverError.dnsFailed');
 if(/CERT_|SSL_|TLS|certificate/i.test(text))return t('serverError.tlsFailed');
 if(/timed? ?out|Timeout/i.test(text))return t('serverError.connectionTimeout');
 if(/ERR_CONNECTION|ECONN|ENETUNREACH|ERR_INTERNET|ERR_PROXY/i.test(text))return t('serverError.networkFailed');
 return withoutAddresses(text).slice(0,220);
};
const AGENT_ID=/^[A-Za-z0-9._:-]{1,128}$/;
/**
 * Playwright MCP reads that can carry what the user types or sends while in control: the page structure (its accessibility
 * snapshots show the values of form fields, password fields included), network requests and console messages. While the user
 * is in control they are refused like writes, decided here by tool name, so an Agent session still running an older bridge is
 * covered too. Screenshots, the plugin's reader (form fields left out) and diagnostics stay allowed.
 */
const MANUAL_REFUSED_READS=new Set(['browser_snapshot','browser_find','browser_wait_for','browser_network_requests','browser_network_request','browser_console_messages']);
const MANUAL_READ=()=>t('serverError.manualRead');
const sandboxFailure=(log:string)=>/No usable sandbox/i.test(log)?t('runtime.sandboxUnavailable'):/Running as root/i.test(log)?t('runtime.sandboxRoot'):t('runtime.sandboxStartFailed');

const DEFAULT_PROFILE_NAME='default',ISOLATED_PROFILE_NAME='isolated';
const PROFILE_NAME_RE=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function normalizeProfileName(raw:unknown):string{
 const name=typeof raw==='string'?raw.trim():'';
 if(!PROFILE_NAME_RE.test(name))throw new Error('Invalid profile name: use 1-64 letters, digits, ".", "_" or "-".');
 return name;
}

export class BrowserManager{
 readonly tasks=new BrowserTasks(this);
 readonly runtimeRoot:string;readonly dataRoot:string;readonly bridgePath:string;readonly socketPath:string;readonly sharedStatePath:string;readonly profilesDir:string;
 private stopText:()=>void;
 private sessions=new Map<string,LiveSession>();private runtimes=new Map<string,ProfileRuntime>();private runtimeStarts=new Map<string,Promise<ProfileRuntime>>();private runtimeGeneration=0;private ssoHolds=new Map<string,{profileName:string;timer:ReturnType<typeof setTimeout>}>();
 private gate?:ControlGate;private gateStarting?:Promise<void>;private readonly adoptsLegacyData:boolean;
 private retired=new Set<string>();private retiring=new Map<string,Promise<void>>();
 private disposed=false;private runtime?:PlaywrightRuntime;private executableOverride?:string;private engine:BrowserEngine;private profileMode:ProfileMode;private homeUrl:string;
 private idleTimeoutMs:number;private maxConcurrentBrowsers:number;private maintenanceIntervalMs:number;private lastArtifactCleanAt=0;private sweepTask?:Promise<{hibernated:number;evicted:number}>;
 private maintenanceTimer?:ReturnType<typeof setInterval>;private restoring?:Promise<void>;
 private readonly budgets:Budgets;private readonly now:()=>number;private readonly powershell:PowerShell;
 /** Workspace directories from the daemon, for session.json: the bridge confines file uploads to them. */
 private workspaceDirectories=new Map<string,string>();
 /** Workspace names from the daemon, saved with the state so a gone workspace's leftovers can be told apart. */
 private workspaceLabels=new Map<string,string>();
 /** In automatic mode, set once Chromium failed to start with its sandbox and started without it on this host. */
 private sandboxUnavailable:string|null=null;
 private agentActivityListeners=new Set<(event:{workspaceId:string;generation:number})=>void>();
 private readonly streams=new Map<string,{accept:(feedback:FrameFeedback)=>boolean;stop:()=>void}>();
 frameFeedback(input:FrameFeedback):boolean{
  return this.streams.get(input.streamId)?.accept(input)??false;
 }
 private screencastWakers=new Map<string,Set<()=>void>>();
 private wakeScreencast(workspaceId:string):void{
  for(const wake of [...(this.screencastWakers.get(workspaceId)??[])]){try{wake();}catch{}}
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
 constructor(options:BrowserManagerOptions={}){
  this.stopText=onTextChange(()=>{for(const session of this.sessions.values()){session.health=null;void this.writeMetadata(session).catch(()=>{});}});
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
  if(lifecycleChanged&&!this.disposed)void this.sweepIdleSessions().catch(()=>{});
 }
 /** Load the configured homepage (default Google); with no usable homepage the tab stays blank. */
 private async loadNewTabPage(session:LiveSession,page:Page,id:string):Promise<void>{
  const state=session.pageState.get(id);
  const rawHome=resolveHomeUrl(this.homeUrl);
  if(rawHome){
   try{
    const safeUrl=normalizeNavigationUrl(rawHome);
    if(state)state.demo=false;
    session.health=null;
    await page.goto(safeUrl,{waitUntil:'commit',timeout:15000});
    return;
   }catch(error){
    if(state)state.requestFailure=safeFailure(error);
    session.lastFailure=safeFailure(error);
   }
  }
  await page.goto('about:blank').catch(()=>{});
  // The viewport tag keeps a blank tab at device width under mobile emulation, as a real homepage would be.
  await page.setContent(BLANK_PAGE,{waitUntil:'domcontentloaded'}).catch(()=>{});
  if(state)state.demo=true;
 }
 private isHomeUrl(raw:string):boolean{
  const home=resolveHomeUrl(this.homeUrl);if(!home)return false;
  try{const a=new URL(home),b=new URL(raw);return a.origin===b.origin&&a.pathname===b.pathname;}catch{return false;}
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
   if(session.status==='running'&&!session.stopping)void this.writeMetadata(session).catch(()=>{});
  }
 }
 metadataPath(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'session.json');}
 private statePath(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'state.json');}
 private artifactDir(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'artifacts');}
 downloadsDir(workspaceId:string):string{return path.join(this.dataRoot,safeId(workspaceId),'downloads');}
 private session(workspaceId:string,allowRetired=false):LiveSession{
  safeId(workspaceId);if(this.retired.has(workspaceId)&&!allowRetired)throw new Error(t('serverError.workspaceArchived'));let session=this.sessions.get(workspaceId);
  if(!session){session={workspaceId,status:'idle',mode:'manual',width:1120,height:720,agentId:null,error:null,pageEmitter:new EventEmitter(),pages:new Map(),pageState:new Map(),pendingPages:new Map(),trackTail:Promise.resolve(),activeId:null,tail:Promise.resolve(),persistTail:Promise.resolve(),loaded:false,desiredRunning:false,settings:{...DEFAULT_SETTINGS},savedTabs:[],leases:new Map(),controlPending:false,manualOps:0,stopping:false,generation:0,epoch:0,health:null,uptimeStart:null,lastActiveAt:0,token:null,sandbox:null,viewRevision:randomUUID(),devicePreset:'custom',deviceWidth:1120,deviceHeight:720,pageCdp:new Map(),viewers:new Map(),dialog:null,pendingDialogs:new Map(),dialogWaiters:new Set(),watchedDialogs:new Map(),inputEpoch:0,inputStream:null,inputSeqs:new Map(),inputSeqFloor:0,browserVersion:'',label:null,activity:new BrowserActivityLog(),recoveryCount:0,lastRecoveredAt:null,lastFailure:null,recoveryAttempts:[],forkedFrom:null,artifactBytes:0,artifactCount:0,cleanedArtifacts:0};this.sessions.set(workspaceId,session);}return session;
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
    if(await this.ownedProcessId(id))active.add(id);
   }));
  }
  // A browser may have started during the filesystem check.
  for(const id of this.activeWorkspaceIds())active.add(id);
  return [...active];
 }
 private touch(session:LiveSession):void{session.lastActiveAt=this.now();}
 private isHibernated(session:LiveSession):boolean{return session.status==='idle'&&session.desiredRunning&&!session.starting&&!session.recoveryTimer;}
 private isSessionProtected(session:LiveSession):boolean{return this.tasks.busy(session.workspaceId)||this.agentBusy(session)||this.viewerCount(session)>0||session.manualOps>0||Boolean(session.starting)||session.stopping;}
 private async hibernateSession(session:LiveSession):Promise<boolean>{
  if(this.disposed||session.status!=='running'||this.isSessionProtected(session))return false;
  try{await this.stopSession(session,true);return true;}catch{return false;}
 }
 /** Hibernate least-recently-used idle browsers when running count exceeds maxConcurrentBrowsers. */
 async enforceConcurrencyCap(excludeWorkspaceId?:string):Promise<number>{
  if(this.disposed||this.maxConcurrentBrowsers<=0)return 0;
  const active=[...this.sessions.values()].filter(s=>s.workspaceId!==excludeWorkspaceId&&!s.stopping&&(s.status==='running'||Boolean(s.starting)));
  const limit=excludeWorkspaceId?this.maxConcurrentBrowsers-1:this.maxConcurrentBrowsers;
  const excess=active.length-limit;
  if(excess<=0)return 0;
  const victims=active.filter(s=>s.status==='running'&&!this.isSessionProtected(s)).sort((a,b)=>a.lastActiveAt-b.lastActiveAt);
  let evicted=0;
  for(const victim of victims){
   if(evicted>=excess||this.disposed)break;
   if(await this.hibernateSession(victim))evicted++;
  }
  return evicted;
 }
 /** Hibernate idle running browsers past idleTimeoutMs, then enforce the LRU concurrency cap. */
 async sweepIdleSessions():Promise<{hibernated:number;evicted:number}>{
  if(this.disposed)return {hibernated:0,evicted:0};
  if(this.sweepTask)return this.sweepTask;
  this.sweepTask=(async()=>{
   let hibernated=0;
   if(this.idleTimeoutMs>0){
    const now=this.now();
    for(const session of [...this.sessions.values()]){
     if(this.disposed)break;
     if(session.status!=='running'||this.isSessionProtected(session))continue;
     if(session.lastActiveAt>0&&now-session.lastActiveAt>=this.idleTimeoutMs){
      if(await this.hibernateSession(session))hibernated++;
     }
    }
   }
   const evicted=await this.enforceConcurrencyCap();
   return {hibernated,evicted};
  })();
  try{return await this.sweepTask;}finally{this.sweepTask=undefined;}
 }
 private activityPage(session:LiveSession,tabId:string|null):ActivityPage{
  const page=tabId?session.pages.get(tabId):undefined,info=tabId?session.pageState.get(tabId):undefined;
  return {tabId,pageTitle:info?.title??'',pageUrl:page&&!page.isClosed()?page.url():info?.url??''};
 }
 private async finishActivity(session:LiveSession,id:string,failed:boolean,tabId:string|null):Promise<void>{
  const page=tabId?session.pages.get(tabId):undefined,info=tabId?session.pageState.get(tabId):undefined;
  let metadata:ActivityPage|undefined;
  if(page&&!page.isClosed()){
   metadata=this.activityPage(session,tabId);let timer:ReturnType<typeof setTimeout>|undefined;
   try{metadata.pageTitle=await Promise.race([page.title().catch(()=>metadata!.pageTitle),new Promise<string>(resolve=>{timer=setTimeout(()=>resolve(metadata!.pageTitle),200);})]);}finally{if(timer)clearTimeout(timer);}
  }else if(info)metadata=this.activityPage(session,tabId);
  session.activity.finish(id,failed,metadata);
 }
 private async load(session:LiveSession):Promise<void>{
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
 private rememberTabs(session:LiveSession):void{
  if(!session.pages.size)return;
  session.savedTabs=[...session.pages.entries()].flatMap(([id,page])=>{if(page.isClosed())return [];const state=session.pageState.get(id),url=restorableUrl(page.url());return url||state?.demo?[{url:url??'about:blank',demo:!url,pinned:state?.pinned??false,active:id===session.activeId}]:[];});
 }
 private async persist(session:LiveSession):Promise<void>{
  if(session.persistTimer){clearTimeout(session.persistTimer);session.persistTimer=undefined;}
  if(!session.stopping)this.rememberTabs(session);
  session.label=this.workspaceLabels.get(session.workspaceId)??session.label;
  const saved:SavedState={version:2,desiredRunning:session.desiredRunning,mode:session.mode,width:session.deviceWidth,height:session.deviceHeight,devicePreset:session.devicePreset,tabs:session.savedTabs,settings:session.settings,recoveryCount:session.recoveryCount,lastRecoveredAt:session.lastRecoveredAt,lastFailure:session.lastFailure,recoveryAttempts:session.recoveryAttempts,label:session.label,...(session.profileName?{profileName:session.profileName}:{}),...(session.forkedFrom?{forkedFrom:session.forkedFrom}:{})};
  const content=JSON.stringify(saved)+'\n';const operation=session.persistTail.then(()=>this.atomicPrivate(this.statePath(session.workspaceId),content));session.persistTail=operation.catch(()=>{});await operation;
 }
 private schedulePersist(session:LiveSession):void{
  if(this.disposed||session.stopping||session.status==='starting'||session.status==='recovering')return;
  if(session.persistTimer)clearTimeout(session.persistTimer);session.persistTimer=setTimeout(()=>{session.persistTimer=undefined;void this.persist(session).catch(()=>{});},250);session.persistTimer.unref?.();
 }
 private playwright():PlaywrightRuntime{
  if(!this.runtime){
   const load=createRequire(path.join(this.runtimeRoot,'package.json'));
   try{this.runtime=load('playwright') as PlaywrightRuntime;}catch(error){if((error as NodeJS.ErrnoException).code==='MODULE_NOT_FOUND')throw new Error(missingRuntime(this.runtimeRoot));throw error;}
  }
  return this.runtime;
 }
 private async findSystemChrome():Promise<string|null>{
  for(const candidate of systemChromeCandidates())try{await access(candidate);return candidate;}catch{}
  return null;
 }
 private async findPlaywrightFullChromium():Promise<string|null>{
  const defaultCaches=[path.join(homedir(),'.cache/ms-playwright')];
  if(process.platform==='win32'&&process.env.LOCALAPPDATA)defaultCaches.unshift(path.join(process.env.LOCALAPPDATA,'ms-playwright'));
  const relatives=fullChromiumExecutables();
  if(!relatives.length)return null;
  for(const cache of process.env.PLAYWRIGHT_BROWSERS_PATH?[process.env.PLAYWRIGHT_BROWSERS_PATH]:defaultCaches){
   const builds=(await readdir(cache).catch(()=>[])).filter(item=>/^chromium-\d+$/.test(item)).sort((a,b)=>Number(b.split('-').at(-1))-Number(a.split('-').at(-1)));
   for(const build of builds)for(const rel of relatives){const file=path.join(cache,build,rel);try{await access(file);return file;}catch{}}
  }
  return null;
 }
 private async findHeadlessShell():Promise<string|null>{
  const defaultCaches=[path.join(homedir(),'.cache/ms-playwright')];
  if(process.platform==='win32'&&process.env.LOCALAPPDATA)defaultCaches.unshift(path.join(process.env.LOCALAPPDATA,'ms-playwright'));
  const shell=headlessShellExecutable();
  if(shell)for(const cache of process.env.PLAYWRIGHT_BROWSERS_PATH?[process.env.PLAYWRIGHT_BROWSERS_PATH]:defaultCaches){
   const builds=(await readdir(cache).catch(()=>[])).filter(item=>/^chromium_headless_shell-\d+$/.test(item)).sort((a,b)=>Number(b.split('-').at(-1))-Number(a.split('-').at(-1)));
   for(const build of builds){const file=path.join(cache,build,shell);try{await access(file);return file;}catch{}}
  }
  return null;
 }
 private async resolveExecutable():Promise<{path:string;headlessNew:boolean}>{
  if(this.executableOverride){try{await access(this.executableOverride);}catch{throw new Error(t('runtime.executableMissing'));}return {path:this.executableOverride,headlessNew:!isHeadlessShellPath(this.executableOverride)};}
  if(this.engine==='system-chrome'){
   const chrome=await this.findSystemChrome();if(chrome)return {path:chrome,headlessNew:true};
   const full=await this.findPlaywrightFullChromium();if(full)return {path:full,headlessNew:true};
   const shell=await this.findHeadlessShell();if(shell)return {path:shell,headlessNew:false};
  }else if(this.engine==='full-chromium'){
   const full=await this.findPlaywrightFullChromium();if(full)return {path:full,headlessNew:true};
   const chrome=await this.findSystemChrome();if(chrome)return {path:chrome,headlessNew:true};
   const shell=await this.findHeadlessShell();if(shell)return {path:shell,headlessNew:false};
  }else{
   const shell=await this.findHeadlessShell();if(shell)return {path:shell,headlessNew:false};
  }
  const file=this.playwright().chromium.executablePath();try{await access(file);}catch{throw new Error(missingChromium());}return {path:file,headlessNew:!isHeadlessShellPath(file)};
 }
 private async executable():Promise<string>{return (await this.resolveExecutable()).path;}
 private async atomicPrivate(file:string,content:string):Promise<void>{const directory=path.dirname(file);await ensurePrivateDirectory(directory,directory===this.dataRoot?t('runtime.dataDirectory'):t('runtime.workspaceDirectory'));const tmp=`${file}.${randomUUID()}.tmp`;await writeFile(tmp,content,{mode:0o600});await rename(tmp,file);await chmod(file,0o600);}
 /** session.json: everything the Agent bridge needs, with a token that only works for this workspace's browser. */
 private async writeMetadata(session:LiveSession):Promise<void>{
  if(!session.cdpEndpoint||!this.gate||!session.token)return;
  const profileDir=session.runtime?.profileDir??this.profileDataDir(this.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.effectiveProfileName(session));
  const inprocessAvailable=await access(path.join(this.runtimeRoot,'node_modules/@playwright/mcp/index.js')).then(()=>true,()=>false);
  await this.atomicPrivate(this.metadataPath(session.workspaceId),JSON.stringify({version:2,...(inprocessAvailable?{mcpMode:'inprocess'}:{}),text:bridgeMessages(),workspaceId:session.workspaceId,token:session.token.toString('hex'),cdpEndpoint:session.cdpEndpoint,profileDir,mcpCli:path.join(this.runtimeRoot,'node_modules/@playwright/mcp/cli.js'),artifactDir:this.artifactDir(session.workspaceId),workspaceDirectory:this.workspaceDirectories.get(session.workspaceId)??null,browserPid:session.child?.pid,epoch:session.epoch})+'\n');
 }
 private async ensureGate():Promise<void>{
  if(this.disposed)throw new Error(t('serverError.pluginClosing'));if(this.gate)return;if(this.gateStarting)return this.gateStarting;
  this.gateStarting=(async()=>{
   if(this.adoptsLegacyData)await adoptLegacyData(this.runtimeRoot,this.dataRoot);
   await ensurePrivateDirectory(this.dataRoot,t('runtime.dataDirectory'));
   const gate=new ControlGate(this.socketPath);await gate.start((request,response)=>{void this.handleControl(request,response);});this.gate=gate;
   await this.atomicPrivate(this.bridgePath,bridgeScript(this.runtimeRoot,this.budgets));
   this.lastArtifactCleanAt=this.now();
   this.maintenanceTimer=setInterval(()=>{
    void this.sweepIdleSessions().catch(()=>{});
    if(this.now()-this.lastArtifactCleanAt>=5*60_000){
     this.lastArtifactCleanAt=this.now();
     for(const session of this.sessions.values())void this.cleanArtifacts(session).catch(()=>{});
    }
   },this.maintenanceIntervalMs);this.maintenanceTimer.unref?.();
  })();try{await this.gateStarting;}finally{this.gateStarting=undefined;}
 }
 /** A lease ends when its bridge process is gone or when it was not renewed in time, but never while a tab change it started still runs. */
 private purgeLeases(session:LiveSession):void{
  const now=this.now();
  for(const [id,lease]of session.leases){
   if(lease.operation)continue;
   let gone=lease.expiresAt<=now;
   if(!gone){try{process.kill(lease.pid,0);}catch(error){gone=(error as NodeJS.ErrnoException).code==='ESRCH';}}
   if(gone)this.revokeLease(session,id);
  }
 }
 private revokeLease(session:LiveSession,id:string):void{const lease=session.leases.get(id);if(!lease)return;session.activity.finish(lease.activityId,true);session.leases.delete(id);}
 private agentBusy(session:LiveSession):boolean{this.purgeLeases(session);return session.leases.size>0||session.controlPending;}
 /** The page title, or the last known one when the page does not answer in time (for example while a script blocks it). */
 private pageTitle(session:LiveSession,id:string,page:Page):Promise<string>{const known=session.pageState.get(id)?.title??'';if([...session.pendingDialogs.values()].some(item=>item.snapshot.tabId===id))return Promise.resolve(known);return withTimeout(page.title().catch(()=>known),this.budgets.titleMs,()=>known);}
 private async targets(session:LiveSession):Promise<{id:string;index:number;title:string;url:string;active:boolean;pinned:boolean}[]>{await this.syncPages(session);const entries=[...session.pages].filter(([,page])=>!page.isClosed());return Promise.all(entries.map(async([id,page],index)=>({id,index,title:await this.pageTitle(session,id,page),url:withoutCredentials(page.url()),active:session.activeId===id,pinned:session.pageState.get(id)?.pinned??false})));}
 private async leaseView(session:LiveSession,lease:Lease){
  const targets=await this.targets(session);const target=lease.targetId?targets.find(item=>item.id===lease.targetId):null;
  if(lease.targetId&&!target)throw new Error(t('serverError.targetClosed'));
  return {leaseId:lease.id,activeTargetId:lease.targetId,activeIndex:target?.index??-1,epoch:session.epoch,targets,maxTabs:session.settings.maxTabs,tabCount:targets.length};
 }
 /** The workspace browser a control token belongs to. Each running browser has its own token, compared in constant time. */
 private sessionForToken(header:string|undefined):LiveSession|undefined{
  const match=/^Bearer ([0-9a-f]{64})$/.exec(header??'');if(!match)return undefined;
  const given=Buffer.from(match[1],'hex');let found:LiveSession|undefined;
  for(const session of this.sessions.values())if(session.token&&timingSafeEqual(session.token,given))found=session;
  return found;
 }
 /** Server work behind one control request ends before the bridge stops waiting, so the bridge always gets an answer. */
 private serverWork<T>(operation:Promise<T>):Promise<T>{return withTimeout(operation,this.budgets.controlServerMs,()=>{throw new Error(t('serverError.unresponsive'));});}
 private async handleControl(request:IncomingMessage,response:ServerResponse):Promise<void>{
  const reply=(status:number,value:unknown)=>{if(response.destroyed)return;response.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});response.end(JSON.stringify(value));};
  try{
   if(request.method==='POST'&&request.url==='/ensure'){
    let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>32768){reply(413,{error:t('serverError.requestTooLarge')});return;}}
    const input=JSON.parse(body) as ControlInput;
    const workspaceId=safeId(String(input.workspaceId??''));
    if(typeof input.workspaceDirectory==='string'&&path.isAbsolute(input.workspaceDirectory))this.setWorkspaceDirectory(workspaceId,input.workspaceDirectory);
    reply(200,await this.ensureStartedForAgent(workspaceId));return;
   }
   if(request.method==='POST'&&request.url==='/mcp/tools'){
    reply(200,{tools:await getLiveToolCatalog(this.runtimeRoot)});return;
   }
   if(request.method==='POST'&&request.url==='/profile-cdp'){
    let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>32768){reply(413,{error:t('serverError.requestTooLarge')});return;}}
    const input=body?JSON.parse(body) as ControlInput:{};
    const profileName=input.profileName?normalizeProfileName(input.profileName):DEFAULT_PROFILE_NAME;
    if(profileName===ISOLATED_PROFILE_NAME)throw new Error('Cannot request persistent CDP for "isolated" profile.');
    const runtime=await this.getOrStartProfileRuntime(profileName);
    const holdId=randomUUID();
    const timer=setTimeout(()=>{
     const h=this.ssoHolds.get(holdId);
     if(h){this.ssoHolds.delete(holdId);const rt=this.runtimes.get(h.profileName);if(rt)void this.releaseProfileRuntimeIfUnused(rt).catch(()=>{});}
    },120_000);
    timer.unref?.();
    this.ssoHolds.set(holdId,{profileName,timer});
    reply(200,{ok:true,profileName,cdpEndpoint:runtime.cdpEndpoint,wsEndpoint:runtime.wsEndpoint,profileDir:runtime.profileDir,browserPid:runtime.child.pid,holdId});return;
   }
   if(request.method==='POST'&&request.url==='/profile-cdp/release'){
    let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>32768){reply(413,{error:t('serverError.requestTooLarge')});return;}}
    const input=body?JSON.parse(body) as ControlInput:{};
    const hold=input.holdId?this.ssoHolds.get(input.holdId):undefined;
    if(hold){
     clearTimeout(hold.timer);this.ssoHolds.delete(input.holdId!);
     const rt=this.runtimes.get(hold.profileName);
     if(rt)await this.releaseProfileRuntimeIfUnused(rt).catch(()=>{});
    }
    reply(200,{ok:true});return;
   }
   const session=request.method==='POST'?this.sessionForToken(request.headers.authorization):undefined;
   if(!session){reply(401,{error:t('serverError.unauthorized')});return;}
   let body='';for await(const chunk of request){body+=chunk.toString();if(body.length>1_048_576){reply(413,{error:t('serverError.requestTooLarge')});return;}}
   const input=JSON.parse(body) as ControlInput;
   // A token only works for its own workspace's browser.
   if(input.workspaceId!==session.workspaceId){reply(403,{error:t('serverError.forbidden')});return;}
   if(session.status!=='running'||session.stopping){reply(409,{error:t('serverError.notReady')});return;}
   if(!input.owner||typeof input.owner!=='string'||!Number.isInteger(input.pid)||input.pid!<=0){reply(400,{error:t('serverError.invalidOwner')});return;}
   this.purgeLeases(session);this.touch(session);const route=request.url;
   if(route==='/mcp/call'&&input.name==='browser_resume'){
    const since=session.manualSince;
    const available=()=>session.mode==='manual'&&session.manualSince===since&&!session.dialog&&!session.manualOps&&
      !session.stopping&&session.status==='running'&&!this.agentBusy(session);
    if(input.workerId||!input.taskParent||!since||!available()||
       !await this.tasks.canResume(session.workspaceId,input.taskParent,since)||!available()){
     throw new Error(t('serverError.resumeDenied'));
    }
    this.changeMode(session,'agent');
    await this.persist(session);
    reply(200,{content:[{type:'text',text:t('serverError.reviewAfterHandoff')}]});return;
   }
   if(route==='/mcp/call'&&input.name==='browser_task'){
    if(input.workerId||!input.taskParent)throw new Error(t('task.unavailable'));
    if(session.mode!=='agent')throw new Error(t('task.manual'));
    if(this.agentBusy(session)||session.manualOps>0)throw new Error(t('serverError.otherOperation'));
    const call=new AbortController();
    response.once('close',()=>{if(!response.writableFinished)call.abort();});
    if(response.destroyed)return;
    this.notifyAgentActivity(session);
    if(!this.tasks.busy(session.workspaceId))session.workerNeedsReview=false;
    reply(200,await this.tasks.run(session.workspaceId,input.taskParent,input.arguments,call.signal));
    return;
   }
   if(route!=='/disconnect'&&route!=='/release'&&!this.tasks.permits(session.workspaceId,input.workerId)){
    throw new Error(input.workerId?t('task.cancelled'):t('serverError.otherOperation'));
   }
   if(route==='/mcp/call'){
    if(input.workerId&&input.name==='browser_profile'&&!['current','list'].includes(String(input.arguments?.action??'list')))throw new Error(t('task.unavailable'));
    // Wait outside the action lease. Never send a write planned against the pre-takeover page.
    const handoff=session.handoff;
    if(handoff){
     await withTimeout(handoff.finished,15_000,()=>undefined);
     if(response.destroyed)return;
     if(session.mode!=='agent'||session.stopping||session.status!=='running')throw new Error(t('serverError.manualWrite'));
     if(!this.tasks.permits(session.workspaceId,input.workerId))throw new Error(t('task.cancelled'));
    }
    const observe=['browser_snapshot','browser_find','browser_read_page','browser_take_screenshot'].includes(input.name??'');
    if(!observe&&(handoff||(input.workerId&&session.workerNeedsReview)))throw new Error(t('serverError.reviewAfterHandoff'));
    const reviewed=session.inputEpoch;
    const result=await this.handleInProcessMcpCall(session,input);
    if(input.workerId&&observe&&!result.isError&&session.mode==='agent'&&session.inputEpoch===reviewed)session.workerNeedsReview=false;
    if(input.workerId)this.tasks.observe(session.workspaceId,input.workerId,input.name??'',result);
    reply(200,result);return;
   }
   if(route==='/read'){this.notifyAgentActivity(session);reply(200,await this.read(session.workspaceId,readPageInputSchema.parse({...input,workspaceId:session.workspaceId}),'agent'));return;}
   if(route==='/diagnostics'){this.notifyAgentActivity(session);reply(200,await this.diagnostics(session.workspaceId,'agent'));return;}
   if(route==='/profile'){
    const profileAction=typeof input.action==='string'?input.action:'list';
    const isWrite=profileAction==='switch'||profileAction==='fork'||profileAction==='clear'||profileAction==='delete';
    if(isWrite&&session.mode!=='agent')throw new Error(t('serverError.manualWrite'));
    this.notifyAgentActivity(session);
    reply(200,await this.manageProfile(session.workspaceId,{action:profileAction,name:input.profileName,reload:typeof input.reload==='boolean'?input.reload:undefined},'agent'));
    return;
   }
   if(route==='/downloads'){
    const dlAction=typeof input.action==='string'?input.action:'list';
    const isWrite=dlAction==='copy_to_workspace'||dlAction==='clear';
    if(isWrite&&session.mode!=='agent')throw new Error(t('serverError.manualWrite'));
    this.notifyAgentActivity(session);
    reply(200,await this.manageDownloads(session.workspaceId,{action:dlAction,filename:input.filename,destRelativePath:input.destRelativePath},'agent'));
    return;
   }
   if(route==='/dialog'){
    if(session.mode!=='agent')throw new Error(t('serverError.manualDialog'));
    if(typeof input.accept!=='boolean'||(input.promptText!==undefined&&(typeof input.promptText!=='string'||input.promptText.length>10000)))throw new Error(t('serverError.invalidDialog'));
    const pending=session.dialog;if(!pending)throw new Error(t('serverError.noDialog'));
    if(input.dialogId&&input.dialogId!==pending.id)throw new Error(t('serverError.dialogChanged'));
    reply(200,await this.handleDialog(session,pending.id,input.accept,input.promptText,'agent'));return;
   }
   if(route==='/acquire'){
    if(input.url!==undefined&&typeof input.url!=='string')throw new Error(t('navigation.invalidAddress'));
    // Agent navigation follows the panel's address rules; the bridge hands Playwright MCP only this normalized address.
    const url=input.url!==undefined?normalizeNavigationUrl(input.url):undefined;
    if(input.write&&session.mode!=='agent')throw new Error(t('serverError.manualWrite'));
    const sensitive=typeof input.toolName==='string'&&MANUAL_REFUSED_READS.has(input.toolName);
    if(sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
    if(this.agentBusy(session)||session.manualOps>0)throw new Error(t('serverError.otherOperation'));
    session.controlPending=true;
    // A bridge that stopped waiting closes its request; it must not be left holding a lease it never received.
    let abandoned=false;response.once('close',()=>{abandoned=true;});
    const lease:Lease={id:randomUUID(),owner:input.owner,pid:input.pid!,write:Boolean(input.write),sensitive,targetId:null,epoch:session.epoch,activityId:'',activityTargetId:null,expiresAt:0};
    const failedActivity=()=>session.activity.finish(session.activity.start('agent',input.toolName,this.activityPage(session,lease.activityTargetId),input.tabAction),true);
    try{
     let view:Awaited<ReturnType<BrowserManager['leaseView']>>;
     try{
      view=await this.serverWork((async()=>{
       await this.syncPages(session);
       if(input.write&&session.mode!=='agent')throw new Error(t('serverError.manualStoppedWrite'));
       if(sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
       if(input.createTab&&session.pages.size>=session.settings.maxTabs)throw new Error(t('serverError.maxTabsAgent',{count:session.settings.maxTabs}));
       const target=input.tabId?this.requirePage(session,input.tabId):this.activePage(session);
       if(input.closeTab&&input.tabId&&session.pageState.get(input.tabId)?.pinned)throw new Error(t('serverError.pinnedPanelClose'));
       lease.targetId=target?this.pageId(session,target):null;lease.activityTargetId=input.createTab?null:lease.targetId;lease.epoch=session.epoch;
       return this.leaseView(session,lease);
      })());
     }catch(error){failedActivity();throw error;}
     if(abandoned||response.destroyed){failedActivity();return;}
     lease.activityId=session.activity.start('agent',input.toolName,this.activityPage(session,lease.activityTargetId),input.tabAction);
     if(lease.write)this.endInputStream(session);
     lease.expiresAt=this.now()+this.budgets.leaseTtlMs;session.leases.set(lease.id,lease);
     this.notifyAgentActivity(session);
     response.once('close',()=>{if(!response.writableFinished)this.revokeLease(session,lease.id);});
     reply(200,{...view,...(url?{url}:{})});
    }finally{session.controlPending=false;}return;
   }
   if(route==='/validate'){
    const lease=input.leaseId?session.leases.get(input.leaseId):undefined;if(!lease||lease.owner!==input.owner)throw new Error(t('serverError.leaseExpired'));
    if(lease.write&&(lease.interrupted||session.mode!=='agent'))throw new Error(t('serverError.manualStoppedWrite'));
    if(lease.sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
    if(input.url!==undefined&&typeof input.url!=='string')throw new Error(t('navigation.invalidAddress'));
    const url=input.url!==undefined?normalizeNavigationUrl(input.url):undefined;
    const view=await this.serverWork(this.leaseView(session,lease));
    // Validation comes right before each Playwright MCP call, so it renews the lease for that call.
    lease.expiresAt=this.now()+this.budgets.leaseTtlMs;reply(200,{...view,...(url?{url}:{})});return;
   }
   if(route==='/tabs'){
    const lease=input.leaseId?session.leases.get(input.leaseId):undefined;if(!lease||lease.owner!==input.owner)throw new Error(t('serverError.leaseExpired'));
    if(input.action!=='list'&&(!lease.write||session.mode!=='agent'))throw new Error(t('serverError.manualStoppedTabs'));
    if(lease.operation)throw new Error(t('serverError.operationRunning'));
    // The lease stays until the tab change itself has finished or timed out, even if the bridge stops waiting.
    const operation=this.changeTabs(session,lease,input);lease.operation=operation.then(()=>{},()=>{});
    try{reply(200,await operation);}finally{lease.operation=undefined;lease.expiresAt=this.now()+this.budgets.leaseTtlMs;}return;
   }
   if(route==='/release'){
    const lease=input.leaseId?session.leases.get(input.leaseId):undefined;
    if(lease?.owner===input.owner){
     if(lease.operation)await lease.operation;
     if(lease.write)this.endInputStream(session);
     let failed=input.failed===true;
     try{await this.serverWork((async()=>{
      await this.syncPages(session);
      const switching=input.tabId!==undefined||input.tabIndex!==undefined;
      if(switching&&(!lease.write||session.mode!=='agent'))throw new Error(t('serverError.agentSwitchOnly'));
      if(input.tabId){this.requirePage(session,input.tabId);session.activeId=input.tabId;}
      else if(Number.isInteger(input.tabIndex)){const page=session.context?.pages()[input.tabIndex!];if(!page)throw new Error(t('serverError.selectedTabClosed'));session.activeId=this.pageId(session,page);}
      session.lastFrame=undefined;await this.persist(session);
     })());}catch(error){failed=true;throw error;}finally{await this.finishActivity(session,lease.activityId,failed,lease.activityTargetId);session.leases.delete(lease.id);}
    }
    reply(200,{ok:true});return;
   }
   if(route==='/disconnect'){
    const owned=[...session.leases.values()].filter(lease=>lease.owner===input.owner);
    await Promise.all(owned.map(lease=>lease.operation));for(const lease of owned)this.revokeLease(session,lease.id);
    reply(200,{ok:true});return;
   }
   reply(404,{error:t('serverError.notFound')});
  }catch(error){reply(409,{error:safeFailure(error)});}
 }
 private async validateWorkspaceUploadPaths(workspaceId:string,rawPaths:unknown):Promise<string[]>{
  if(!Array.isArray(rawPaths))throw new Error(t('bridge.pathsArray'));
  const dir=this.workspaceDirectories.get(workspaceId);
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
    this.runtimeRoot,
    this.artifactDir(session.workspaceId),
    this.workspaceDirectories.get(session.workspaceId)??null,
    ()=>{if(!session.scopedContext)throw new Error(t('serverError.notReady'));return session.scopedContext;},
   );
  }
  return session.mcpHost;
 }
 private async selectActiveTabInMcp(session:LiveSession,host:InProcessMcpHost):Promise<void>{
  await this.syncPages(session);
  const pages=[...session.pages.entries()].filter(([,p])=>!p.isClosed());
  if(!pages.length)throw new Error(t('serverError.targetClosed'));
  const activeIdx=session.activeId?pages.findIndex(([id])=>id===session.activeId):0;
  if(activeIdx<0)throw new Error(t('serverError.targetClosed'));
  await host.selectTabIndex(activeIdx,this.budgets.mcpInternalMs);
 }
 private checkBatchLease(session:LiveSession,lease:Lease,workerId?:string):void{
  if(workerId&&!this.tasks.permits(session.workspaceId,workerId))throw new Error(t('task.cancelled'));
  if(session.mode!=='agent'||lease.interrupted)throw new Error(t('serverError.manualStoppedWrite'));
  this.purgeLeases(session);
  if(session.leases.get(lease.id)!==lease||session.stopping)throw new Error(t('serverError.leaseExpired'));
  if(!lease.targetId||session.activeId!==lease.targetId||session.epoch!==lease.epoch)throw new Error(t('bridge.tabsChanged'));
  this.requirePage(session,lease.targetId);
  lease.expiresAt=this.now()+this.budgets.leaseTtlMs;
 }
 private async handleInProcessMcpCall(session:LiveSession,input:ControlInput):Promise<McpToolResult>{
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
    return textOut(await this.handleDialog(session,pending.id,args.accept,typeof args.promptText==='string'?args.promptText:undefined,'agent'));
   }
   if(name==='browser_read_page'){
    this.notifyAgentActivity(session);
    return textOut(await this.read(session.workspaceId,readPageInputSchema.parse({...args,workspaceId:session.workspaceId}),'agent'));
   }
   if(name==='browser_diagnostics'){
    this.notifyAgentActivity(session);
    return textOut(await this.diagnostics(session.workspaceId,'agent'));
   }
   if(name==='browser_profile'){
    const profileAction=typeof args.action==='string'?args.action:'list';
    const isWrite=profileAction==='switch'||profileAction==='fork'||profileAction==='clear'||profileAction==='delete';
    if(isWrite&&session.mode!=='agent')return failOut(t('serverError.manualWrite'));
    this.notifyAgentActivity(session);
    return textOut(await this.manageProfile(session.workspaceId,{action:profileAction,name:typeof args.name==='string'?args.name:undefined,reload:typeof args.reload==='boolean'?args.reload:undefined},'agent'));
   }
   if(name==='browser_downloads'){
    const dlAction=typeof args.action==='string'?args.action:'list';
    const isWrite=dlAction==='copy_to_workspace'||dlAction==='clear';
    if(isWrite&&session.mode!=='agent')return failOut(t('serverError.manualWrite'));
    this.notifyAgentActivity(session);
    return textOut(await this.manageDownloads(session.workspaceId,{action:dlAction,filename:typeof args.filename==='string'?args.filename:undefined,destRelativePath:typeof args.destRelativePath==='string'?args.destRelativePath:undefined},'agent'));
   }
   if(name==='browser_batch'){
    validateBatch(args,BATCH_ALLOWED_TOOLS,t('bridge.batchInvalid'),name=>t('bridge.batchUnsupportedTool',{name}));
    if(session.mode!=='agent')return failOut(t('serverError.manualWrite'));
    if(this.agentBusy(session)||session.manualOps>0)return failOut(t('serverError.otherOperation'));
    const lease:Lease={id:randomUUID(),owner,pid,write:true,sensitive:false,targetId:session.activeId,epoch:session.epoch,activityId:'',activityTargetId:session.activeId,expiresAt:this.now()+this.budgets.leaseTtlMs};
    lease.batch=new AbortController();
    lease.activityId=session.activity.start('agent','browser_batch',this.activityPage(session,session.activeId));
    this.endInputStream(session);
    session.leases.set(lease.id,lease);
    this.notifyAgentActivity(session);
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
        const reading=await readPageContent(this.requirePage(session,tabId),tabId,parsed.data,this.runtimeRoot,this.budgets.pageReadMs);
        return textOut(reading);
       }catch(error){return failOut(withoutAddresses(error));}
      }
      if(tool==='browser_navigate'){
       if(typeof forwarded.url!=='string')throw new Error(t('navigation.invalidAddress'));
       forwarded={...forwarded,url:normalizeNavigationUrl(forwarded.url)};
      }
      const {forwarded:stepArgs,snapshotOpts}=tool==='browser_snapshot'?extractSnapshotFilter(forwarded):{forwarded,snapshotOpts:null};
      const raw=await host.callTool(tool,stepArgs,this.budgets.mcpCallMs);
      return snapshotOpts&&!raw.isError?applySnapshotFilter(raw,snapshotOpts):raw;
     },lease.batch.signal);
     if(!lease.batch.signal.aborted)this.checkBatchLease(session,lease,input.workerId);
     failedAny=result.isError===true;
     return result;
    }finally{
     session.lastFrame=undefined;
     this.endInputStream(session);
     await this.persist(session).catch(()=>{});
     await this.finishActivity(session,lease.activityId,failedAny,lease.activityTargetId);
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
   if(this.agentBusy(session)||session.manualOps>0)return failOut(t('serverError.otherOperation'));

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
   await this.syncPages(session);
   if(!this.tasks.permits(session.workspaceId,input.workerId))return failOut(input.workerId?t('task.cancelled'):t('serverError.otherOperation'));
   if((write||sensitive)&&session.mode!=='agent')return failOut(write?t('serverError.manualWrite'):MANUAL_READ());
   if(createTab&&session.pages.size>=session.settings.maxTabs)return failOut(t('serverError.maxTabsAgent',{count:session.settings.maxTabs}));
   const target=tabId?this.requirePage(session,tabId):this.activePage(session);
   if(closeTab&&tabId&&session.pageState.get(tabId)?.pinned)return failOut(t('serverError.pinnedPanelClose'));
   const targetId=target?this.pageId(session,target):null;
   const lease:Lease={id:randomUUID(),owner,pid,write,sensitive,targetId,epoch:session.epoch,activityId:'',activityTargetId:createTab?null:targetId,expiresAt:this.now()+this.budgets.leaseTtlMs};
   lease.activityId=session.activity.start('agent',name,this.activityPage(session,lease.activityTargetId),tabAction);
   if(write)this.endInputStream(session);
   session.leases.set(lease.id,lease);
   this.notifyAgentActivity(session);
   let failed=false;
   try{
    if(name==='browser_tabs'){
     const tabRes=await this.changeTabs(session,lease,{action:tabAction,tabId,url:args.url,output:args.output});
     return textOut(tabRes);
    }
    const host=this.ensureMcpHost(session);
    await this.selectActiveTabInMcp(session,host);
    if(input.workerId&&!this.tasks.permits(session.workspaceId,input.workerId))throw new Error(t('task.cancelled'));
    if(write&&(session.mode!=='agent'||lease.interrupted))throw new Error(t('serverError.manualStoppedWrite'));
    if(sensitive&&session.mode!=='agent')throw new Error(MANUAL_READ());
    const rawResult=await host.callTool(name,forwarded,this.budgets.mcpCallMs);
    const result=snapshotOpts&&rawResult.isError!==true?applySnapshotFilter(rawResult,snapshotOpts):rawResult;
    failed=result.isError===true;
    return result;
   }catch(error){
    failed=true;
    return failOut(error instanceof Error?error.message:t('bridge.callFailed'));
   }finally{
    if(write)this.endInputStream(session);
    session.lastFrame=undefined;
    await this.persist(session).catch(()=>{});
    await this.finishActivity(session,lease.activityId,failed,lease.activityTargetId);
    session.leases.delete(lease.id);
   }
  }catch(error){
   return failOut(error instanceof Error?error.message:t('bridge.callFailed'));
  }
 }
 /** Creates a new Page attributed strictly to this workspace so shared ProfileRuntime never cross-wires tabs. */
 private async createOwnedPage(session:LiveSession):Promise<Page>{
  if(session.isolatedContext)return session.isolatedContext.newPage();
  const runtime=session.runtime;
  if(!runtime||!session.context)throw new Error(t('serverError.startFirst'));
  let created!:Page;
  const op=runtime.newPageTail.then(async()=>{
   runtime.pendingOwner=session.workspaceId;
   try{
    created=await runtime.context.newPage();
    runtime.pageOwners.set(created,session.workspaceId);
   }finally{
    if(runtime.pendingOwner===session.workspaceId)runtime.pendingOwner=null;
   }
  });
  runtime.newPageTail=op.catch(()=>{});
  await op;
  return created;
 }
 private async handlePageDownload(session:LiveSession,download:BrowserDownload):Promise<void>{
  try{
   const rawName=path.basename(download.suggestedFilename()||`download-${Date.now()}`);
   const safeName=rawName.replace(/[\u0000-\u001f/\\]/g,'_').trim()||`download-${Date.now()}`;
   const dir=this.downloadsDir(session.workspaceId);
   await ensurePrivateDirectory(dir,t('runtime.artifactDirectory'));
   await download.saveAs(path.join(dir,safeName));
  }catch{}
 }
 /** An Agent's browser_tabs action. A new tab's page gets the same navigation time limit as the bridge budget allows. */
 private async changeTabs(session:LiveSession,lease:Lease,input:ControlInput){
  await this.syncPages(session);
  session.activity.update(lease.activityId,this.activityPage(session,lease.activityTargetId),input.action);
  if(input.action==='new'){
   if(input.url!==undefined&&typeof input.url!=='string')throw new Error(t('navigation.invalidAddress'));
   const url=input.url!==undefined?normalizeNavigationUrl(input.url):null;
   if(session.pages.size>=session.settings.maxTabs)throw new Error(t('serverError.maxTabs',{count:session.settings.maxTabs}));
   const page=await this.createOwnedPage(session);session.activeId=await this.trackPage(session,page);lease.activityTargetId=session.activeId;if(url)await page.goto(url,{waitUntil:'domcontentloaded',timeout:this.budgets.tabNavigationMs});else await this.loadNewTabPage(session,page,session.activeId);
  }else if(input.action==='select'||input.action==='close'){
   const tabId=input.tabId??(input.action==='close'?lease.targetId:null);
   if(!tabId)throw new Error(t('serverError.tabIdRequired'));const page=this.requirePage(session,tabId);
   lease.activityTargetId=tabId;
   if(input.action==='select'){session.activeId=tabId;await page.bringToFront();}
   else{if(session.pageState.get(tabId)?.pinned)throw new Error(t('serverError.pinnedPanel'));await page.close();if(!session.pages.size){const created=await this.createOwnedPage(session);session.activeId=await this.trackPage(session,created);await this.loadNewTabPage(session,created,session.activeId);}}
  }else if(input.action!=='list')throw new Error(t('serverError.unsupportedTabAction'));
  if(lease.activityTargetId&&session.pages.has(lease.activityTargetId))session.activity.update(lease.activityId,this.activityPage(session,lease.activityTargetId),input.action);
  session.lastFrame=undefined;session.health=null;await this.persist(session);
  const state=await this.state(session.workspaceId);
  const tabs=state.tabs.map((tab,index)=>({...tab,index}));
  const {activeTabId,title,url,mode,profileName,width,height}=state;
  return {tabs,session:input.output==='full'?state:{activeTabId,title,url,mode,profileName,width,height}};
 }
 private pageId(session:LiveSession,page:Page):string|null{for(const[id,item]of session.pages)if(item===page)return id;return null;}
 private requirePage(session:LiveSession,id:string):Page{const page=session.pages.get(id);if(!page||page.isClosed())throw new Error(t('serverError.tabMissing'));return page;}
 private activePage(session:LiveSession):Page|undefined{
  if(session.activeId){const page=session.pages.get(session.activeId);if(page&&!page.isClosed())return page;}
  return undefined;
 }
 private trackPage(session:LiveSession,page:Page):Promise<string>{
  const existing=this.pageId(session,page);if(existing)return Promise.resolve(existing);const pending=session.pendingPages.get(page);if(pending)return pending;
  const generation=session.generation,context=session.context;let trackedId:string|undefined;const earlyDialogs:PageDialog[]=[];let dialogOpened:()=>void=()=>{};const pendingDialog=new Promise<void>(resolve=>{dialogOpened=resolve;});
  // Register synchronously: a popup can open a dialog before its CDP target id has finished resolving.
  page.on('dialog',dialog=>{if(generation!==session.generation||session.stopping)return;if(trackedId)this.recordDialog(session,trackedId,dialog);else earlyDialogs.push(dialog);dialogOpened();});
  // Another client can answer it before then, or before this page's own CDP session would hear it close; Playwright reports the
  // close either way, and a dialog that is gone must not wait in the panel.
  page.on('dialogclosed',dialog=>{
   if(generation!==session.generation)return;const early=earlyDialogs.indexOf(dialog);if(early>=0)earlyDialogs.splice(early,1);
   const count=session.pendingDialogs.size;for(const [id,pending] of session.pendingDialogs)if(pending.handle===dialog)session.pendingDialogs.delete(id);
   if(session.pendingDialogs.size!==count){this.advanceDialog(session);this.endInputStream(session);}
  });
  const operation=session.trackTail.then(async()=>{
   if(!context||context!==session.context||generation!==session.generation||page.isClosed()||session.stopping)throw new Error(t('serverError.pageExpired'));
   if(session.pages.size>=session.settings.maxTabs){await page.close().catch(()=>{});session.error=t('serverError.maxTabsPopup',{count:session.settings.maxTabs});throw new Error(session.error);}
   const cdp=await context.newCDPSession(page);let id:string;
   try{const result=await cdp.send<{targetInfo:{targetId:string}}>('Target.getTargetInfo');id=result.targetInfo.targetId;}catch(error){await cdp.detach().catch(()=>{});throw error;}
   if(!id||page.isClosed()||generation!==session.generation||session.stopping)throw new Error(t('serverError.pageExpired'));
   session.pageCdp.set(id,cdp);
   cdp.on?.('Page.javascriptDialogClosed',()=>{if(generation===session.generation)this.clearPageDialogs(session,id);});
   // Every new document in this tab, the page's own or a frame's (not a history API change), ends live input made before it,
   // so queued keys never reach a document (or another origin) they were not typed for; it also restarts a pending screenshot.
   cdp.on?.('Page.frameNavigated',(event:{frame?:{id?:string;parentId?:string;loaderId?:string}})=>{
    const state=session.pageState.get(id),frame=event.frame;if(generation!==session.generation||!state||!frame?.loaderId)return;
    if(frame.id)state.replaced.delete(frame.id);
    if(!frame.parentId){state.loaderId=frame.loaderId;state.mainFrameId=frame.id;for(const restart of [...state.commits])restart();}
    else if(frame.id){if(state.frames.get(frame.id)===frame.loaderId)return;state.frames.set(frame.id,frame.loaderId);}
    if(session.activeId===id)this.endInputStream(session);
   });
   cdp.on?.('Page.frameDetached',(event:{frameId?:string})=>{if(event.frameId)session.pageState.get(id)?.frames.delete(event.frameId);});
   const replaced=new Set<string>(),isMain=(frameId:string)=>frameId===session.pageState.get(id)?.mainFrameId;
   this.watchReplacedDocuments(session,id,generation,cdp,replaced,frameId=>{const state=session.pageState.get(id);return isMain(frameId)?state?.loaderId:state?.frames.get(frameId);},isMain);
   session.pages.set(id,page);session.pageState.set(id,{opened:0,frames:new Map(),replaced,remote:new Map(),remoteChecks:new Set(),commits:new Set(),url:page.url(),title:'',demo:page.url()==='about:blank',pinned:false,httpStatus:null,requestFailure:null});session.activeId=id;session.epoch++;this.endInputStream(session);
   if(session.runtime){
    session.runtime.tabOwners.set(id,session.workspaceId);
    if(!session.isolatedContext)session.runtime.pageOwners.set(page,session.workspaceId);
   }
   session.pageEmitter.emit('page',page);
   page.on('download',download=>{if(generation===session.generation&&!session.stopping)void this.handlePageDownload(session,download);});
   page.on('close',()=>{if(generation!==session.generation)return;session.runtime?.tabOwners.delete(id);for(const remote of session.pageState.get(id)?.remote.values()??[])void remote.cdp.detach().catch(()=>{});session.pages.delete(id);session.pageState.delete(id);session.pageCdp.delete(id);void cdp.detach().catch(()=>{});this.clearPageDialogs(session,id);if(session.activeId===id)session.activeId=[...session.pages.keys()].at(-1)??null;session.epoch++;session.health=null;this.endInputStream(session);if(!session.stopping)this.schedulePersist(session);});
   trackedId=id;for(const dialog of earlyDialogs)this.recordDialog(session,id,dialog);earlyDialogs.length=0;
   // A frame in another renderer process (site isolation) is not part of this tab's CDP target; it is watched on its own.
   page.on('framenavigated',frame=>{if(generation!==session.generation)return;if(frame!==page.mainFrame()){this.watchRemoteFrame(session,id,frame,generation);return;}const state=session.pageState.get(id);if(state){state.documentKey=undefined;state.url=page.url();state.demo=state.url==='about:blank';if(state.demo){state.httpStatus=null;state.requestFailure=null;}}session.health=null;this.invalidateView(session);this.schedulePersist(session);});
   page.on('framedetached',frame=>{const state=session.pageState.get(id),remote=state?.remote.get(frame);if(!state||!remote)return;state.remote.delete(frame);void remote.cdp.detach().catch(()=>{});});
   page.on('response',response=>{try{if(generation!==session.generation||response.frame()!==page.mainFrame()||!response.request().isNavigationRequest())return;const state=session.pageState.get(id);if(state){state.httpStatus=response.status();state.requestFailure=null;}session.health=null;}catch{}});
   page.on('requestfailed',request=>{try{if(generation!==session.generation||request.frame()!==page.mainFrame()||!request.isNavigationRequest())return;const failure=request.failure()?.errorText;if(failure&&!/ERR_ABORTED/.test(failure)){const state=session.pageState.get(id);if(state)state.requestFailure=safeFailure(failure);session.health=null;}}catch{}});
   const prepare=(async()=>{await cdp.send('Page.enable');await cdp.send('Page.setLifecycleEventsEnabled',{enabled:true}).catch(()=>{});await applyDeviceEmulation(page,cdp,session.devicePreset,{width:session.deviceWidth,height:session.deviceHeight},!session.dialog,session.browserVersion);await this.refreshDocumentRevision(session,page).catch(()=>{});this.invalidateView(session);this.schedulePersist(session);})();
   // A popup's Page.enable/viewport call may wait for its initial dialog. Make the stable target visible immediately.
   void prepare.catch(()=>{});await Promise.race([prepare,pendingDialog]);return id;
  });
  session.trackTail=operation.then(()=>{},()=>{});session.pendingPages.set(page,operation);void operation.finally(()=>{if(session.pendingPages.get(page)===operation)session.pendingPages.delete(page);}).catch(()=>{});return operation;
 }
 /**
  * A document replaced in place keeps its frame's loader, so no frameNavigated comes. document.open() (also a write after the
  * page loaded) reports documentOpened; a javascript: URL that returns markup shows only as a new 'init' lifecycle event on the
  * current loader. Either ends live input as a new document does, and the main frame's also changes documentScope. A
  * navigation's 'init' carries its new loader and a frame seen for the first time has none yet, so neither counts here.
  */
 private watchReplacedDocuments(session:LiveSession,tabId:string,generation:number,cdp:BrowserCDPSession,replaced:Set<string>,loaderOf:(frameId:string)=>string|undefined,isMain:(frameId:string)=>boolean=()=>false):void{
  const replace=(frameId:string)=>{const state=session.pageState.get(tabId);if(!state)return;if(isMain(frameId))state.opened++;if(session.activeId===tabId)this.endInputStream(session);};
  cdp.on?.('Page.documentOpened',(event:{frame?:{id?:string}})=>{const frameId=event.frame?.id;if(generation!==session.generation||!frameId)return;replaced.add(frameId);replace(frameId);});
  cdp.on?.('Page.lifecycleEvent',(event:{frameId?:string;loaderId?:string;name?:string})=>{
   if(generation!==session.generation||event.name!=='init'||!event.frameId||!event.loaderId)return;
   if(replaced.delete(event.frameId)||loaderOf(event.frameId)!==event.loaderId)return;
   replace(event.frameId);
  });
 }
 /**
  * A frame in another renderer process (site isolation): its new documents, same-address reloads included, and in-place
  * replacements are reported only to a CDP session on its own target, kept while the frame stays there. newCDPSession throws
  * for a frame in the tab's own process (or in an ancestor frame's), whose events come with that session already, so the
  * default headless shell never keeps one. The check is registered: refreshDocumentRevision waits for it before admitting input.
  */
 private watchRemoteFrame(session:LiveSession,tabId:string,frame:BrowserFrame,generation:number):void{
  const state=session.pageState.get(tabId),context=session.context;if(!state||!context)return;
  const check=(async()=>{
   // A watched frame reports each new document itself; reading it again also notices a session that ended (the frame came back).
   const known=state.remote.get(frame);if(known&&await this.readRemoteFrames(session,tabId,state,frame,known))return;
   let cdp:BrowserCDPSession;try{cdp=await context.newCDPSession(frame);}catch{return;}
   if(generation!==session.generation||session.pageState.get(tabId)!==state||frame.isDetached?.()||state.remote.has(frame)){void cdp.detach().catch(()=>{});return;}
   const remote:RemoteFrame={cdp,frames:new Map(),replaced:new Set()};state.remote.set(frame,remote);
   cdp.on?.('Page.frameNavigated',(event:{frame?:{id?:string;loaderId?:string}})=>{
    const navigated=event.frame;if(generation!==session.generation||!navigated?.id||!navigated.loaderId)return;remote.replaced.delete(navigated.id);
    if(remote.frames.get(navigated.id)===navigated.loaderId)return;remote.frames.set(navigated.id,navigated.loaderId);if(session.activeId===tabId)this.endInputStream(session);
   });
   cdp.on?.('Page.frameDetached',(event:{frameId?:string})=>{if(event.frameId)remote.frames.delete(event.frameId);});
   this.watchReplacedDocuments(session,tabId,generation,cdp,remote.replaced,frameId=>remote.frames.get(frameId));
   try{
    await cdp.send('Page.enable');await cdp.send('Page.setLifecycleEventsEnabled',{enabled:true}).catch(()=>{});
    const tree=await withTimeout(cdp.send<{frameTree:FrameTree}>('Page.getFrameTree'),this.budgets.measureMs,()=>{throw new Error('frame tree timeout');});
    remote.frames=loadersIn([tree.frameTree]);
   }catch{if(state.remote.get(frame)===remote)state.remote.delete(frame);void cdp.detach().catch(()=>{});return;}
   // Its document arrived in the other process before this session existed: new to input made before it.
   if(session.activeId===tabId)this.endInputStream(session);
  })();
  state.remoteChecks.add(check);void check.finally(()=>state.remoteChecks.delete(check)).catch(()=>{});
 }
 /** Reads a remote frame's target again: a new loader in any of its frames ends live input. False once its session is gone. */
 private async readRemoteFrames(session:LiveSession,tabId:string,state:PageState,frame:BrowserFrame,remote:RemoteFrame):Promise<boolean>{
  let tree:{frameTree:FrameTree}|null;
  try{tree=await withTimeout(remote.cdp.send<{frameTree:FrameTree}>('Page.getFrameTree'),this.budgets.measureMs,()=>null);}
  catch{if(state.remote.get(frame)===remote){state.remote.delete(frame);void remote.cdp.detach().catch(()=>{});}return false;}
  // A frame too busy to answer cannot be committing a new document either; its own events still report one.
  if(!tree)return true;
  const frames=loadersIn([tree.frameTree]),changed=[...frames].some(([frameId,loaderId])=>remote.frames.get(frameId)!==loaderId);remote.frames=frames;
  if(changed&&session.activeId===tabId)this.endInputStream(session);
  return true;
 }
 private async syncPages(session:LiveSession):Promise<void>{
  if(!session.context||session.stopping)return;
  if(session.isolatedContext){
   await Promise.allSettled(session.isolatedContext.pages().filter(page=>!page.isClosed()).map(page=>this.trackPage(session,page)));
   return;
  }
  const runtime=session.runtime;
  if(!runtime)return;
  await Promise.allSettled(runtime.context.pages().filter(page=>!page.isClosed()&&runtime.pageOwners.get(page)===session.workspaceId).map(page=>this.trackPage(session,page)));
 }
 private async viewport(page:Page,session:LiveSession):Promise<{width:number;height:number}>{try{const size=await withTimeout(page.evaluate<{width:number;height:number}|null>('({width:window.innerWidth,height:window.innerHeight})'),this.budgets.viewportProbeMs,()=>null);if(size&&Number.isFinite(size.width)&&Number.isFinite(size.height)&&size.width>0&&size.height>0)return size;}catch{}return page.viewportSize()??{width:session.width,height:session.height};}
 private profileDataDir(name:string):string{
  return path.join(this.profilesDir,normalizeProfileName(name),'chromium');
 }
 private async launchChromium(launch:{executable:string;args:string[];environment:NodeJS.ProcessEnv;activePortFile:string},spawned:ChildProcess[]):Promise<{child:ChildProcess;port:number;browserPath:string;getLaunchError:()=>string|null}>{
  if(this.disposed)throw new Error(t('runtime.startStopped'));
  await unlink(launch.activePortFile).catch(()=>{});
  if(this.disposed)throw new Error(t('runtime.startStopped'));
  const child=spawn(launch.executable,launch.args,{stdio:['ignore','ignore','pipe'],env:launch.environment});spawned.push(child);
  let launchError:string|null=null,startupLog='',listening=false;
  child.stderr?.on('data',chunk=>{if(!listening)startupLog=(startupLog+chunk.toString()).slice(-3000);});
  child.on('error',error=>{launchError=safeFailure(error);});
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){
   if(launchError)throw new Error(launchError);if(this.disposed)throw new Error(t('runtime.startStopped'));
   if(child.exitCode!==null||child.signalCode!==null)throw Object.assign(new Error(startupLog.includes('error while loading shared libraries')?t('runtime.librariesMissing'):t('runtime.startFailed')),{exitedEarly:true,startupLog});
   try{const [line,browserPath='']=(await readFile(launch.activePortFile,'utf8')).split('\n'),candidate=Number(line);if(Number.isInteger(candidate)&&candidate>0&&candidate<65536&&/^\/devtools\/browser\/[\w-]+$/.test(browserPath)){listening=true;return {child,port:candidate,browserPath,getLaunchError:()=>launchError};}}catch{}
   await sleep(100);
  }
  throw new Error(t('runtime.startTimeout'));
 }
 private async migrateLegacyProfileIfNeeded(profileName:string,context:BrowserContext):Promise<void>{
  const marker=path.join(this.profilesDir,profileName,'.migrated-v2');
  if(await access(marker).then(()=>true,()=>false))return;
  let legacy:BrowserStorageState|null=null;
  const legacyFile=this.profileStatePath(profileName);
  if(await access(legacyFile).then(()=>true,()=>false)){
   legacy=await this.readStorageStateFile(legacyFile).catch(()=>null);
  }else if(profileName===DEFAULT_PROFILE_NAME&&await access(this.sharedStatePath).then(()=>true,()=>false)){
   legacy=await this.readStorageStateFile(this.sharedStatePath).catch(()=>null);
  }
  if(legacy?.cookies?.length&&typeof context.addCookies==='function'){
   await context.addCookies(legacy.cookies).catch(()=>{});
  }
  await this.atomicPrivate(marker,JSON.stringify({migratedAt:Date.now(),cookies:legacy?.cookies?.length??0})+'\n').catch(()=>{});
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
    const s=this.sessions.get(wsId);
    return s&&s.status==='running'&&!s.isolatedContext&&(this.agentBusy(s)||s.manualOps>0);
   });
   if(busy.length===1)return busy[0];
   return null;
  })();
 }
 private findDialogOwnerSession(runtime:ProfileRuntime,targetId:string):LiveSession|undefined{
  const byTab=runtime.tabOwners.get(targetId);
  if(byTab){const s=this.sessions.get(byTab);if(s&&s.status==='running')return s;}
  const busy=[...runtime.workspaces].map(id=>this.sessions.get(id)).filter((s):s is LiveSession=>Boolean(s&&s.status==='running'&&(this.agentBusy(s)||s.manualOps>0)));
  if(busy.length===1)return busy[0];
  if(runtime.workspaces.size===1){const only=runtime.workspaces.values().next().value;return only?this.sessions.get(only):undefined;}
  return undefined;
 }
 private async getOrStartProfileRuntime(profileName:string,customProfileDir?:string,shouldAbort?:()=>boolean):Promise<ProfileRuntime>{
  const safe=customProfileDir?profileName:normalizeProfileName(profileName);
  const existing=this.runtimes.get(safe);
  if(existing&&!existing.stopping&&existing.child.exitCode===null&&existing.child.signalCode===null)return existing;
  const starting=this.runtimeStarts.get(safe);
  if(starting)return starting;
  const task=(async()=>{
   const profileDir=customProfileDir??this.profileDataDir(safe);
   await ensurePrivateDirectory(this.runtimeRoot,t('runtime.runtimeDirectory'));
   if(!customProfileDir){
    await ensurePrivateDirectory(this.profilesDir,t('runtime.profileDirectory'));
    await ensurePrivateDirectory(path.dirname(profileDir),t('runtime.profileDirectory'));
   }
   await ensurePrivateDirectory(profileDir,t('runtime.profileDirectory'));
   const exists=(file:string)=>access(file).then(()=>true,()=>false),libDirectory=path.join(this.runtimeRoot,'lib'),fontsConf=path.join(this.runtimeRoot,'fonts.conf');
   const environment=chromiumEnvironment(process.env,{libDirectory:await exists(libDirectory)?libDirectory:undefined,fontsConf:await exists(fontsConf)?fontsConf:undefined});
   const proxy=browserProxy(),mode=browserSandboxMode(),executable=await this.executable(),headlessNew=!isHeadlessShellPath(executable),activePortFile=path.join(profileDir,'DevToolsActivePort');
   if(this.disposed||shouldAbort?.())throw new Error(t('runtime.startStopped'));
   const attempts=mode==='on'?[true]:mode==='off'||this.sandboxUnavailable?[false]:[true,false];
   const spawned:ChildProcess[]=[];
   try{
    let launched:{child:ChildProcess;port:number;browserPath:string;getLaunchError:()=>string|null}|undefined,sandboxed=false,fallbackReason:string|undefined;
    for(const [index,sandbox] of attempts.entries()){
     if(this.disposed||shouldAbort?.())throw new Error(t('runtime.startStopped'));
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
    if(this.disposed){await withTimeout(browser.close().catch(()=>{}),3000,()=>undefined);launched.child.kill('SIGTERM');throw new Error(t('runtime.startStopped'));}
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
      if(runtime.stopping||this.disposed)return;
      const owner=this.findDialogOwnerSession(runtime,dialog.targetId);
      if(owner)this.watchedDialogOpened(owner,owner.generation,dialog);
     },
     closed:targetId=>{
      for(const wsId of runtime.workspaces){
       const s=this.sessions.get(wsId);
       if(s)this.watchedDialogClosed(s,targetId);
      }
     },
    });
    runtime.dialogWatch=watch??undefined;
    context.on('page',page=>{
     if(runtime.stopping||this.disposed)return;
     void this.findPopupOwnerWorkspace(runtime,page).then(ownerId=>{
      if(!ownerId||runtime.stopping||this.disposed)return;
      const owner=this.sessions.get(ownerId);
      if(!owner||owner.runtime!==runtime||owner.isolatedContext||owner.stopping)return;
      runtime.pageOwners.set(page,ownerId);
      void this.trackPage(owner,page).catch(()=>{});
     }).catch(()=>{});
    });
    launched.child.on('exit',()=>{
     if(this.runtimes.get(safe)===runtime)this.runtimes.delete(safe);
     runtime.dialogWatch?.close();runtime.dialogWatch=undefined;
     const unexpectedly=!runtime.stopping&&!this.disposed;
     const attached=[...runtime.workspaces];
     runtime.workspaces.clear();
     for(const wsId of attached){
      const s=this.sessions.get(wsId);
      if(!s||s.runtime!==runtime)continue;
      const host=s.mcpHost;s.mcpHost=undefined;void host?.close().catch(()=>{});
      s.activity.failRunning();s.runtime=undefined;s.isolatedContext=undefined;s.scopedContext=undefined;s.child=undefined;s.browser=undefined;s.context=undefined;s.pages.clear();s.pageState.clear();s.pageCdp.clear();s.pendingDialogs.clear();s.dialog=null;s.dialogHandle=undefined;s.dialogWatch=undefined;s.watchedDialogs.clear();s.pendingPages.clear();s.trackTail=Promise.resolve();s.activeId=null;s.lastFrame=undefined;s.leases.clear();s.health=null;s.uptimeStart=null;
      if(unexpectedly&&!s.stopping){
       s.status='error';s.lastFailure=launched!.getLaunchError()??t('runtime.processExited');s.error=s.lastFailure;
       void this.persist(s).catch(()=>{});
       if(!s.starting)this.scheduleRecovery(s);
      }
     }
    });
    this.runtimes.set(safe,runtime);
    return runtime;
   }catch(error){
    for(const child of spawned)child.kill('SIGTERM');
    throw error;
   }
  })();
  this.runtimeStarts.set(safe,task);
  try{return await task;}finally{if(this.runtimeStarts.get(safe)===task)this.runtimeStarts.delete(safe);}
 }
 private hasSsoHold(profileName:string):boolean{
  for(const hold of this.ssoHolds.values())if(hold.profileName===profileName)return true;
  return false;
 }
 private async releaseProfileRuntimeIfUnused(runtime:ProfileRuntime):Promise<void>{
  if(runtime.stopping||runtime.workspaces.size>0||this.hasSsoHold(runtime.profileName))return;
  runtime.stopping=true;
  if(this.runtimes.get(runtime.profileName)===runtime)this.runtimes.delete(runtime.profileName);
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
 private async boot(session:LiveSession,recovery=false):Promise<void>{
  await this.ensureGate();if(this.disposed||this.retired.has(session.workspaceId)||!session.desiredRunning)return;session.status=recovery?'recovering':'starting';session.error=null;session.stopping=false;session.health=null;session.generation++;const generation=session.generation;
  const stopped=()=>this.disposed||this.retired.has(session.workspaceId)||generation!==session.generation||session.stopping||!session.desiredRunning;
  const directory=path.dirname(this.metadataPath(session.workspaceId));
  await ensurePrivateDirectory(this.runtimeRoot,t('runtime.runtimeDirectory'));await ensurePrivateDirectory(directory,t('runtime.workspaceDirectory'));await ensurePrivateDirectory(this.artifactDir(session.workspaceId),t('runtime.artifactDirectory'));await ensurePrivateDirectory(this.downloadsDir(session.workspaceId),t('runtime.artifactDirectory'));
  if(stopped())return;
  const hadSavedTabs=session.savedTabs.length>0;
  const savedTabs=hadSavedTabs?session.savedTabs.slice(0,session.settings.maxTabs):[{url:'about:blank',demo:true,pinned:false,active:true}];
  const effectiveProfile=this.effectiveProfileName(session);
  // Explicit "isolated" profile (or fork) uses an ephemeral incognito context inside the shared Chrome;
  // host-level profileMode="isolated" (no explicit session.profileName) gives each workspace its own persistent profile dir.
  const useIncognito=session.profileName===ISOLATED_PROFILE_NAME;
  const useWorkspacePersistent=!useIncognito&&effectiveProfile===ISOLATED_PROFILE_NAME;
  const hostProfile=useIncognito?DEFAULT_PROFILE_NAME:useWorkspacePersistent?`ws:${session.workspaceId}`:effectiveProfile;
  const customProfileDir=useWorkspacePersistent?path.join(directory,'profile'):undefined;
  let runtime:ProfileRuntime|undefined;
  let isolatedContext:BrowserContext|undefined;
  try{
   const abortLaunch=()=>stopped()&&!this.hasSsoHold(hostProfile)&&![...this.sessions.values()].some(other=>other.workspaceId!==session.workspaceId&&!this.retired.has(other.workspaceId)&&other.desiredRunning&&!other.stopping);
   runtime=await this.getOrStartProfileRuntime(hostProfile,customProfileDir,abortLaunch);
   if(stopped()){await this.releaseProfileRuntimeIfUnused(runtime);return;}
   runtime.workspaces.add(session.workspaceId);
   let context:BrowserContext;
   if(useIncognito){
    if(typeof runtime.browser.newContext!=='function')throw new Error(t('runtime.persistentSessionMissing'));
    isolatedContext=await runtime.browser.newContext();
    isolatedContext.setDefaultTimeout(15000);isolatedContext.setDefaultNavigationTimeout(30000);
    isolatedContext.on('dialog',()=>{});
    isolatedContext.on('page',page=>{if(generation===session.generation&&!session.stopping)void this.trackPage(session,page).catch(()=>{});});
    context=isolatedContext;
    if(session.pendingForkCookies?.length&&typeof context.addCookies==='function'){
     await context.addCookies(session.pendingForkCookies).catch(()=>{});
     session.pendingForkCookies=undefined;
    }
   }else{
    context=runtime.context;
   }
   session.runtime=runtime;session.isolatedContext=isolatedContext;session.browser=runtime.browser;session.context=context;session.child=runtime.child;session.cdpEndpoint=runtime.cdpEndpoint;session.browserVersion=runtime.browserVersion;session.sandbox=runtime.sandbox;
   session.scopedContext=createWorkspaceScopedContext(context,()=>[...session.pages.values()],session.pageEmitter,()=>this.createOwnedPage(session));
   await this.applyPendingStorageStateIfAny(session.workspaceId,context).catch(()=>{});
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
     page=await this.createOwnedPage(session);
    }
    const id=await this.trackPage(session,page);const state=session.pageState.get(id)!;state.pinned=saved.pinned;
    if(!hadSavedTabs||saved.demo){await this.loadNewTabPage(session,page,id);}
    else{const url=restorableUrl(saved.url);if(url){try{await page.goto(url,{waitUntil:'domcontentloaded',timeout:20000});}catch(error){state.requestFailure=safeFailure(error);state.url=url;session.lastFailure=state.requestFailure;}}}
    if(saved.active)activeId=id;
   }
   if(stopped())return;
   if(activeId)session.activeId=activeId;session.status='running';session.uptimeStart=Date.now();this.touch(session);session.epoch++;
   if(recovery){session.recoveryCount++;session.lastRecoveredAt=Date.now();}
   // A fresh control token for every start: the previous one stops working with the previous browser.
   session.token=randomBytes(32);
   await this.writeMetadata(session);
   if(stopped()){if(this.retired.has(session.workspaceId))await unlink(this.metadataPath(session.workspaceId)).catch(()=>{});return;}
   await this.persist(session);if(stopped())return;await this.cleanArtifacts(session);
  }catch(error){
   if(isolatedContext)await isolatedContext.close?.().catch(()=>{});
   if(runtime){
    runtime.workspaces.delete(session.workspaceId);
    await this.releaseProfileRuntimeIfUnused(runtime).catch(()=>{});
   }
   if(this.disposed||generation!==session.generation||!session.desiredRunning)return;
   session.lastFailure=safeFailure(error);session.error=session.lastFailure;session.status='error';session.stopping=true;throw error;
  }
 }
 private scheduleRecovery(session:LiveSession):void{
  if(this.disposed||!session.desiredRunning||!session.settings.autoRecover||session.recoveryTimer||session.starting)return;
  session.recoveryAttempts=session.recoveryAttempts.filter(time=>Date.now()-time<300_000);
  if(session.recoveryAttempts.length>=3){session.status='error';session.error=t('runtime.recoveryLimit');void this.persist(session).catch(()=>{});return;}
  const delay=[1000,3000,8000][session.recoveryAttempts.length];session.recoveryAttempts.push(Date.now());session.status='recovering';void this.persist(session).catch(()=>{});
  session.recoveryTimer=setTimeout(()=>{session.recoveryTimer=undefined;if(this.disposed||!session.desiredRunning||!session.settings.autoRecover)return;session.starting=(async()=>{try{await this.stopSession(session,true);await this.boot(session,true);}catch(error){session.status='error';session.error=safeFailure(error);}})();void session.starting.finally(()=>{session.starting=undefined;if(session.status!=='running')this.scheduleRecovery(session);}).catch(()=>{});},delay);session.recoveryTimer.unref?.();
 }
 async restore(validWorkspaceIds:string[]):Promise<void>{
  if(this.disposed)return;if(this.restoring)return this.restoring;const allowed=new Set(validWorkspaceIds.filter(id=>/^[A-Za-z0-9_-]{1,120}$/.test(id)));
  this.restoring=(async()=>{let entries;try{entries=await readdir(this.dataRoot,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
   await this.removeFreshFolders(entries.filter(entry=>entry.isDirectory()&&!entry.isSymbolicLink()).map(entry=>entry.name));
   for(const entry of entries){if(this.disposed)break;if(!entry.isDirectory()||entry.isSymbolicLink()||!allowed.has(entry.name)||this.retired.has(entry.name))continue;const session=this.session(entry.name);await this.load(session);
    // A session.json left by a crash, a kill or a reboot names ports anyone may hold now: it goes before an Agent bridge can
    // use it. Kept only while its recorded Chromium still runs (a killed plugin's orphan, stopped by archiving or orphan cleanup).
    const idle=()=>!session.child&&!session.starting&&!session.recoveryTimer&&session.status!=='running';
    if(idle()&&!await this.ownedProcessId(entry.name)&&idle())await unlink(this.metadataPath(entry.name)).catch(()=>{});
    if(!session.desiredRunning||session.status==='running'||session.starting||session.recoveryTimer)continue;
    // A browser left on nothing but the homepage has nothing to bring back: it starts again when someone uses it.
    const homeOnly=!session.savedTabs.length||session.savedTabs.every(tab=>tab.demo||!tab.url||tab.url==='about:blank'||this.isHomeUrl(tab.url));
    if(homeOnly){session.desiredRunning=false;await this.persist(session).catch(()=>{});continue;}
    // Lazy restore: keep savedTabs and desiredRunning in memory as hibernated until a viewer opens the panel or an Agent calls live_browser.
    session.recoveryAttempts=session.recoveryAttempts.filter(time=>Date.now()-time<300_000);
   }
  })();try{await this.restoring;}finally{this.restoring=undefined;}
 }
 /**
  * A workspace folder that holds only the state a new session starts with changes nothing when it goes. Up to 1.2 archiving
  * wrote one for every archived workspace, also those that never had a browser.
  */
 private async removeFreshFolders(names:string[]):Promise<void>{
  for(const name of names){
   if(this.disposed)return;if(!/^[A-Za-z0-9_-]{1,120}$/.test(name)||this.sessions.has(name))continue;
   const folder=path.join(this.dataRoot,name);
   const contents=await readdir(folder).catch(()=>null);if(contents?.length!==1||contents[0]!=='state.json')continue;
   const saved=await readPrivateJson(path.join(folder,'state.json'),1_048_576).catch(()=>null) as Partial<SavedState>|null;
   if(!saved||!isFreshState(saved)||this.sessions.has(name))continue;
   await unlink(path.join(folder,'state.json')).catch(()=>{});
   // A session that started meanwhile writes its state again; the folder then stays.
   await rmdir(folder).catch(()=>{});
  }
 }
 async start(workspaceId:string):Promise<BrowserSession>{
  const requireActive=()=>{if(this.disposed)throw new Error(t('serverError.pluginClosing'));if(this.retired.has(workspaceId))throw new Error(t('serverError.workspaceArchived'));};
  requireActive();const session=this.session(workspaceId);await this.load(session);requireActive();session.desiredRunning=true;this.touch(session);
  if(session.recoveryTimer){clearTimeout(session.recoveryTimer);session.recoveryTimer=undefined;}
  if(session.starting)await session.starting;
  else if(session.status!=='running'){
   await this.enforceConcurrencyCap(workspaceId);
   requireActive();
   session.recoveryAttempts=[];
   session.starting=(async()=>{if(session.child)await this.stopSession(session,true);try{await this.boot(session);}catch(error){session.status='error';session.error=safeFailure(error);await this.persist(session);throw error;}})();
   try{await session.starting;}finally{session.starting=undefined;}
  }
  requireActive();this.touch(session);await this.persist(session);return this.state(workspaceId);
 }
 /** Lazy-starts a workspace browser on demand from an attached main Agent without overriding an already-running manual session. */
 async ensureStartedForAgent(workspaceId:string):Promise<{ok:true;workspaceId:string;mode:BrowserSession['mode'];metadataPath:string}>{
  if(this.disposed)throw new Error(t('serverError.pluginClosing'));
  if(this.retired.has(workspaceId))throw new Error(t('serverError.workspaceArchived'));
  const session=this.session(workspaceId);await this.load(session);
  const wasIdle=session.status==='idle'&&!session.starting;
  if(session.status!=='running')await this.start(workspaceId);
  this.touch(session);
  if(wasIdle&&session.status==='running'&&session.mode!=='agent'){session.mode='agent';this.endInputStream(session);await this.persist(session);}
  this.notifyAgentActivity(session);
  return {ok:true,workspaceId,mode:session.mode,metadataPath:this.metadataPath(workspaceId)};
 }
 private sanitizeCookies(raw:unknown):BrowserCookie[]{
  if(!Array.isArray(raw))return [];
  const cookies:BrowserCookie[]=[];
  for(const item of raw){
   if(!item||typeof item!=='object')continue;
   const c=item as Record<string,unknown>;
   if(typeof c.name!=='string'||typeof c.value!=='string'||typeof c.domain!=='string'||typeof c.path!=='string')continue;
   const cookie:BrowserCookie={name:c.name,value:c.value,domain:c.domain,path:c.path};
   if(typeof c.expires==='number'&&Number.isFinite(c.expires))cookie.expires=c.expires;
   if(typeof c.httpOnly==='boolean')cookie.httpOnly=c.httpOnly;
   if(typeof c.secure==='boolean')cookie.secure=c.secure;
   if(c.sameSite==='Strict'||c.sameSite==='Lax'||c.sameSite==='None')cookie.sameSite=c.sameSite;
   cookies.push(cookie);
  }
  return cookies;
 }
 private static readonly MAX_PROFILE_STATE_BYTES=64*1024*1024;
 private async readStorageStateFile(file:string):Promise<BrowserStorageState>{
  const raw=await readPrivateJson(file,BrowserManager.MAX_PROFILE_STATE_BYTES) as Record<string,unknown>;
  const data=await this.decodeStoragePayload(raw);
  const cookies=this.sanitizeCookies(data.cookies);
  const origins=Array.isArray(data.origins)?data.origins.filter(item=>item&&typeof item==='object'&&typeof item.origin==='string'&&Array.isArray(item.localStorage)):[];
  return {cookies,origins};
 }
 private profileEncryptionDisabled():boolean{
  const flag=process.env.PASEO_LIVE_BROWSER_PROFILE_ENCRYPT?.trim().toLowerCase();
  return flag==='0'||flag==='false'||flag==='off';
 }
 private async profileEncryptionKey():Promise<Buffer|null>{
  if(this.profileEncryptionDisabled())return null;
  const envKey=process.env.PASEO_LIVE_BROWSER_PROFILE_KEY?.trim();
  if(envKey)return createHash('sha256').update(envKey,'utf8').digest();
  await ensurePrivateDirectory(this.profilesDir,t('runtime.profileDirectory'));
  const keyFile=path.join(this.profilesDir,'.key');
  try{
   const existing=(await readFile(keyFile,'utf8')).trim();
   if(/^[0-9a-f]{64}$/i.test(existing))return Buffer.from(existing,'hex');
  }catch{}
  const fresh=randomBytes(32);
  await this.atomicPrivate(keyFile,fresh.toString('hex')+'\n');
  return fresh;
 }
 private async encodeStoragePayload(state:BrowserStorageState):Promise<string>{
  const plain=JSON.stringify({cookies:this.sanitizeCookies(state.cookies),origins:Array.isArray(state.origins)?state.origins:[]});
  const key=await this.profileEncryptionKey();
  if(!key)return plain+'\n';
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  const encrypted=Buffer.concat([cipher.update(plain,'utf8'),cipher.final()]);
  const tag=cipher.getAuthTag();
  return JSON.stringify({encrypted:true,v:1,alg:'aes-256-gcm',iv:iv.toString('base64'),tag:tag.toString('base64'),data:encrypted.toString('base64')})+'\n';
 }
 private async decodeStoragePayload(raw:Record<string,unknown>):Promise<Partial<BrowserStorageState>>{
  if(raw.encrypted===true&&raw.alg==='aes-256-gcm'&&typeof raw.iv==='string'&&typeof raw.tag==='string'&&typeof raw.data==='string'){
   const key=await this.profileEncryptionKey();
   if(!key)throw new Error('Profile file is encrypted but encryption key is unavailable.');
   const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(raw.iv,'base64'));
   decipher.setAuthTag(Buffer.from(raw.tag,'base64'));
   const plain=Buffer.concat([decipher.update(Buffer.from(raw.data,'base64')),decipher.final()]).toString('utf8');
   return JSON.parse(plain) as Partial<BrowserStorageState>;
  }
  return raw as Partial<BrowserStorageState>;
 }
 private async captureStorageState(context:BrowserContext):Promise<BrowserStorageState>{
  if(typeof context.storageState!=='function')return {cookies:[],origins:[]};
  try{
   const state=await context.storageState({indexedDB:true});
   return {cookies:this.sanitizeCookies(state.cookies),origins:Array.isArray(state.origins)?state.origins:[]};
  }catch{
   const state=await context.storageState();
   return {cookies:this.sanitizeCookies(state.cookies),origins:Array.isArray(state.origins)?state.origins:[]};
  }
 }
 private effectiveProfileName(session:LiveSession):string{
  if(session.profileName&&PROFILE_NAME_RE.test(session.profileName))return session.profileName;
  return this.profileMode==='shared'?DEFAULT_PROFILE_NAME:ISOLATED_PROFILE_NAME;
 }
 private profileStatePath(name:string):string{
  return path.join(this.profilesDir,`${normalizeProfileName(name)}.json`);
 }
 private async readProfileState(name:string):Promise<BrowserStorageState|null>{
  const file=this.profileStatePath(name);
  if(await access(file).then(()=>true,()=>false))return this.readStorageStateFile(file);
  if(name===DEFAULT_PROFILE_NAME&&await access(this.sharedStatePath).then(()=>true,()=>false)){
   return this.readStorageStateFile(this.sharedStatePath);
  }
  return null;
 }
 private async writeProfileState(name:string,state:BrowserStorageState):Promise<string>{
  const safe=normalizeProfileName(name);
  await ensurePrivateDirectory(this.profilesDir,t('runtime.profileDirectory'));
  const file=this.profileStatePath(safe);
  const serialized=await this.encodeStoragePayload(state);
  await this.atomicPrivate(file,serialized);
  return file;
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
  const page=this.activePage(session);
  if(!page||page.isClosed())return false;
  const url=page.url();
  if(!url||!/^https?:/i.test(url))return false;
  try{await page.reload({waitUntil:'domcontentloaded'});return true;}catch{return false;}
 }
 private async applyPendingStorageStateIfAny(workspaceId:string,context:BrowserContext):Promise<void>{
  if(typeof context.addCookies!=='function')return;
  const pendingFile=path.join(path.dirname(this.metadataPath(workspaceId)),'pending-storage-state.json');
  if(!await access(pendingFile).then(()=>true,()=>false))return;
  const state=await this.readStorageStateFile(pendingFile);
  if(state.cookies.length)await context.addCookies(state.cookies);
  await unlink(pendingFile).catch(()=>{});
 }
 async manageDownloads(workspaceId:string,input:{action:string;filename?:string;destRelativePath?:string},source:BrowserActivity['source']='manual'):Promise<Record<string,unknown>>{
  safeId(workspaceId);
  const session=this.session(workspaceId);
  const dir=this.downloadsDir(workspaceId);
  await ensurePrivateDirectory(dir,t('runtime.artifactDirectory'));
  const action=input.action||'list';
  const activityId=session.activity.start(source,'browser_downloads',this.activityPage(session,session.activeId));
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
    await this.finishActivity(session,activityId,false,session.activeId);
    return {downloadsDir:dir,items};
   }
   if(action==='copy_to_workspace'){
    const name=typeof input.filename==='string'?input.filename.trim():'';
    if(!name||path.basename(name)!==name||name==='.'||name==='..')throw new Error('Invalid download filename.');
    const src=path.join(dir,name);
    const info=await lstat(src).catch(()=>null);
    if(!info||!info.isFile()||info.isSymbolicLink())throw new Error(`Downloaded file not found: ${name}`);
    if(/\.(?:crdownload|tmp|part)$/i.test(name))throw new Error(`Download is still in progress: ${name}`);
    const wsDir=this.workspaceDirectories.get(workspaceId);
    if(!wsDir||!path.isAbsolute(wsDir))throw new Error(t('bridge.workspaceMissing'));
    const rel=(typeof input.destRelativePath==='string'&&input.destRelativePath.trim())?input.destRelativePath.trim():path.join('downloads',name);
    if(path.isAbsolute(rel))throw new Error('Destination path must be relative to the workspace directory.');
    const resolvedWs=path.resolve(wsDir);
    const dest=path.resolve(resolvedWs,rel);
    if(dest!==resolvedWs&&!dest.startsWith(`${resolvedWs}${path.sep}`))throw new Error('Destination path escapes workspace directory.');
    await mkdir(path.dirname(dest),{recursive:true});
    await copyFile(src,dest);
    await this.finishActivity(session,activityId,false,session.activeId);
    return {ok:true,copiedTo:dest,size:info.size};
   }
   if(action==='clear'){
    const entries=await readdir(dir,{withFileTypes:true}).catch(()=>[]);
    let removed=0;
    for(const entry of entries){
     if(entry.isFile()&&!entry.isSymbolicLink()){await unlink(path.join(dir,entry.name)).catch(()=>{});removed++;}
    }
    await this.finishActivity(session,activityId,false,session.activeId);
    return {ok:true,removed};
   }
   throw new Error(`Unsupported downloads action: ${action}`);
  }catch(error){
   await this.finishActivity(session,activityId,true,session.activeId);
   throw error;
  }
 }
 async saveSharedState(workspaceId:string):Promise<{path:string;cookieCount:number;originCount:number}>{
  safeId(workspaceId);
  const session=this.session(workspaceId);
  if(session.status!=='running'||!session.context||typeof session.context.storageState!=='function')throw new Error(t('serverError.startFirst'));
  const payload=await this.captureStorageState(session.context);
  const targetProfile=this.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.effectiveProfileName(session);
  const savedPath=await this.writeProfileState(targetProfile,payload);
  return {path:savedPath,cookieCount:payload.cookies.length,originCount:payload.origins?.length??0};
 }
 async applySharedState(workspaceId:string,sourcePath?:string):Promise<{importedCookies:number;importedOrigins:number}>{
  safeId(workspaceId);
  const session=this.session(workspaceId);
  let state:BrowserStorageState|null=null;
  if(sourcePath&&sourcePath.trim()){
   const trimmed=sourcePath.trim();
   const expanded=trimmed.startsWith('~/')?path.join(homedir(),trimmed.slice(2)):trimmed;
   if(!path.isAbsolute(expanded))throw new Error(t('serverError.workspacePathRelative'));
   state=await this.readStorageStateFile(path.resolve(expanded));
  }else{
   const targetProfile=this.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.effectiveProfileName(session);
   state=await this.readProfileState(targetProfile);
   if(!state)state=await this.readStorageStateFile(this.sharedStatePath);
  }
  if(session.status==='running'&&session.context&&typeof session.context.addCookies==='function'){
   if(state.cookies.length)await session.context.addCookies(state.cookies);
  }else{
   const pendingFile=path.join(path.dirname(this.metadataPath(workspaceId)),'pending-storage-state.json');
   await this.atomicPrivate(pendingFile,JSON.stringify(state)+'\n');
  }
  return {importedCookies:state.cookies.length,importedOrigins:state.origins?.length??0};
 }
 private async readProfileLiveCookies(name:string):Promise<BrowserCookie[]>{
  const safe=normalizeProfileName(name);
  const running=this.runtimes.get(safe);
  if(running&&!running.stopping){
   if(typeof running.context.cookies==='function'){
    return this.sanitizeCookies(await running.context.cookies().catch(()=>[]));
   }
   const st=await this.captureStorageState(running.context).catch(()=>({cookies:[]}));
   return st.cookies;
  }
  const legacy=await this.readProfileState(safe).catch(()=>null);
  return legacy?.cookies??[];
 }
 async listProfiles(workspaceId?:string):Promise<{activeProfile:string|null;forkedFrom:string|null;profileMode:ProfileMode;encrypted:boolean;profiles:Array<{name:string;cookieCount:number;originCount:number;updatedAt:number|null;encrypted:boolean;activeInWorkspaces:string[]}>}>{
  const names=new Set<string>([DEFAULT_PROFILE_NAME,ISOLATED_PROFILE_NAME]);
  for(const entry of await readdir(this.profilesDir,{withFileTypes:true}).catch(()=>[])){
   if(entry.isDirectory()&&!entry.isSymbolicLink()&&PROFILE_NAME_RE.test(entry.name)){
    names.add(entry.name);
   }else if(entry.isFile()&&entry.name.endsWith('.json')){
    const base=entry.name.slice(0,-5);
    if(PROFILE_NAME_RE.test(base))names.add(base);
   }
  }
  for(const s of this.sessions.values())names.add(this.effectiveProfileName(s));
  const encryptionActive=!this.profileEncryptionDisabled();
  const profiles:Array<{name:string;cookieCount:number;originCount:number;updatedAt:number|null;encrypted:boolean;activeInWorkspaces:string[]}>=[];
  for(const name of [...names].sort((a,b)=>a===DEFAULT_PROFILE_NAME?-1:b===DEFAULT_PROFILE_NAME?1:a===ISOLATED_PROFILE_NAME?1:b===ISOLATED_PROFILE_NAME?-1:a.localeCompare(b))){
   let cookieCount=0,originCount=0,updatedAt:number|null=null,fileEncrypted=false;
   if(name!==ISOLATED_PROFILE_NAME){
    const running=this.runtimes.get(name);
    if(running&&!running.stopping){
     const cookies=await this.readProfileLiveCookies(name);
     cookieCount=cookies.length;
     updatedAt=Date.now();
    }else{
     const dirInfo=await stat(this.profileDataDir(name)).catch(()=>null);
     if(dirInfo)updatedAt=Math.round(dirInfo.mtimeMs);
     const legacy=await this.readProfileState(name).catch(()=>null);
     if(legacy){
      cookieCount=legacy.cookies.length;originCount=legacy.origins?.length??0;
      if(!updatedAt){
       const info=await stat(this.profileStatePath(name)).catch(()=>stat(this.sharedStatePath).catch(()=>null));
       if(info)updatedAt=Math.round(info.mtimeMs);
      }
      fileEncrypted=encryptionActive;
     }
    }
   }
   const activeInWorkspaces=[...this.sessions.values()].filter(s=>s.status==='running'&&!s.stopping&&this.effectiveProfileName(s)===name).map(s=>s.workspaceId);
   profiles.push({name,cookieCount,originCount,updatedAt,encrypted:fileEncrypted,activeInWorkspaces});
  }
  const activeSession=workspaceId?this.session(workspaceId):null;
  const activeProfile=activeSession?this.effectiveProfileName(activeSession):null;
  const forkedFrom=activeSession?activeSession.forkedFrom:null;
  return {activeProfile,forkedFrom,profileMode:this.profileMode,encrypted:encryptionActive,profiles};
 }
 private async switchRunningProfile(session:LiveSession,targetProfile:string,forkedFrom:string|null,forkCookies:BrowserCookie[]|undefined,reload:boolean):Promise<boolean>{
  const activeUrl=this.activePage(session)?.url()??'';
  const wasHttp=Boolean(activeUrl&&/^https?:/i.test(activeUrl));
  const preservedMode=session.mode;
  this.rememberTabs(session);
  await this.stopSession(session,true);
  session.profileName=targetProfile;
  session.forkedFrom=forkedFrom;
  session.pendingForkCookies=forkCookies;
  session.mode=preservedMode;
  session.desiredRunning=true;
  await this.boot(session);
  return reload&&wasHttp;
 }
 async manageProfile(workspaceId:string,input:{action:string;name?:string;reload?:boolean},source:BrowserActivity['source']='manual'):Promise<Record<string,unknown>>{
  safeId(workspaceId);
  const session=this.session(workspaceId);
  await this.load(session);
  const action=input.action||'list';
  const activityId=session.activity.start(source,'browser_profile',this.activityPage(session,session.activeId));
  try{
   if(action==='list'||action==='current'){
    const listed=await this.listProfiles(workspaceId);
    await this.finishActivity(session,activityId,false,session.activeId);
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
     if(targetName!==ISOLATED_PROFILE_NAME)await ensurePrivateDirectory(this.profileDataDir(targetName),t('runtime.profileDirectory'));
     await this.persist(session);
     if(session.status==='running'&&input.reload!==false)reloaded=await this.reloadActiveHttpPage(session);
    }
    const importedCookies=targetName===ISOLATED_PROFILE_NAME?0:(await this.readProfileLiveCookies(targetName)).length;
    this.invalidateView(session);
    await this.finishActivity(session,activityId,false,session.activeId);
    return {ok:true,previousProfile,activeProfile:targetName,forkedFrom:null,importedCookies,importedOrigins:0,reloaded};
   }
   if(action==='fork'){
    const sourceName=input.name?normalizeProfileName(input.name):DEFAULT_PROFILE_NAME;
    if(sourceName===ISOLATED_PROFILE_NAME)throw new Error('Cannot fork from "isolated" profile.');
    const previousProfile=this.effectiveProfileName(session);
    // Capture live cookies from source profile (reusing active runtime if running, otherwise reading native/legacy state).
    let cookies=await this.readProfileLiveCookies(sourceName);
    if(!cookies.length&&!this.runtimes.has(sourceName)&&await access(this.profileDataDir(sourceName)).then(()=>true,()=>false)){
     const rt=await this.getOrStartProfileRuntime(sourceName);
     try{cookies=await this.readProfileLiveCookies(sourceName);}finally{await this.releaseProfileRuntimeIfUnused(rt).catch(()=>{});}
    }
    let reloaded=false;
    if(session.status==='running'){
     reloaded=await this.switchRunningProfile(session,ISOLATED_PROFILE_NAME,sourceName,cookies,input.reload!==false);
    }else{
     session.profileName=ISOLATED_PROFILE_NAME;
     session.forkedFrom=sourceName;
     session.pendingForkCookies=cookies;
     await this.persist(session);
    }
    this.invalidateView(session);
    await this.finishActivity(session,activityId,false,session.activeId);
    return {ok:true,previousProfile,activeProfile:ISOLATED_PROFILE_NAME,forkedFrom:sourceName,importedCookies:cookies.length,importedOrigins:0,reloaded};
   }
   if(action==='clear'){
    const activeProfile=this.effectiveProfileName(session);
    await this.clearSessionStorage(session);
    session.forkedFrom=null;
    const reloaded=input.reload!==false?await this.reloadActiveHttpPage(session):false;
    this.invalidateView(session);
    await this.finishActivity(session,activityId,false,session.activeId);
    return {ok:true,clearedProfile:activeProfile,reloaded};
   }
   if(action==='delete'){
    const targetName=normalizeProfileName(input.name);
    if(targetName===DEFAULT_PROFILE_NAME||targetName===ISOLATED_PROFILE_NAME)throw new Error(`Cannot delete built-in profile "${targetName}".`);
    const inUse=[...this.sessions.values()].some(s=>s.status==='running'&&!s.stopping&&this.effectiveProfileName(s)===targetName);
    if(inUse)throw new Error(`Profile "${targetName}" is currently active in a running workspace. Switch away first.`);
    const rt=this.runtimes.get(targetName);
    if(rt)await this.releaseProfileRuntimeIfUnused(rt);
    await rm(path.join(this.profilesDir,targetName),{recursive:true,force:true}).catch(()=>{});
    await unlink(this.profileStatePath(targetName)).catch((err:NodeJS.ErrnoException)=>{if(err.code!=='ENOENT')throw err;});
    await this.finishActivity(session,activityId,false,session.activeId);
    return {ok:true,deletedProfile:targetName};
   }
   throw new Error(`Unsupported profile action: ${action}`);
  }catch(error){
   await this.finishActivity(session,activityId,true,session.activeId);
   throw error;
  }
 }
 async sharedStateStatus():Promise<{exists:boolean;path:string;updatedAt:number|null;cookieCount:number;originCount:number;engine:BrowserEngine;profileMode:ProfileMode;systemChromePath:string|null;fontsConfPath:string;hasFontsConf:boolean;runningWorkspaces:{id:string;label:string}[]}>{
  const fontsConfPath=path.join(this.runtimeRoot,'fonts.conf');
  const [hasFontsConf,systemChromePath]=await Promise.all([access(fontsConfPath).then(()=>true,()=>false),this.findSystemChrome()]);
  const displayPath=this.profileDataDir(DEFAULT_PROFILE_NAME);
  let exists=false,updatedAt:number|null=null,cookieCount=0,originCount=0;
  try{
   const running=this.runtimes.get(DEFAULT_PROFILE_NAME);
   if(running&&!running.stopping){
    exists=true;
    cookieCount=(await this.readProfileLiveCookies(DEFAULT_PROFILE_NAME)).length;
    updatedAt=Date.now();
   }else{
    const dirInfo=await stat(displayPath).catch(()=>null);
    if(dirInfo){exists=true;updatedAt=Math.round(dirInfo.mtimeMs);}
    const legacy=await this.readProfileState(DEFAULT_PROFILE_NAME).catch(()=>null);
    if(legacy){exists=true;cookieCount=legacy.cookies.length;originCount=legacy.origins?.length??0;}
   }
  }catch{}
  const runningWorkspaces=[...this.sessions.values()].filter(item=>item.status==='running'&&!item.stopping).map(item=>({id:item.workspaceId,label:this.workspaceLabels.get(item.workspaceId)??item.label??item.workspaceId}));
  return {exists,path:displayPath,updatedAt,cookieCount,originCount,engine:this.engine,profileMode:this.profileMode,systemChromePath,fontsConfPath,hasFontsConf,runningWorkspaces};
 }
 private async refreshDocumentRevision(session:LiveSession,page:Page):Promise<void>{
  const tabId=this.pageId(session,page),info=tabId?session.pageState.get(tabId):undefined,cdp=tabId?session.pageCdp.get(tabId):undefined;if(!info||!cdp)return;
  // CDP clients receive navigation events independently. Read the browser's document identity before trusting a rendered target.
  const tree=await withTimeout(cdp.send<{frameTree:FrameTree}>('Page.getFrameTree'),this.budgets.measureMs,()=>{throw new Error(t('serverError.documentUnresponsive'));});
  const frame=tree.frameTree.frame,key=JSON.stringify([frame.loaderId,frame.url,frame.urlFragment]);if(info.documentKey!==undefined&&info.documentKey!==key)this.invalidateView(session);info.documentKey=key;info.loaderId=frame.loaderId;if(frame.id)info.mainFrameId=frame.id;
  // A child frame with a new document (an iframe that went to another page or origin) ends input made before it, as the page's own would.
  const frames=loadersIn(tree.frameTree.childFrames);
  const changed=[...frames].some(([frameId,loaderId])=>info.frames.get(frameId)!==loaderId);info.frames=frames;
  if(changed&&session.activeId===tabId)this.endInputStream(session);
  // Frames in other processes (none on the default headless shell): wait for sessions being set up, then read each again.
  if(info.remoteChecks.size)await Promise.allSettled([...info.remoteChecks]);
  if(info.remote.size)await Promise.all([...info.remote].map(([remoteFrame,remote])=>this.readRemoteFrames(session,tabId!,info,remoteFrame,remote)));
 }
 /** A new picture is needed before the next click: every input, navigation or other change spends the current one. */
 private invalidateView(session:LiveSession):void{session.viewRevision=randomUUID();session.lastFrame=undefined;}
 /** Live input queued against the page as it was must not continue after this change. */
 private endInputStream(session:LiveSession):void{session.inputEpoch++;this.invalidateView(session);this.wakeScreencast(session.workspaceId);}
 /**
  * The page context live input stays bound to: active tab, its document (a cross-document navigation ends it, the history
  * API does not), the configured viewport and device, who controls the browser, and inputEpoch. Null until the document is known.
  */
 private inputScope(session:LiveSession):string|null{
  const loader=session.activeId?session.pageState.get(session.activeId)?.loaderId:undefined;if(!session.activeId||!loader)return null;
  return contentRevision([session.activeId,loader,session.generation,session.inputEpoch,session.deviceWidth,session.deviceHeight,session.devicePreset,session.mode]);
 }
 /**
  * The page the viewer is looking at, whoever controls it: the active tab, its document and the device it is shown on. An
  * Agent step on the same document keeps it; a takeover confirmed on it runs only while it is unchanged.
  */
 private documentScope(session:LiveSession):string|null{
  const state=session.activeId?session.pageState.get(session.activeId):undefined,loader=state?.loaderId;if(!session.activeId||!state||!loader)return null;
  return contentRevision(['document',session.activeId,loader,state.opened,session.generation,session.deviceWidth,session.deviceHeight,session.devicePreset]);
 }
 setAgentAvailability(workspaceId:string,availability:BrowserSession['agentAvailability']):void{this.session(workspaceId).agentAvailability=availability;}
 private viewerCount(session:LiveSession):number{for(const [id,seen]of session.viewers)if(this.now()-seen>15000)session.viewers.delete(id);return session.viewers.size;}
 async state(workspaceId:string,cached=false):Promise<BrowserSession>{
  const session=this.session(workspaceId);await this.load(session);await this.syncPages(session);const active=this.activePage(session);
  // Titles and the viewport are read in parallel, each with its own time limit, so a page stuck in a script cannot hold up polling.
  const [tabs,size]=await Promise.all([Promise.all([...session.pages.entries()].filter(([,page])=>!page.isClosed()).map(async([id,page])=>{const saved=session.pageState.get(id),title=cached?saved?.title??'':await this.pageTitle(session,id,page);if(saved)saved.title=title;return {id,title,url:withoutCredentials(page.url()),active:id===session.activeId,pinned:saved?.pinned??false};})),active&&!cached&&!session.dialog?this.viewport(active,session):null]);
  const selected=tabs.find(tab=>tab.active);if(size){session.width=size.width;session.height=size.height;}
  return {workspaceId,status:session.status,hibernated:this.isHibernated(session),title:selected?.title??t('serverText.browserName'),url:selected?.url??'',mode:session.mode,autoReturnAt:session.handoff?.deadline??null,activeTabId:session.activeId,viewRevision:session.viewRevision,inputScope:this.inputScope(session),documentScope:this.documentScope(session),inputSeqFloor:session.inputSeqFloor,devicePreset:session.devicePreset,viewerCount:this.viewerCount(session),dialog:session.dialog,agentAvailability:session.agentAvailability,profileName:this.effectiveProfileName(session),forkedFrom:session.forkedFrom,width:session.width,height:session.height,tabs,agentId:session.agentId,error:session.error,agentBusy:this.agentBusy(session),settings:{...session.settings},runtime:{recoveryCount:session.recoveryCount,lastRecoveredAt:session.lastRecoveredAt,lastFailure:session.lastFailure,artifactBytes:session.artifactBytes,artifactCount:session.artifactCount,cleanedArtifacts:session.cleanedArtifacts,uptimeSeconds:session.uptimeStart?Math.max(0,Math.floor((Date.now()-session.uptimeStart)/1000)):0},health:session.health,activity:session.activity.snapshot()};
 }
 async frame(workspaceId:string,after?:string|null,quality:BrowserFrameQuality='balanced',options:FrameLimits&{sessionRevision?:string;viewerId?:string}={}):Promise<BrowserFrameResult>{
  const session=this.session(workspaceId);if(options.viewerId){session.viewers.set(options.viewerId,this.now());if(session.status==='running')this.touch(session);if(session.viewers.size>200)this.viewerCount(session);if(session.viewers.size>200)session.viewers.delete(session.viewers.keys().next().value!);}if(session.resizing)await session.resizing.catch(()=>{});await this.syncPages(session);const page=this.activePage(session);if(session.status!=='running'||!page||session.dialog)return this.frameResult(workspaceId,null,options.sessionRevision);this.touch(session);await this.refreshDocumentRevision(session,page);
  const choice=FRAME_QUALITY[quality],limits={maxWidth:options.maxWidth,maxHeight:options.maxHeight},key=`${quality}:${frameScale({width:session.width,height:session.height},limits)}`;
  if(!session.frameTask){session.frameTask=(async()=>{if(session.lastFrame&&session.frameKey===key&&session.frameTabId===session.activeId&&session.lastFrame.viewRevision===session.viewRevision&&Date.now()-session.lastFrame.capturedAt<choice.cache)return session.lastFrame;
   const tabId=session.activeId!,commits=session.pageState.get(tabId)?.commits;let viewRevision=session.viewRevision,inputScope=this.inputScope(session),documentScope=this.documentScope(session);
   // A new document committed mid-capture restarts it; the picture then belongs to the page as it was when the last attempt began.
   const shot=await captureBrowserFrame(session.context!,page,choice.quality,limits,{onAttempt:()=>{viewRevision=session.viewRevision;inputScope=this.inputScope(session);documentScope=this.documentScope(session);},watchCommits:restart=>{commits?.add(restart);return()=>{commits?.delete(restart);};}}),size=shot.width>0&&shot.height>0?shot:await this.viewport(page,session),id=createHash('sha256').update(tabId).update(viewRevision).update(shot.bytes).digest('hex').slice(0,24);
   // Live input during the capture only spends the picture for clicks; it is still this page, so it is shown (typing stays visible).
   if(session.activeId!==tabId||(inputScope?this.inputScope(session)!==inputScope:session.viewRevision!==viewRevision)||page.isClosed())return null;
   const frame={id,tabId,viewRevision,...(inputScope?{inputScope}:{}),...(documentScope?{documentScope}:{}),dataUrl:`data:image/jpeg;base64,${shot.bytes.toString('base64')}`,width:size.width,height:size.height,capturedAt:Date.now(),...(shot.scale<1?{scale:shot.scale}:{})};session.lastFrame=frame;session.frameKey=key;session.frameTabId=tabId??undefined;return frame;})().finally(()=>{session.frameTask=undefined;});}
  try{const frame=await session.frameTask;return this.frameResult(workspaceId,frame?.id===after?null:frame,options.sessionRevision);}catch(error){if(page.isClosed()||session.status!=='running')return this.frameResult(workspaceId,null,options.sessionRevision);throw error;}
 }
 /** Frame polling re-sends the session only when it changed since the revision the viewer holds. */
 private async frameResult(workspaceId:string,frame:BrowserFrameResult['frame'],knownRevision?:string):Promise<BrowserFrameResult>{
  const session=await this.state(workspaceId),revision=sessionRevision(session);
  if(frame&&(frame.tabId!==session.activeTabId||(frame.inputScope?frame.inputScope!==session.inputScope:frame.viewRevision!==session.viewRevision)))frame=null;
  return knownRevision===revision?{sessionRevision:revision,frame}:{session,sessionRevision:revision,frame};
 }
 /** Stream real-time CDP Page.startScreencast frames to a connected viewer, following tab switches, resizes and restarts. */
 streamFrames(
  workspaceId:string,
  options:Omit<FrameStreamInput,'workspaceId'>,
  push:(event:BrowserFrameResult)=>Promise<void>,
  signal:AbortSignal,
 ):void{
  if(this.disposed||signal.aborted)return;
  const session=this.session(workspaceId);
  const streamId=randomUUID();
  const pacing=options.quality==='auto'&&options.viewerId?new StreamPacing():undefined;
  const manual={fps:25,quality:options.quality==='smooth'?50:options.quality==='sharp'?75:65,scale:1};
  const settleQuality=options.quality==='smooth'?null:options.quality==='balanced'?85:92;
  const limitWidth=Math.min(3840,options.maxWidth??3840),limitHeight=Math.min(2400,options.maxHeight??2400);
  const outbox=new FrameOutbox(()=>pacing?.profile.fps??manual.fps,now=>pacing?.canSend(now)??true);
  let sequence=0;
  let encoder=manual;
  let attachedAt=0;
  let activeCdp:BrowserCDPSession|null=null;
  let activeFormat:'webp'|'jpeg'='webp';
  let attachedKey='';
  let knownRevision:string|undefined;
  let receivedForAttach=false;
  let settleTimer:ReturnType<typeof setTimeout>|undefined;
  let settleSeq=0;
  let closed=false;
  let syncing=false;

  const clearSettle=()=>{if(settleTimer){clearTimeout(settleTimer);settleTimer=undefined;}settleSeq++;};
  const detach=async()=>{
   clearSettle();
   outbox.clear();
   const cdp=activeCdp;activeCdp=null;attachedKey='';receivedForAttach=false;
   if(!cdp)return;
   await cdp.send('Page.stopScreencast').catch(()=>{});
   await cdp.detach().catch(()=>{});
  };

  const current=(cdp:BrowserCDPSession,tabId:string)=>!closed&&!signal.aborted&&!this.disposed&&activeCdp===cdp&&
   session.status==='running'&&session.activeId===tabId&&!session.dialog;
  const offer=(cdp:BrowserCDPSession,tabId:string,data:string,settled=false)=>{
   if(!current(cdp,tabId))return;
   // Bind coordinates and input to the picture at capture, never to a later document at send time.
   const viewRevision=session.viewRevision,inputScope=this.inputScope(session),documentScope=this.documentScope(session);
   const {width,height}=session;
   outbox.offer(async()=>{
    if(!current(cdp,tabId)||viewRevision!==session.viewRevision||inputScope!==this.inputScope(session))return;
    const seq=++sequence;
    const stream=pacing?{
     id:streamId,seq,fps:pacing.profile.fps,quality:settled?settleQuality??encoder.quality:encoder.quality,
     scale:settled?1:encoder.scale,settled,latencyMs:pacing.latencyMs,
    }:undefined;
    const frame={
     id:streamId+'-'+seq,tabId,viewRevision,width,height,capturedAt:Date.now(),
     ...(inputScope?{inputScope}:{}),...(documentScope?{documentScope}:{}),
     dataUrl:'data:image/'+activeFormat+';base64,'+data,...(stream?{stream}:{}),
    };
    pacing?.sent(seq,performance.now(),frame.dataUrl.length,settled);
    await push({frame,...(knownRevision?{sessionRevision:knownRevision}:{})});
   });
  };

  // A still page gets one clear, full-detail picture. A newer paint supersedes a capture already in progress.
  const still=async(cdp:BrowserCDPSession,tabId:string,revision:string,seq:number)=>{
   if(!current(cdp,tabId)||seq!==settleSeq||revision!==session.viewRevision)return;
   const res=await cdp.send<{data?:string}>('Page.captureScreenshot',{
    format:activeFormat,quality:settleQuality??encoder.quality,fromSurface:true,captureBeyondViewport:false,
   }).catch(()=>null);
   if(res?.data&&seq===settleSeq&&revision===session.viewRevision)offer(cdp,tabId,res.data,true);
  };

  const syncAttachment=async()=>{
   if(closed||signal.aborted||this.disposed||syncing)return;
   syncing=true;
   try{
    if(options.viewerId)session.viewers.set(options.viewerId,this.now());
    await this.load(session);
    if(session.status!=='running'||!session.context||session.dialog){await detach();return;}
    if(options.viewerId)this.touch(session);
    await this.syncPages(session);
    const page=this.activePage(session),tabId=session.activeId;
    if(!page||!tabId||page.isClosed()){await detach();return;}
    const key=`${session.generation}:${tabId}:${session.width}x${session.height}`;
    const profile=pacing?.profile??manual;
    if(key===attachedKey&&activeCdp){
     // Reconfigure only during motion. Never restart a static stream just to change an encoder setting.
     if(!settleTimer||encoder.quality===profile.quality||performance.now()-attachedAt<650)return;
    }
    await detach();
    if(closed||signal.aborted||this.disposed)return;
    const cdp=await session.context.newCDPSession(page);
    if(closed||signal.aborted||this.disposed||session.activeId!==tabId){await cdp.detach().catch(()=>{});return;}
    activeCdp=cdp;attachedKey=key;receivedForAttach=false;activeFormat='webp';
    encoder=profile;attachedAt=performance.now();
    let previousData:string|undefined,previousRevision:string|undefined;
    cdp.on?.('Page.screencastFrame',(raw:unknown)=>{
     const {data,sessionId}=raw as {data?:string;sessionId?:number};
     if(typeof sessionId!=='number'||activeCdp!==cdp)return;
     // Release Chromium independently of the viewer. The outbox coalesces unsent paints.
     void cdp.send('Page.screencastFrameAck',{sessionId}).catch(()=>{});
     if(!data||!current(cdp,tabId))return;
     receivedForAttach=true;
     if(data===previousData&&previousRevision===session.viewRevision)return;
     previousData=data;previousRevision=session.viewRevision;
     clearSettle();
     offer(cdp,tabId,data);
     if(settleQuality){
      const revision=session.viewRevision,seq=settleSeq;
      settleTimer=setTimeout(()=>{
       settleTimer=undefined;
       void still(cdp,tabId,revision,seq);
      },280);
      settleTimer.unref?.();
     }
    });
    // Only the encoded image changes size. The page viewport and pointer mapping stay in CSS pixels.
    const bound=(max:number,css:number)=>encoder.scale===1?max:Math.max(64,Math.round(Math.min(max,css)*encoder.scale));
    const params={quality:encoder.quality,maxWidth:bound(limitWidth,session.width),maxHeight:bound(limitHeight,session.height),everyNthFrame:1};
    try{
     await cdp.send('Page.startScreencast',{format:'webp',...params});
    }catch{
     activeFormat='jpeg';
     await cdp.send('Page.startScreencast',{format:'jpeg',...params});
    }
    const metaOnly=await this.frameResult(workspaceId,null,knownRevision);
    if(!current(cdp,tabId))return;
    knownRevision=metaOnly.sessionRevision;
    if(metaOnly.session)await push(metaOnly);
    if(!receivedForAttach){
     await sleep(180);
     if(!receivedForAttach)await still(cdp,tabId,session.viewRevision,settleSeq);
    }
   }catch{
    await detach();
   }finally{syncing=false;}
  };

  // Static pages may never paint again. Push control changes without probing titles or capturing a screenshot.
  let controlKey='';
  const wake=()=>{
   void syncAttachment();
   const key=session.mode+':'+(session.handoff?.deadline??'');
   if(key===controlKey||closed||signal.aborted)return;
   controlKey=key;
   void this.state(workspaceId,true).then(current=>{
    if(closed||signal.aborted||controlKey!==key)return;
    knownRevision=sessionRevision(current);
    return push({session:current,sessionRevision:knownRevision,frame:null});
   }).catch(()=>{});
  };
  let wakers=this.screencastWakers.get(workspaceId);
  if(!wakers){wakers=new Set();this.screencastWakers.set(workspaceId,wakers);}
  wakers.add(wake);
  void syncAttachment();
  const timer=setInterval(()=>{void syncAttachment();},400);
  timer.unref?.();
  const stop=()=>{
   if(closed)return;
   closed=true;
   clearInterval(timer);
   this.streams.delete(streamId);
   wakers?.delete(wake);
   if(wakers&&!wakers.size)this.screencastWakers.delete(workspaceId);
   void detach();
  };
  this.streams.set(streamId,{stop,accept:input=>{
   if(!pacing||input.workspaceId!==workspaceId||input.viewerId!==options.viewerId)return false;
   const ok=pacing.ack(input.seq,performance.now(),input.decodeMs,input.heldMs);
   if(ok)outbox.wake();
   return ok;
  }});
  signal.addEventListener('abort',stop,{once:true});
 }
 private async serialized<T>(session:LiveSession,operation:()=>Promise<T>):Promise<T>{const result=session.tail.then(operation,operation);session.tail=result.then(()=>{},()=>{});return result;}
 private async cleanArtifacts(session:LiveSession):Promise<void>{if(session.artifactTask)return session.artifactTask;session.artifactTask=(async()=>{const result=await maintainArtifacts(this.artifactDir(session.workspaceId),session.settings);session.artifactBytes=result.bytes;session.artifactCount=result.count;session.cleanedArtifacts+=result.cleaned;})().finally(()=>{session.artifactTask=undefined;});return session.artifactTask;}
 /** What a manual target is checked against: the exact picture for clicks, the page context for everything else. */
 private manualContext(session:LiveSession){return {activeId:session.activeId,viewRevision:session.viewRevision,inputScope:this.inputScope(session)};}
 async action(workspaceId:string,action:BrowserAction,target?:BrowserTarget):Promise<BrowserSession>{
  if(action.kind==='takeover')return this.takeover(workspaceId,action,target);
  if(action.kind==='hold'){
   const session=this.session(workspaceId);
   if(session.mode==='manual'&&session.handoff?.deadline===action.autoReturnAt)this.holdManual(session);
   return this.state(workspaceId);
  }
  // The panel's port entry is resolved to an address by the plugin entry (index.server.ts); a bare port opens nothing here.
  if(action.kind==='openPort')throw new Error(t('serverError.portNotListed',{port:action.port}));
  const session=this.session(workspaceId);await this.load(session);if(action.kind!=='stop')this.touch(session);
  // Stopping or restarting ends the browser itself, so it never queues behind a page call that does not return.
  const lifecycle=action.kind==='stop'||action.kind==='restart'||action.kind==='handleDialog'||action.kind==='mode';
  const run=async()=>{
  if(action.kind==='settings'||action.kind==='cleanup'||action.kind==='handleDialog'||action.kind==='fitStage')return this.performAction(workspaceId,action);
  if(!lifecycle)await this.syncPages(session);
  if(needsManualTarget(action)){const viewed=this.activePage(session);if(viewed)await this.refreshDocumentRevision(session,viewed);assertManualTarget(target,this.manualContext(session),action.kind==='click');}
  const originalTarget='tabId'in action?action.tabId:action.kind==='newTab'?null:session.activeId;
  const activityId=session.activity.start('manual',action.kind,this.activityPage(session,originalTarget));
  try{const result=await this.performAction(workspaceId,action,originalTarget,target);await this.finishActivity(session,activityId,false,originalTarget??(action.kind==='newTab'?session.activeId:null));result.activity=session.activity.snapshot();return result;}
  catch(error){await this.finishActivity(session,activityId,true,originalTarget);throw error;}
  };
  if(lifecycle)return run();
  // A dialog suspends the underlying click/navigation. Return its state so the panel can answer it, while the queue remains held.
  let notify:()=>void=()=>{};const dialogOpened=new Promise<BrowserSession>((resolve,reject)=>{notify=()=>{void this.state(workspaceId).then(resolve,reject);};session.dialogWaiters.add(notify);});
  try{return await Promise.race([this.serialized(session,run),dialogOpened]);}finally{session.dialogWaiters.delete(notify);}
 }
 /**
  * Live input from one viewer: typing, keys, wheel scrolling and clicks, in order. Keys and text continue on the page
  * context the viewer saw (tab, document, viewport, control) without waiting for a new picture, so a burst of typing and
  * its Enter all arrive; a click still needs the exact picture it was made on. Another viewer's input, an Agent step, a
  * dialog, a tab change or a new document ends the stream: input queued for the old page is refused, never replayed.
  */
 async input(workspaceId:string,request:BrowserInputRequest):Promise<BrowserInputResult>{
  const session=this.session(workspaceId);await this.load(session);this.touch(session);
  // dispatching: an event is with the page right now; a dialog that opens then holds that event (pending), not the rest.
  let applied=0,dispatching=false;
  const hoverOnly=request.events.every(event=>event.kind==='move');
  const reply=async(status:BrowserInputResult['status'],continuation:string|null=null,pending=false):Promise<BrowserInputResult>=>({status,applied,continuation,pending,session:await this.state(workspaceId,hoverOnly)});
  const run=async():Promise<BrowserInputResult>=>{
   const previous=session.inputStream,[first]=request.events,last=session.inputSeqs.get(request.viewerId);
   // Each viewer's batches only move forward, even after another viewer typed in between. A viewer no longer remembered must
   // send above every forgotten viewer's last batch (clients start above inputSeqFloor), so a forgotten batch never comes back.
   if(last!==undefined?request.seq<=last:request.seq<=session.inputSeqFloor)return reply('stale');
   if(session.status!=='running'||session.stopping||session.mode!=='manual')return reply('stale');
   if(session.dialog)return reply('blocked');
   if(this.agentBusy(session))return reply('busy');
   await this.syncPages(session);const page=this.activePage(session);
   if(!page||request.target.tabId!==session.activeId)return reply('stale');
   await this.refreshDocumentRevision(session,page);
   if(first.kind==='click'?request.target.viewRevision!==session.viewRevision:!request.target.inputScope||request.target.inputScope!==this.inputScope(session))return reply('stale');
   // The previous viewer's queued input was made for a page this viewer is now changing.
   if(!hoverOnly){
    if(previous&&previous.viewerId!==request.viewerId)session.inputEpoch++;
    session.inputStream={viewerId:request.viewerId,seq:request.seq};
   }
   session.inputSeqs.delete(request.viewerId);session.inputSeqs.set(request.viewerId,request.seq);
   if(session.inputSeqs.size>64){const [forgotten,seq]=session.inputSeqs.entries().next().value!;session.inputSeqs.delete(forgotten);session.inputSeqFloor=Math.max(session.inputSeqFloor,seq);}
   const scope=this.inputScope(session),tabId=session.activeId!,generation=session.generation;
   const activityId=hoverOnly?null:session.activity.continue('manual',first.kind,this.activityPage(session,tabId));
   session.manualOps++;
   try{
    for(const event of request.events){
     if(applied>0){
      // A later event runs only while the page context holds: an Enter that loaded a new document ends the batch.
      if(event.kind==='click'||session.generation!==generation||session.dialog||session.mode!=='manual'||session.activeId!==tabId||page.isClosed())break;
      await this.refreshDocumentRevision(session,page);if(this.inputScope(session)!==scope)break;
     }else if(event.kind==='click'){
      const size=await this.viewport(page,session);
      if(session.viewRevision!==request.target.viewRevision||session.activeId!==tabId)break;
      if(event.x<0||event.y<0||event.x>=size.width||event.y>=size.height)throw new Error(t('serverError.clickOutside'));
     }
     if(event.kind!=='move')this.manualActivity(session,event.kind);
     dispatching=true;try{await this.dispatchInput(page,event);}finally{dispatching=false;}applied++;
    }
   }catch(error){
    if(generation===session.generation&&!session.stopping)session.error=safeFailure(error);
    if(!hoverOnly)this.invalidateView(session);if(activityId)await this.finishActivity(session,activityId,true,tabId);throw error;
   }finally{session.manualOps--;}
   if(applied&&session.handoff&&request.events[0].kind==='click')await this.checkEditing(session,page);
   if(!hoverOnly)this.invalidateView(session);if(applied)session.error=null;if(activityId)await this.finishActivity(session,activityId,applied===0,tabId);
   const done=applied===request.events.length;
   return reply(done?'applied':'stale',done&&this.inputScope(session)===scope?scope:null);
  };
  // A dialog suspends the key or click that opened it (pending: it finishes once the dialog is answered); the rest of the
  // batch does not run. A dialog that was already open when the batch came ran nothing at all.
  let notify:()=>void=()=>{};const dialogOpened=new Promise<BrowserInputResult>((resolve,reject)=>{notify=()=>{void reply('blocked',null,dispatching).then(resolve,reject);};session.dialogWaiters.add(notify);});
  try{return await Promise.race([this.serialized(session,run),dialogOpened]);}finally{session.dialogWaiters.delete(notify);}
 }
 private async dispatchInput(page:Page,event:BrowserInputEvent):Promise<void>{
  if(event.kind==='click')await page.mouse.click(event.x,event.y);
  else if(event.kind==='move')await page.mouse.move(event.x,event.y);
  else if(event.kind==='down'){await page.mouse.move(event.x,event.y);await page.mouse.down(event.button?{button:event.button}:undefined);}
  else if(event.kind==='up'){await page.mouse.move(event.x,event.y);await page.mouse.up(event.button?{button:event.button}:undefined);}
  else if(event.kind==='scroll')await page.mouse.wheel(event.deltaX,event.deltaY);
  else if(event.kind==='text')await page.keyboard.insertText(event.text);
  else await page.keyboard.press(event.key);
 }
 /**
  * From Agent mode, one navigation the viewer confirmed: switch to manual (the bridge refuses the Agent's next write), let
  * the Agent's current step finish, then navigate only if the tab, document and viewport are still the ones confirmed on.
  */
 private async takeover(workspaceId:string,action:Extract<BrowserAction,{kind:'takeover'}>,target?:BrowserTarget):Promise<BrowserSession>{
  const session=this.session(workspaceId);await this.load(session);
  if(session.status!=='running'||session.stopping)throw new Error(t('serverError.startFirst'));
  await this.syncPages(session);const page=this.activePage(session);
  if(!page||!target||target.tabId!==session.activeId)throw new Error(STALE_CONFIRMATION());
  await this.refreshDocumentRevision(session,page);
  // The confirmation is for the page shown when the sheet opened. Another document there (or tab, or size) voids it before
  // anything changes; an Agent step on the same page does not. Older clients without documentScope need their exact context.
  const confirmed=target.documentScope?target.documentScope===this.documentScope(session):target.inputScope?target.inputScope===this.inputScope(session):target.viewRevision===session.viewRevision;
  const click=action.then.kind==='click';
  if(!confirmed||(click&&target.viewRevision!==session.viewRevision))throw new Error(STALE_CONFIRMATION());
  const place=()=>this.documentScope(session),expected=place();
  const temporary=click||action.then.kind==='scroll';
  const busyClick=click&&[...session.leases.values()].some(lease=>lease.write);
  const entering=session.mode!=='manual';
  if(entering)this.changeMode(session,'manual',temporary);
  const handoff=session.handoff,revision=session.viewRevision;
  try{
   if(entering)await this.persist(session);
   const deadline=Date.now()+this.budgets.takeoverWaitMs;
   while(this.agentBusy(session)){if(Date.now()>=deadline)throw new Error(t('serverError.takeoverBusy'));await sleep(100);}
   await this.syncPages(session);const current=this.activePage(session);if(current)await this.refreshDocumentRevision(session,current);
   if(!current||place()!==expected||busyClick||(click&&revision!==session.viewRevision))throw new Error(t('serverError.takeoverPageChanged'));
   const context=this.manualContext(session);
   return await this.action(workspaceId,action.then,{tabId:context.activeId!,viewRevision:context.viewRevision,...(context.inputScope?{inputScope:context.inputScope}:{})});
  }catch(error){
   if(handoff&&session.handoff===handoff)this.holdManual(session);
   throw error;
  }
 }
 private finishHandoff(session:LiveSession):void{
  const handoff=session.handoff;
  if(!handoff)return;
  clearTimeout(handoff.timer);
  session.handoff=undefined;
  handoff.finish();
 }
 private holdManual(session:LiveSession):void{
  session.manualSince=Date.now();
  if(!session.handoff)return;
  this.finishHandoff(session);
  this.tasks.cancel(session.workspaceId,t('task.manual'));
  this.wakeScreencast(session.workspaceId);
 }
 private async checkEditing(session:LiveSession,page:Page):Promise<void>{
  const handoff=session.handoff;
  if(handoff&&await needsManualControl(page)&&session.handoff===handoff)this.holdManual(session);
 }
 private manualActivity(session:LiveSession,kind:string):void{
  session.manualSince=Date.now();
  const handoff=session.handoff;
  if(!handoff)return;
  if((kind!=='click'&&kind!=='scroll')||session.dialog||session.health?.state==='login_required'){
   this.holdManual(session);return;
  }
  clearTimeout(handoff.timer);
  const delay=kind==='scroll'?3000:5000;
  handoff.deadline=Date.now()+delay;
  const timer=setTimeout(()=>{
   const valid=()=>session.handoff===handoff&&handoff.timer===timer&&session.mode==='manual';
   void this.serialized(session,async()=>{
    if(!valid())return;
    const page=this.activePage(session);
    if(!page||session.status!=='running'||session.stopping||session.dialog||session.health?.state==='login_required'){
     this.holdManual(session);return;
    }
    await this.checkEditing(session,page);
    if(!valid())return;
    if(page!==this.activePage(session)||session.manualOps||session.dialog){this.holdManual(session);return;}
    this.changeMode(session,'agent');
    await this.persist(session);
   }).catch(error=>{if(valid())this.holdManual(session);session.error=safeFailure(error);});
  },delay);
  handoff.timer=timer;timer.unref?.();
  this.wakeScreencast(session.workspaceId);
 }
 private changeMode(session:LiveSession,mode:LiveSession['mode'],temporary=false):void{
  if(mode==='manual'&&!temporary)this.holdManual(session);
  if(session.mode===mode)return;
  if(mode==='manual'){
   session.manualSince=Date.now();
   if(temporary){
    session.handoff=temporaryHandoff();
    session.workerNeedsReview=true;
   }else this.tasks.cancel(session.workspaceId,t('task.manual'));
   // A quick handoff must not restart a partially executed batch.
   for(const lease of session.leases.values())if(lease.write){lease.interrupted=true;lease.batch?.abort();}
  }else{
   this.finishHandoff(session);
   session.manualSince=undefined;
  }
  session.mode=mode;
  this.endInputStream(session);
 }
 private async performAction(workspaceId:string,action:BrowserAction,originalTarget?:string|null,target?:BrowserTarget):Promise<BrowserSession>{
  const session=this.session(workspaceId);await this.load(session);
   if(action.kind==='mode'){this.changeMode(session,action.mode);await this.persist(session);return this.state(workspaceId);}
   if(action.kind==='settings'){session.settings=browserSettingsSchema.parse({...session.settings,...action.settings});if(!session.settings.autoRecover&&session.recoveryTimer){clearTimeout(session.recoveryTimer);session.recoveryTimer=undefined;session.status='error';}await this.persist(session);return this.state(workspaceId);}
   if(action.kind==='cleanup'){await this.cleanArtifacts(session);return this.state(workspaceId);}
   if(action.kind==='fitStage'){
    if(session.status!=='running'||session.stopping||session.devicePreset!=='custom'||this.agentBusy(session)||session.manualOps>0)return this.state(workspaceId);
    if(Math.abs(session.width-action.width)<12&&Math.abs(session.height-action.height)<12)return this.state(workspaceId);
    session.resizing=(async()=>{
     await session.frameTask?.catch(()=>{});
     await Promise.all([...session.pages.entries()].filter(([,p])=>!p.isClosed()).map(([id,p])=>applyDeviceEmulation(p,session.pageCdp.get(id)!,'custom',{width:action.width,height:action.height},true,session.browserVersion)));
     session.deviceWidth=action.width;session.deviceHeight=action.height;session.width=action.width;session.height=action.height;
     this.endInputStream(session);
    })();
    try{await session.resizing;}finally{session.resizing=undefined;}
    await this.persist(session);return this.state(workspaceId);
   }
   if(action.kind==='handleDialog'){if(session.mode!=='manual')throw new Error(t('serverError.takeoverDialogFirst'));return this.handleDialog(session,action.dialogId,action.accept,action.promptText);}
   if(session.mode!=='manual')throw new Error(t('serverError.takeoverFirst'));if(this.agentBusy(session))throw new Error(t('serverError.agentFinishing'));
   this.manualActivity(session,action.kind);
   session.manualOps++;const generation=session.generation;
   try{
   if(action.kind==='stop'){session.desiredRunning=false;await this.stopSession(session,false);return this.state(workspaceId);}
   if(action.kind==='restart'){session.desiredRunning=true;await this.stopSession(session,true);await this.start(workspaceId);return this.state(workspaceId);}
   if(session.status!=='running')throw new Error(t('serverError.startFirst'));await this.syncPages(session);const page=originalTarget?this.requirePage(session,originalTarget):this.activePage(session);if(!page&&action.kind!=='newTab')throw new Error(t('serverError.noPage'));
   if(needsManualTarget(action)){assertManualTarget(target,this.manualContext(session),action.kind==='click');this.invalidateView(session);}
   const executionRevision=session.viewRevision;
   try{switch(action.kind){
    case 'navigate':session.health=null;await page!.goto(normalizeNavigationUrl(action.url),{waitUntil:'domcontentloaded'});break;
    case 'back':session.health=null;await page!.goBack({waitUntil:'domcontentloaded'});break;
    case 'forward':session.health=null;await page!.goForward({waitUntil:'domcontentloaded'});break;
    case 'reload':session.health=null;await page!.reload({waitUntil:'domcontentloaded'});break;
    case 'home':await this.loadNewTabPage(session,page!,this.pageId(session,page!)??'');break;
    case 'click':{const size=await this.viewport(page!,session);assertManualTarget({tabId:originalTarget!,viewRevision:executionRevision},session);if(action.x<0||action.y<0||action.x>=size.width||action.y>=size.height)throw new Error(t('serverError.clickOutside'));await page!.mouse.click(action.x,action.y);await this.checkEditing(session,page!);break;}
    case 'scroll':await page!.mouse.wheel(action.deltaX,action.deltaY);await this.checkEditing(session,page!);break;
    case 'text':await page!.keyboard.insertText(action.text);break;
    case 'key':await page!.keyboard.press(action.key);break;
    case 'viewport':
    case 'devicePreset':{
     session.resizing=(async()=>{
      await session.frameTask?.catch(()=>{});
      const preset=action.kind==='devicePreset'?action.preset:'custom',size=action.kind==='devicePreset'?DEVICE_PRESETS[action.preset]:action;
      await Promise.all([...session.pages.entries()].filter(([,p])=>!p.isClosed()).map(([id,p])=>applyDeviceEmulation(p,session.pageCdp.get(id)!,preset,{width:size.width,height:size.height},true,session.browserVersion)));
      session.devicePreset=preset;session.deviceWidth=size.width;session.deviceHeight=size.height;session.width=size.width;session.height=size.height;
      // A size or device change ends live input, so a later change back to the same values cannot revive it.
      this.endInputStream(session);
     })();
     try{await session.resizing;}finally{session.resizing=undefined;}
     break;
    }
    case 'fitWidth':{
     let remaining=false;
     session.resizing=(async()=>{
      await session.frameTask?.catch(()=>{});
      const fitted=await fitPageWidth(page!,2560,this.budgets.measureMs);
      session.width=fitted.width;session.height=fitted.height;session.deviceWidth=fitted.width;session.deviceHeight=fitted.height;session.devicePreset='custom';this.endInputStream(session);await applyDeviceEmulation(page!,session.pageCdp.get(session.activeId!)!,'custom',fitted,true,session.browserVersion);remaining=fitted.limitReached;
     })();
     try{await session.resizing;}finally{session.resizing=undefined;session.lastFrame=undefined;}
     if(remaining)throw new Error(t('serverError.widthRemaining'));
     break;
    }
    case 'newTab':{if(session.pages.size>=session.settings.maxTabs)throw new Error(t('serverError.maxTabs',{count:session.settings.maxTabs}));const url=action.url!==undefined?normalizeNavigationUrl(action.url):null;const created=await this.createOwnedPage(session);const newId=await this.trackPage(session,created);if(url){session.health=null;await created.goto(url,{waitUntil:'domcontentloaded'});}else await this.loadNewTabPage(session,created,newId);break;}
    // Switching away ends live input for the old tab for good: coming back (A → B → A) starts a new context, never the old one.
    case 'tab':{const target=this.requirePage(session,action.tabId);if(session.activeId!==action.tabId){session.activeId=action.tabId;this.endInputStream(session);}session.health=null;await target.bringToFront();break;}
    case 'pin':this.requirePage(session,action.tabId);session.pageState.get(action.tabId)!.pinned=action.pinned;break;
    case 'closeTab':{const target=this.requirePage(session,action.tabId);if(session.pageState.get(action.tabId)?.pinned)throw new Error(t('serverError.pinnedClose'));await target.close();if(!session.pages.size){const created=await this.createOwnedPage(session);const newId=await this.trackPage(session,created);await this.loadNewTabPage(session,created,newId);}break;}
   }}catch(error){
    // A call cut short by stopping or restarting the browser is not this browser's error.
    if(generation===session.generation&&!session.stopping){if(['navigate','back','forward','reload'].includes(action.kind)||(action.kind==='newTab'&&action.url)){const state=session.activeId?session.pageState.get(session.activeId):undefined;if(state)state.requestFailure=safeFailure(error);session.health=null;}session.error=safeFailure(error);await this.persist(session);}
    if(needsManualTarget(action))this.invalidateView(session);throw error;}
   if(needsManualTarget(action))this.invalidateView(session);session.error=null;await this.persist(session);return this.state(workspaceId);
   }finally{session.manualOps--;}
 }
 async read(workspaceId:string,input:Omit<BrowserReadInput,'workspaceId'>,source:BrowserActivity['source']='manual'):Promise<BrowserReading>{
  const session=this.session(workspaceId),tabId=input.tabId??session.activeId,activityId=session.activity.start(source,'browser_read_page',this.activityPage(session,tabId));this.touch(session);
  try{const result=await this.performRead(workspaceId,input);await this.finishActivity(session,activityId,false,tabId);return result;}
  catch(error){await this.finishActivity(session,activityId,true,tabId);throw error;}
 }
 private async performRead(workspaceId:string,input:Omit<BrowserReadInput,'workspaceId'>):Promise<BrowserReading>{
  const session=this.session(workspaceId);if(session.status!=='running')throw new Error(t('serverError.startFirst'));await this.syncPages(session);const parsed=readPageInputSchema.parse({...input,workspaceId});const page=parsed.tabId?this.requirePage(session,parsed.tabId):this.activePage(session);if(!page)throw new Error(t('serverError.noReadableTab'));const id=this.pageId(session,page)!;return readPageContent(page,id,parsed,this.runtimeRoot,this.budgets.pageReadMs);
 }
 async diagnostics(workspaceId:string,source:BrowserActivity['source']='manual'):Promise<BrowserDiagnostics>{
  const session=this.session(workspaceId),tabId=session.activeId,activityId=session.activity.start(source,'browser_diagnostics',this.activityPage(session,tabId));this.touch(session);
  try{const result=await this.performDiagnostics(workspaceId);await this.finishActivity(session,activityId,false,tabId);result.session.activity=session.activity.snapshot();return result;}
  catch(error){await this.finishActivity(session,activityId,true,tabId);throw error;}
 }
 private async performDiagnostics(workspaceId:string):Promise<BrowserDiagnostics>{
  const session=this.session(workspaceId);await this.load(session);await this.syncPages(session);const page=this.activePage(session),info=session.activeId?session.pageState.get(session.activeId):undefined;
  const checks:BrowserDiagnostics['checks']=[];let cdpOk=false;
  if(page&&session.context&&session.status==='running'){
   let cdp:Awaited<ReturnType<BrowserContext['newCDPSession']>>|undefined;
   let timer:ReturnType<typeof setTimeout>|undefined;
   try{cdp=await session.context.newCDPSession(page);await Promise.race([cdp.send('Target.getTargetInfo'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('CDP timeout')),5000);})]);cdpOk=true;}catch{}finally{if(timer)clearTimeout(timer);await cdp?.detach().catch(()=>{});}
  }
  checks.push({name:t('diagnostics.browserCdp'),status:cdpOk?'ok':'error',detail:cdpOk?t('diagnostics.cdpReady'):t('diagnostics.cdpNotReady')});
  const engineResolved=await this.resolveExecutable().catch(()=>null);
  checks.push({name:t('diagnostics.engine'),status:engineResolved?'ok':'warning',detail:t('diagnostics.engineSummary',{engine:this.engine,executable:engineResolved?path.basename(engineResolved.path):'-',headless:engineResolved?.headlessNew?'--headless=new':'--headless',profileMode:this.profileMode})});
  checks.push(this.sandboxCheck(session));
  const profileDirName=this.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.effectiveProfileName(session);
  const profile=session.runtime?.profileDir??this.profileDataDir(profileDirName);
  const writable=await access(profile,constants.W_OK).then(()=>true,()=>false);checks.push({name:t('diagnostics.profile'),status:writable?'ok':'warning',detail:writable?t('diagnostics.profileWritable'):t('diagnostics.profileNotWritable')});
  // Optional runtime extras: lib/ joins LD_LIBRARY_PATH and fonts.conf becomes FONTCONFIG_FILE; otherwise the system's own are used.
  const exists=(file:string)=>access(file).then(()=>true,()=>false),fonts=await exists(path.join(this.runtimeRoot,'fonts.conf')),libs=await exists(path.join(this.runtimeRoot,'lib'));
  checks.push({name:t('diagnostics.fontsLibraries'),status:cdpOk?'ok':'warning',detail:t('diagnostics.fontsSummary',{browser:cdpOk?t('diagnostics.chromiumRunning'):t('diagnostics.chromiumStopped'),fonts:fonts?t('diagnostics.runtimeFonts'):t('diagnostics.systemFonts'),libraries:libs?t('diagnostics.runtimeLibraries'):t('diagnostics.systemLibraries')})});
  const agentTools=await exists(path.join(this.runtimeRoot,'node_modules/@playwright/mcp/cli.js'));
  checks.push({name:t('diagnostics.agentTools'),status:agentTools?'ok':'warning',detail:agentTools?t('diagnostics.agentToolsReady'):t('diagnostics.agentToolsMissing')});
  try{checks.push({name:t('diagnostics.networkProxy'),status:'ok',detail:browserProxy()?t('diagnostics.browserProxy'):['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy','ALL_PROXY','all_proxy'].some(key=>process.env[key])?t('diagnostics.daemonProxy'):t('diagnostics.noProxy')});}
  catch(error){checks.push({name:t('diagnostics.networkProxy'),status:'error',detail:safeFailure(error)});}
  let origin='';try{origin=page?new URL(page.url()).origin:'';if(origin==='null')origin=t('serverText.localDemo');}catch{}
  let state:BrowserHealth['state']='unknown',summary=t('diagnostics.unknownPage');let signals:{password:boolean;loginForm:boolean;hasContent:boolean}|null=null;
  if(page&&session.status==='running'&&cdpOk){
   // i18n-ignore: site login labels matched as data by the diagnostic probe.
   try{signals=await withTimeout(page.evaluate<{password:boolean;loginForm:boolean;hasContent:boolean}|null>(`(()=>{const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};const password=[...document.querySelectorAll('input[type=password]')].some(visible);const forms=[...document.querySelectorAll('form')].filter(visible);const loginForm=forms.some(f=>f.querySelector('input')&&/登录|登入|sign[ -]?in|log[ -]?in/i.test(f.innerText.slice(0,1500)));return{password,loginForm,hasContent:!!document.body?.innerText.trim()}})()`),this.budgets.diagnosticsScriptMs,()=>null);}catch{}
   if(info?.requestFailure){state='network_error';summary=info.requestFailure;}
   else if(info?.httpStatus===401){state='login_required';summary=t('diagnostics.httpUnauthorized');}
   else if(info?.httpStatus===403){state='unknown';summary=t('diagnostics.httpForbidden');}
   else if(signals?.password||signals?.loginForm){state='login_required';summary=t('diagnostics.loginForm');}
   else if(signals?.hasContent){state='accessible';summary=t('diagnostics.accessible');}
   else{summary=t('diagnostics.emptyPage');}
  }
  // A failed navigation can replace the document while the read-only CDP probe runs.
  // Preserve its known failure instead of obscuring it with a transient probe result.
  if(session.status==='running'&&info?.requestFailure){state='network_error';summary=info.requestFailure;}
  const health:BrowserHealth={state,summary,checkedAt:Date.now(),httpStatus:info?.httpStatus??null,origin};session.health=health;checks.push({name:t('diagnostics.pageLogin'),status:state==='accessible'?'ok':state==='network_error'?'error':'warning',detail:summary});return {session:await this.state(workspaceId),checks,health};
 }
 /** Page diagnostics: is Chromium's sandbox on for the running browser, or will it be for the next start. */
 private sandboxCheck(session:LiveSession):BrowserDiagnostics['checks'][number]{
  const name=t('diagnostics.sandbox'),running=session.status==='running'&&session.sandbox;
  const mode=running?session.sandbox!.mode:browserSandboxMode(),fallback=running?session.sandbox!.fallbackReason:mode==='auto'?this.sandboxUnavailable??undefined:undefined;
  if(running&&session.sandbox!.enabled)return {name,status:'ok',detail:t('diagnostics.sandboxEnabled')};
  if(mode==='off')return {name,status:'warning',detail:t('diagnostics.sandboxDisabled')};
  if(fallback)return {name,status:'warning',detail:t('diagnostics.sandboxFallback',{reason:fallback})};
  return {name,status:'ok',detail:mode==='on'?t('diagnostics.sandboxForced'):t('diagnostics.sandboxAuto')};
 }
 private recordDialog(session:LiveSession,tabId:string,handle:PageDialog,watched=false):void{
  if(session.mode==='manual')this.holdManual(session);
  // Playwright's own report of a tab's dialog replaces one shown from the dialog watch: a tab has one dialog open at a time.
  if(!watched)for(const [id,pending] of session.pendingDialogs)if(pending.watched&&pending.snapshot.tabId===tabId)session.pendingDialogs.delete(id);
  const snapshot:BrowserDialog={id:randomUUID(),tabId,type:handle.type(),message:handle.message().slice(0,10000),defaultValue:handle.defaultValue().slice(0,10000),openedAt:Date.now()};session.pendingDialogs.set(snapshot.id,{snapshot,handle,watched});this.advanceDialog(session);this.endInputStream(session);for(const notify of session.dialogWaiters)notify();
 }
 /**
  * A dialog the dialog watch saw open. Playwright reports the dialogs of every page it has reported itself (trackPage keeps one
  * that opens while the page is being tracked), and reports a page whose dialog it missed only once that dialog is gone
  * (dialog-watch.ts). So when, after WATCHED_DIALOG_MS and once the pages Playwright has reported are tracked, the dialog is
  * still open, its page is not one of the tabs and no dialog of it is waiting, it is shown from the watch, which answers it.
  */
 private watchedDialogOpened(session:LiveSession,generation:number,dialog:WatchedDialog):void{
  if(generation!==session.generation||session.stopping)return;session.watchedDialogs.set(dialog.targetId,dialog);
  const timer=setTimeout(()=>void (async()=>{
   if(session.pendingPages.size)await withTimeout(session.trackTail,WATCHED_DIALOG_TRACKING_MS,()=>undefined);
   if(generation!==session.generation||session.stopping||session.watchedDialogs.get(dialog.targetId)!==dialog||session.pages.has(dialog.targetId))return;
   if([...session.pendingDialogs.values()].some(pending=>pending.snapshot.tabId===dialog.targetId))return;
   this.recordDialog(session,dialog.targetId,{type:()=>dialog.type,message:()=>dialog.message,defaultValue:()=>dialog.defaultValue,accept:promptText=>dialog.respond(true,promptText),dismiss:()=>dialog.respond(false)},true);
  })(),WATCHED_DIALOG_MS);timer.unref?.();
 }
 /** Answered (here or by another client) or its page is gone: a dialog shown from the watch for that target goes. */
 private watchedDialogClosed(session:LiveSession,targetId:string):void{
  session.watchedDialogs.delete(targetId);const count=session.pendingDialogs.size;
  for(const [id,pending] of session.pendingDialogs)if(pending.watched&&pending.snapshot.tabId===targetId)session.pendingDialogs.delete(id);
  if(session.pendingDialogs.size!==count){this.advanceDialog(session);this.endInputStream(session);}
 }
 private advanceDialog(session:LiveSession):void{const pending=session.pendingDialogs.values().next().value;session.dialog=pending?.snapshot??null;session.dialogHandle=pending?.handle;}
 private clearPageDialogs(session:LiveSession,tabId:string):void{for(const [id,pending]of session.pendingDialogs)if(pending.snapshot.tabId===tabId)session.pendingDialogs.delete(id);this.advanceDialog(session);this.endInputStream(session);}
 private async handleDialog(session:LiveSession,dialogId:string,accept:boolean,promptText?:string,source:BrowserActivity['source']='manual'):Promise<BrowserSession>{
  const pending=session.dialog,handle=session.dialogHandle;if(!pending||!handle||pending.id!==dialogId)throw new Error(t('serverError.dialogRefresh'));
  const activity=session.activity.start(source,'handleDialog',this.activityPage(session,pending.tabId));
  try{if(accept)await handle.accept(pending.type==='prompt'?promptText:undefined);else await handle.dismiss();session.pendingDialogs.delete(dialogId);this.advanceDialog(session);this.endInputStream(session);await this.finishActivity(session,activity,false,pending.tabId);return this.state(session.workspaceId);}
  catch(error){await this.finishActivity(session,activity,true,pending.tabId);throw error;}
 }
 async setAgentId(workspaceId:string,agentId:string|null):Promise<void>{const session=this.session(workspaceId);session.agentId=agentId;await this.atomicPrivate(path.join(path.dirname(this.metadataPath(workspaceId)),'agent.json'),JSON.stringify({agentId})+'\n');}
 async getAgentId(workspaceId:string):Promise<string|null>{const session=this.session(workspaceId);await this.load(session);return session.agentId;}
 private async stopSession(session:LiveSession,preserveDesired:boolean):Promise<void>{
  this.finishHandoff(session);session.manualSince=undefined;
  this.tasks.cancel(session.workspaceId);
  if(session.recoveryTimer){clearTimeout(session.recoveryTimer);session.recoveryTimer=undefined;}if(session.persistTimer){clearTimeout(session.persistTimer);session.persistTimer=undefined;}
  this.rememberTabs(session);session.stopping=true;if(!preserveDesired)session.desiredRunning=false;session.activity.failRunning(true);session.leases.clear();let persistenceError:unknown;try{await this.persist(session);}catch(error){persistenceError=error;}
  const mcpHost=session.mcpHost;session.mcpHost=undefined;
  const runtime=session.runtime,isolatedContext=session.isolatedContext,ownedPages=[...session.pages.entries()];
  session.generation++;this.endInputStream(session);session.token=null;session.viewers.clear();session.sandbox=null;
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
   await this.releaseProfileRuntimeIfUnused(runtime).catch(()=>{});
  }
  session.runtime=undefined;session.isolatedContext=undefined;session.scopedContext=undefined;session.browser=undefined;session.context=undefined;session.child=undefined;session.pages.clear();session.pageState.clear();session.pageCdp.clear();session.pendingDialogs.clear();session.dialog=null;session.dialogHandle=undefined;session.dialogWatch?.close();session.dialogWatch=undefined;session.watchedDialogs.clear();session.pendingPages.clear();session.trackTail=Promise.resolve();session.activeId=null;session.lastFrame=undefined;session.status='idle';session.error=null;session.health=null;session.uptimeStart=null;await unlink(this.metadataPath(session.workspaceId)).catch(()=>{});if(persistenceError)throw persistenceError;
 }
 /** Retire independently of manual/Agent mode: an archived workspace can no longer own a running browser. */
 async retireWorkspace(workspaceId:string):Promise<void>{
  safeId(workspaceId);const pending=this.retiring.get(workspaceId);if(pending)return pending;
  const session=this.session(workspaceId,true);this.retired.add(workspaceId);
  const operation=(async()=>{
   await this.load(session);const orphanPid=session.child?null:await this.ownedProcessId(workspaceId);
   // A workspace that never had a browser leaves nothing behind: stopping would write a state file for it.
   const untouched=!orphanPid&&!session.child&&!session.starting&&!session.recoveryTimer&&session.status==='idle'&&!await lstat(this.statePath(workspaceId)).then(()=>true,()=>false);
   session.desiredRunning=false;session.stopping=true;session.token=null;session.leases.clear();
   if(orphanPid)await this.stopOwnedProcess(workspaceId,orphanPid);
   if(!untouched)await this.stopSession(session,false);
   await withTimeout(session.starting?.catch(()=>{})??Promise.resolve(),5000,()=>undefined);
   await session.artifactTask?.catch(()=>{});await session.persistTail;
   this.sessions.delete(workspaceId);this.workspaceDirectories.delete(workspaceId);
  })();this.retiring.set(workspaceId,operation);
  try{await operation;}finally{this.retiring.delete(workspaceId);}
 }
 /** A restored workspace keeps its id (the daemon unarchives the same record), so its browser may start again with its saved state and Profile. */
 async unretire(workspaceId:string):Promise<void>{safeId(workspaceId);await this.retiring.get(workspaceId)?.catch(()=>{});this.retired.delete(workspaceId);}
 /** Only an exact Profile argument from a private session.json may identify an old plugin-owned process. */
 private async ownedProcessId(workspaceId:string):Promise<number|null>{
  try{
   const metadata=await readPrivateJson(this.metadataPath(workspaceId),1_048_576) as {browserPid?:unknown;profileDir?:unknown};
   const pid=metadata.browserPid;if(typeof pid!=='number'||!Number.isInteger(pid)||pid<1)return null;
   for(const rt of this.runtimes.values())if(rt.child.pid===pid&&!rt.stopping)return null;
   const expectedDir=typeof metadata.profileDir==='string'&&path.isAbsolute(metadata.profileDir)?metadata.profileDir:path.join(path.dirname(this.metadataPath(workspaceId)),'profile');
   // Windows has no /proc: PowerShell prints the command line, and only for a process of the current user. The bridge's check is the same.
   if(process.platform==='win32'){process.kill(pid,0);return isBrowserCommandLine(await this.powershell(ownedCommandLineScript(pid)),expectedDir)?pid:null;}
   const info=await lstat(`/proc/${pid}`);if(process.getuid&&info.uid!==process.getuid())return null;
   const command=await readFile(`/proc/${pid}/cmdline`,'utf8'),args=command.split('\0'),profile=`--user-data-dir=${expectedDir}`;
   // Chromium may rewrite argv to one space-separated process title; the full Profile value must still match.
   const has=(argument:string)=>args.includes(argument)||` ${command.replace(/\0/g,' ')} `.includes(` ${argument} `);
   return has(profile)&&has('--remote-debugging-address=127.0.0.1')?pid:null;
  }catch{return null;}
 }
 private async stopOwnedProcess(workspaceId:string,pid:number):Promise<void>{
  // PID reuse cannot authorize stopping an unrelated process.
  if(await this.ownedProcessId(workspaceId)!==pid)return;
  try{process.kill(pid,'SIGTERM');}catch{return;}
  for(let attempt=0;attempt<20;attempt++){await sleep(100);if(await this.ownedProcessId(workspaceId)!==pid)return;}
  if(await this.ownedProcessId(workspaceId)===pid)try{process.kill(pid,'SIGKILL');}catch{}
 }
 async listOrphans(validWorkspaceIds:string[]):Promise<BrowserOrphan[]>{
  const valid=new Set(validWorkspaceIds),ids=new Set(this.sessions.keys());
  for(const entry of await readdir(this.dataRoot,{withFileTypes:true}).catch(()=>[]))if(entry.isDirectory()&&!entry.isSymbolicLink()&&/^[A-Za-z0-9_-]{1,120}$/.test(entry.name))ids.add(entry.name);
  const items:BrowserOrphan[]=[];
  for(const workspaceId of ids){
   if(valid.has(workspaceId))continue;
   const live=this.sessions.get(workspaceId);if(live)await this.load(live);
   let desiredRunning=live?.desiredRunning??false;
   if(!live)try{desiredRunning=(await readPrivateJson(this.statePath(workspaceId),1_048_576) as {desiredRunning?:boolean}).desiredRunning===true;}catch{}
   const pid=live?.child?.pid??await this.ownedProcessId(workspaceId),data=await this.savedData(workspaceId);
   const details={label:data?.label??live?.label??null,profileBytes:data?.bytes??null,lastUsedAt:data?.lastUsedAt??null};
   if(desiredRunning||pid||live?.starting||live?.recoveryTimer)items.push({workspaceId,kind:'process',status:live?.status??(pid?'running':'idle'),pid:pid??null,desiredRunning,...details});
   else if(data)items.push({workspaceId,kind:'profile',status:'idle',pid:null,desiredRunning:false,...details});
  }
  return items;
 }
 /** Size and last use of what is kept for a workspace (Profile, state, files), without following links; null when nothing is left. */
 private async savedData(workspaceId:string):Promise<{bytes:number;lastUsedAt:number;label:string|null}|null>{
  const root=path.join(this.dataRoot,safeId(workspaceId)),info=await lstat(root).catch(()=>null);
  if(!info||!info.isDirectory()||info.isSymbolicLink())return null;
  let bytes=0,seen=0,lastUsedAt=info.mtimeMs,label:string|null=null;const pending=[root];
  while(pending.length&&seen<50_000){
   const directory=pending.pop()!,entries=await readdir(directory,{withFileTypes:true}).catch(()=>[]);
   for(const entry of entries){seen++;const file=path.join(directory,entry.name);if(entry.isDirectory())pending.push(file);else if(entry.isFile())bytes+=(await lstat(file).catch(()=>null))?.size??0;}
  }
  try{lastUsedAt=(await lstat(this.statePath(workspaceId))).mtimeMs;const saved=await readPrivateJson(this.statePath(workspaceId),1_048_576) as {label?:unknown};if(typeof saved.label==='string')label=saved.label.slice(0,160);}catch{}
  return {bytes,lastUsedAt:Math.round(lastUsedAt),label};
 }
 /** Deletes everything kept for a workspace that is gone: its Profile (logins, cookies, cache), saved tabs and files. Never for a current workspace. */
 async deleteOrphan(workspaceId:string,validWorkspaceIds:string[]):Promise<void>{
  safeId(workspaceId);if(validWorkspaceIds.includes(workspaceId))throw new Error(t('serverError.workspaceStillAvailable'));
  if(!(await this.listOrphans(validWorkspaceIds)).some(item=>item.workspaceId===workspaceId))return;
  await this.retireWorkspace(workspaceId);
  if(await this.ownedProcessId(workspaceId))throw new Error(t('serverError.browserStillRunning'));
  const root=path.join(this.dataRoot,workspaceId),info=await lstat(root).catch(()=>null);
  if(!info||!info.isDirectory()||info.isSymbolicLink())return;
  await rm(root,{recursive:true,force:true});
 }
 async stopOrphan(workspaceId:string,validWorkspaceIds:string[]):Promise<void>{
  if(validWorkspaceIds.includes(workspaceId))throw new Error(t('serverError.stopInPanel'));
  if(!(await this.listOrphans(validWorkspaceIds)).some(item=>item.workspaceId===workspaceId))return;
  await this.retireWorkspace(workspaceId);
 }
 async close():Promise<void>{this.disposed=true;for(const stream of this.streams.values())stream.stop();this.stopText();if(this.maintenanceTimer)clearInterval(this.maintenanceTimer);
  await this.tasks.close();
  for(const hold of this.ssoHolds.values())clearTimeout(hold.timer);this.ssoHolds.clear();
  // A session that never ran in this process has nothing to stop: writing its state would recreate a removed directory.
  await Promise.allSettled([...this.sessions.values()].filter(session=>session.child||session.starting||session.recoveryTimer||session.status!=='idle').map(async session=>{if(session.recoveryTimer)clearTimeout(session.recoveryTimer);session.stopping=true;await session.starting?.catch(()=>{});await this.stopSession(session,true);}));
  await Promise.allSettled([...this.runtimes.values()].map(runtime=>this.releaseProfileRuntimeIfUnused(runtime)));
  await this.gate?.close();this.gate=undefined;}
}
