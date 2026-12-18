import { t } from '../shared/text';
import type { BrowserPage as Page } from './browser-types';
import type { BrowserTasks } from './browser-task';
import { needsManualControl, temporaryHandoff } from './handoff';
import { activePage, safeFailure, serialized, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';
import type { Screencast } from './screencast';

export type ControlModeHost={tasks:Pick<BrowserTasks,'cancel'>;endInputStream(session:LiveSession):void;store:Pick<SessionStore,'persist'>;screencast:Pick<Screencast,'wake'>};
/**
 * Who controls a workspace's browser: the Agent or the user. A takeover from Agent mode for one click or scroll is a
 * temporary handoff that returns control to the Agent a few seconds later, unless the user starts editing or signing in.
 */
export class ControlMode{
 constructor(private readonly host:ControlModeHost){}
 finishHandoff(session:LiveSession):void{
  const handoff=session.handoff;
  if(!handoff)return;
  clearTimeout(handoff.timer);
  session.handoff=undefined;
  handoff.finish();
 }
 holdManual(session:LiveSession):void{
  session.manualSince=Date.now();
  if(!session.handoff)return;
  this.finishHandoff(session);
  this.host.tasks.cancel(session.workspaceId,t('task.manual'));
  this.host.screencast.wake(session.workspaceId);
 }
 async checkEditing(session:LiveSession,page:Page):Promise<void>{
  const handoff=session.handoff;
  if(handoff&&await needsManualControl(page)&&session.handoff===handoff)this.holdManual(session);
 }
 manualActivity(session:LiveSession,kind:string):void{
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
   void serialized(session,async()=>{
    if(!valid())return;
    const page=activePage(session);
    if(!page||session.status!=='running'||session.stopping||session.dialog||session.health?.state==='login_required'){
     this.holdManual(session);return;
    }
    await this.checkEditing(session,page);
    if(!valid())return;
    if(page!==activePage(session)||session.manualOps||session.dialog){this.holdManual(session);return;}
    this.changeMode(session,'agent');
    await this.host.store.persist(session);
   }).catch(error=>{if(valid())this.holdManual(session);session.error=safeFailure(error);});
  },delay);
  handoff.timer=timer;timer.unref?.();
  this.host.screencast.wake(session.workspaceId);
 }
 changeMode(session:LiveSession,mode:LiveSession['mode'],temporary=false):void{
  if(mode==='manual'&&!temporary)this.holdManual(session);
  if(session.mode===mode)return;
  if(mode==='manual'){
   session.manualSince=Date.now();
   if(temporary){
    session.handoff=temporaryHandoff();
    session.workerNeedsReview=true;
   }else this.host.tasks.cancel(session.workspaceId,t('task.manual'));
   // A quick handoff must not restart a partially executed batch.
   for(const lease of session.leases.values())if(lease.write){lease.interrupted=true;lease.batch?.abort();}
  }else{
   this.finishHandoff(session);
   session.manualSince=undefined;
  }
  session.mode=mode;
  this.host.endInputStream(session);
 }
}
