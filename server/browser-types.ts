/** Narrow runtime contract: Playwright's optional Electron types must not enter the plugin bundle. */
export interface BrowserFrame { url():string; isDetached?():boolean }
export interface BrowserRequest {
  isNavigationRequest():boolean;
  frame():BrowserFrame;
  failure():{errorText:string}|null;
}
export interface BrowserResponse { status():number; request():BrowserRequest; frame():BrowserFrame }
export interface BrowserDialog {type(): 'alert'|'confirm'|'prompt'|'beforeunload';message():string;defaultValue():string;accept(promptText?:string):Promise<void>;dismiss():Promise<void>}
export interface BrowserDownload {suggestedFilename():string;saveAs(filePath:string):Promise<void>;cancel?():Promise<void>;path?():Promise<string|null>}
export interface BrowserCDPSession { on?(event:string,listener:(value:any)=>void):unknown; send<T=any>(method:string,params?:Record<string,unknown>):Promise<T>; detach():Promise<void> }
export interface BrowserPage {
  frames(): Array<{ evaluate<R>(expression:string):Promise<R> }>;
  on(event:'close',listener:()=>void):unknown;
  on(event:'dialog',listener:(dialog:BrowserDialog)=>void):unknown;
  on(event:'dialogclosed',listener:(dialog:BrowserDialog)=>void):unknown;
  on(event:'download',listener:(download:BrowserDownload)=>void):unknown;
  on(event:'framenavigated',listener:(frame:BrowserFrame)=>void):unknown;
  on(event:'framedetached',listener:(frame:BrowserFrame)=>void):unknown;
  on(event:'response',listener:(response:BrowserResponse)=>void):unknown;
  on(event:'requestfailed',listener:(request:BrowserRequest)=>void):unknown;
  opener?():Promise<BrowserPage|null>;
  mainFrame():BrowserFrame;
  isClosed():boolean;
  title():Promise<string>;
  content():Promise<string>;
  url():string;
  viewportSize():{width:number;height:number}|null;
  setViewportSize(size:{width:number;height:number}):Promise<void>;
  setContent(html:string,options?:{waitUntil?:string}):Promise<void>;
  goto(url:string,options?:{waitUntil?:string;timeout?:number}):Promise<unknown>;
  goBack(options?:{waitUntil?:string}):Promise<unknown>;
  goForward(options?:{waitUntil?:string}):Promise<unknown>;
  reload(options?:{waitUntil?:string}):Promise<unknown>;
  evaluate<R=unknown>(expression:string|((arg:any)=>R),arg?:any):Promise<R>;
  screenshot(options:{type:'jpeg';quality:number;timeout:number}):Promise<Buffer>;
  bringToFront():Promise<void>;
  close():Promise<void>;
  mouse:{
    click(x:number,y:number):Promise<void>;
    move(x:number,y:number):Promise<void>;
    down(options?:{button?:'left'|'right'|'middle'}):Promise<void>;
    up(options?:{button?:'left'|'right'|'middle'}):Promise<void>;
    wheel(deltaX:number,deltaY:number):Promise<void>;
  };
  keyboard:{insertText(text:string):Promise<void>;press(key:string):Promise<void>};
}
export interface BrowserCookie {
  name:string;
  value:string;
  domain:string;
  path:string;
  expires?:number;
  httpOnly?:boolean;
  secure?:boolean;
  sameSite?:'Strict'|'Lax'|'None';
}
export interface BrowserStorageOrigin {
  origin:string;
  localStorage:Array<{name:string;value:string}>;
  indexedDB?:unknown[];
}
export interface BrowserStorageState {
  cookies:BrowserCookie[];
  origins?:BrowserStorageOrigin[];
}
export interface BrowserContext {
  pages():BrowserPage[];
  newPage():Promise<BrowserPage>;
  /** A frame works only when it runs in its own renderer process (site isolation); otherwise this throws. */
  newCDPSession(page:BrowserPage|BrowserFrame):Promise<BrowserCDPSession>;
  setDefaultTimeout(timeout:number):void;
  setDefaultNavigationTimeout(timeout:number):void;
  storageState?(options?:{indexedDB?:boolean}):Promise<BrowserStorageState>;
  cookies?(urls?:string|string[]):Promise<BrowserCookie[]>;
  addCookies?(cookies:BrowserCookie[]):Promise<void>;
  clearCookies?():Promise<void>;
  addInitScript?(script:string|((arg:any)=>unknown),arg?:any):Promise<void>;
  close?():Promise<void>;
  on(event:'page',listener:(page:BrowserPage)=>void):unknown;
  on(event:'dialog',listener:(dialog:BrowserDialog)=>void):unknown;
}
export interface BrowserConnection { contexts():BrowserContext[]; newContext?(options?:Record<string,unknown>):Promise<BrowserContext>; newBrowserCDPSession?():Promise<BrowserCDPSession>; close():Promise<void>; version?():string }
