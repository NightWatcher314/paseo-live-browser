import { t } from '../shared/text';
import { browserSettingsSchema, type BrowserAction, type BrowserSession, type BrowserTarget, type BrowserInputEvent, type BrowserInputRequest, type BrowserInputResult } from '../shared/browser';
import { DEVICE_PRESETS } from '../shared/devices';
import type { BrowserPage as Page } from './browser-types';
import type { Budgets } from './budgets';
import { applyDeviceEmulation } from './device-emulation';
import { STALE_CONFIRMATION, assertManualTarget, needsManualTarget } from './manual-target';
import { normalizeNavigationUrl } from './navigation';
import { fitPageWidth } from './page-fit';
import { activePage, activityPage, agentBusy, documentScope, finishActivity, inputScope, invalidateView, manualContext, pageId, requirePage, safeFailure, serialized, sleep, touch, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';
import type { Pages } from './pages';
import type { Dialogs } from './dialogs';
import type { ControlMode } from './control-mode';
import type { SessionLifecycle } from './lifecycle';

export type ManualActionsHost={
 readonly budgets:Budgets;now():number;session(workspaceId:string):LiveSession;state(workspaceId:string,cached?:boolean):Promise<BrowserSession>;
 endInputStream(session:LiveSession):void;store:Pick<SessionStore,'load'|'persist'|'cleanArtifacts'>;
 pages:Pick<Pages,'syncPages'|'refreshDocumentRevision'|'viewport'|'createOwnedPage'|'trackPage'|'loadNewTabPage'>;
 controlMode:Pick<ControlMode,'changeMode'|'checkEditing'|'holdManual'|'manualActivity'>;dialogs:Pick<Dialogs,'handleDialog'>;
 lifecycle:Pick<SessionLifecycle,'start'|'stopSession'>;
};
/** What the panel does to a workspace's browser: its buttons and settings, a confirmed takeover, and the user's live input. */
export class ManualActions{
 constructor(private readonly host:ManualActionsHost){}
 async action(workspaceId:string,action:BrowserAction,target?:BrowserTarget):Promise<BrowserSession>{
  if(action.kind==='takeover')return this.takeover(workspaceId,action,target);
  if(action.kind==='hold'){
   const session=this.host.session(workspaceId);
   if(session.mode==='manual'&&session.handoff?.deadline===action.autoReturnAt)this.host.controlMode.holdManual(session);
   return this.host.state(workspaceId);
  }
  // The panel's port entry is resolved to an address by the plugin entry (index.server.ts); a bare port opens nothing here.
  if(action.kind==='openPort')throw new Error(t('serverError.portNotListed',{port:action.port}));
  const session=this.host.session(workspaceId);await this.host.store.load(session);if(action.kind!=='stop')touch(session,this.host.now());
  // Stopping or restarting ends the browser itself, so it never queues behind a page call that does not return.
  const lifecycle=action.kind==='stop'||action.kind==='restart'||action.kind==='handleDialog'||action.kind==='mode';
  const run=async()=>{
  if(action.kind==='settings'||action.kind==='cleanup'||action.kind==='handleDialog'||action.kind==='fitStage')return this.performAction(workspaceId,action);
  if(!lifecycle)await this.host.pages.syncPages(session);
  if(needsManualTarget(action)){const viewed=activePage(session);if(viewed)await this.host.pages.refreshDocumentRevision(session,viewed);assertManualTarget(target,manualContext(session),action.kind==='click');}
  const originalTarget='tabId'in action?action.tabId:action.kind==='newTab'?null:session.activeId;
  const activityId=session.activity.start('manual',action.kind,activityPage(session,originalTarget));
  try{const result=await this.performAction(workspaceId,action,originalTarget,target);await finishActivity(session,activityId,false,originalTarget??(action.kind==='newTab'?session.activeId:null));result.activity=session.activity.snapshot();return result;}
  catch(error){await finishActivity(session,activityId,true,originalTarget);throw error;}
  };
  if(lifecycle)return run();
  // A dialog suspends the underlying click/navigation. Return its state so the panel can answer it, while the queue remains held.
  let notify:()=>void=()=>{};const dialogOpened=new Promise<BrowserSession>((resolve,reject)=>{notify=()=>{void this.host.state(workspaceId).then(resolve,reject);};session.dialogWaiters.add(notify);});
  try{return await Promise.race([serialized(session,run),dialogOpened]);}finally{session.dialogWaiters.delete(notify);}
 }
 /**
  * Live input from one viewer: typing, keys, wheel scrolling and clicks, in order. Keys and text continue on the page
  * context the viewer saw (tab, document, viewport, control) without waiting for a new picture, so a burst of typing and
  * its Enter all arrive; a click still needs the exact picture it was made on. Another viewer's input, an Agent step, a
  * dialog, a tab change or a new document ends the stream: input queued for the old page is refused, never replayed.
  */
 async input(workspaceId:string,request:BrowserInputRequest):Promise<BrowserInputResult>{
  const session=this.host.session(workspaceId);await this.host.store.load(session);touch(session,this.host.now());
  // dispatching: an event is with the page right now; a dialog that opens then holds that event (pending), not the rest.
  let applied=0,dispatching=false;
  const hoverOnly=request.events.every(event=>event.kind==='move');
  const reply=async(status:BrowserInputResult['status'],continuation:string|null=null,pending=false):Promise<BrowserInputResult>=>({status,applied,continuation,pending,session:await this.host.state(workspaceId,hoverOnly)});
  const run=async():Promise<BrowserInputResult>=>{
   const previous=session.inputStream,[first]=request.events,last=session.inputSeqs.get(request.viewerId);
   // Each viewer's batches only move forward, even after another viewer typed in between. A viewer no longer remembered must
   // send above every forgotten viewer's last batch (clients start above inputSeqFloor), so a forgotten batch never comes back.
   if(last!==undefined?request.seq<=last:request.seq<=session.inputSeqFloor)return reply('stale');
   if(session.status!=='running'||session.stopping||session.mode!=='manual')return reply('stale');
   if(session.dialog)return reply('blocked');
   if(agentBusy(session,this.host.now()))return reply('busy');
   await this.host.pages.syncPages(session);const page=activePage(session);
   if(!page||request.target.tabId!==session.activeId)return reply('stale');
   await this.host.pages.refreshDocumentRevision(session,page);
   if(first.kind==='click'?request.target.viewRevision!==session.viewRevision:!request.target.inputScope||request.target.inputScope!==inputScope(session))return reply('stale');
   // The previous viewer's queued input was made for a page this viewer is now changing.
   if(!hoverOnly){
    if(previous&&previous.viewerId!==request.viewerId)session.inputEpoch++;
    session.inputStream={viewerId:request.viewerId,seq:request.seq};
   }
   session.inputSeqs.delete(request.viewerId);session.inputSeqs.set(request.viewerId,request.seq);
   if(session.inputSeqs.size>64){const [forgotten,seq]=session.inputSeqs.entries().next().value!;session.inputSeqs.delete(forgotten);session.inputSeqFloor=Math.max(session.inputSeqFloor,seq);}
   const scope=inputScope(session),tabId=session.activeId!,generation=session.generation;
   const activityId=hoverOnly?null:session.activity.continue('manual',first.kind,activityPage(session,tabId));
   session.manualOps++;
   try{
    for(const event of request.events){
     if(applied>0){
      // A later event runs only while the page context holds: an Enter that loaded a new document ends the batch.
      if(event.kind==='click'||session.generation!==generation||session.dialog||session.mode!=='manual'||session.activeId!==tabId||page.isClosed())break;
      await this.host.pages.refreshDocumentRevision(session,page);if(inputScope(session)!==scope)break;
     }else if(event.kind==='click'){
      const size=await this.host.pages.viewport(page,session);
      if(session.viewRevision!==request.target.viewRevision||session.activeId!==tabId)break;
      if(event.x<0||event.y<0||event.x>=size.width||event.y>=size.height)throw new Error(t('serverError.clickOutside'));
     }
     if(event.kind!=='move')this.host.controlMode.manualActivity(session,event.kind);
     dispatching=true;try{await this.dispatchInput(page,event);}finally{dispatching=false;}applied++;
    }
   }catch(error){
    if(generation===session.generation&&!session.stopping)session.error=safeFailure(error);
    if(!hoverOnly)invalidateView(session);if(activityId)await finishActivity(session,activityId,true,tabId);throw error;
   }finally{session.manualOps--;}
   if(applied&&session.handoff&&request.events[0].kind==='click')await this.host.controlMode.checkEditing(session,page);
   if(!hoverOnly)invalidateView(session);if(applied)session.error=null;if(activityId)await finishActivity(session,activityId,applied===0,tabId);
   const done=applied===request.events.length;
   return reply(done?'applied':'stale',done&&inputScope(session)===scope?scope:null);
  };
  // A dialog suspends the key or click that opened it (pending: it finishes once the dialog is answered); the rest of the
  // batch does not run. A dialog that was already open when the batch came ran nothing at all.
  let notify:()=>void=()=>{};const dialogOpened=new Promise<BrowserInputResult>((resolve,reject)=>{notify=()=>{void reply('blocked',null,dispatching).then(resolve,reject);};session.dialogWaiters.add(notify);});
  try{return await Promise.race([serialized(session,run),dialogOpened]);}finally{session.dialogWaiters.delete(notify);}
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
  const session=this.host.session(workspaceId);await this.host.store.load(session);
  if(session.status!=='running'||session.stopping)throw new Error(t('serverError.startFirst'));
  await this.host.pages.syncPages(session);const page=activePage(session);
  if(!page||!target||target.tabId!==session.activeId)throw new Error(STALE_CONFIRMATION());
  await this.host.pages.refreshDocumentRevision(session,page);
  // The confirmation is for the page shown when the sheet opened. Another document there (or tab, or size) voids it before
  // anything changes; an Agent step on the same page does not. Older clients without documentScope need their exact context.
  const confirmed=target.documentScope?target.documentScope===documentScope(session):target.inputScope?target.inputScope===inputScope(session):target.viewRevision===session.viewRevision;
  const click=action.then.kind==='click';
  if(!confirmed||(click&&target.viewRevision!==session.viewRevision))throw new Error(STALE_CONFIRMATION());
  const place=()=>documentScope(session),expected=place();
  const temporary=click||action.then.kind==='scroll';
  const busyClick=click&&[...session.leases.values()].some(lease=>lease.write);
  const entering=session.mode!=='manual';
  if(entering)this.host.controlMode.changeMode(session,'manual',temporary);
  const handoff=session.handoff,revision=session.viewRevision;
  try{
   if(entering)await this.host.store.persist(session);
   const deadline=Date.now()+this.host.budgets.takeoverWaitMs;
   while(agentBusy(session,this.host.now())){if(Date.now()>=deadline)throw new Error(t('serverError.takeoverBusy'));await sleep(100);}
   await this.host.pages.syncPages(session);const current=activePage(session);if(current)await this.host.pages.refreshDocumentRevision(session,current);
   if(!current||place()!==expected||busyClick||(click&&revision!==session.viewRevision))throw new Error(t('serverError.takeoverPageChanged'));
   const context=manualContext(session);
   return await this.action(workspaceId,action.then,{tabId:context.activeId!,viewRevision:context.viewRevision,...(context.inputScope?{inputScope:context.inputScope}:{})});
  }catch(error){
   if(handoff&&session.handoff===handoff)this.host.controlMode.holdManual(session);
   throw error;
  }
 }
 private async performAction(workspaceId:string,action:BrowserAction,originalTarget?:string|null,target?:BrowserTarget):Promise<BrowserSession>{
  const session=this.host.session(workspaceId);await this.host.store.load(session);
   if(action.kind==='mode'){this.host.controlMode.changeMode(session,action.mode);await this.host.store.persist(session);return this.host.state(workspaceId);}
   if(action.kind==='settings'){session.settings=browserSettingsSchema.parse({...session.settings,...action.settings});if(!session.settings.autoRecover&&session.recoveryTimer){clearTimeout(session.recoveryTimer);session.recoveryTimer=undefined;session.status='error';}await this.host.store.persist(session);return this.host.state(workspaceId);}
   if(action.kind==='cleanup'){await this.host.store.cleanArtifacts(session);return this.host.state(workspaceId);}
   if(action.kind==='fitStage'){
    if(session.status!=='running'||session.stopping||session.devicePreset!=='custom'||agentBusy(session,this.host.now())||session.manualOps>0)return this.host.state(workspaceId);
    if(Math.abs(session.width-action.width)<12&&Math.abs(session.height-action.height)<12)return this.host.state(workspaceId);
    session.resizing=(async()=>{
     await session.frameTask?.catch(()=>{});
     await Promise.all([...session.pages.entries()].filter(([,p])=>!p.isClosed()).map(([id,p])=>applyDeviceEmulation(p,session.pageCdp.get(id)!,'custom',{width:action.width,height:action.height},true,session.browserVersion)));
     session.deviceWidth=action.width;session.deviceHeight=action.height;session.width=action.width;session.height=action.height;
     this.host.endInputStream(session);
    })();
    try{await session.resizing;}finally{session.resizing=undefined;}
    await this.host.store.persist(session);return this.host.state(workspaceId);
   }
   if(action.kind==='handleDialog'){if(session.mode!=='manual')throw new Error(t('serverError.takeoverDialogFirst'));return this.host.dialogs.handleDialog(session,action.dialogId,action.accept,action.promptText);}
   if(session.mode!=='manual')throw new Error(t('serverError.takeoverFirst'));if(agentBusy(session,this.host.now()))throw new Error(t('serverError.agentFinishing'));
   this.host.controlMode.manualActivity(session,action.kind);
   session.manualOps++;const generation=session.generation;
   try{
   if(action.kind==='stop'){session.desiredRunning=false;await this.host.lifecycle.stopSession(session,false);return this.host.state(workspaceId);}
   if(action.kind==='restart'){session.desiredRunning=true;await this.host.lifecycle.stopSession(session,true);await this.host.lifecycle.start(workspaceId);return this.host.state(workspaceId);}
   if(session.status!=='running')throw new Error(t('serverError.startFirst'));await this.host.pages.syncPages(session);const page=originalTarget?requirePage(session,originalTarget):activePage(session);if(!page&&action.kind!=='newTab')throw new Error(t('serverError.noPage'));
   if(needsManualTarget(action)){assertManualTarget(target,manualContext(session),action.kind==='click');invalidateView(session);}
   const executionRevision=session.viewRevision;
   try{switch(action.kind){
    case 'navigate':session.health=null;await page!.goto(normalizeNavigationUrl(action.url),{waitUntil:'domcontentloaded'});break;
    case 'back':session.health=null;await page!.goBack({waitUntil:'domcontentloaded'});break;
    case 'forward':session.health=null;await page!.goForward({waitUntil:'domcontentloaded'});break;
    case 'reload':session.health=null;await page!.reload({waitUntil:'domcontentloaded'});break;
    case 'home':await this.host.pages.loadNewTabPage(session,page!,pageId(session,page!)??'');break;
    case 'click':{const size=await this.host.pages.viewport(page!,session);assertManualTarget({tabId:originalTarget!,viewRevision:executionRevision},session);if(action.x<0||action.y<0||action.x>=size.width||action.y>=size.height)throw new Error(t('serverError.clickOutside'));await page!.mouse.click(action.x,action.y);await this.host.controlMode.checkEditing(session,page!);break;}
    case 'scroll':await page!.mouse.wheel(action.deltaX,action.deltaY);await this.host.controlMode.checkEditing(session,page!);break;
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
      this.host.endInputStream(session);
     })();
     try{await session.resizing;}finally{session.resizing=undefined;}
     break;
    }
    case 'fitWidth':{
     let remaining=false;
     session.resizing=(async()=>{
      await session.frameTask?.catch(()=>{});
      const fitted=await fitPageWidth(page!,2560,this.host.budgets.measureMs);
      session.width=fitted.width;session.height=fitted.height;session.deviceWidth=fitted.width;session.deviceHeight=fitted.height;session.devicePreset='custom';this.host.endInputStream(session);await applyDeviceEmulation(page!,session.pageCdp.get(session.activeId!)!,'custom',fitted,true,session.browserVersion);remaining=fitted.limitReached;
     })();
     try{await session.resizing;}finally{session.resizing=undefined;session.lastFrame=undefined;}
     if(remaining)throw new Error(t('serverError.widthRemaining'));
     break;
    }
    case 'newTab':{if(session.pages.size>=session.settings.maxTabs)throw new Error(t('serverError.maxTabs',{count:session.settings.maxTabs}));const url=action.url!==undefined?normalizeNavigationUrl(action.url):null;const created=await this.host.pages.createOwnedPage(session);const newId=await this.host.pages.trackPage(session,created);if(url){session.health=null;await created.goto(url,{waitUntil:'domcontentloaded'});}else await this.host.pages.loadNewTabPage(session,created,newId);break;}
    // Switching away ends live input for the old tab for good: coming back (A → B → A) starts a new context, never the old one.
    case 'tab':{const target=requirePage(session,action.tabId);if(session.activeId!==action.tabId){session.activeId=action.tabId;this.host.endInputStream(session);}session.health=null;await target.bringToFront();break;}
    case 'pin':requirePage(session,action.tabId);session.pageState.get(action.tabId)!.pinned=action.pinned;break;
    case 'closeTab':{const target=requirePage(session,action.tabId);if(session.pageState.get(action.tabId)?.pinned)throw new Error(t('serverError.pinnedClose'));await target.close();if(!session.pages.size){const created=await this.host.pages.createOwnedPage(session);const newId=await this.host.pages.trackPage(session,created);await this.host.pages.loadNewTabPage(session,created,newId);}break;}
   }}catch(error){
    // A call cut short by stopping or restarting the browser is not this browser's error.
    if(generation===session.generation&&!session.stopping){if(['navigate','back','forward','reload'].includes(action.kind)||(action.kind==='newTab'&&action.url)){const state=session.activeId?session.pageState.get(session.activeId):undefined;if(state)state.requestFailure=safeFailure(error);session.health=null;}session.error=safeFailure(error);await this.host.store.persist(session);}
    if(needsManualTarget(action))invalidateView(session);throw error;}
   if(needsManualTarget(action))invalidateView(session);session.error=null;await this.host.store.persist(session);return this.host.state(workspaceId);
   }finally{session.manualOps--;}
 }
}
