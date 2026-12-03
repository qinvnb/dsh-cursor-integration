import test from 'node:test';
import assert from 'node:assert/strict';
import {retryBootstrapRequest,describeCatalogFailure} from '../../src/network.js';
import {ProviderError} from '../../src/provider.js';
import {catalogMetadata,defineAdapter} from '../../src/adapter.js';
import {LlmError} from '@deepseek-ai/dsh-llm';
import {CursorTransport} from '../../src/transport.js';

test('parallel selector metadata and background reads share one catalog request per credential',async()=>{
 let calls=0,release;
 const gate=new Promise(resolve=>{release=resolve;});
 const transport=new CursorTransport({loadSDK:async()=>({Cursor:{models:{list:async()=>{calls++;await gate;return [{id:'live'}];}}}})});
 const controller=new AbortController();
 const cancelled=assert.rejects(transport.catalog('account-a',controller.signal),{code:'ABORTED'});
 const pending=Array.from({length:49},()=>transport.catalog('account-a'));
 const other=transport.catalog('account-b');
 controller.abort();await cancelled;
 release();const [models]=await Promise.all(pending);await other;
 assert.equal(calls,2);
 models[0].id='mutated';assert.equal((await transport.catalog('account-a'))[0].id,'live');
 await transport.close();
});

test('a rejected shared directory request is removed so later reads can recover',async()=>{
 let calls=0;
 const transport=new CursorTransport({loadSDK:async()=>({Cursor:{models:{list:async()=>{
   if(++calls===1)throw Object.assign(new Error('private'),{code:'resource_exhausted'});
   return [{id:'live'}];
 }}}})});
 const replies=await Promise.allSettled([transport.catalog('key'),transport.catalog('key')]);
 assert.ok(replies.every(row=>row.status==='rejected'&&row.reason.code==='CURSOR_RATE_LIMITED'));
 assert.equal(calls,1);assert.equal((await transport.catalog('key'))[0].id,'live');assert.equal(calls,2);
 await transport.close();
});

test('shared catalog deadline allows recovery and late results cannot replace the fresh cache',async()=>{
 let calls=0,release;
 const delayed=new Promise(resolve=>{release=resolve;});
 const transport=new CursorTransport({catalogTimeoutMs:20,loadSDK:async()=>({Cursor:{models:{list:async()=>
   ++calls===1?delayed:[{id:'fresh'}],
 }}})});
 try {
   await assert.rejects(transport.catalog('key'),{code:'TIMEOUT'});
   assert.deepEqual(await transport.catalog('key'),[{id:'fresh'}]);
   release([{id:'expired'}]);
   await new Promise(resolve=>setImmediate(resolve));
   assert.deepEqual(await transport.catalog('key'),[{id:'fresh'}]);
   assert.equal(calls,2);
 } finally {await transport.close();}
});

test('expired catalogs survive transient failures but never survive rejected credentials',async()=>{
 let time=0,code;
 const transport=new CursorTransport({catalogTTL:2,now:()=>time,loadSDK:async()=>({Cursor:{models:{list:async()=>{
   if(code)throw Object.assign(new Error(),{code});
   return [{id:'cached'}];
 }}}})});
 try {
   await transport.catalog('key');time=3;code='unavailable';
   assert.deepEqual(await transport.catalog('key'),[{id:'cached'}]);
   await assert.rejects(transport.catalog('key',undefined,{refresh:true}),{code:'CURSOR_SERVICE_FAILED'});
   code='unauthenticated';
   await assert.rejects(transport.catalog('key'),{code:'CURSOR_AUTH_FAILED'});
   code='unavailable';
   await assert.rejects(transport.catalog('key'),{code:'CURSOR_SERVICE_FAILED'});
 } finally {await transport.close();}
});

test('selector and requests use the same inherited context and discover reasoning before thinking',async()=>{
 const parameter=(id,...values)=>({id,values:values.map(value=>({value}))});
 const model={id:'chat',displayName:'Chat',parameters:[parameter('thinking','false','true'),
   parameter('context','300k','1m'),parameter('reasoning_effort','low','high')]};
 const sent=[];
 const Adapter=defineAdapter({LlmAdapter:class{},profile:()=>({models:[{id:'chat',name:'Custom'}],contextWindow:300000}),
   credential:async()=>'test',transport:{catalog:async()=>[model],async *stream(request){sent.push(request.model);yield {type:'text',text:'ok'};}}});
 const adapter=new Adapter();
 const details=await adapter.resolveModel('cursor',model.id);
 assert.equal(details.context.contextWindow,300000);
 assert.deepEqual(details.reasoning.efforts.map(effort=>effort.id),['low','high']);
 assert.equal(catalogMetadata(model).maxContext,1000000);
 assert.deepEqual(catalogMetadata({id:'unknown'}),{id:'unknown',name:'unknown',maxContext:null,reasoning:null});
 for await(const event of adapter.stream({model:model.id,reasoningEffort:'high',messages:[]}))void event;
 assert.deepEqual(sent,[{id:'chat',params:[{id:'context',value:'300k'},{id:'reasoning_effort',value:'high'}]}]);
});

test('HTTP 502/503 model discovery recovers on the third attempt',async()=>{
 let calls=0;const bodies=[];
 const response=await retryBootstrapRequest(async()=>{const r=new Response('private upstream response',{status:++calls===3?200:calls===1?502:503});bodies.push(r);return r;},'Cursor model discovery');
 assert.equal(response.status,200);assert.equal(calls,3);assert.equal(bodies[0].body.locked,false);
});
test('persistent HTTP errors stop after three attempts and omit body text',async()=>{
 let count=0;await assert.rejects(retryBootstrapRequest(async()=>{count++;return new Response('secret credential',{status:504});},'Cursor model discovery'),e=>e.code==='CURSOR_SERVICE_FAILED'&&!e.message.includes('secret')&&e.message.includes('504'));
 assert.equal(count,3);
});
test('SDK stable codes and nested causes classify without exposing raw messages',()=>{
 for(const [code,expected] of [['unauthenticated','CURSOR_AUTH_FAILED'],['resource_exhausted','CURSOR_RATE_LIMITED'],['unavailable','CURSOR_SERVICE_FAILED'],['deadline_exceeded','CURSOR_NETWORK_TIMEOUT']]){
 const error=describeCatalogFailure(Object.assign(new Error('secret token'),{code}));assert.equal(error.code,expected);assert.ok(!error.message.includes('secret'));
 }
 assert.equal(describeCatalogFailure(new Error('wrapper',{cause:new ProviderError('CURSOR_SERVICE_FAILED','safe')})).code,'CURSOR_SERVICE_FAILED');
});
test('model-resolution errors cross the DSH boundary as a real LlmError',async()=>{
 const Adapter=defineAdapter({LlmAdapter:class{},LlmError,transport:{catalog:async()=>{throw new ProviderError('CURSOR_AUTH_FAILED','safe authentication summary');}},credential:async()=> 'key',profile:()=>({})});
 await assert.rejects(new Adapter().resolveModel('cursor','model'),e=>e instanceof LlmError&&e.code==='CURSOR_AUTH_FAILED'&&e.failure.code==='CURSOR_AUTH_FAILED');
});

test('one removed configured model cannot hide other models; labels, order and settings remain intact',async()=>{
 const rows=[{id:'gone',name:'Old Gemini'},{id:'live-b',name:'My Claude',inputModalities:['text','image']},'live-a'];
 const snapshot=JSON.stringify(rows);
 const Adapter=defineAdapter({LlmAdapter:class{},credential:async()=>'fake',profile:()=>({models:rows}),transport:{catalog:async()=>[
  {id:'live-a',displayName:'A',parameters:[],variants:[]},{id:'live-b',displayName:'B',parameters:[],variants:[]},
 ]}});
 const adapter=new Adapter(),models=await adapter.listModels();
 assert.deepEqual(models.map(m=>m.id),['live-b','live-a']);assert.equal(models[0].name,'My Claude');assert.deepEqual(models[0].inputModalities,['text','image']);
 assert.equal(JSON.stringify(rows),snapshot);await assert.rejects(adapter.resolveModel('cursor','gone'),{code:'UNKNOWN_MODEL'});
});

test('switching accounts restores models when their entitlement returns and keeps an empty selection empty',async()=>{
 let ids=['live'];let selected=['gone','live'];
 const Adapter=defineAdapter({LlmAdapter:class{},credential:async()=>'fake',profile:()=>({models:selected}),transport:{catalog:async()=>ids.map(id=>({id,parameters:[],variants:[]}))}});
 const adapter=new Adapter();assert.deepEqual((await adapter.listModels()).map(m=>m.id),['live']);
 ids=['gone','live'];assert.deepEqual((await adapter.listModels()).map(m=>m.id),['gone','live']);
 selected=[];assert.deepEqual(await adapter.listModels(),[]);
});
