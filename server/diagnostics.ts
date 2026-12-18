import { t } from '../shared/text';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserHealth, BrowserSession } from '../shared/browser';
import type { BrowserEngine, ProfileMode } from '../shared/fork-settings';
import type { BrowserContext } from './browser-types';
import { withTimeout, type Budgets } from './budgets';
import { browserProxy, browserSandboxMode } from './runtime';
import { DEFAULT_PROFILE_NAME, ISOLATED_PROFILE_NAME, activePage, safeFailure, type LiveSession } from './live-session';
import type { SessionStore } from './session-store';
import type { ProfileStorage } from './profile-storage';
import type { ProfileRuntimes } from './profile-runtimes';
import type { Pages } from './pages';
import type { Profiles } from './profiles';

export type BrowserDiagnostics={session:BrowserSession;checks:{name:string;status:'ok'|'warning'|'error';detail:string}[];health:BrowserHealth};
export type DiagnosticsHost={
 readonly runtimeRoot:string;readonly budgets:Budgets;readonly engine:BrowserEngine;readonly profileMode:ProfileMode;
 session(workspaceId:string):LiveSession;state(workspaceId:string):Promise<BrowserSession>;resolveExecutable():Promise<{path:string;headlessNew:boolean}>;
 store:Pick<SessionStore,'load'>;storage:Pick<ProfileStorage,'profileDataDir'>;runtimes:Pick<ProfileRuntimes,'sandboxUnavailable'>;
 pages:Pick<Pages,'syncPages'>;profiles:Pick<Profiles,'effectiveProfileName'>;
};
/** The checks behind browser_diagnostics: Chromium and its sandbox, the Profile, runtime extras, the proxy and the page's login state. */
export class Diagnostics{
 constructor(private readonly host:DiagnosticsHost){}
 async performDiagnostics(workspaceId:string):Promise<BrowserDiagnostics>{
  const session=this.host.session(workspaceId);await this.host.store.load(session);await this.host.pages.syncPages(session);const page=activePage(session),info=session.activeId?session.pageState.get(session.activeId):undefined;
  const checks:BrowserDiagnostics['checks']=[];let cdpOk=false;
  if(page&&session.context&&session.status==='running'){
   let cdp:Awaited<ReturnType<BrowserContext['newCDPSession']>>|undefined;
   let timer:ReturnType<typeof setTimeout>|undefined;
   try{cdp=await session.context.newCDPSession(page);await Promise.race([cdp.send('Target.getTargetInfo'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('CDP timeout')),5000);})]);cdpOk=true;}catch{}finally{if(timer)clearTimeout(timer);await cdp?.detach().catch(()=>{});}
  }
  checks.push({name:t('diagnostics.browserCdp'),status:cdpOk?'ok':'error',detail:cdpOk?t('diagnostics.cdpReady'):t('diagnostics.cdpNotReady')});
  const engineResolved=await this.host.resolveExecutable().catch(()=>null);
  checks.push({name:t('diagnostics.engine'),status:engineResolved?'ok':'warning',detail:t('diagnostics.engineSummary',{engine:this.host.engine,executable:engineResolved?path.basename(engineResolved.path):'-',headless:engineResolved?.headlessNew?'--headless=new':'--headless',profileMode:this.host.profileMode})});
  checks.push(this.sandboxCheck(session));
  const profileDirName=this.host.profiles.effectiveProfileName(session)===ISOLATED_PROFILE_NAME?DEFAULT_PROFILE_NAME:this.host.profiles.effectiveProfileName(session);
  const profile=session.runtime?.profileDir??this.host.storage.profileDataDir(profileDirName);
  const writable=await access(profile,constants.W_OK).then(()=>true,()=>false);checks.push({name:t('diagnostics.profile'),status:writable?'ok':'warning',detail:writable?t('diagnostics.profileWritable'):t('diagnostics.profileNotWritable')});
  // Optional runtime extras: lib/ joins LD_LIBRARY_PATH and fonts.conf becomes FONTCONFIG_FILE; otherwise the system's own are used.
  const exists=(file:string)=>access(file).then(()=>true,()=>false),fonts=await exists(path.join(this.host.runtimeRoot,'fonts.conf')),libs=await exists(path.join(this.host.runtimeRoot,'lib'));
  checks.push({name:t('diagnostics.fontsLibraries'),status:cdpOk?'ok':'warning',detail:t('diagnostics.fontsSummary',{browser:cdpOk?t('diagnostics.chromiumRunning'):t('diagnostics.chromiumStopped'),fonts:fonts?t('diagnostics.runtimeFonts'):t('diagnostics.systemFonts'),libraries:libs?t('diagnostics.runtimeLibraries'):t('diagnostics.systemLibraries')})});
  const agentTools=await exists(path.join(this.host.runtimeRoot,'node_modules/@playwright/mcp/cli.js'));
  checks.push({name:t('diagnostics.agentTools'),status:agentTools?'ok':'warning',detail:agentTools?t('diagnostics.agentToolsReady'):t('diagnostics.agentToolsMissing')});
  try{checks.push({name:t('diagnostics.networkProxy'),status:'ok',detail:browserProxy()?t('diagnostics.browserProxy'):['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy','ALL_PROXY','all_proxy'].some(key=>process.env[key])?t('diagnostics.daemonProxy'):t('diagnostics.noProxy')});}
  catch(error){checks.push({name:t('diagnostics.networkProxy'),status:'error',detail:safeFailure(error)});}
  let origin='';try{origin=page?new URL(page.url()).origin:'';if(origin==='null')origin=t('serverText.localDemo');}catch{}
  let state:BrowserHealth['state']='unknown',summary=t('diagnostics.unknownPage');let signals:{password:boolean;loginForm:boolean;hasContent:boolean}|null=null;
  if(page&&session.status==='running'&&cdpOk){
   // i18n-ignore: site login labels matched as data by the diagnostic probe.
   try{signals=await withTimeout(page.evaluate<{password:boolean;loginForm:boolean;hasContent:boolean}|null>(`(()=>{const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};const password=[...document.querySelectorAll('input[type=password]')].some(visible);const forms=[...document.querySelectorAll('form')].filter(visible);const loginForm=forms.some(f=>f.querySelector('input')&&/登录|登入|sign[ -]?in|log[ -]?in/i.test(f.innerText.slice(0,1500)));return{password,loginForm,hasContent:!!document.body?.innerText.trim()}})()`),this.host.budgets.diagnosticsScriptMs,()=>null);}catch{}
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
  const health:BrowserHealth={state,summary,checkedAt:Date.now(),httpStatus:info?.httpStatus??null,origin};session.health=health;checks.push({name:t('diagnostics.pageLogin'),status:state==='accessible'?'ok':state==='network_error'?'error':'warning',detail:summary});return {session:await this.host.state(workspaceId),checks,health};
 }
 /** Page diagnostics: is Chromium's sandbox on for the running browser, or will it be for the next start. */
 private sandboxCheck(session:LiveSession):BrowserDiagnostics['checks'][number]{
  const name=t('diagnostics.sandbox'),running=session.status==='running'&&session.sandbox;
  const mode=running?session.sandbox!.mode:browserSandboxMode(),fallback=running?session.sandbox!.fallbackReason:mode==='auto'?this.host.runtimes.sandboxUnavailable??undefined:undefined;
  if(running&&session.sandbox!.enabled)return {name,status:'ok',detail:t('diagnostics.sandboxEnabled')};
  if(mode==='off')return {name,status:'warning',detail:t('diagnostics.sandboxDisabled')};
  if(fallback)return {name,status:'warning',detail:t('diagnostics.sandboxFallback',{reason:fallback})};
  return {name,status:'ok',detail:mode==='on'?t('diagnostics.sandboxForced'):t('diagnostics.sandboxAuto')};
 }
}
