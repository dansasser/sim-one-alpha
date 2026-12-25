import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
const dir=process.cwd(), pi=process.env.PI_ROOT;
const require=createRequire(pi+'/package.json'),{chromium}=require('playwright');
const browser=await chromium.launch({args:['--disable-gpu','--disable-software-rasterizer','--disable-features=VizDisplayCompositor']});
const record=JSON.parse(readFileSync('admission.json'));
const id=record.sessionId,now=Date.now(),cwd='/project';
const thread={id,cwd,title:'A0 session',preview:'A0 fixture',origin:'app',historyOnly:true,archived:false,pinned:false,messageCount:2,
 running:false,waiting:false,lastRun:null,parentThreadId:null,forkCount:0,createdAt:now,updatedAt:now,lastOpenedAt:now,sessionPath:null,
 state:{activity:'idle',context:null,question:null,lastRun:null,unread:false,unseen:false,cli:false,summary:null,suggestions:[],outcome:null,draft:null}};
const token=randomUUID(),instanceId=randomUUID();
const root=pi+'/dist/apps/renderer/browser';
const events=JSON.parse(readFileSync('projection.json'));
const results=[];
const component=readFileSync(new URL('./markdown.js',import.meta.url),'utf8');
async function capture(page,name){
 const cdp=await page.context().newCDPSession(page);
 const {data}=await cdp.send('Page.captureScreenshot',{fromSurface:false,format:'png'});
 await cdp.detach();
 const png=Buffer.from(data,'base64');
 assert.equal(png.readUInt32BE(16),page.viewportSize().width);
 assert.equal(png.readUInt32BE(20),page.viewportSize().height);
 writeFileSync(name+'.png',png);
}
async function render(w,h){
 const requests=[],errors=[],connects=[],writes=[];
 const ctx=await browser.newContext({viewport:{width:w,height:h},serviceWorkers:'block'});
 const page=await ctx.newPage();
 await page.addInitScript(()=>{
  window.a0Storage={idbWrites:0,answerWrites:0};
  for(const [proto,key] of [[Storage.prototype,'setItem'],[IDBObjectStore.prototype,'put'],[IDBObjectStore.prototype,'add']]){
    const old=proto[key];
    proto[key]=function(...args){
      if(key!=='setItem')window.a0Storage.idbWrites++;
      if(JSON.stringify(args).includes('haha'))window.a0Storage.answerWrites++;
      return old.apply(this,args);
    }
  }
 });
 page.on('pageerror',x=>errors.push(x.message.slice(0,150)));
 page.on('console',x=>{if(x.type()==='error' && !x.text().includes('Failed to load resource'))errors.push(x.text().slice(0,135))});
 await ctx.route('**/*',async route=>{
  const r=route.request(),url=new URL(r.url()),p=url.pathname;
  if(url.origin!=='http://127.0.0.1:4300')return route.abort();
  if(!p.startsWith('/api/')){
    const file=resolve(root,'.'+(p==='/'?'/index.html':p));
    if(!file.startsWith(root+'/')|| !existsSync(file)) return route.fulfill({status:404});
    return route.fulfill({path:file});
  }
  requests.push(r.method()+' '+p);
  const json=body=>route.fulfill({json:body});
  if(p==='/api/dev/token') return json({token});
  if(p==='/api/instance')return json({instanceId});
  if(p==='/api/health')return json({ok:true});
  if(p==='/api/threads')return json([thread]);
  if(p==='/api/threads/'+id)return json(thread);
  if(p==='/api/workspaces')return json([{id:'ws',cwd,path:cwd,name:'A0',order:0,createdAt:now}]);
  if(p.endsWith('/info'))return json({agents:{pi:{name:'pi',description:'A0'}}});
  if(p.endsWith('/connect'))connects.push(r.postDataJSON());
  else if(!['GET','HEAD'].includes(r.method()))writes.push([r.method(),p,(r.postData()??'').includes('haha')]);
  if(p.endsWith('/connect'))return route.fulfill({contentType:'text/event-stream',body:events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')});
  if(p.endsWith('/events'))return route.fulfill({status:204});
  return route.fulfill({status:404,json:{message:'Unavailable in A0'}});
 });
 await page.goto('http://127.0.0.1:4300/');
 await page.waitForFunction(()=>!!window.ng?.getComponent(document.querySelector('pk-root'))?.shell,null,{timeout:8000});
 await page.evaluate(id=>window.ng.getComponent(document.querySelector('pk-root')).shell.openThread(id),id);
 const answer=page.getByText(record.text,{exact:true});
 await answer.first().waitFor({state:'visible',timeout:7000});
 await page.waitForTimeout(700);
 assert.equal(await answer.count(),1);
 const box=await answer.boundingBox();
 assert.ok(box&&box.width>0&&box.height>0&&box.x>=0&&box.x+box.width<=w+1&&box.y>=0&&box.y+box.height<=h);
 const state=await page.evaluate(()=>({storage:window.a0Storage,thread:window.ng.getComponent(document.querySelector('pk-root')).threads.selectedId(),body:document.body.innerText}));
 assert.equal(state.thread,id);
 assert.equal(state.storage.answerWrites,0);
 assert.ok(connects.length>0);
 for(const request of connects){
  assert.equal(request.threadId,id);
  assert.deepEqual(request.messages,[]);
 }
 assert.deepEqual(writes.filter(([method,path,answer])=>answer||method!=='PUT'||path!=='/api/settings/thread'),[]);
 assert.deepEqual(errors,[]);
 await capture(page,'shell-'+w);
 await ctx.close();
 const light=await browser.newContext({viewport:{width:w,height:h}});
 const small=await light.newPage();
 const external=[];
 await light.route('**/*',r=>{external.push(r.request().url());return r.abort()});
 await small.setContent('<main></main>');
 await small.addScriptTag({content:component});
 await small.evaluate(value=>{window.projectAnswer(value);window.projectAnswer(value)},events.at(-1).messages.at(-1).content);
 assert.equal(await small.getByText(record.text,{exact:true}).count(),1);
 assert.equal(await small.locator('main').innerText(),record.text);
 assert.ok(await small.locator('main p').isVisible());
 assert.deepEqual(external,[]);
 await capture(small,'component-'+w);
 await light.close();
 results.push({w,h,box,fullVisible:1,componentVisible:1,connects:connects.length,storage:state.storage,
   attemptedWrites:writes,uniqueApiRoutes:new Set(requests).size,modelControl:state.body.includes('No model'),connecting:state.body.includes('Connecting'),pageErrors:errors.length});
}
try{
 await render(1440,900);await render(390,844);
 writeFileSync('display.json',JSON.stringify({browser:browser.version(),results}));
}finally{await browser.close()}
