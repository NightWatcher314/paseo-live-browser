import { t } from '../shared/text';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserContext, BrowserCookie, BrowserStorageState } from './browser-types';
import { ensurePrivateDirectory, readPrivateJson } from './private-files';
import { DEFAULT_PROFILE_NAME, normalizeProfileName } from './live-session';

const MAX_PROFILE_STATE_BYTES=64*1024*1024;
/**
 * Where Profiles keep their data: each one's Chromium user data directory, and the cookie and storage files older versions
 * saved per Profile (encrypted unless PASEO_LIVE_BROWSER_PROFILE_ENCRYPT turns it off) that are still read and imported.
 */
export class ProfileStorage{
 constructor(readonly profilesDir:string,readonly sharedStatePath:string,private readonly atomicPrivate:(file:string,content:string)=>Promise<void>){}
 profileDataDir(name:string):string{
  return path.join(this.profilesDir,normalizeProfileName(name),'chromium');
 }
 sanitizeCookies(raw:unknown):BrowserCookie[]{
  if(!Array.isArray(raw))return [];
  const cookies:BrowserCookie[]=[];
  for(const item of raw){
   if(!item||typeof item!=='object')continue;
   const c=item as Record<string,unknown>;
   if(typeof c.name!=='string'||typeof c.value!=='string'||typeof c.domain!=='string'||typeof c.path!=='string')continue;
   const cookie:BrowserCookie={name:c.name,value:c.value,domain:c.domain,path:c.path};
   if(typeof c.expires==='number'&&Number.isFinite(c.expires))cookie.expires=c.expires;
   if(typeof c.httpOnly==='boolean')cookie.httpOnly=c.httpOnly;
   if(typeof c.secure==='boolean')cookie.secure=c.secure;
   if(c.sameSite==='Strict'||c.sameSite==='Lax'||c.sameSite==='None')cookie.sameSite=c.sameSite;
   cookies.push(cookie);
  }
  return cookies;
 }
 async readStorageStateFile(file:string):Promise<BrowserStorageState>{
  const raw=await readPrivateJson(file,MAX_PROFILE_STATE_BYTES) as Record<string,unknown>;
  const data=await this.decodeStoragePayload(raw);
  const cookies=this.sanitizeCookies(data.cookies);
  const origins=Array.isArray(data.origins)?data.origins.filter(item=>item&&typeof item==='object'&&typeof item.origin==='string'&&Array.isArray(item.localStorage)):[];
  return {cookies,origins};
 }
 profileEncryptionDisabled():boolean{
  const flag=process.env.PASEO_LIVE_BROWSER_PROFILE_ENCRYPT?.trim().toLowerCase();
  return flag==='0'||flag==='false'||flag==='off';
 }
 private async profileEncryptionKey():Promise<Buffer|null>{
  if(this.profileEncryptionDisabled())return null;
  const envKey=process.env.PASEO_LIVE_BROWSER_PROFILE_KEY?.trim();
  if(envKey)return createHash('sha256').update(envKey,'utf8').digest();
  await ensurePrivateDirectory(this.profilesDir,t('runtime.profileDirectory'));
  const keyFile=path.join(this.profilesDir,'.key');
  try{
   const existing=(await readFile(keyFile,'utf8')).trim();
   if(/^[0-9a-f]{64}$/i.test(existing))return Buffer.from(existing,'hex');
  }catch{}
  const fresh=randomBytes(32);
  await this.atomicPrivate(keyFile,fresh.toString('hex')+'\n');
  return fresh;
 }
 private async encodeStoragePayload(state:BrowserStorageState):Promise<string>{
  const plain=JSON.stringify({cookies:this.sanitizeCookies(state.cookies),origins:Array.isArray(state.origins)?state.origins:[]});
  const key=await this.profileEncryptionKey();
  if(!key)return plain+'\n';
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  const encrypted=Buffer.concat([cipher.update(plain,'utf8'),cipher.final()]);
  const tag=cipher.getAuthTag();
  return JSON.stringify({encrypted:true,v:1,alg:'aes-256-gcm',iv:iv.toString('base64'),tag:tag.toString('base64'),data:encrypted.toString('base64')})+'\n';
 }
 private async decodeStoragePayload(raw:Record<string,unknown>):Promise<Partial<BrowserStorageState>>{
  if(raw.encrypted===true&&raw.alg==='aes-256-gcm'&&typeof raw.iv==='string'&&typeof raw.tag==='string'&&typeof raw.data==='string'){
   const key=await this.profileEncryptionKey();
   if(!key)throw new Error('Profile file is encrypted but encryption key is unavailable.');
   const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(raw.iv,'base64'));
   decipher.setAuthTag(Buffer.from(raw.tag,'base64'));
   const plain=Buffer.concat([decipher.update(Buffer.from(raw.data,'base64')),decipher.final()]).toString('utf8');
   return JSON.parse(plain) as Partial<BrowserStorageState>;
  }
  return raw as Partial<BrowserStorageState>;
 }
 async captureStorageState(context:BrowserContext):Promise<BrowserStorageState>{
  if(typeof context.storageState!=='function')return {cookies:[],origins:[]};
  try{
   const state=await context.storageState({indexedDB:true});
   return {cookies:this.sanitizeCookies(state.cookies),origins:Array.isArray(state.origins)?state.origins:[]};
  }catch{
   const state=await context.storageState();
   return {cookies:this.sanitizeCookies(state.cookies),origins:Array.isArray(state.origins)?state.origins:[]};
  }
 }
 profileStatePath(name:string):string{
  return path.join(this.profilesDir,`${normalizeProfileName(name)}.json`);
 }
 async readProfileState(name:string):Promise<BrowserStorageState|null>{
  const file=this.profileStatePath(name);
  if(await access(file).then(()=>true,()=>false))return this.readStorageStateFile(file);
  if(name===DEFAULT_PROFILE_NAME&&await access(this.sharedStatePath).then(()=>true,()=>false)){
   return this.readStorageStateFile(this.sharedStatePath);
  }
  return null;
 }
 async writeProfileState(name:string,state:BrowserStorageState):Promise<string>{
  const safe=normalizeProfileName(name);
  await ensurePrivateDirectory(this.profilesDir,t('runtime.profileDirectory'));
  const file=this.profileStatePath(safe);
  const serialized=await this.encodeStoragePayload(state);
  await this.atomicPrivate(file,serialized);
  return file;
 }
}
