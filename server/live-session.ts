import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { t } from '../shared/text';
import type { BrowserFrameResult, BrowserSession, BrowserSettings, BrowserHealth, BrowserDialog, BrowserDevicePreset } from '../shared/browser';
import type { BrowserConnection as Browser, BrowserContext, BrowserCookie, BrowserPage as Page, BrowserCDPSession, BrowserDialog as PageDialog, BrowserFrame } from './browser-types';
import type { Handoff } from './handoff';
import type { InProcessMcpHost } from './inprocess-mcp';
import type { DialogWatch, WatchedDialog } from './dialog-watch';
import type { SandboxMode } from './runtime';
import { BrowserActivityLog, type ActivityPage } from './activity';
import { contentRevision } from './revision';

/**
 * expiresAt: revoked when not renewed in time. operation: an Agent tab change in progress; the lease outlives it.
 * sensitive: a read that can carry what the user types or sends while in control (see MANUAL_REFUSED_READS).
 */
export type Lease={id:string;owner:string;pid:number;write:boolean;sensitive:boolean;interrupted?:boolean;batch?:AbortController;targetId:string|null;epoch:number;activityId:string;activityTargetId:string|null;expiresAt:number;operation?:Promise<void>};
/** The Chromium that is running: whether its sandbox is on, and why not. */
export type SandboxState={enabled:boolean;mode:SandboxMode;fallbackReason?:string};
export type SavedTab={url:string;demo:boolean;pinned:boolean;active:boolean};
/**
 * loaderId: the main frame's current document; a same-document navigation (history API, fragment) keeps it.
 * frames: the document of every child frame in the tab's own renderer process (frame id → loaderId), to notice a frame that
 * loads a new one. remote: frames in another process (site isolation), each watched through a CDP session on its own target,
 * with the loaders of the frames in it; remoteChecks: such sessions being set up.
 * opened: how often the page replaced its own document in place (document.open(), a javascript: URL), part of documentScope.
 * replaced: frames whose document.open() was just handled, so the 'init' lifecycle event that follows is not counted again.
 * commits: called when the main frame commits a new document (a pending screenshot must start again).
 */
export type RemoteFrame={cdp:BrowserCDPSession;frames:Map<string,string>;replaced:Set<string>};
export type PageState={documentKey?:string;loaderId?:string;mainFrameId?:string;opened:number;frames:Map<string,string>;replaced:Set<string>;remote:Map<BrowserFrame,RemoteFrame>;remoteChecks:Set<Promise<void>>;commits:Set<()=>void>;url:string;title:string;demo:boolean;pinned:boolean;httpStatus:number|null;requestFailure:string|null};
export type FrameTree={frame:{id?:string;loaderId:string;url:string;urlFragment?:string};childFrames?:FrameTree[]};
/** Frame id → loader for every frame in these trees. */
export function loadersIn(nodes:FrameTree[]|undefined,into=new Map<string,string>()):Map<string,string>{for(const node of nodes??[]){if(node.frame.id&&node.frame.loaderId)into.set(node.frame.id,node.frame.loaderId);loadersIn(node.childFrames,into);}return into;}
export type ControlInput={workspaceId?:string;workspaceDirectory?:string;owner?:string;pid?:number;write?:boolean;leaseId?:string;tabId?:string;tabIndex?:number;createTab?:boolean;closeTab?:boolean;mode?:string;selector?:string;query?:string;maxChars?:number;action?:string;output?:unknown;profileName?:string;reload?:boolean;filename?:string;destRelativePath?:string;url?:unknown;toolName?:string;tabAction?:string;failed?:boolean;dialogId?:string;accept?:boolean;promptText?:string;name?:string;arguments?:Record<string,unknown>;holdId?:string;taskParent?:string;workerId?:string};
/** label: the workspace's name when it was last seen, so its leftovers stay recognisable after the workspace is gone. */
export type SavedState={version:2;desiredRunning:boolean;mode:BrowserSession['mode'];width:number;height:number;tabs:SavedTab[];settings:BrowserSettings;recoveryCount:number;lastRecoveredAt:number|null;lastFailure:string|null;recoveryAttempts:number[];devicePreset?:BrowserDevicePreset|'custom';label?:string|null;profileName?:string;forkedFrom?:string|null};
/** One shared native Chromium instance per named profile (e.g. "default"). Multiple workspaces share it via isolated tab groups. */
export type ProfileRuntime={
 profileName:string;profileDir:string;child:ChildProcess;browser:Browser;context:BrowserContext;
 cdpEndpoint:string;wsEndpoint:string;browserVersion:string;sandbox:SandboxState;generation:number;stopping:boolean;
 workspaces:Set<string>;tabOwners:Map<string,string>;pageOwners:WeakMap<Page,string>;
 pendingOwner:string|null;newPageTail:Promise<void>;claimedInitialPage:boolean;dialogWatch?:DialogWatch;
};
export type LiveSession={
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
export const DEFAULT_SETTINGS:BrowserSettings={autoRecover:true,maxTabs:20,maxArtifactMB:256,artifactMaxAgeHours:48};
export const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
export const safeId=(id:string)=>{if(!/^[A-Za-z0-9_-]{1,120}$/.test(id))throw new Error(t('serverError.invalidWorkspace'));return id;};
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

export const DEFAULT_PROFILE_NAME='default',ISOLATED_PROFILE_NAME='isolated';
export const PROFILE_NAME_RE=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export function normalizeProfileName(raw:unknown):string{
 const name=typeof raw==='string'?raw.trim():'';
 if(!PROFILE_NAME_RE.test(name))throw new Error('Invalid profile name: use 1-64 letters, digits, ".", "_" or "-".');
 return name;
}
/** The session of a workspace not seen before in this process: stopped, manual, default size, settings and Profile. */
export function newLiveSession(workspaceId:string):LiveSession{
 return {
  workspaceId,status:'idle',mode:'manual',width:1120,height:720,agentId:null,error:null,
  pageEmitter:new EventEmitter(),pages:new Map(),pageState:new Map(),pendingPages:new Map(),trackTail:Promise.resolve(),activeId:null,tail:Promise.resolve(),persistTail:Promise.resolve(),loaded:false,desiredRunning:false,settings:{...DEFAULT_SETTINGS},savedTabs:[],
  leases:new Map(),controlPending:false,manualOps:0,stopping:false,generation:0,epoch:0,health:null,uptimeStart:null,lastActiveAt:0,
  token:null,sandbox:null,viewRevision:randomUUID(),devicePreset:'custom',deviceWidth:1120,deviceHeight:720,pageCdp:new Map(),viewers:new Map(),dialog:null,pendingDialogs:new Map(),dialogWaiters:new Set(),watchedDialogs:new Map(),
  inputEpoch:0,inputStream:null,inputSeqs:new Map(),inputSeqFloor:0,browserVersion:'',label:null,
  activity:new BrowserActivityLog(),recoveryCount:0,lastRecoveredAt:null,lastFailure:null,recoveryAttempts:[],forkedFrom:null,artifactBytes:0,artifactCount:0,cleanedArtifacts:0,
 };
}
export function pageId(session:LiveSession,page:Page):string|null{for(const[id,item]of session.pages)if(item===page)return id;return null;}
export function requirePage(session:LiveSession,id:string):Page{const page=session.pages.get(id);if(!page||page.isClosed())throw new Error(t('serverError.tabMissing'));return page;}
export function activePage(session:LiveSession):Page|undefined{
 if(session.activeId){const page=session.pages.get(session.activeId);if(page&&!page.isClosed())return page;}
 return undefined;
}
/** A new picture is needed before the next click: every input, navigation or other change spends the current one. */
export function invalidateView(session:LiveSession):void{session.viewRevision=randomUUID();session.lastFrame=undefined;}
/**
 * The page context live input stays bound to: active tab, its document (a cross-document navigation ends it, the history
 * API does not), the configured viewport and device, who controls the browser, and inputEpoch. Null until the document is known.
 */
export function inputScope(session:LiveSession):string|null{
 const loader=session.activeId?session.pageState.get(session.activeId)?.loaderId:undefined;if(!session.activeId||!loader)return null;
 return contentRevision([session.activeId,loader,session.generation,session.inputEpoch,session.deviceWidth,session.deviceHeight,session.devicePreset,session.mode]);
}
/**
 * The page the viewer is looking at, whoever controls it: the active tab, its document and the device it is shown on. An
 * Agent step on the same document keeps it; a takeover confirmed on it runs only while it is unchanged.
 */
export function documentScope(session:LiveSession):string|null{
 const state=session.activeId?session.pageState.get(session.activeId):undefined,loader=state?.loaderId;if(!session.activeId||!state||!loader)return null;
 return contentRevision(['document',session.activeId,loader,state.opened,session.generation,session.deviceWidth,session.deviceHeight,session.devicePreset]);
}
/** What a manual target is checked against: the exact picture for clicks, the page context for everything else. */
export function manualContext(session:LiveSession){return {activeId:session.activeId,viewRevision:session.viewRevision,inputScope:inputScope(session)};}
export function activityPage(session:LiveSession,tabId:string|null):ActivityPage{
 const page=tabId?session.pages.get(tabId):undefined,info=tabId?session.pageState.get(tabId):undefined;
 return {tabId,pageTitle:info?.title??'',pageUrl:page&&!page.isClosed()?page.url():info?.url??''};
}
export async function finishActivity(session:LiveSession,id:string,failed:boolean,tabId:string|null):Promise<void>{
 const page=tabId?session.pages.get(tabId):undefined,info=tabId?session.pageState.get(tabId):undefined;
 let metadata:ActivityPage|undefined;
 if(page&&!page.isClosed()){
  metadata=activityPage(session,tabId);let timer:ReturnType<typeof setTimeout>|undefined;
  try{metadata.pageTitle=await Promise.race([page.title().catch(()=>metadata!.pageTitle),new Promise<string>(resolve=>{timer=setTimeout(()=>resolve(metadata!.pageTitle),200);})]);}finally{if(timer)clearTimeout(timer);}
 }else if(info)metadata=activityPage(session,tabId);
 session.activity.finish(id,failed,metadata);
}
export async function serialized<T>(session:LiveSession,operation:()=>Promise<T>):Promise<T>{const result=session.tail.then(operation,operation);session.tail=result.then(()=>{},()=>{});return result;}
export function isHibernated(session:LiveSession):boolean{return session.status==='idle'&&session.desiredRunning&&!session.starting&&!session.recoveryTimer;}
export function touch(session:LiveSession,now:number):void{session.lastActiveAt=now;}
export function viewerCount(session:LiveSession,now:number):number{for(const [id,seen]of session.viewers)if(now-seen>15000)session.viewers.delete(id);return session.viewers.size;}
/** A lease ends when its bridge process is gone or when it was not renewed in time, but never while a tab change it started still runs. */
export function purgeLeases(session:LiveSession,now:number):void{
 for(const [id,lease]of session.leases){
  if(lease.operation)continue;
  let gone=lease.expiresAt<=now;
  if(!gone){try{process.kill(lease.pid,0);}catch(error){gone=(error as NodeJS.ErrnoException).code==='ESRCH';}}
  if(gone)revokeLease(session,id);
 }
}
export function revokeLease(session:LiveSession,id:string):void{const lease=session.leases.get(id);if(!lease)return;session.activity.finish(lease.activityId,true);session.leases.delete(id);}
export function agentBusy(session:LiveSession,now:number):boolean{purgeLeases(session,now);return session.leases.size>0||session.controlPending;}
