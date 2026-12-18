import { t } from '../shared/text';
import { resolveHomeUrl } from '../shared/fork-settings';
import type { BrowserPage as Page, BrowserCDPSession, BrowserDialog as PageDialog, BrowserFrame } from './browser-types';
import { withTimeout, type Budgets } from './budgets';
import { applyDeviceEmulation } from './device-emulation';
import { normalizeNavigationUrl } from './navigation';
import { invalidateView, loadersIn, pageId, safeFailure, type FrameTree, type LiveSession, type PageState, type RemoteFrame } from './live-session';
import type { Dialogs } from './dialogs';
import type { Downloads } from './downloads';
import type { SessionStore } from './session-store';

const BLANK_PAGE='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title></title>';
export type PagesHost={
 readonly budgets:Budgets;readonly homeUrl:string;endInputStream(session:LiveSession):void;store:Pick<SessionStore,'schedulePersist'>;
 dialogs:Pick<Dialogs,'recordDialog'|'advanceDialog'|'clearPageDialogs'>;downloads:Pick<Downloads,'handlePageDownload'>;
};
/**
 * A workspace's tabs: every page it owns in its Profile's Chromium, tracked by CDP target id, with the document (and each
 * frame's) it shows, so input, pictures and takeovers can tell when the page they were made for is gone.
 */
export class Pages{
 constructor(private readonly host:PagesHost){}
 /** Load the configured homepage (default Google); with no usable homepage the tab stays blank. */
 async loadNewTabPage(session:LiveSession,page:Page,id:string):Promise<void>{
  const state=session.pageState.get(id);
  const rawHome=resolveHomeUrl(this.host.homeUrl);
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
 isHomeUrl(raw:string):boolean{
  const home=resolveHomeUrl(this.host.homeUrl);if(!home)return false;
  try{const a=new URL(home),b=new URL(raw);return a.origin===b.origin&&a.pathname===b.pathname;}catch{return false;}
 }
 /** The page title, or the last known one when the page does not answer in time (for example while a script blocks it). */
 pageTitle(session:LiveSession,id:string,page:Page):Promise<string>{const known=session.pageState.get(id)?.title??'';if([...session.pendingDialogs.values()].some(item=>item.snapshot.tabId===id))return Promise.resolve(known);return withTimeout(page.title().catch(()=>known),this.host.budgets.titleMs,()=>known);}
 /** Creates a new Page attributed strictly to this workspace so shared ProfileRuntime never cross-wires tabs. */
 async createOwnedPage(session:LiveSession):Promise<Page>{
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
 trackPage(session:LiveSession,page:Page):Promise<string>{
  const existing=pageId(session,page);if(existing)return Promise.resolve(existing);const pending=session.pendingPages.get(page);if(pending)return pending;
  const generation=session.generation,context=session.context;let trackedId:string|undefined;const earlyDialogs:PageDialog[]=[];let dialogOpened:()=>void=()=>{};const pendingDialog=new Promise<void>(resolve=>{dialogOpened=resolve;});
  // Register synchronously: a popup can open a dialog before its CDP target id has finished resolving.
  page.on('dialog',dialog=>{if(generation!==session.generation||session.stopping)return;if(trackedId)this.host.dialogs.recordDialog(session,trackedId,dialog);else earlyDialogs.push(dialog);dialogOpened();});
  // Another client can answer it before then, or before this page's own CDP session would hear it close; Playwright reports the
  // close either way, and a dialog that is gone must not wait in the panel.
  page.on('dialogclosed',dialog=>{
   if(generation!==session.generation)return;const early=earlyDialogs.indexOf(dialog);if(early>=0)earlyDialogs.splice(early,1);
   const count=session.pendingDialogs.size;for(const [id,pending] of session.pendingDialogs)if(pending.handle===dialog)session.pendingDialogs.delete(id);
   if(session.pendingDialogs.size!==count){this.host.dialogs.advanceDialog(session);this.host.endInputStream(session);}
  });
  const operation=session.trackTail.then(async()=>{
   if(!context||context!==session.context||generation!==session.generation||page.isClosed()||session.stopping)throw new Error(t('serverError.pageExpired'));
   if(session.pages.size>=session.settings.maxTabs){await page.close().catch(()=>{});session.error=t('serverError.maxTabsPopup',{count:session.settings.maxTabs});throw new Error(session.error);}
   const cdp=await context.newCDPSession(page);let id:string;
   try{const result=await cdp.send<{targetInfo:{targetId:string}}>('Target.getTargetInfo');id=result.targetInfo.targetId;}catch(error){await cdp.detach().catch(()=>{});throw error;}
   if(!id||page.isClosed()||generation!==session.generation||session.stopping)throw new Error(t('serverError.pageExpired'));
   session.pageCdp.set(id,cdp);
   cdp.on?.('Page.javascriptDialogClosed',()=>{if(generation===session.generation)this.host.dialogs.clearPageDialogs(session,id);});
   // Every new document in this tab, the page's own or a frame's (not a history API change), ends live input made before it,
   // so queued keys never reach a document (or another origin) they were not typed for; it also restarts a pending screenshot.
   cdp.on?.('Page.frameNavigated',(event:{frame?:{id?:string;parentId?:string;loaderId?:string}})=>{
    const state=session.pageState.get(id),frame=event.frame;if(generation!==session.generation||!state||!frame?.loaderId)return;
    if(frame.id)state.replaced.delete(frame.id);
    if(!frame.parentId){state.loaderId=frame.loaderId;state.mainFrameId=frame.id;for(const restart of [...state.commits])restart();}
    else if(frame.id){if(state.frames.get(frame.id)===frame.loaderId)return;state.frames.set(frame.id,frame.loaderId);}
    if(session.activeId===id)this.host.endInputStream(session);
   });
   cdp.on?.('Page.frameDetached',(event:{frameId?:string})=>{if(event.frameId)session.pageState.get(id)?.frames.delete(event.frameId);});
   const replaced=new Set<string>(),isMain=(frameId:string)=>frameId===session.pageState.get(id)?.mainFrameId;
   this.watchReplacedDocuments(session,id,generation,cdp,replaced,frameId=>{const state=session.pageState.get(id);return isMain(frameId)?state?.loaderId:state?.frames.get(frameId);},isMain);
   session.pages.set(id,page);session.pageState.set(id,{opened:0,frames:new Map(),replaced,remote:new Map(),remoteChecks:new Set(),commits:new Set(),url:page.url(),title:'',demo:page.url()==='about:blank',pinned:false,httpStatus:null,requestFailure:null});session.activeId=id;session.epoch++;this.host.endInputStream(session);
   if(session.runtime){
    session.runtime.tabOwners.set(id,session.workspaceId);
    if(!session.isolatedContext)session.runtime.pageOwners.set(page,session.workspaceId);
   }
   session.pageEmitter.emit('page',page);
   page.on('download',download=>{if(generation===session.generation&&!session.stopping)void this.host.downloads.handlePageDownload(session,download);});
   page.on('close',()=>{if(generation!==session.generation)return;session.runtime?.tabOwners.delete(id);for(const remote of session.pageState.get(id)?.remote.values()??[])void remote.cdp.detach().catch(()=>{});session.pages.delete(id);session.pageState.delete(id);session.pageCdp.delete(id);void cdp.detach().catch(()=>{});this.host.dialogs.clearPageDialogs(session,id);if(session.activeId===id)session.activeId=[...session.pages.keys()].at(-1)??null;session.epoch++;session.health=null;this.host.endInputStream(session);if(!session.stopping)this.host.store.schedulePersist(session);});
   trackedId=id;for(const dialog of earlyDialogs)this.host.dialogs.recordDialog(session,id,dialog);earlyDialogs.length=0;
   // A frame in another renderer process (site isolation) is not part of this tab's CDP target; it is watched on its own.
   page.on('framenavigated',frame=>{if(generation!==session.generation)return;if(frame!==page.mainFrame()){this.watchRemoteFrame(session,id,frame,generation);return;}const state=session.pageState.get(id);if(state){state.documentKey=undefined;state.url=page.url();state.demo=state.url==='about:blank';if(state.demo){state.httpStatus=null;state.requestFailure=null;}}session.health=null;invalidateView(session);this.host.store.schedulePersist(session);});
   page.on('framedetached',frame=>{const state=session.pageState.get(id),remote=state?.remote.get(frame);if(!state||!remote)return;state.remote.delete(frame);void remote.cdp.detach().catch(()=>{});});
   page.on('response',response=>{try{if(generation!==session.generation||response.frame()!==page.mainFrame()||!response.request().isNavigationRequest())return;const state=session.pageState.get(id);if(state){state.httpStatus=response.status();state.requestFailure=null;}session.health=null;}catch{}});
   page.on('requestfailed',request=>{try{if(generation!==session.generation||request.frame()!==page.mainFrame()||!request.isNavigationRequest())return;const failure=request.failure()?.errorText;if(failure&&!/ERR_ABORTED/.test(failure)){const state=session.pageState.get(id);if(state)state.requestFailure=safeFailure(failure);session.health=null;}}catch{}});
   const prepare=(async()=>{await cdp.send('Page.enable');await cdp.send('Page.setLifecycleEventsEnabled',{enabled:true}).catch(()=>{});await applyDeviceEmulation(page,cdp,session.devicePreset,{width:session.deviceWidth,height:session.deviceHeight},!session.dialog,session.browserVersion);await this.refreshDocumentRevision(session,page).catch(()=>{});invalidateView(session);this.host.store.schedulePersist(session);})();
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
  const replace=(frameId:string)=>{const state=session.pageState.get(tabId);if(!state)return;if(isMain(frameId))state.opened++;if(session.activeId===tabId)this.host.endInputStream(session);};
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
    if(remote.frames.get(navigated.id)===navigated.loaderId)return;remote.frames.set(navigated.id,navigated.loaderId);if(session.activeId===tabId)this.host.endInputStream(session);
   });
   cdp.on?.('Page.frameDetached',(event:{frameId?:string})=>{if(event.frameId)remote.frames.delete(event.frameId);});
   this.watchReplacedDocuments(session,tabId,generation,cdp,remote.replaced,frameId=>remote.frames.get(frameId));
   try{
    await cdp.send('Page.enable');await cdp.send('Page.setLifecycleEventsEnabled',{enabled:true}).catch(()=>{});
    const tree=await withTimeout(cdp.send<{frameTree:FrameTree}>('Page.getFrameTree'),this.host.budgets.measureMs,()=>{throw new Error('frame tree timeout');});
    remote.frames=loadersIn([tree.frameTree]);
   }catch{if(state.remote.get(frame)===remote)state.remote.delete(frame);void cdp.detach().catch(()=>{});return;}
   // Its document arrived in the other process before this session existed: new to input made before it.
   if(session.activeId===tabId)this.host.endInputStream(session);
  })();
  state.remoteChecks.add(check);void check.finally(()=>state.remoteChecks.delete(check)).catch(()=>{});
 }
 /** Reads a remote frame's target again: a new loader in any of its frames ends live input. False once its session is gone. */
 private async readRemoteFrames(session:LiveSession,tabId:string,state:PageState,frame:BrowserFrame,remote:RemoteFrame):Promise<boolean>{
  let tree:{frameTree:FrameTree}|null;
  try{tree=await withTimeout(remote.cdp.send<{frameTree:FrameTree}>('Page.getFrameTree'),this.host.budgets.measureMs,()=>null);}
  catch{if(state.remote.get(frame)===remote){state.remote.delete(frame);void remote.cdp.detach().catch(()=>{});}return false;}
  // A frame too busy to answer cannot be committing a new document either; its own events still report one.
  if(!tree)return true;
  const frames=loadersIn([tree.frameTree]),changed=[...frames].some(([frameId,loaderId])=>remote.frames.get(frameId)!==loaderId);remote.frames=frames;
  if(changed&&session.activeId===tabId)this.host.endInputStream(session);
  return true;
 }
 async syncPages(session:LiveSession):Promise<void>{
  if(!session.context||session.stopping)return;
  if(session.isolatedContext){
   await Promise.allSettled(session.isolatedContext.pages().filter(page=>!page.isClosed()).map(page=>this.trackPage(session,page)));
   return;
  }
  const runtime=session.runtime;
  if(!runtime)return;
  await Promise.allSettled(runtime.context.pages().filter(page=>!page.isClosed()&&runtime.pageOwners.get(page)===session.workspaceId).map(page=>this.trackPage(session,page)));
 }
 async viewport(page:Page,session:LiveSession):Promise<{width:number;height:number}>{try{const size=await withTimeout(page.evaluate<{width:number;height:number}|null>('({width:window.innerWidth,height:window.innerHeight})'),this.host.budgets.viewportProbeMs,()=>null);if(size&&Number.isFinite(size.width)&&Number.isFinite(size.height)&&size.width>0&&size.height>0)return size;}catch{}return page.viewportSize()??{width:session.width,height:session.height};}
 async refreshDocumentRevision(session:LiveSession,page:Page):Promise<void>{
  const tabId=pageId(session,page),info=tabId?session.pageState.get(tabId):undefined,cdp=tabId?session.pageCdp.get(tabId):undefined;if(!info||!cdp)return;
  // CDP clients receive navigation events independently. Read the browser's document identity before trusting a rendered target.
  const tree=await withTimeout(cdp.send<{frameTree:FrameTree}>('Page.getFrameTree'),this.host.budgets.measureMs,()=>{throw new Error(t('serverError.documentUnresponsive'));});
  const frame=tree.frameTree.frame,key=JSON.stringify([frame.loaderId,frame.url,frame.urlFragment]);if(info.documentKey!==undefined&&info.documentKey!==key)invalidateView(session);info.documentKey=key;info.loaderId=frame.loaderId;if(frame.id)info.mainFrameId=frame.id;
  // A child frame with a new document (an iframe that went to another page or origin) ends input made before it, as the page's own would.
  const frames=loadersIn(tree.frameTree.childFrames);
  const changed=[...frames].some(([frameId,loaderId])=>info.frames.get(frameId)!==loaderId);info.frames=frames;
  if(changed&&session.activeId===tabId)this.host.endInputStream(session);
  // Frames in other processes (none on the default headless shell): wait for sessions being set up, then read each again.
  if(info.remoteChecks.size)await Promise.allSettled([...info.remoteChecks]);
  if(info.remote.size)await Promise.all([...info.remote].map(([remoteFrame,remote])=>this.readRemoteFrames(session,tabId!,info,remoteFrame,remote)));
 }
}
