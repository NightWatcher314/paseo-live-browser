// Prepares the host runtime the plugin loads at run time. Run it yourself on the daemon host; Paseo never runs it.
//   node scripts/setup-runtime.mjs           install the locked runtime packages into the runtime directory, then check it
//   node scripts/setup-runtime.mjs --check   only check what is already there
// The runtime directory is $PASEO_SERVER_BROWSER_RUNTIME, by default ~/.local/share/paseo-server-browser.
// runtime-deps/package.json and runtime-deps/package-lock.json are copied there and installed with `npm ci`, so every host
// gets the same dependency tree. Packages come from the npm registry configured on this host, with install scripts disabled.
// Chromium itself is not downloaded.
import { execFileSync, spawn } from 'node:child_process';
import { access, chmod, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runtime=process.env.PASEO_SERVER_BROWSER_RUNTIME||path.join(homedir(),'.local/share/paseo-server-browser');
const locked=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','runtime-deps');
const {dependencies}=JSON.parse(await readFile(path.join(locked,'package.json'),'utf8'));
console.log(`Runtime directory: ${runtime}`);
// The plugin loads code from this directory, so it must be a real directory owned by this user and closed to others (0700).
// The plugin refuses to start a browser from anything else.
async function checkRuntimeDirectory(fix){
 const info=await lstat(runtime).catch(error=>{if(error.code==='ENOENT'&&!fix)throw new Error(`${runtime} does not exist yet; run this script without --check to install the runtime.`);throw error;});
 if(info.isSymbolicLink()||!info.isDirectory())throw new Error(`${runtime} is not a real directory (it may be a symbolic link). Use a plain directory owned by this user.`);
 if(process.getuid&&info.uid!==process.getuid())throw new Error(`${runtime} belongs to another user. Use a directory owned by the user that runs the Paseo daemon.`);
 if((info.mode&0o777)===0o700)return;
 if(fix)await chmod(runtime,0o700);
 else console.log(`Note: ${runtime} has mode ${(info.mode&0o777).toString(8)}; the plugin sets it to 700 when it starts a browser.`);
}
if(!process.argv.includes('--check')){
 await mkdir(runtime,{recursive:true,mode:0o700});
 await checkRuntimeDirectory(true);
 // The shipped manifest replaces whatever package.json the runtime had; npm ci then installs exactly the shipped lockfile.
 for(const file of ['package.json','package-lock.json'])await writeFile(path.join(runtime,file),await readFile(path.join(locked,file)),{mode:0o600});
 const options={cwd:runtime,stdio:'inherit'};
 const child=process.platform==='win32'
  ?spawn('cmd.exe',['/d','/c','npm.cmd ci --ignore-scripts --no-audit --no-fund'],options)
  :spawn('npm',['ci','--ignore-scripts','--no-audit','--no-fund'],options);
 const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});
 if(code!==0)throw new Error('Runtime dependency installation failed.');
}
else await checkRuntimeDirectory(false);
const load=createRequire(path.join(runtime,'package.json'));
for(const dependency of Object.keys(dependencies)){load.resolve(dependency);console.log(`${dependency}: available`);}
const {chromium}=load('playwright');
const exists=file=>access(file).then(()=>true,()=>false);
// Same table as headlessShellExecutable() in server/runtime.ts.
function headlessShell(){
 const shells={'linux-x64':'chrome-headless-shell-linux64/chrome-headless-shell','linux-arm64':'chrome-headless-shell-linux-arm64/chrome-headless-shell',
  'darwin-x64':'chrome-headless-shell-mac-x64/chrome-headless-shell','darwin-arm64':'chrome-headless-shell-mac-arm64/chrome-headless-shell',
  'win32-x64':'chrome-headless-shell-win64/chrome-headless-shell.exe','win32-arm64':'chrome-headless-shell-win64/chrome-headless-shell.exe'};
 return shells[`${process.platform}-${process.arch}`];
}
// Same lookup order as the plugin: an explicit executable, system Chrome/Chromium, full Playwright Chromium, newest headless shell, then Playwright's own build.
const systemChromePaths={
 linux:['/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser','/snap/bin/chromium'],
 darwin:['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Chromium.app/Contents/MacOS/Chromium'],
 win32:['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe','C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
};
async function findSystemChrome(){
 for(const file of systemChromePaths[process.platform]||[])if(await exists(file))return file;
 return null;
}
async function findChromium(){
 const configured=process.env.PASEO_SERVER_BROWSER_EXECUTABLE;
 if(configured)return await exists(configured)?`${configured} (PASEO_SERVER_BROWSER_EXECUTABLE)`:null;
 const engine=process.env.PASEO_SERVER_BROWSER_ENGINE;
 if(engine==='system-chrome'){
  const chrome=await findSystemChrome();
  if(chrome)return chrome;
 }
 const defaultCaches=[path.join(homedir(),'.cache/ms-playwright')];
 if(process.platform==='win32'&&process.env.LOCALAPPDATA)defaultCaches.unshift(path.join(process.env.LOCALAPPDATA,'ms-playwright'));
 const shell=headlessShell();
 if(shell)for(const cache of process.env.PLAYWRIGHT_BROWSERS_PATH?[process.env.PLAYWRIGHT_BROWSERS_PATH]:defaultCaches){
  const builds=(await readdir(cache).catch(()=>[])).filter(item=>/^chromium_headless_shell-\d+$/.test(item)).sort((a,b)=>Number(b.split('-').at(-1))-Number(a.split('-').at(-1)));
  for(const build of builds){const file=path.join(cache,build,shell);if(await exists(file))return file;}
 }
 const own=chromium.executablePath();return await exists(own)?own:null;
}
function detectCjkFonts(){
 if(process.platform!=='linux')return [];
 try{
  const stdout=execFileSync('fc-list',[':lang=zh','family'],{encoding:'utf8',timeout:3000});
  const found=new Set();
  for(const line of stdout.split('\n'))for(const part of line.split(',')){const name=part.trim();if(name)found.add(name);}
  const preferred=['Noto Sans CJK SC','Source Han Sans SC','WenQuanYi Micro Hei','Noto Serif CJK SC','Droid Sans Fallback'];
  const ordered=preferred.filter(name=>found.has(name));
  for(const name of found)if(!ordered.includes(name)&&ordered.length<8)ordered.push(name);
  return ordered;
 }catch{return [];}
}
function buildFontsConf(families){
 const escapeXml=value=>value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
 const alias=generic=>`  <alias>\n    <family>${generic}</family>\n    <prefer>\n${families.map(family=>`      <family>${escapeXml(family)}</family>`).join('\n')}\n    </prefer>\n  </alias>`;
 return `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">\n<fontconfig>\n  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>\n${alias('sans-serif')}\n${alias('serif')}\n${alias('monospace')}\n</fontconfig>\n`;
}
const browser=await findChromium();
const systemChrome=await findSystemChrome();
if(browser)console.log(`Chromium: ${browser}`);
else if(systemChrome)console.log(`Chromium: ${systemChrome}`);
else{
 console.log('Chromium: not found. Install Playwright\'s headless shell for this runtime, for example');
 console.log(`  node ${path.join(runtime,'node_modules/playwright/cli.js')} install chromium-headless-shell`);
 console.log('or set PASEO_SERVER_BROWSER_EXECUTABLE to an existing Chromium or Chrome.');
 process.exitCode=1;
}
if(systemChrome)console.log(`System Chrome: ${systemChrome} (default --headless=new engine in Runtime settings)`);
const fontsConfPath=path.join(runtime,'fonts.conf');
if(await exists(fontsConfPath)){
 console.log(`Fonts config: ${fontsConfPath} (existing)`);
}else{
 const cjkFonts=detectCjkFonts();
 if(!process.argv.includes('--check')&&cjkFonts.length){
  await writeFile(fontsConfPath,buildFontsConf(cjkFonts),{mode:0o600});
  console.log(`Fonts config: generated ${fontsConfPath} (CJK: ${cjkFonts.slice(0,3).join(', ')})`);
 }else if(cjkFonts.length){
  console.log(`Fonts config: not generated yet (detected CJK fonts: ${cjkFonts.slice(0,3).join(', ')})`);
 }
}
console.log(`Optional: ${path.join(runtime,'lib')} is added to LD_LIBRARY_PATH and ${fontsConfPath} is used as FONTCONFIG_FILE when present.`);
console.log('Use the plugin\'s page diagnostics to confirm that Chromium starts and renders fonts on this host.');
