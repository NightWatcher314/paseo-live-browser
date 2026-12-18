import type { BrowserEngine } from '../shared/fork-settings';
import { t } from '../shared/text';
import { lstat, mkdir, readFile, rename, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { blockedHostResolverRules } from './navigation';
import { paseoHome } from './i18n-server';

export type { BrowserEngine };
/** Host runtime (Playwright, Playwright MCP, reader libraries, optional lib/ and fonts.conf); prepared once by scripts/setup-runtime.mjs. */
export function defaultRuntimeRoot(env:NodeJS.ProcessEnv=process.env):string{return env.PASEO_LIVE_BROWSER_RUNTIME||path.join(homedir(),'.local/share/paseo-live-browser');}
/** Browser data belongs to one daemon: profiles, workspace state, the bridge script and the control socket. PASEO_LIVE_BROWSER_DATA overrides it. */
export function defaultDataRoot(env:NodeJS.ProcessEnv=process.env):string{return env.PASEO_LIVE_BROWSER_DATA||path.join(paseoHome(env),'plugin-data','live-browser','browser');}
/**
 * Up to 1.1 every daemon of a user shared `<runtime>/visual`. The first daemon that starts without its own data takes that
 * directory over and leaves a link at the old path, so bridges started with the old command line still work. An older plugin
 * version that still serves the directory keeps it.
 */
export async function adoptLegacyData(runtimeRoot:string,dataRoot:string):Promise<boolean>{
 const legacy=path.join(runtimeRoot,'visual');
 const [old,current]=await Promise.all([lstat(legacy).catch(()=>null),lstat(dataRoot).catch(()=>null)]);
 if(!old?.isDirectory()||current)return false;
 const gate=await readFile(path.join(legacy,'gate.json'),'utf8').then(text=>JSON.parse(text) as {pid?:unknown},()=>null);
 if(typeof gate?.pid==='number'&&processAlive(gate.pid))return false;
 await mkdir(path.dirname(dataRoot),{recursive:true,mode:0o700});
 await rename(legacy,dataRoot);
 await rm(path.join(dataRoot,'gate.json'),{force:true});
 await symlink(dataRoot,legacy);
 return true;
}
function processAlive(pid:number):boolean{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}}
/** Optional engine override via PASEO_LIVE_BROWSER_ENGINE: system-chrome, full-chromium, or headless-shell. */
export function browserEngineFromEnv(env:NodeJS.ProcessEnv=process.env):BrowserEngine|undefined{
 const value=env.PASEO_LIVE_BROWSER_ENGINE?.trim();
 return value==='system-chrome'||value==='full-chromium'||value==='headless-shell'?value:undefined;
}
/** Candidate system Chrome/Chromium paths per platform for the system-chrome engine. */
export function systemChromeCandidates(platform:NodeJS.Platform=process.platform):string[]{
 if(platform==='linux')return ['/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser','/snap/bin/chromium'];
 if(platform==='darwin')return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Chromium.app/Contents/MacOS/Chromium'];
 if(platform==='win32')return ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe','C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'];
 return [];
}
/** Where Playwright puts its full Chromium binary inside a chromium-<build> folder, per platform and CPU. */
export function fullChromiumExecutables(platform:NodeJS.Platform=process.platform,arch:string=process.arch):string[]{
 if(platform==='linux')return arch==='arm64'?['chrome-linux64/chrome','chrome-linux/chrome']:arch==='x64'?['chrome-linux64/chrome','chrome-linux/chrome']:[];
 if(platform==='darwin')return arch==='arm64'
  ?['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing','chrome-mac/Chromium.app/Contents/MacOS/Chromium']
  :arch==='x64'?['chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing','chrome-mac/Chromium.app/Contents/MacOS/Chromium']:[];
 if(platform==='win32')return arch==='x64'||arch==='arm64'?['chrome-win64/chrome.exe','chrome-win/chrome.exe']:[];
 return [];
}
/** True when a Chromium binary path looks like chrome-headless-shell rather than full Chrome/Chromium. */
export function isHeadlessShellPath(executablePath:string):boolean{
 return /headless[_-]shell/i.test(path.basename(executablePath));
}
/** Generates a fontconfig file that preserves system fonts and prefers the given CJK families as fallbacks. */
export function buildCjkFontsConf(families:readonly string[]):string{
 const preferred=families.map(name=>name.trim()).filter(Boolean).slice(0,8);
 const escapeXml=(value:string)=>value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
 const edits=(generic:string)=>preferred.map(family=>`      <string>${escapeXml(family)}</string>`).join('\n')
  ?`  <alias>\n    <family>${generic}</family>\n    <prefer>\n${preferred.map(family=>`      <family>${escapeXml(family)}</family>`).join('\n')}\n    </prefer>\n  </alias>`:'';
 return `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
${edits('sans-serif')}
${edits('serif')}
${edits('monospace')}
</fontconfig>
`;
}
/** Optional proxy for the shared Chromium only. Without it Chromium follows the daemon's HTTP(S)_PROXY / ALL_PROXY variables. */
export function browserProxy(env:NodeJS.ProcessEnv=process.env):string|undefined{
 const value=env.PASEO_LIVE_BROWSER_PROXY?.trim();if(!value)return undefined;
 if(/[\s\u0000-\u001f]/.test(value))throw new Error(t('runtime.invalidProxy'));
 // The value becomes a Chromium argument, which every local account can read in the process list.
 if(value.includes('@'))throw new Error(t('runtime.proxyCredentials'));
 return value;
}
/**
 * Where Playwright puts its headless shell inside a chromium_headless_shell-<build> folder, per platform and CPU
 * (playwright-core registry). Unknown platforms get none and fall back to Playwright's own Chromium.
 */
export function headlessShellExecutable(platform:NodeJS.Platform=process.platform,arch:string=process.arch):string|undefined{
 if(platform==='linux')return arch==='arm64'?'chrome-headless-shell-linux-arm64/chrome-headless-shell':arch==='x64'?'chrome-headless-shell-linux64/chrome-headless-shell':undefined;
 if(platform==='darwin')return arch==='arm64'?'chrome-headless-shell-mac-arm64/chrome-headless-shell':arch==='x64'?'chrome-headless-shell-mac-x64/chrome-headless-shell':undefined;
 if(platform==='win32')return arch==='x64'||arch==='arm64'?'chrome-headless-shell-win64/chrome-headless-shell.exe':undefined;
 return undefined;
}
/**
 * Chromium's own sandbox. auto (unset): on, and if Chromium cannot start with it, off with a warning in page diagnostics.
 * PASEO_LIVE_BROWSER_SANDBOX=1 always on (start fails where unsupported); 0 always off.
 */
export type SandboxMode='auto'|'on'|'off';
export function browserSandboxMode(env:NodeJS.ProcessEnv=process.env):SandboxMode{const value=env.PASEO_LIVE_BROWSER_SANDBOX?.trim();return value==='1'?'on':value==='0'?'off':'auto';}
export function chromiumArguments(options:{profileDir:string;width:number;height:number;proxy?:string;sandbox?:boolean;headlessNew?:boolean}):string[]{
 return [options.headlessNew?'--headless=new':'--headless',...(options.headlessNew?['--disable-blink-features=AutomationControlled','--force-device-scale-factor=2']:[]),...(options.sandbox?[]:['--no-sandbox']),'--disable-dev-shm-usage','--disable-crash-reporter','--password-store=basic','--use-mock-keychain','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update',
  '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',`--host-resolver-rules=${blockedHostResolverRules()}`,...(options.proxy?[`--proxy-server=${options.proxy}`]:[]),`--user-data-dir=${options.profileDir}`,`--window-size=${options.width},${options.height}`,'about:blank'];
}
/** Environment variables a child process may inherit: paths, locale, time zone, temporary and XDG folders. Everything else in the daemon's environment stays out. */
const BASE_ENVIRONMENT=['PATH','HOME','USER','LOGNAME','LANG','LANGUAGE','TZ','TMPDIR','LD_LIBRARY_PATH'];
const BASE_PREFIXES=['LC_','XDG_'];
/** Chromium also needs proxy settings, fontconfig and the setuid sandbox helper path when the host uses one. */
const CHROMIUM_ENVIRONMENT=[...BASE_ENVIRONMENT,'FONTCONFIG_FILE','FONTCONFIG_PATH','CHROME_DEVEL_SANDBOX','http_proxy','https_proxy','all_proxy','no_proxy','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY'];
/** Playwright MCP only talks to Chromium on 127.0.0.1 and writes files, so it gets the base set. */
export const MCP_ENVIRONMENT={names:BASE_ENVIRONMENT,prefixes:BASE_PREFIXES};
export function inheritedEnvironment(env:NodeJS.ProcessEnv,names:readonly string[],prefixes:readonly string[]=BASE_PREFIXES):NodeJS.ProcessEnv{
 const allowed=new Set(names);
 return Object.fromEntries(Object.entries(env).filter(([key,value])=>value!==undefined&&(allowed.has(key)||prefixes.some(prefix=>key.startsWith(prefix)))));
}
/** The runtime's lib/ joins LD_LIBRARY_PATH only when it exists; its fonts.conf replaces FONTCONFIG_FILE when present. */
export function chromiumEnvironment(env:NodeJS.ProcessEnv,options:{libDirectory?:string;fontsConf?:string}={}):NodeJS.ProcessEnv{
 const environment=inheritedEnvironment(env,CHROMIUM_ENVIRONMENT);
 const libraries=[options.libDirectory,env.LD_LIBRARY_PATH].filter(Boolean).join(':');
 if(libraries)environment.LD_LIBRARY_PATH=libraries;else delete environment.LD_LIBRARY_PATH;
 if(options.fontsConf)environment.FONTCONFIG_FILE=options.fontsConf;
 return environment;
}
export const missingRuntime=(root:string)=>t('runtime.playwrightMissing',{root});
export const missingChromium=()=>t('runtime.chromiumMissing');
