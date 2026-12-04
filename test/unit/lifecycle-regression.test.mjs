import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {claim,removeDirectory,sweep} from '../../src/checkpoints.js';
import {openCheckpointStore} from '../../src/checkpoint-store.js';
import {CursorTransport} from '../../src/transport.js';
import {wrapMockSdk} from '../helpers/sdk-checkpoint-fixture.mjs';

test('Windows directory cleanup failure is deferred without replacing the turn error',async()=>{
 const reports=[];
 const result=await removeDirectory('fixture',code=>reports.push(code),async(_path,options)=>{
   assert.equal(options.maxRetries,3);assert.equal(options.retryDelay,100);
   throw Object.assign(new Error('directory busy'),{code:'ENOTEMPTY'});
 });
 assert.equal(result,false);assert.deepEqual(reports,['ENOTEMPTY']);
 assert.equal(await removeDirectory('fixture',()=>{throw Error('observer');},async()=>{throw Error('cleanup');}),false);
});

test('a prior completed turn expiry cannot remove a later long-running tool continuation',async t=>{
 const original=setTimeout,callbacks=new Map();
 t.mock.method(globalThis,'setTimeout',(fn,delay,...args)=>{
   const timer=original(fn,delay,...args);callbacks.set(timer,fn);return timer;
 });
 let sends=0;
 const sdk=wrapMockSdk({Agent:{create:async options=>({
   agentId:'agent-lifecycle',
   send:async()=>{const n=++sends;return {
     async *stream(){await options.local.customTools.work.execute({n},{toolCallId:'sdk-'+n});yield {type:'assistant',message:{content:[{type:'text',text:'answer'}]}};},
     wait:async()=>({status:'finished'}),
   };},async [Symbol.asyncDispose](){},
 })}});
 const transport=new CursorTransport({loadSDK:async()=>sdk});
 const msg=(role,text)=>({role,content:[{type:'text',text}]});
 const request={apiKey:'fixture',sessionId:'s',model:{id:'m'},tools:[{name:'work',parameters:{}}],validate:()=>true,messages:[msg('user','first')],prompt:'first'};
 const read=async r=>{const rows=[];for await(const event of transport.stream(r))rows.push(event);return rows;};
 try {
   const first=await read(request),call=first.find(e=>e.type==='tool-call');
   const token=first.find(e=>e.type==='continuation').token;
   const history=[...request.messages,{role:'assistant',content:[call]},{role:'tool',toolCallId:call.id,content:[{type:'text',text:'done'}]}];
   await read({...request,messages:history,continuation:token});
   const session=transport.idle.get('s');
   const oldExpiry=callbacks.get(session.recoveryTimer);
   const second=await read({...request,messages:[...history,msg('assistant','answer'),msg('user','second')]});
   const next=second.find(e=>e.type==='continuation').token;
   oldExpiry?.();
   assert.ok(transport.continuations.has(next),'an old timer must not expire the new tool result handoff');
 } finally {
   await transport.close();for(const timer of callbacks.keys())clearTimeout(timer);
 }
});

const simpleRequest = {
  apiKey: 'fixture', sessionId: 'owner', model: { id: 'm' }, prompt: 'question',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'question' }] }],
};
async function drain(transport, request) {
  for await (const _ of transport.stream(request)) {}
}

test('SQLite close timeout keeps the completed generation unclaimable until close resolves', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-slow-store-close-'));
  const gate = Promise.withResolvers();
  const closeStarted = Promise.withResolvers();
  const reports = [];
  let closes = 0;
  const sdk = wrapMockSdk({ Agent: {
    async create() {
      return {
        agentId: 'test-agent',
        async send() {
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'answer' }] } }; },
            async wait() { return { status: 'finished', result: 'answer' }; },
          };
        },
        async [Symbol.asyncDispose]() {},
      };
    },
  } });
  const transport = new CursorTransport({
    checkpointRoot: root, loadSDK: async () => sdk, disposeTimeoutMs: 25,
    onCleanupDeferred: code => reports.push(code),
    async openStore(dir, options) {
      const store = await openCheckpointStore(dir, options);
      const close = store.dispose;
      store.dispose = async () => {
        closeStarted.resolve();
        await gate.promise;
        await close();
        closes++;
      };
      return store;
    },
  });
  t.after(async () => {
    gate.resolve();
    await transport.close();
    await rm(root, { recursive: true, force: true });
  });
  await drain(transport, simpleRequest);
  assert.ok(transport.idle.has('owner'));
  const releasing = transport.releaseIdleSession('owner');
  await closeStarted.promise;
  assert.equal(await releasing, true);
  assert.equal(closes, 0);
  assert.equal(await claim(root, 'owner', () => true), undefined);
  assert.deepEqual(reports, ['STORE_DISPOSE_TIMEOUT']);
  gate.resolve();
  await Promise.all([...transport.retirements]);
  assert.equal(closes, 1);
  assert.ok(await claim(root, 'owner', () => true));
});

test('a cancelled SQLite open stays owned and retires the directory after the late handle closes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-late-store-open-'));
  const gate = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const controller = new AbortController();
  let creates = 0, closes = 0;
  const transport = new CursorTransport({
    checkpointRoot: root, disposeTimeoutMs: 25,
    loadSDK: async () => ({ Agent: { async create() { creates++; } } }),
    async openStore(dir, options) {
      opening.resolve();
      await gate.promise;
      const store = await openCheckpointStore(dir, options);
      const close = store.dispose;
      store.dispose = async () => { await close(); closes++; };
      return store;
    },
  });
  t.after(async () => {
    gate.resolve();
    await transport.close();
    await rm(root, { recursive: true, force: true });
  });
  const reading = drain(transport, { ...simpleRequest, signal: controller.signal });
  await opening.promise;
  controller.abort();
  await assert.rejects(reading, { code: 'ABORTED' });
  assert.equal((await readdir(root)).length, 1);
  assert.equal(await claim(root, 'owner', () => true), undefined);
  gate.resolve();
  await transport.close();
  await sweep(root);
  assert.deepEqual(await readdir(root), []);
  assert.equal(creates, 0);
  assert.equal(closes, 1);
});

test('a run returned after cancellation cannot write past store close or outlive its directory lease', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-late-run-'));
  const sending = Promise.withResolvers();
  const sendGate = Promise.withResolvers();
  const runGate = Promise.withResolvers();
  const storeClosed = Promise.withResolvers();
  const lateRead = Promise.withResolvers();
  const controller = new AbortController();
  let cancels = 0, waits = 0;
  const transport = new CursorTransport({
    checkpointRoot: root, disposeTimeoutMs: 25,
    async openStore(dir, options) {
      const store = await openCheckpointStore(dir, options);
      const dispose = store.dispose;
      store.dispose = async () => { await dispose(); storeClosed.resolve(); };
      return store;
    },
    loadSDK: async () => ({ Agent: {
      async create(options) {
        return {
          async send() {
            sending.resolve();
            await sendGate.promise;
            return {
              supports: operation => operation === 'cancel',
              async cancel() { cancels++; },
              async wait() {
                waits++;
                await runGate.promise;
                lateRead.resolve(await options.local.store.agents.get({ agentId: 'late' }).then(() => 'accepted', error => error.code));
              },
            };
          },
          async [Symbol.asyncDispose]() {},
        };
      },
    } }),
  });
  t.after(async () => {
    sendGate.resolve();
    runGate.resolve();
    await transport.close();
    await rm(root, { recursive: true, force: true });
  });
  const reading = drain(transport, { ...simpleRequest, signal: controller.signal });
  await sending.promise;
  controller.abort();
  await assert.rejects(reading, { code: 'ABORTED' });
  sendGate.resolve();
  await storeClosed.promise;
  assert.deepEqual([cancels, waits], [1, 1]);
  assert.equal((await readdir(root)).length, 1);
  assert.equal(await claim(root, 'owner', () => true), undefined);
  runGate.resolve();
  await transport.close();
  assert.equal(await lateRead.promise, 'CHECKPOINT_STORE_CLOSED');
  assert.deepEqual(await readdir(root), []);
});
