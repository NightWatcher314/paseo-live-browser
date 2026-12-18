import { t } from '../shared/text';
import { randomUUID } from 'node:crypto';
import type { BrowserActivity, BrowserDialog, BrowserSession } from '../shared/browser';
import type { BrowserDialog as PageDialog } from './browser-types';
import { withTimeout } from './budgets';
import type { WatchedDialog } from './dialog-watch';
import { activityPage, finishActivity, type LiveSession } from './live-session';
import type { ControlMode } from './control-mode';

/** How long a dialog seen by the dialog watch waits for Playwright's own report, and at most for pages still being tracked, before the watch's is shown (watchedDialogOpened). */
const WATCHED_DIALOG_MS=1000,WATCHED_DIALOG_TRACKING_MS=5000;
export type DialogsHost={endInputStream(session:LiveSession):void;state(workspaceId:string):Promise<BrowserSession>;controlMode:Pick<ControlMode,'holdManual'>};
/** Page dialogs (alert, confirm, prompt) waiting for an answer, one shown at a time, from Playwright or the dialog watch. */
export class Dialogs{
 constructor(private readonly host:DialogsHost){}
 recordDialog(session:LiveSession,tabId:string,handle:PageDialog,watched=false):void{
  if(session.mode==='manual')this.host.controlMode.holdManual(session);
  // Playwright's own report of a tab's dialog replaces one shown from the dialog watch: a tab has one dialog open at a time.
  if(!watched)for(const [id,pending] of session.pendingDialogs)if(pending.watched&&pending.snapshot.tabId===tabId)session.pendingDialogs.delete(id);
  const snapshot:BrowserDialog={id:randomUUID(),tabId,type:handle.type(),message:handle.message().slice(0,10000),defaultValue:handle.defaultValue().slice(0,10000),openedAt:Date.now()};session.pendingDialogs.set(snapshot.id,{snapshot,handle,watched});this.advanceDialog(session);this.host.endInputStream(session);for(const notify of session.dialogWaiters)notify();
 }
 /**
  * A dialog the dialog watch saw open. Playwright reports the dialogs of every page it has reported itself (trackPage keeps one
  * that opens while the page is being tracked), and reports a page whose dialog it missed only once that dialog is gone
  * (dialog-watch.ts). So when, after WATCHED_DIALOG_MS and once the pages Playwright has reported are tracked, the dialog is
  * still open, its page is not one of the tabs and no dialog of it is waiting, it is shown from the watch, which answers it.
  */
 watchedDialogOpened(session:LiveSession,generation:number,dialog:WatchedDialog):void{
  if(generation!==session.generation||session.stopping)return;session.watchedDialogs.set(dialog.targetId,dialog);
  const timer=setTimeout(()=>void (async()=>{
   if(session.pendingPages.size)await withTimeout(session.trackTail,WATCHED_DIALOG_TRACKING_MS,()=>undefined);
   if(generation!==session.generation||session.stopping||session.watchedDialogs.get(dialog.targetId)!==dialog||session.pages.has(dialog.targetId))return;
   if([...session.pendingDialogs.values()].some(pending=>pending.snapshot.tabId===dialog.targetId))return;
   this.recordDialog(session,dialog.targetId,{type:()=>dialog.type,message:()=>dialog.message,defaultValue:()=>dialog.defaultValue,accept:promptText=>dialog.respond(true,promptText),dismiss:()=>dialog.respond(false)},true);
  })(),WATCHED_DIALOG_MS);timer.unref?.();
 }
 /** Answered (here or by another client) or its page is gone: a dialog shown from the watch for that target goes. */
 watchedDialogClosed(session:LiveSession,targetId:string):void{
  session.watchedDialogs.delete(targetId);const count=session.pendingDialogs.size;
  for(const [id,pending] of session.pendingDialogs)if(pending.watched&&pending.snapshot.tabId===targetId)session.pendingDialogs.delete(id);
  if(session.pendingDialogs.size!==count){this.advanceDialog(session);this.host.endInputStream(session);}
 }
 advanceDialog(session:LiveSession):void{const pending=session.pendingDialogs.values().next().value;session.dialog=pending?.snapshot??null;session.dialogHandle=pending?.handle;}
 clearPageDialogs(session:LiveSession,tabId:string):void{for(const [id,pending]of session.pendingDialogs)if(pending.snapshot.tabId===tabId)session.pendingDialogs.delete(id);this.advanceDialog(session);this.host.endInputStream(session);}
 async handleDialog(session:LiveSession,dialogId:string,accept:boolean,promptText?:string,source:BrowserActivity['source']='manual'):Promise<BrowserSession>{
  const pending=session.dialog,handle=session.dialogHandle;if(!pending||!handle||pending.id!==dialogId)throw new Error(t('serverError.dialogRefresh'));
  const activity=session.activity.start(source,'handleDialog',activityPage(session,pending.tabId));
  try{if(accept)await handle.accept(pending.type==='prompt'?promptText:undefined);else await handle.dismiss();session.pendingDialogs.delete(dialogId);this.advanceDialog(session);this.host.endInputStream(session);await finishActivity(session,activity,false,pending.tabId);return this.host.state(session.workspaceId);}
  catch(error){await finishActivity(session,activity,true,pending.tabId);throw error;}
 }
}
