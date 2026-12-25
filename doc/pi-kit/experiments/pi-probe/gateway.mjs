// Runs on SIM-ONE's Node 22, with a newly allocated home and runtime.
import assert from 'node:assert/strict';
import {networkInterfaces} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {startDeterministicChatProvider} from '../sim/scripts/deterministic-chat-provider.mjs';
const interfaces=Object.keys(networkInterfaces());
assert.deepEqual(interfaces,['lo']);
const dir = process.cwd(), root=dir+'/.gorombo', secret=randomUUID();
const identity={connector:'tui',actorId:'fixture-'+randomUUID(),conversationId:randomUUID(),threadId:'local-tui'};
const provider=await startDeterministicChatProvider({reply:()=>({role:'assistant',content:'haha'})});
const url=provider.baseUrl;
const opts=JSON.parse(readFileSync(root+'/gorombo.config.json'));
opts.models.primary='kimi-k2-6-runpod';
delete opts.models.backup;
for (const [key,file] of Object.entries({sessionDatabasePath:'sessions.sqlite',flueV2DatabasePath:'flue-v2.sqlite',flueDatabasePath:'flue.sqlite',vectorStorePath:'vector'})) opts.storage[key]=dir+'/'+file;
writeFileSync(root+'/gorombo.config.json', JSON.stringify(opts));
const server=createServer().listen(0,'127.0.0.1');
await once(server,'listening');
const {port}=server.address();server.close(); await once(server,'close');
const base='http://127.0.0.1:'+port;
mkdirSync(root+'/project');
const child=spawn(process.execPath,[root+'/sim-one-alpha/server.mjs'],{cwd:root,env:{
  HOME:dir,PATH:process.env.PATH,PORT:String(port),HOST:'127.0.0.1',GOROMBO_RUNTIME_ROOT:root,
  GOROMBO_WORKSPACE_ROOT:root+'/project',GOROMBO_TEST_MODE:'1',API_SECRET:secret,
  RUNPOD_API_KEY:'offline-test',RUNPOD_CHAT_BASE_URL:url,
  CODEX_BRAIN_LOCAL_API_URL:url,
  CODEX_BRAIN_LOCAL_API_KEY:'offline-test',TELEGRAM_BOT_TOKEN:'fixture',TELEGRAM_WEBHOOK_SECRET_TOKEN:'fixture'
},stdio:['ignore','inherit','inherit']});
const counts={};
async function request(name,path,expected,data,auth=true){
  const res=await fetch(base+path,{method:data?'POST':'GET',headers:{'x-forwarded-for':'10.0.0.1',
   'content-type':'application/json',...(auth?{'x-api-secret':secret}:{})},body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(45000)});
  counts[name]=res.status;
  const body=await res.text().then(s=>{try{return JSON.parse(s)}catch{return s}});
  assert.equal(res.status,expected,name+' '+JSON.stringify(body).slice(0,300));
  return body;
}
try {
 for(let i=0;i<120;i++){
   if(child.exitCode!==null)throw Error('gateway exited');
   try{if((await request('health','/health',200)).ok)break;}catch(e){if(i===119)throw e;}
   await wait(250);
 }
 assert.equal(counts.health,200);
 const route='/api/chat/events';
 await request('denied',route,401,{...identity,text:'do not dispatch'},false);
 assert.equal(provider.requestCount(),0);
 const send=await request('submit',route,200,{...identity,text:'A0 fixture'});
 assert.equal(send.result.text,'haha');assert.ok(send.submissionId && send.session.id);
 const path='/api/chat/sessions/'+encodeURIComponent(send.session.id)+'/transcript?';
 const read=async()=>{
   const body=await request('transcript',path+new URLSearchParams(identity),200);
   assert.equal(body.session.id,send.session.id);
   assert.equal(body.exchanges.length,1);
   const row=body.exchanges[0];
   assert.equal(row.submissionId,send.submissionId);
   assert.equal(row.status,'completed');
   assert.equal(row.assistant.text,send.result.text);
   return {sessionId:body.session.id,submissionId:row.submissionId,messageId:row.assistant.id,text:row.assistant.text};
 };
 const record=await read();
 function countsInStore(){
   const sessions=new DatabaseSync(dir+'/sessions.sqlite',{readOnly:true}),flue=new DatabaseSync(dir+'/flue-v2.sqlite',{readOnly:true});
   try{
     const events=sessions.prepare('SELECT session_id,delivery_submission_id FROM normalized_message_events').all();
     const rows=flue.prepare('SELECT submission_id,status,attempt_count,abort_requested_at,settled_at FROM flue_agent_submissions').all();
     assert.equal(events.length,1);assert.equal(rows.length,1);
     assert.equal(events[0].session_id,record.sessionId);assert.equal(events[0].delivery_submission_id,record.submissionId);
     assert.equal(rows[0].submission_id,record.submissionId);assert.ok(rows[0].settled_at);
     assert.equal(rows[0].abort_requested_at,null);
     assert.equal(rows[0].attempt_count,1);
     return {events:events.length,submissions:rows.length,attempts:rows[0].attempt_count,status:rows[0].status};
   }finally{sessions.close();flue.close()}
 }
 const before=countsInStore();
 assert.equal(provider.requestCount(),1);
 writeFileSync(dir+'/admission.json',JSON.stringify(record));
 for(let i=0;i<900;i++){
  if(existsSync(dir+'/check')){assert.deepEqual(await read(),record);writeFileSync(dir+'/checked.json',JSON.stringify(record));break;}
  await wait(100);
 }
 for(let i=0;i<900;i++){
  if(existsSync(dir+'/done'))break;
  await wait(100);
 }
 assert.deepEqual(await read(),record);
 assert.equal(provider.requestCount(),1);
 assert.ok(existsSync(dir+'/done')&&existsSync(dir+'/checked.json'));
 const after=countsInStore();assert.deepEqual(after,before);
 writeFileSync(dir+'/http.json',JSON.stringify({interfaces,port,status:counts,...record,fixtureCalls:provider.requestCount(),before,after,finalRows:1}));
} finally {
 child.kill('SIGTERM');
 if(child.exitCode===null)await Promise.race([once(child,'exit'),wait(2000).then(()=>child.kill('SIGKILL'))]);
 await provider.close();
}
