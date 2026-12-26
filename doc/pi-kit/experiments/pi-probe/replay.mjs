// Test-only source injection for Flue's pinned observer. Never an application import.
import {createAgentConversationObservation} from '../flue/packages/sdk/src/public/observe.ts';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {PiAgentRunner} from './runner.cjs';
import {ThreadReplayAgent} from './agent.cjs';
import {of,toArray,lastValueFrom} from 'rxjs';

const rec=JSON.parse(readFileSync('admission.json'));
const {sessionId:conversationId,submissionId,messageId}=rec;
const msg={conversationId,messageId};
const pos=index=>({batch:1,index});
async function observe(drop){
 let streams=0, histories=0, sent=[],partial;
 // Flue re-reads materialized history after a drop. Subsequent chunks must be strictly newer.
 const observer=createAgentConversationObservation({
   async history(){
     histories++;
     return {v:1,conversationId,messages:partial??[],settlements:[],offset:partial?'after-one':'initial'};
   },
   updates({offset}){
    const seq=++streams;assert.equal(offset,seq===1?'initial':'after-one');
    return {offset,cancel(){},async *[Symbol.asyncIterator](){
      if(seq===1)yield {...msg,type:'message-started',position:pos(0),submissionId};
      for(const index of drop?(seq===1?[1]:[2,2]):[1,1,2]){
        sent.push(index);
        yield {...msg,type:'message-delta',position:pos(index),kind:'text',delta:'ha'};
      }
      if(drop&&seq===1){
        partial=structuredClone(observer.getSnapshot().conversation.messages);
        assert.equal(partial[0].parts[0].text,'ha');
        return;
      }
      yield {...msg,type:'message-completed',position:pos(3)};
      yield {conversationId,type:'submission-settled',position:pos(4),submissionId,outcome:'completed'};
    }};
   }
 });
 let stop,timer;
 try{
  const state=await new Promise((resolve,reject)=>{
   timer=setTimeout(()=>reject(Error('No settlement')),6500);
   stop=observer.subscribe(()=>{
    const {conversation,phase,error}=observer.getSnapshot();
    if(phase==='error')reject(error);
    if(conversation?.settlements.length)resolve(conversation);
   });
  });
  assert.equal(state.messages.length,1);assert.equal(state.messages[0].id,messageId);
  assert.deepEqual(state.messages[0].parts,[{type:'text',text:rec.text,state:'done'}]);
  assert.deepEqual(state.settlements,[{submissionId,outcome:'completed'}]);
  assert.deepEqual(sent,drop?[1,2,2]:[1,1,2]);assert.equal(histories,streams);assert.equal(streams,drop?2:1);
  return {streams,histories,sent,text:state.messages[0].parts[0].text};
 } finally{stop?.();observer.close();clearTimeout(timer);assert.equal(observer.getSnapshot().phase,'closed')}
}
const clean=await observe(false),reconnect=await observe(true);
const effects={nativeSession:0,nativeEngine:0,nativeLog:0,nativeThread:0,run:0,stop:0};
function denied(key){
 return new Proxy({},{get:(_,prop)=>()=>{effects[key]++;throw Error(key+' attempted '+String(prop))}});
}
function host(){
 return new PiAgentRunner(denied('nativeLog'),denied('nativeThread'),denied('nativeSession'),denied('nativeEngine'));
}
const request={threadId:conversationId,agentId:'pi'};
const collect=stream=>lastValueFrom(stream.pipe(toArray()));
// Separate negative control shows that ordinary foreground replay would touch the native thread store.
await assert.rejects(collect(host().connect(request)),/nativeThread attempted get/);
assert.equal(effects.nativeThread,1);
effects.nativeThread=0;
const reset=value=>({type:'CUSTOM',name:'pi.replay',value:{reset:value}});
const snap=(text,cursor)=>({type:'MESSAGES_SNAPSHOT',messages:[
 {role:'user',id:submissionId,content:'A0 fixture'},{role:'assistant',id:messageId,content:text}
],metadata:{piKitReplayCursor:cursor}});
const full=record=>[reset(true),snap(record.text,'fixture:2')];
const runner=host();
let frames, routed=0;
runner.useBackground({
 async owns(id){return id===conversationId},
 connect({threadId}){assert.equal(threadId,conversationId);routed++;return of(...frames)},
 run(){effects.run++;throw Error('write forbidden')},
 stop(){effects.stop++;throw Error('stop forbidden')},
 isRunning(){return false}
});
const cache=new Map(),cursors=[];
let viaHost=true;
function reader(){
 const agent=new ThreadReplayAgent({agentId:'pi',runtimeUrl:'http://a0.invalid/api/copilotkit',runtimeMode:'sse',transport:'rest',
  fetch:async(url,init)=>{
   assert.ok(url.endsWith('/connect'));
   const input=JSON.parse(init.body);
   assert.deepEqual(input.messages,[]);assert.deepEqual(input.state,{});
   assert.equal(input.threadId,conversationId);
   cursors.push(new Headers(init.headers).get('x-pi-kit-replay-cursor'));
   const stream=viaHost?await collect(runner.connect(request)):frames;
   return new Response(stream.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}});
  }});
 agent.threadId=conversationId;
 agent.cache={get:id=>cache.get(id),record:(id,val)=>cache.set(id,structuredClone(val)),forget:id=>cache.delete(id)};
 return agent;
}
const read=async(agent,expected)=>{
 await agent.connectAgent();
 assert.equal(agent.messages.length,2);
 const [user,answer]=agent.messages;
 assert.equal(user.id,submissionId);assert.equal(answer.id,messageId);assert.equal(answer.content,expected);
 return answer.content;
};
const agent=reader();
frames=[reset(true),snap(clean.text.slice(0,2),'fixture:1')];
await read(agent,'ha');
agent.setMessages([]);
frames=[reset(false),{type:'TEXT_MESSAGE_CONTENT',messageId,delta:reconnect.text.slice(2),metadata:{piKitReplayCursor:'fixture:2'}}];
await read(agent,rec.text);
assert.equal(cache.get(conversationId).cursor,'fixture:2');
agent.setMessages([]);
frames=[reset(false)];
await read(agent,rec.text);
cache.clear();agent.setMessages([]);
writeFileSync('check','');
for(let i=0;i<100&&!existsSync('checked.json');i++)await wait(100);
const restored=JSON.parse(readFileSync('checked.json'));
assert.deepEqual(restored,rec);
frames=full(restored);
await read(reader(),rec.text);
const projected=await collect(runner.connect(request));
cache.clear();
viaHost=false;
await read(reader(),rec.text);
assert.deepEqual(cursors,[null,'fixture:1','fixture:2',null,null]);
assert.equal(routed,5);
assert.ok(Object.values(effects).every(x=>x===0));
writeFileSync('projection.json',JSON.stringify(projected));
writeFileSync('replay.json',JSON.stringify({clean,reconnect,nativeControl:'thread lookup intercepted',routed,cursors,effects,cacheRebuilt:true,directReader:true}));
