import { createLocaleService } from './server/i18n-server';
import { BUILTIN_CATALOGS } from './server/locales';
import { registerClientChunks } from "./server/ui-chunk";
import type { PluginServerContext, PluginHandlerContext, PluginLifecycleEvents, PluginHookContext } from '@getpaseo/plugin/server';
import { actionRpc, agentRpc, deleteOrphanRpc, diagnosticsRpc, frameRpc, inputRpc, optionsRpc, orphanRpc, overviewRpc, portsRpc, readPageRpc, servicesRpc, startRpc, stateRpc, stopOrphanRpc, type BrowserSession } from './shared/browser';
import { applySharedStateRpc, DEFAULT_RUNTIME_SETTINGS, downloadsManageRpc, profileManageRpc, runtimeSettings, saveSharedStateRpc, storageStateStatusRpc, type RuntimeSettingsValues } from './shared/fork-settings';
import { frameStreamSubscription } from './shared/screencast';
import { activeWorkspacesRpc } from './shared/active-workspaces';
import { browserActivitySubscription } from './shared/workspace-tabs';
import { BrowserManager, withoutAddresses } from './server/browser-manager';
import { BrowserAgentDirectory, BrowserAgentService, WorkspaceDirectory, browserOptions, workspaceServices, type PaseoWorkspace } from './server/service';
import { BrowserOverviewService } from './server/overview';
import { AgentPortService } from './server/agent-ports';

type Paseo=PluginHandlerContext['paseo'];
type SessionOpenRequest={
 agentId:string;workspaceId:string|null;provider:string;cwd:string;
 labels?:Record<string,string>;background?:boolean;purpose?:string;parentAgentId?:string|null;
 capabilities?:{mcpServers?:boolean};
 mcpServers?:Record<string,unknown>;
};
type ServerWithAddHook=PluginServerContext&{
 addHook?:(name:'agent.open.before',handler:(event:{request:SessionOpenRequest},context:PluginHookContext)=>Promise<SessionOpenRequest|undefined>)=>()=>void;
};
// Keep the 0.11 lifecycle names only for hosts that predate addHook.
const hookNames={
 'agent.turn.before':'agent.turn_started', 'agent.turn.after':'agent.turn_ended', 'agent.archive.after':'agent.archived',
 'agent.close.after':'agent.closed', 'agent.create.after':'agent.created',
 'workspace.create.after':'workspace.created', 'workspace.archive.after':'workspace.archived',
} as const;
type Notification=keyof typeof hookNames;
type Listener<K extends Notification>=(event:PluginLifecycleEvents[typeof hookNames[K]],context:PluginHookContext)=>void|Promise<void>;
function lifecycle<K extends Notification>(server:PluginServerContext,name:K,handler:Listener<K>){
 const host=server as PluginServerContext&{addHook?:(name:K,handler:Listener<K>)=>()=>void};
 if(host.addHook)return host.addHook(name,async(event,context)=>handler(event,context));
 return server.on(hookNames[name],handler);
}
const PARENT_AGENT_LABEL='paseo.parent-agent-id';
const DEDICATED_BROWSER_LABEL='live-browser.workspace';

export default function contribute(server:PluginServerContext,deps:{manager?:BrowserManager;directory?:WorkspaceDirectory;ports?:AgentPortService}={}){
 const locales=createLocaleService(server,{pluginId:'live-browser',builtins:BUILTIN_CATALOGS});
 registerClientChunks(server);
 const manager=deps.manager??new BrowserManager({engine:DEFAULT_RUNTIME_SETTINGS.browserEngine,profileMode:DEFAULT_RUNTIME_SETTINGS.profileMode,homeUrl:DEFAULT_RUNTIME_SETTINGS.homeUrl,idleTimeoutMs:DEFAULT_RUNTIME_SETTINGS.idleTimeoutMinutes*60_000,maxConcurrentBrowsers:DEFAULT_RUNTIME_SETTINGS.maxConcurrentBrowsers}),directory=deps.directory??new WorkspaceDirectory(),agentDirectory=new BrowserAgentDirectory(),agents=new BrowserAgentService(manager,agentDirectory),overview=new BrowserOverviewService(manager,paseo=>directory.list(paseo),agentDirectory);
 if(!deps.manager)void manager.prepareBridge().catch(()=>{});
 let runtimeConfig:RuntimeSettingsValues={...DEFAULT_RUNTIME_SETTINGS};
 const applyRuntimeConfig=(values:RuntimeSettingsValues)=>{
  runtimeConfig=values;
  manager.setRuntimeConfig?.({engine:values.browserEngine,profileMode:values.profileMode,homeUrl:values.homeUrl,idleTimeoutMinutes:values.idleTimeoutMinutes,maxConcurrentBrowsers:values.maxConcurrentBrowsers});
 };
 const runtimeSettingsHandle=server.registerSettings(runtimeSettings);
 const readRuntimeConfig=async():Promise<RuntimeSettingsValues>=>{
  try{
   const current=await runtimeSettingsHandle.read();
   if(current.status==='ready'&&current.values&&typeof current.values==='object'){
    const merged={...DEFAULT_RUNTIME_SETTINGS,...current.values};
    applyRuntimeConfig(merged);
    return merged;
   }
  }catch{}
  return runtimeConfig;
 };
 void readRuntimeConfig();
 const unsubscribeRuntimeSettings=runtimeSettingsHandle.subscribe(state=>{
  if(state.status==='ready'&&state.values&&typeof state.values==='object')applyRuntimeConfig({...DEFAULT_RUNTIME_SETTINGS,...state.values});
 });
 const unhookAgentOpen=(server as ServerWithAddHook).addHook?.('agent.open.before',async({request},context)=>{
  if(request.purpose==='history'||request.background||!request.workspaceId)return;
  if(request.capabilities&&request.capabilities.mcpServers===false)return;
  if(request.labels?.[DEDICATED_BROWSER_LABEL]||request.labels?.['live-browser.task'])return;
  if(request.mcpServers&&Object.hasOwn(request.mcpServers,'live_browser'))return;
  const cfg=await readRuntimeConfig();
  if(!cfg.attachToWorkspaceAgents)return;
  const isSubagent=Boolean(request.parentAgentId||request.labels?.[PARENT_AGENT_LABEL]?.trim());
  if(isSubagent&&!cfg.attachSubagents)return;
  if(request.cwd)manager.setWorkspaceDirectory(request.workspaceId,request.cwd);
  if(typeof manager.prepareBridge==='function')await manager.prepareBridge();
  const env:Record<string,string>={};
  if(process.versions.electron)env.ELECTRON_RUN_AS_NODE='1';
  if(!isSubagent&&context?.paseo&&manager.tasks)env.PASEO_LIVE_BROWSER_DELEGATE=manager.tasks.bind(context.paseo,request.agentId,request.workspaceId);
  const args=[manager.bridgePath,manager.metadataPath(request.workspaceId),'--lazy','--workspace',request.workspaceId,...(request.cwd?['--cwd',request.cwd]:[])];
  return {
   ...request,
   mcpServers:{
    ...(request.mcpServers??{}),
    live_browser:{type:'stdio',command:process.execPath,args,...(Object.keys(env).length?{env}:{})},
   },
  };
 });
 // Ports Agents opened: scanned only while a viewer polls (the services sheet is open, the app in front).
 const ports=deps.ports??new AgentPortService(paseo=>directory.list(paseo));
 let restoreTask:Promise<void>|undefined;
 // An RPC error reaches the client and the daemon log as its message. Playwright names the whole page address there (query,
 // fragment and redirect target too), so every message loses its page addresses, as the saved state does.
 // Paseo 0.16 overloads `handle` (RPCs and subscriptions); this wrapper only ever registers RPCs, typed as the RPC overload.
 type Handle=PluginServerContext['handle'];
 const handle=((contract:Parameters<Handle>[0],handler:Parameters<Handle>[1])=>server.handle(contract,async(input,context)=>{try{return await handler(input,context);}catch(error){throw new Error(withoutAddresses(error));}})) as Handle;
 // An archived workspace that comes back (restored, or its directory reopened) gets its browser back.
 directory.onRestore(workspaceId=>manager.unretire(workspaceId));
 // The Agent bridge accepts file uploads only from the workspace's own directory, as the daemon reports it; the name labels leftovers.
 const remember=(workspace:PaseoWorkspace)=>manager.setWorkspaceDirectory(workspace.id,workspace.workspaceDirectory??workspace.projectRootPath,[workspace.projectDisplayName,workspace.title??workspace.name].filter(Boolean).join(' / '));
 const restore=(paseo:Paseo)=>{
  if(!restoreTask)restoreTask=directory.list(paseo).then(workspaces=>{
   for(const workspace of workspaces)remember(workspace);
   // Restore in the background: a slow site must not stall every panel RPC or Agent startup.
   // i18n-ignore: daemon log only.
   void manager.restore(workspaces.map(item=>item.id)).catch(()=>console.warn('部分 Live Browser 未能恢复，请查看对应工作区的状态与诊断。'));
  }).catch(error=>{restoreTask=undefined;throw error;});
  return restoreTask;
 };
 // Lifecycle events only start restoration, so an Agent never waits on (or fails because of) the workspace listing; the
 // MCP bridge waits for a restoring browser itself.
 // i18n-ignore: daemon log only.
 const restoreSoon=(paseo:Paseo)=>{void restore(paseo).catch(()=>console.warn('Live Browser 暂时无法核对工作区，将在下次面板或 Agent 活动时重试恢复。'));};
 const validate=async(paseo:Paseo,workspaceId:string)=>{remember(await directory.require(paseo,workspaceId));await restore(paseo);};
 const linkedState=async(paseo:Paseo,session:BrowserSession)=>{
  const {availability}=await agentDirectory.inspect(paseo,session.workspaceId,session.agentId);
  manager.setAgentAvailability(session.workspaceId,availability);return {...session,agentAvailability:availability};
 };
 handle(optionsRpc,async(_input,{paseo})=>{await restore(paseo);return browserOptions(paseo,directory);});
 handle(activeWorkspacesRpc,async({verify})=>({
  workspaceIds:verify?.length?await manager.archiveProtectedIds(verify):manager.activeWorkspaceIds(),
 }));
 handle(overviewRpc,async({revision},{paseo})=>{await restore(paseo);const result=await overview.list(paseo);return revision&&revision===result.revision?{unchanged:true,revision,checkedAt:result.checkedAt}:result;});
 handle(startRpc,async({workspaceId},{paseo})=>{await validate(paseo,workspaceId);return linkedState(paseo,await manager.start(workspaceId));});
 handle(stateRpc,async({workspaceId},{paseo})=>{await validate(paseo,workspaceId);return linkedState(paseo,await manager.state(workspaceId));});
 handle(frameRpc,async({workspaceId,after,quality,maxWidth,maxHeight,sessionRevision,viewerId},{paseo})=>{await validate(paseo,workspaceId);const {availability}=await agentDirectory.inspect(paseo,workspaceId,await manager.getAgentId(workspaceId));manager.setAgentAvailability(workspaceId,availability);return manager.frame(workspaceId,after,quality,{maxWidth,maxHeight,sessionRevision,viewerId});});
 // openPort names a port of the latest listing; the server opens the address it found for it, as a manual new tab.
 handle(actionRpc,async({workspaceId,action,target},{paseo})=>{await validate(paseo,workspaceId);const run=action.kind==='openPort'?{kind:'newTab' as const,url:await ports.target(paseo,workspaceId,action.port)}:action;return linkedState(paseo,await manager.action(workspaceId,run,target));});
 handle(inputRpc,async(input,{paseo})=>{await validate(paseo,input.workspaceId);const result=await manager.input(input.workspaceId,input);return {...result,session:await linkedState(paseo,result.session)};});
 handle(servicesRpc,async({workspaceId},{paseo})=>{const workspace=await directory.current(paseo,workspaceId);remember(workspace);return {items:workspaceServices(workspace)};});
 handle(portsRpc,async({workspaceId,revision},{paseo})=>{await validate(paseo,workspaceId);const result=await ports.list(paseo,workspaceId);return revision&&revision===result.revision?{supported:result.supported,unchanged:true,revision,scannedAt:result.scannedAt}:result;});
 handle(agentRpc,async({workspaceId,profileId},{paseo})=>{await validate(paseo,workspaceId);const result=await agents.create(paseo,workspaceId,profileId);return {...result,session:await linkedState(paseo,result.session)};});
 handle(diagnosticsRpc,async({workspaceId},{paseo})=>{await validate(paseo,workspaceId);const result=await manager.diagnostics(workspaceId);return {...result,session:await linkedState(paseo,result.session)};});
 handle(readPageRpc,async(input,{paseo})=>{await validate(paseo,input.workspaceId);return manager.read(input.workspaceId,input);});
 lifecycle(server,'agent.turn.before',({agent},{paseo})=>{ports.invalidateAgent(agent.id);restoreSoon(paseo);});
 lifecycle(server,'agent.turn.after',({agent,outcome})=>{
  if(outcome.kind!=='completed')manager.tasks?.cancelParent(agent.id);
 });
 handle(storageStateStatusRpc,async()=>manager.sharedStateStatus());
 handle(saveSharedStateRpc,async({workspaceId},{paseo})=>{await validate(paseo,workspaceId);return manager.saveSharedState(workspaceId);});
 handle(applySharedStateRpc,async({workspaceId,sourcePath},{paseo})=>{await validate(paseo,workspaceId);return manager.applySharedState(workspaceId,sourcePath);});
 handle(profileManageRpc,async({workspaceId,action,name,reload},{paseo})=>{await validate(paseo,workspaceId);return manager.manageProfile(workspaceId,{action,name,reload},'manual');});
 handle(downloadsManageRpc,async({workspaceId,action,filename,destRelativePath},{paseo})=>{await validate(paseo,workspaceId);return manager.manageDownloads(workspaceId,{action,filename,destRelativePath},'manual');});
 (server.handle as unknown as (contract:typeof browserActivitySubscription,handler:(input:Record<string,never>,ctx:{push:(event:{workspaceId:string;generation:number;autoOpenTab:RuntimeSettingsValues['autoOpenTab']})=>Promise<void>;signal:AbortSignal})=>void)=>void)(browserActivitySubscription,(_input,{push,signal})=>{
  if(typeof manager.onAgentActivity!=='function')return;
  const unsub=manager.onAgentActivity(({workspaceId,generation})=>{
   if(signal.aborted||runtimeConfig.autoOpenTab==='off')return;
   void push({workspaceId,generation,autoOpenTab:runtimeConfig.autoOpenTab}).catch(()=>{});
  });
  signal.addEventListener('abort',unsub,{once:true});
 });
 (server.handle as unknown as (contract:typeof frameStreamSubscription,handler:(input:{workspaceId:string;quality:'smooth'|'balanced'|'sharp';maxWidth?:number;maxHeight?:number;viewerId?:string},ctx:{paseo:Paseo;push:(event:unknown)=>Promise<void>;signal:AbortSignal})=>Promise<void>)=>void)(frameStreamSubscription,async(input,{paseo,push,signal})=>{
  if(typeof manager.streamFrames!=='function')return;
  await validate(paseo,input.workspaceId);
  if(signal.aborted)return;
  manager.streamFrames(input.workspaceId,{quality:input.quality??'sharp',maxWidth:input.maxWidth,maxHeight:input.maxHeight,viewerId:input.viewerId},async(event)=>{
   if(!signal.aborted)await push(event).catch(()=>{});
  },signal);
  // Paseo closes an async subscription handler as soon as its returned Promise settles; keep it alive until abort.
  await new Promise<void>(resolve=>{
   if(signal.aborted){resolve();return;}
   signal.addEventListener('abort',()=>resolve(),{once:true});
  });
 });
 // Orphan cleanup deliberately bypasses require(): an archived workspace has no normal panel entry.
 handle(orphanRpc,async(_input,{paseo})=>({items:await manager.listOrphans((await directory.list(paseo)).map(item=>item.id))}));
 // Stopping or deleting a leftover retires that workspace in the manager; the directory records it too, so that if the
 // daemon restores the workspace later (same id, no event) the next listing gives it its browser back, as after an archive.
 handle(stopOrphanRpc,async({workspaceId},{paseo})=>{directory.invalidate();await manager.stopOrphan(workspaceId,(await directory.list(paseo)).map(item=>item.id));directory.retire(workspaceId);return {stopped:true as const};});
 // Deleting logins needs a complete, fresh listing: a workspace that is still there is refused.
 handle(deleteOrphanRpc,async({workspaceId},{paseo})=>{directory.invalidate();await manager.deleteOrphan(workspaceId,(await directory.list(paseo)).map(item=>item.id));directory.retire(workspaceId);return {deleted:true as const};});
 const invalidateAgent=(agent:{id:string;workspaceId:string|null})=>{agentDirectory.invalidate(agent.workspaceId??undefined);overview.invalidate();ports.invalidateAgent(agent.id);};
 lifecycle(server,'agent.archive.after',({agent})=>{manager.tasks?.unbind(agent.id);invalidateAgent(agent);});
 lifecycle(server,'agent.close.after',({agent})=>{manager.tasks?.unbind(agent.id);invalidateAgent(agent);});
 lifecycle(server,'agent.create.after',({agent},{paseo})=>{invalidateAgent(agent);restoreSoon(paseo);});
 lifecycle(server,'workspace.create.after',()=>{directory.invalidate();overview.invalidate();});
 lifecycle(server,'workspace.archive.after',async({workspace})=>{directory.retire(workspace.id);agentDirectory.invalidate(workspace.id);overview.invalidate();await manager.retireWorkspace(workspace.id);});
 return async()=>{unhookAgentOpen?.();unsubscribeRuntimeSettings();locales.dispose();await manager.close();};
}
