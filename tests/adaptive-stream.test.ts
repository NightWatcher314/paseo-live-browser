import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { FrameOutbox } from '../server/frame-outbox';
import { jpegSize } from '../server/frame';
import { frameStreamSubscription, type FrameStreamEvent } from '../shared/screencast';
import { TestBrowserManager } from './manual-action';

test('a blocked sender keeps only the newest picture and drops stale work on detach', async () => {
  const sent:number[] = [];
  let release!:()=>void;
  const stalled = new Promise<void>(resolve=>{release=resolve;});
  let available = true;
  const outbox = new FrameOutbox(()=>30,()=>available);
  outbox.offer(async()=>{sent.push(1);await stalled;});
  for(let i=2;i<=100;i++)outbox.offer(async()=>{sent.push(i);});
  assert.deepEqual(sent,[1]);
  release();
  await wait(80);
  assert.deepEqual(sent,[1,100]);
  available = false;
  outbox.offer(async()=>{sent.push(101);});
  outbox.clear();
  available = true;
  outbox.wake();
  await wait(55);
  assert.deepEqual(sent,[1,100]);
});

type Picture = NonNullable<FrameStreamEvent['frame']>;
function imageWidth(frame:Picture) {
  const bytes=Buffer.from(frame.dataUrl.split(',')[1],'base64');
  if(bytes.toString('ascii',0,4)!=='RIFF')return jpegSize(bytes)?.width;
  const type=bytes.toString('ascii',12,16);
  if(type==='VP8 ')return bytes.readUInt16LE(26)&0x3fff;
  if(type==='VP8L')return (bytes.readUInt16LE(21)&0x3fff)+1;
  if(type==='VP8X')return bytes.readUIntLE(24,3)+1;
  throw Error('Unrecognized WebP frame');
}
async function until(condition:()=>boolean,message:string){
  const deadline=Date.now()+8500;
  while(!condition()){
    assert(Date.now()<deadline,message);
    await wait(40);
  }
}

test('real CDP: independent adaptive viewers, CSS alignment, one crisp still, subscription cleanup', {timeout:35000}, async t=>{
  const dataRoot=await mkdtemp(path.join(tmpdir(),'live-adaptive-'));
  const manager=new TestBrowserManager({dataRoot,homeUrl:''});
  const site=createServer((_req,res)=>{
    res.writeHead(200,{'content-type':'text/html'});
    res.end(`<!doctype html><style>body{margin:0}button{width:320px;height:130px}</style>
      <button onclick="clearInterval(timer);document.title='stopped';this.textContent='read me'">stop</button>
      <script>let n=0;const timer=setInterval(()=>document.querySelector('button').textContent=String(++n),45)</script>`);
  });
  const slow=new AbortController(),fast=new AbortController();
  t.after(async()=>{
    slow.abort();fast.abort();
    await manager.close();site.closeAllConnections();site.close();
    await rm(dataRoot,{recursive:true,force:true,maxRetries:5});
  });
  await new Promise<void>(resolve=>site.listen(0,'127.0.0.1',resolve));
  const addr=site.address();
  assert(addr&&typeof addr!=='string');
  const workspaceId='adaptive';
  await manager.start(workspaceId);
  const initial=await manager.action(workspaceId,{kind:'navigate',url:'http://127.0.0.1:'+addr.port});
  const receipt=(viewerId:string,frame:Picture,decodeMs:number)=>({
    workspaceId,viewerId,streamId:frame.stream!.id,seq:frame.stream!.seq,decodeMs,heldMs:0,
  });
  const watch=(viewerId:string,controller:AbortController,ms:number)=>{
    const frames:Picture[]=[];
    manager.streamFrames(workspaceId,{quality:'auto',viewerId},async event=>{
      const frame=frameStreamSubscription.event.parse(event).frame;
      if(!frame?.stream)return;
      frames.push(frame);
      setTimeout(()=>manager.frameFeedback(receipt(viewerId,frame,ms)),ms).unref();
    },controller.signal);
    return frames;
  };
  const a=watch('slow',slow,140), b=watch('fast',fast,3);
  await until(()=>a.some(frame=>frame.stream!.scale<1)&&b.length>=4,'expected a smaller encoded motion frame');
  const reduced=a.find(frame=>frame.stream!.scale<1)!;
  assert.equal(reduced.width,initial.width);
  assert.equal(reduced.height,initial.height);
  assert(imageWidth(reduced)!<initial.width);
  assert.equal(imageWidth(b.at(-1)!),initial.width);
  assert(b.every(frame=>frame.stream!.fps>=24));
  assert.notEqual(a[0].stream!.id,b[0].stream!.id);
  assert(!manager.frameFeedback(receipt('fast',reduced,1)));
  assert(!manager.frameFeedback({...receipt('slow',reduced,1),workspaceId:'another'}));
  const clicked=await manager.action(workspaceId,{kind:'click',x:180,y:70},reduced);
  assert.equal(clicked.title,'stopped');
  await until(()=>!!a.at(-1)?.stream!.settled&&!!b.at(-1)?.stream!.settled,'expected a clear final frame');
  const final=a.at(-1)!;
  assert.equal(imageWidth(final),initial.width);
  assert.equal(final.stream!.quality,92);
  const count=a.length;
  await wait(650);
  assert.equal(a.length,count,'a static page should stop transmitting');
  t.diagnostic(JSON.stringify({css:initial.width,slow:imageWidth(reduced),fast:imageWidth(b.at(-1)!),still:imageWidth(final),motionFps:reduced.stream!.fps}));
  slow.abort();fast.abort();
  assert(!manager.frameFeedback(receipt('slow',final,2)));
  await wait(200);
  assert.equal(a.length,count);
});
