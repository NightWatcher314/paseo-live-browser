import { t } from '../shared/text';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { BrowserPage } from './browser-types';
import { BUDGETS, withTimeout } from './budgets';
import { withoutCredentials } from './navigation';
import { defaultRuntimeRoot } from './runtime';
import type { BrowserReading, BrowserReadInput } from '../shared/browser';

type ReadingInput = Omit<BrowserReadInput, 'workspaceId'>;
type Capture = { title:string; url:string; html:string; visible:string; sourceTruncated:boolean };
type Article = { title:string; content:string };
// Parsing a large page as an article takes hundreds of milliseconds of CPU. A worker keeps frames and other workspaces moving.
const ARTICLE_WORKER=`const {parentPort,workerData}=require('node:worker_threads');
const load=require('node:module').createRequire(workerData.packageJson);
const {JSDOM}=load('jsdom'),{Readability}=load('@mozilla/readability'),Turndown=load('turndown');
parentPort.on('message',({id,html,url})=>{
 let result=null;
 try{
  const dom=new JSDOM(html,{url});
  try{
   const article=new Readability(dom.window.document,{charThreshold:100,maxElemsToParse:25000}).parse();
   if(article?.content&&(article.textContent?.trim().length??0)>=80)result={title:article.title?.trim()??'',content:new Turndown({headingStyle:'atx',codeBlockStyle:'fenced'}).turndown(article.content).trim()};
  }finally{dom.window.close();}
 }catch{}
 parentPort.postMessage({id,result});
});`;
type ArticleReader = { worker:Worker; pending:Map<number,(article:Article|null)=>void>; next:number };
const readers=new Map<string,ArticleReader>();
function articleReader(root:string):ArticleReader {
  let reader=readers.get(root);
  if(reader)return reader;
  const worker=new Worker(ARTICLE_WORKER,{eval:true,workerData:{packageJson:path.join(root,'package.json')}});
  const created:ArticleReader={worker,pending:new Map(),next:1};
  worker.on('message',({id,result}:{id:number;result:Article|null})=>{const done=created.pending.get(id);created.pending.delete(id);done?.(result);});
  // Missing reader dependencies, a crash or a terminated slow parse: every waiting read keeps its visible text.
  const end=()=>{if(readers.get(root)===created)readers.delete(root);for(const done of created.pending.values())done(null);created.pending.clear();};
  worker.on('error',end);worker.on('exit',end);
  worker.unref();readers.set(root,created);
  return created;
}
/** Readability's article as Markdown, or null for a page that is not an article. A parse longer than timeoutMs is abandoned. */
export function parseArticle(html:string,url:string,runtimeRoot:string,timeoutMs:number):Promise<Article|null> {
  const reader=articleReader(runtimeRoot),id=reader.next++;
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{reader.pending.delete(id);resolve(null);void reader.worker.terminate();},timeoutMs);
    reader.pending.set(id,article=>{clearTimeout(timer);resolve(article);});
    reader.worker.postMessage({id,html,url});
  });
}

/** Read only the selected live page. No navigation, script execution from HTML, or credential access. A page that does not answer within timeoutMs fails the read. */
export async function readPageContent(page:BrowserPage,tabId:string,input:ReadingInput,runtimeRoot?:string,timeoutMs=BUDGETS.pageReadMs):Promise<BrowserReading> {
  const selector=input.selector?.trim()??'';
  if(selector.length>500)throw new Error(t('reading.selectorTooLong'));
  const captured=await withTimeout(page.evaluate(`(() => {
    const selector=${JSON.stringify(selector)};
    let element;
    try { element=selector?document.querySelector(selector):document.body; }
    catch { throw new Error(${JSON.stringify(t('reading.invalidSelector'))}); }
    if(!element)throw new Error(${JSON.stringify(t('reading.regionMissing'))});
    const clone=element.cloneNode(true);
    for(const node of clone.querySelectorAll('script,style,noscript,template,iframe,input,textarea,select,[hidden],[aria-hidden="true"]'))node.remove();
    // Resolve relative links before passing the inert document to the article reader.
    for(const node of clone.querySelectorAll('a[href]')){
      try{const u=new URL(node.getAttribute('href'),document.baseURI);if(!['http:','https:','mailto:'].includes(u.protocol)){node.removeAttribute('href');continue;}node.setAttribute('href',u.href);}catch{node.removeAttribute('href');}
    }
    const html=clone.outerHTML??'';
    const visible=element.innerText??element.textContent??'';
    return {title:document.title,url:location.href,html:html.slice(0,2000000),visible:visible.slice(0,400000),sourceTruncated:html.length>2000000||visible.length>400000};
  })()`) as Promise<Capture>,timeoutMs,()=>{throw new Error(t('reading.timeout'));});
  let content=captured.visible.trim();
  let title=captured.title;
  let method:BrowserReading['method']='dom';
  let format:BrowserReading['format']='text';
  if(input.mode==='article'&&!selector){
    const article=await parseArticle(captured.html,/^https?:/.test(captured.url)?captured.url:'https://local.invalid/',runtimeRoot??defaultRuntimeRoot(),timeoutMs);
    if(article){content=article.content;title=article.title||title;method='readability';format='markdown';}
  }
  const query=input.query?.trim();
  if(query){
    const lines=content.split('\n'),matched=new Set<number>();
    lines.forEach((line,index)=>{if(line.toLocaleLowerCase().includes(query.toLocaleLowerCase()))for(let i=Math.max(0,index-1);i<=Math.min(lines.length-1,index+1);i++)matched.add(i);});
    content=matched.size?[...matched].sort((a,b)=>a-b).map(index=>lines[index]).join('\n'):t('reading.noMatches');
  }
  const maxChars=Math.max(500,Math.min(60000,input.maxChars??16000));
  const characters=content.length;
  return {tabId,title,url:withoutCredentials(captured.url),content:content.slice(0,maxChars),format,method,truncated:captured.sourceTruncated||characters>maxChars,characters};
}
