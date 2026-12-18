import { access, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { t } from '../shared/text';
import type { BrowserEngine } from '../shared/fork-settings';
import { fullChromiumExecutables, headlessShellExecutable, isHeadlessShellPath, missingChromium, systemChromeCandidates } from './runtime';

/** Chromium builds on this host, found without starting one: an installed Chrome, Playwright's full Chromium, its headless shell. */
export async function findSystemChrome():Promise<string|null>{
 for(const candidate of systemChromeCandidates())try{await access(candidate);return candidate;}catch{}
 return null;
}
export async function findPlaywrightFullChromium():Promise<string|null>{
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
export async function findHeadlessShell():Promise<string|null>{
 const defaultCaches=[path.join(homedir(),'.cache/ms-playwright')];
 if(process.platform==='win32'&&process.env.LOCALAPPDATA)defaultCaches.unshift(path.join(process.env.LOCALAPPDATA,'ms-playwright'));
 const shell=headlessShellExecutable();
 if(shell)for(const cache of process.env.PLAYWRIGHT_BROWSERS_PATH?[process.env.PLAYWRIGHT_BROWSERS_PATH]:defaultCaches){
  const builds=(await readdir(cache).catch(()=>[])).filter(item=>/^chromium_headless_shell-\d+$/.test(item)).sort((a,b)=>Number(b.split('-').at(-1))-Number(a.split('-').at(-1)));
  for(const build of builds){const file=path.join(cache,build,shell);try{await access(file);return file;}catch{}}
 }
 return null;
}
/** The Chromium to start: an explicit executable, else the first build found in the engine's order, else Playwright's own (fallback). */
export async function resolveExecutable(override:string|undefined,engine:BrowserEngine,fallback:()=>string):Promise<{path:string;headlessNew:boolean}>{
 if(override){try{await access(override);}catch{throw new Error(t('runtime.executableMissing'));}return {path:override,headlessNew:!isHeadlessShellPath(override)};}
 if(engine==='system-chrome'){
  const chrome=await findSystemChrome();if(chrome)return {path:chrome,headlessNew:true};
  const full=await findPlaywrightFullChromium();if(full)return {path:full,headlessNew:true};
  const shell=await findHeadlessShell();if(shell)return {path:shell,headlessNew:false};
 }else if(engine==='full-chromium'){
  const full=await findPlaywrightFullChromium();if(full)return {path:full,headlessNew:true};
  const chrome=await findSystemChrome();if(chrome)return {path:chrome,headlessNew:true};
  const shell=await findHeadlessShell();if(shell)return {path:shell,headlessNew:false};
 }else{
  const shell=await findHeadlessShell();if(shell)return {path:shell,headlessNew:false};
 }
 const file=fallback();try{await access(file);}catch{throw new Error(missingChromium());}return {path:file,headlessNew:!isHeadlessShellPath(file)};
}
