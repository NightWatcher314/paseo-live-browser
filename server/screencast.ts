import { createHash, randomUUID } from 'node:crypto';
import type { BrowserFrameQuality, BrowserFrameResult, BrowserSession } from '../shared/browser';
import type { FrameFeedback, FrameStreamInput } from '../shared/screencast';
import type { BrowserCDPSession } from './browser-types';
import { captureBrowserFrame, frameScale, type FrameLimits } from './frame';
import { FrameOutbox } from './frame-outbox';
import { sessionRevision } from './revision';
import { StreamPacing } from './stream-pacing';
import { activePage, documentScope as documentScopeOf, inputScope as inputScopeOf, sleep, touch, viewerCount, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';
import type { Pages } from './pages';

const FRAME_QUALITY:Record<BrowserFrameQuality,{quality:number;cache:number}>={smooth:{quality:55,cache:80},balanced:{quality:75,cache:120},sharp:{quality:90,cache:180}};
export type ScreencastHost={
 readonly disposed:boolean;now():number;session(workspaceId:string):LiveSession;state(workspaceId:string,cached?:boolean):Promise<BrowserSession>;
 store:Pick<SessionStore,'load'>;pages:Pick<Pages,'syncPages'|'refreshDocumentRevision'|'viewport'>;
};
/**
 * Pictures of the active tab for the panel: single screenshots on request (frame), and live CDP screencasts that follow
 * tab switches, resizes and restarts, paced by each viewer's feedback. A picture is bound to the page as it was when captured.
 */
export class Screencast{
 private readonly streams=new Map<string,{accept:(feedback:FrameFeedback)=>boolean;stop:()=>void}>();
 private screencastWakers=new Map<string,Set<()=>void>>();
 constructor(private readonly host:ScreencastHost){}
 feedback(input:FrameFeedback):boolean{
  return this.streams.get(input.streamId)?.accept(input)??false;
 }
 /** A change the picture does not show by itself (control, a dialog, a new document): every stream of the workspace checks again. */
 wake(workspaceId:string):void{
  for(const wake of [...(this.screencastWakers.get(workspaceId)??[])]){try{wake();}catch{}}
 }
 close():void{for(const stream of this.streams.values())stream.stop();}
 async frame(workspaceId:string,after?:string|null,quality:BrowserFrameQuality='balanced',options:FrameLimits&{sessionRevision?:string;viewerId?:string}={}):Promise<BrowserFrameResult>{
  const session=this.host.session(workspaceId);if(options.viewerId){session.viewers.set(options.viewerId,this.host.now());if(session.status==='running')touch(session,this.host.now());if(session.viewers.size>200)viewerCount(session,this.host.now());if(session.viewers.size>200)session.viewers.delete(session.viewers.keys().next().value!);}if(session.resizing)await session.resizing.catch(()=>{});await this.host.pages.syncPages(session);const page=activePage(session);if(session.status!=='running'||!page||session.dialog)return this.frameResult(workspaceId,null,options.sessionRevision);touch(session,this.host.now());await this.host.pages.refreshDocumentRevision(session,page);
  const choice=FRAME_QUALITY[quality],limits={maxWidth:options.maxWidth,maxHeight:options.maxHeight},key=`${quality}:${frameScale({width:session.width,height:session.height},limits)}`;
  if(!session.frameTask){session.frameTask=(async()=>{if(session.lastFrame&&session.frameKey===key&&session.frameTabId===session.activeId&&session.lastFrame.viewRevision===session.viewRevision&&Date.now()-session.lastFrame.capturedAt<choice.cache)return session.lastFrame;
   const tabId=session.activeId!,commits=session.pageState.get(tabId)?.commits;let viewRevision=session.viewRevision,inputScope=inputScopeOf(session),documentScope=documentScopeOf(session);
   // A new document committed mid-capture restarts it; the picture then belongs to the page as it was when the last attempt began.
   const shot=await captureBrowserFrame(session.context!,page,choice.quality,limits,{onAttempt:()=>{viewRevision=session.viewRevision;inputScope=inputScopeOf(session);documentScope=documentScopeOf(session);},watchCommits:restart=>{commits?.add(restart);return()=>{commits?.delete(restart);};}}),size=shot.width>0&&shot.height>0?shot:await this.host.pages.viewport(page,session),id=createHash('sha256').update(tabId).update(viewRevision).update(shot.bytes).digest('hex').slice(0,24);
   // Live input during the capture only spends the picture for clicks; it is still this page, so it is shown (typing stays visible).
   if(session.activeId!==tabId||(inputScope?inputScopeOf(session)!==inputScope:session.viewRevision!==viewRevision)||page.isClosed())return null;
   const frame={id,tabId,viewRevision,...(inputScope?{inputScope}:{}),...(documentScope?{documentScope}:{}),dataUrl:`data:image/jpeg;base64,${shot.bytes.toString('base64')}`,width:size.width,height:size.height,capturedAt:Date.now(),...(shot.scale<1?{scale:shot.scale}:{})};session.lastFrame=frame;session.frameKey=key;session.frameTabId=tabId??undefined;return frame;})().finally(()=>{session.frameTask=undefined;});}
  try{const frame=await session.frameTask;return this.frameResult(workspaceId,frame?.id===after?null:frame,options.sessionRevision);}catch(error){if(page.isClosed()||session.status!=='running')return this.frameResult(workspaceId,null,options.sessionRevision);throw error;}
 }
 /** Frame polling re-sends the session only when it changed since the revision the viewer holds. */
 private async frameResult(workspaceId:string,frame:BrowserFrameResult['frame'],knownRevision?:string):Promise<BrowserFrameResult>{
  const session=await this.host.state(workspaceId),revision=sessionRevision(session);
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
  if(this.host.disposed||signal.aborted)return;
  const session=this.host.session(workspaceId);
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

  const current=(cdp:BrowserCDPSession,tabId:string)=>!closed&&!signal.aborted&&!this.host.disposed&&activeCdp===cdp&&
   session.status==='running'&&session.activeId===tabId&&!session.dialog;
  const offer=(cdp:BrowserCDPSession,tabId:string,data:string,settled=false)=>{
   if(!current(cdp,tabId))return;
   // Bind coordinates and input to the picture at capture, never to a later document at send time.
   const viewRevision=session.viewRevision,inputScope=inputScopeOf(session),documentScope=documentScopeOf(session);
   const {width,height}=session;
   outbox.offer(async()=>{
    if(!current(cdp,tabId)||viewRevision!==session.viewRevision||inputScope!==inputScopeOf(session))return;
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
   if(closed||signal.aborted||this.host.disposed||syncing)return;
   syncing=true;
   try{
    if(options.viewerId)session.viewers.set(options.viewerId,this.host.now());
    await this.host.store.load(session);
    if(session.status!=='running'||!session.context||session.dialog){await detach();return;}
    if(options.viewerId)touch(session,this.host.now());
    await this.host.pages.syncPages(session);
    const page=activePage(session),tabId=session.activeId;
    if(!page||!tabId||page.isClosed()){await detach();return;}
    const key=`${session.generation}:${tabId}:${session.width}x${session.height}`;
    const profile=pacing?.profile??manual;
    if(key===attachedKey&&activeCdp){
     // Reconfigure only during motion. Never restart a static stream just to change an encoder setting.
     if(!settleTimer||encoder.quality===profile.quality||performance.now()-attachedAt<650)return;
    }
    await detach();
    if(closed||signal.aborted||this.host.disposed)return;
    const cdp=await session.context.newCDPSession(page);
    if(closed||signal.aborted||this.host.disposed||session.activeId!==tabId){await cdp.detach().catch(()=>{});return;}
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
   void this.host.state(workspaceId,true).then(current=>{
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
}
