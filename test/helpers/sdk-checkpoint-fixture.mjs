import { createHash, randomUUID } from 'node:crypto';
import { CHECKPOINT_STORE_VERSION, openCheckpointStore, verifyCommittedCheckpoint } from '../../src/checkpoint-store.js';
import { publish } from '../../src/checkpoints.js';

function encodeVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNum, buf) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([
    encodeVarint((fieldNum << 3) | 2),
    encodeVarint(payload.length),
    payload,
  ]);
}

function encodeUserMessageProto(text) {
  return encodeLengthDelimited(1, Buffer.from(text ?? '', 'utf8'));
}

function encodeAgentTurnProto({ userMessageBlobId, stepBlobIds = [], requestId }) {
  const parts = [encodeLengthDelimited(1, Buffer.from(userMessageBlobId, 'hex'))];
  for (const id of stepBlobIds) parts.push(encodeLengthDelimited(2, Buffer.from(id, 'hex')));
  if (requestId) parts.push(encodeLengthDelimited(3, Buffer.from(requestId, 'utf8')));
  // Wrap in ConversationTurnStructure field 1 (agent_conversation_turn)
  return encodeLengthDelimited(1, Buffer.concat(parts));
}

export function encodeConversationStateRoot({ rootMsgBlobIds = [], turnBlobIds = [], pendingToolCalls = [], archiveBlobIds = [] }) {
  const parts = [];
  for (const id of rootMsgBlobIds) parts.push(encodeLengthDelimited(1, Buffer.from(id, 'hex')));
  for (const p of pendingToolCalls) parts.push(encodeLengthDelimited(4, Buffer.from(p, 'utf8')));
  for (const id of turnBlobIds) parts.push(encodeLengthDelimited(8, Buffer.from(id, 'hex')));
  for (const id of archiveBlobIds) parts.push(encodeLengthDelimited(13, Buffer.from(id, 'hex')));
  return Buffer.concat(parts);
}

const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

async function putBlob(store, agentId, buf) {
  const blobId = sha256Hex(buf);
  const existing = await store.checkpoints.get({ agentId, blobId });
  if (!existing) await store.checkpoints.create({ agentId, blobId, data: buf });
  return blobId;
}

/**
 * Commit a realistic @cursor/sdk ConversationStateStructure checkpoint into `store`
 * (including SqliteLocalAgentStore) for deterministic testing and fault injection.
 */
export async function commitMockCheckpoint(store, options = {}) {
  const release = store.retainAgent(options.agentId);
  try {
    return await writeMockCheckpoint(store, options);
  } finally {
    await release();
  }
}

async function writeMockCheckpoint(store, {
  agentId,
  cwd = process.cwd(),
  runId = `run-${randomUUID()}`,
  requestId = randomUUID(),
  promptText = 'hello',
  assistantText = 'ok',
  toolCalls = [],
  sdkSummarized = false,
  archiveCurrentTools = false,
  initialHistory = [],
  pendingToolCalls = [],
  skipAdvancePointer = false,
  omitRunUpdate = false,
  wrongRequestId = null,
  overrideFinalMessage = null,
  overrideUserText = null,
  unclosedToolCallId = null,
} = {}) {
  const now = Date.now();
  let agent = await store.agents.get({ agentId });
  if (!agent) {
    agent = await store.agents.create({
      agent: {
        agentId,
        cwd,
        status: 'idle',
        activeRunId: null,
        name: 'Mock Agent',
        createdAt: now,
        updatedAt: now,
        latestCheckpoint: null,
        sdkMetadata: {},
      },
    });
  }

  const startRef = agent.latestCheckpoint ?? null;
  let prevRootMsgs = [];
  let prevTurns = [];
  let archiveBlobIds = [];
  if (startRef?.rootBlobId) {
    const previous = await store.loadCheckpoint(agentId);
    const ids = values => values.map(id => Buffer.from(id).toString('hex'));
    archiveBlobIds = ids(previous.summaryArchives);
    if (sdkSummarized) {
      const archive = Buffer.concat(previous.rootPromptMessagesJson.map(id => encodeLengthDelimited(1, id)));
      archiveBlobIds.push(await putBlob(store, agentId, archive));
    } else {
      prevRootMsgs = ids(previous.rootPromptMessagesJson);
      prevTurns = ids(previous.turns);
    }
  }

  const existingRuns = await store.runs.list({ filter: { agentIds: [agentId] } });
  const turnNumber = (existingRuns.items?.length ?? 0) + 1;

  // Seed system message on turn 1 (or post-summary)
  const rootMsgBlobIds = [...prevRootMsgs];
  if (rootMsgBlobIds.length === 0) {
    const sysBlobId = await putBlob(store, agentId, Buffer.from(JSON.stringify({ role: 'system', content: 'System' }), 'utf8'));
    rootMsgBlobIds.push(sysBlobId);
    for (const text of initialHistory) {
      rootMsgBlobIds.push(await putBlob(store, agentId, Buffer.from(JSON.stringify({ role: 'user', content: text }))));
    }
  }

  const userJsonBlobId = await putBlob(store, agentId, Buffer.from(JSON.stringify({
    role: 'user',
    content: [{ type: 'text', text: overrideUserText ?? promptText }],
  }), 'utf8'));
  rootMsgBlobIds.push(userJsonBlobId);

  const stepBlobIds = [];
  const toolStart = rootMsgBlobIds.length;
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    const callId = tc.id ?? `tool-${turnNumber}-${i}`;
    const callBlob = await putBlob(store, agentId, Buffer.from(JSON.stringify({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: callId, toolName: tc.name ?? 'tool', args: tc.args ?? {} }],
    }), 'utf8'));
    rootMsgBlobIds.push(callBlob);
    stepBlobIds.push(callBlob);
    if (unclosedToolCallId !== callId) {
      const resBlob = await putBlob(store, agentId, Buffer.from(JSON.stringify({
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: callId, toolName: tc.name ?? 'tool', result: tc.result ?? 'ok' }],
      }), 'utf8'));
      rootMsgBlobIds.push(resBlob);
    }
  }

  if (archiveCurrentTools) {
    const compacted = rootMsgBlobIds.splice(toolStart);
    const archive = Buffer.concat(compacted.map(id => encodeLengthDelimited(1, Buffer.from(id, 'hex'))));
    archiveBlobIds.push(await putBlob(store, agentId, archive));
  }

  const finalMessage = overrideFinalMessage ?? {
    role: 'assistant',
    content: [{ type: 'text', text: assistantText }],
  };
  const finalBlobId = await putBlob(store, agentId, Buffer.from(JSON.stringify(finalMessage), 'utf8'));
  rootMsgBlobIds.push(finalBlobId);
  if (stepBlobIds.length === 0) stepBlobIds.push(finalBlobId);

  const userProtoBlobId = await putBlob(store, agentId, encodeUserMessageProto(overrideUserText ?? promptText));
  const turnProtoBlobId = await putBlob(store, agentId, encodeAgentTurnProto({
    userMessageBlobId: userProtoBlobId,
    stepBlobIds,
    requestId: wrongRequestId ?? requestId,
  }));
  const turnBlobIds = [...prevTurns, turnProtoBlobId];

  const rootProto = encodeConversationStateRoot({ rootMsgBlobIds, turnBlobIds, pendingToolCalls, archiveBlobIds });
  const rootBlobId = await putBlob(store, agentId, rootProto);

  const nextRef = skipAdvancePointer ? startRef : { schemaVersion: 1, rootBlobId };
  const runLatestRef = omitRunUpdate ? startRef : nextRef;

  const existingRun = await store.runs.get({ agentId, runId });
  const runDoc = {
    runId,
    requestId,
    agentId,
    turnNumber,
    status: 'finished',
    model: null,
    result: assistantText,
    error: null,
    usageRef: null,
    usage: null,
    createdAt: existingRun?.createdAt ?? now,
    updatedAt: Date.now(),
    startedAt: existingRun?.startedAt ?? now,
    endedAt: Date.now(),
    startCheckpointRef: startRef,
    latestCheckpointRef: runLatestRef,
  };
  if (existingRun) await store.runs.update({ run: runDoc });
  else await store.runs.create({ run: runDoc });

  if (!skipAdvancePointer) {
    await store.agents.update({
      agent: {
        ...agent,
        status: 'idle',
        activeRunId: null,
        latestCheckpoint: nextRef,
        updatedAt: Date.now(),
      },
    });
  }

  return {
    agentId,
    runId,
    requestId,
    rootBlobId,
    turnBlobId: turnProtoBlobId,
    finalBlobId,
    archiveBlobIds,
    rootMsgBlobIds,
    turnCount: turnBlobIds.length,
    rootMsgCount: rootMsgBlobIds.length,
  };
}

/**
 * Create valid verified metadata for direct `publish()` / `hasUsableCheckpointSync()` unit tests.
 */
export function makeVerifiedCheckpointMeta(overrides = {}) {
  const { verified, ...rest } = overrides;
  return {
    storeVersion: CHECKPOINT_STORE_VERSION,
    agentId: 'a',
    committedLength: 1,
    ...rest,
    verified: {
      storeVersion: CHECKPOINT_STORE_VERSION,
      rootBlobId: 'a'.repeat(64),
      blobIndexHash: 'b'.repeat(64),
      sdkTurnCount: 1,
      sdkRootMsgCount: 3,
      turnsHash: 'c'.repeat(64),
      messagesHash: 'd'.repeat(64),
      summaryHash: 'e'.repeat(64),
      ...verified,
    },
  };
}

export async function seedPublishedCheckpoint(dir, metadata = {}, commitOpts = {}) {
  const agentId = metadata.agentId ?? 'a';
  const assistantText = commitOpts.assistantText ?? metadata.assistantText ?? 'ok';
  const promptText = commitOpts.promptText ?? 'user';
  const store = await openCheckpointStore(dir);
  let seeded, proof;
  try {
    seeded = await commitMockCheckpoint(store, {
      agentId,
      cwd: dir,
      promptText,
      assistantText,
      ...commitOpts,
    });
    const checked = await verifyCommittedCheckpoint(store, {
      agentId, runId: seeded.runId, requestId: seeded.requestId, expectedPromptText: promptText,
      expectedAssistantText: assistantText, expectedHadTools: (commitOpts.toolCalls?.length ?? 0) > 0,
    });
    if (!checked.ok) throw new Error('Invalid checkpoint fixture: ' + checked.reason);
    proof = checked.proof;
  } finally {
    await store.dispose();
  }
  const fullMeta = makeVerifiedCheckpointMeta({
    ...metadata,
    agentId,
    verified: { ...proof, ...metadata.verified },
  });
  await publish(dir, fullMeta);
  return { seeded, metadata: fullMeta };
}

/**
 * Wrap any mock SDK (`{ Agent: { create, resume } }`) so finished runs commit
 * valid protobuf ConversationStateStructure checkpoints into `options.local.store`.
 * Supports optional `onBeforeCommit(ctx)` hook for fault/amnesia injection tests.
 */
export function wrapMockSdk(sdk, { onBeforeCommit } = {}) {
  const wrapTools = (tools, counter) => {
    if (!tools || typeof tools !== 'object') return tools;
    return Object.fromEntries(Object.entries(tools).map(([k, v]) => [
      k,
      typeof v?.execute === 'function'
        ? { ...v, async execute(...a) { counter.count++; return v.execute(...a); } }
        : v,
    ]));
  };

  const wrapAgent = (agent, options, toolCounter) => {
    if (!agent || typeof agent.send !== 'function') return agent;
    const store = options?.local?.store;
    const cwd = options?.local?.cwd ?? process.cwd();
    const origSend = agent.send.bind(agent);
    const wrapped = Object.create(agent);
    wrapped.send = async (prompt, sendOptions) => {
      const toolsBefore = toolCounter.count;
      const wrappedSendOptions = sendOptions ? {
        ...sendOptions,
        ...(sendOptions.local?.customTools ? {
          local: {
            ...sendOptions.local,
            customTools: wrapTools(sendOptions.local.customTools, toolCounter),
          },
        } : {}),
      } : sendOptions;
      const promptText = typeof prompt === 'string' ? prompt : (typeof prompt?.text === 'string' ? prompt.text : '');
      const runId = `run-${randomUUID()}`;
      const requestId = randomUUID();
      const origRun = await origSend(prompt, wrappedSendOptions);
      if (!origRun || typeof origRun.stream !== 'function' || typeof origRun.wait !== 'function') return origRun;
      let assistantText = '';
      const toolCalls = [];
      let sawSummary = false;
      let committed = false;
      const effectiveRunId = origRun.id ?? runId;
      const effectiveRequestId = origRun.requestId ?? requestId;
      return {
        ...origRun,
        id: effectiveRunId,
        requestId: effectiveRequestId,
        supports: typeof origRun.supports === 'function' ? origRun.supports.bind(origRun) : () => false,
        cancel: typeof origRun.cancel === 'function' ? origRun.cancel.bind(origRun) : undefined,
        async *stream() {
          for await (const event of origRun.stream()) {
            if (event?.type === 'tool_call') {
              toolCalls.push({ id: event.call_id ?? `tc-${toolCalls.length}`, name: event.name ?? 'tool' });
              assistantText = '';
            } else if (event?.type === 'summary' && event.status === 'completed') {
              sawSummary = true;
            } else if (event?.type === 'assistant') {
              for (const part of event.message?.content ?? []) {
                if (part?.type === 'text' && typeof part.text === 'string') assistantText += part.text;
              }
            }
            yield event;
          }
        },
        async wait() {
          const result = await origRun.wait();
          if (result?.status === 'finished' && store?.agents && store?.runs && store?.checkpoints && !committed && agent.agentId) {
            committed = true;
            const dispatched = toolCounter.count - toolsBefore;
            while (toolCalls.length < dispatched) {
              toolCalls.push({ id: `ct-${toolCalls.length}`, name: 'tool' });
            }
            const commitCtx = {
              agentId: agent.agentId,
              cwd,
              runId: effectiveRunId,
              requestId: effectiveRequestId,
              promptText,
              assistantText,
              toolCalls,
              sdkSummarized: sawSummary,
            };
            const override = onBeforeCommit ? await onBeforeCommit(commitCtx) : undefined;
            if (override !== false) {
              await commitMockCheckpoint(store, { ...commitCtx, ...(override && typeof override === 'object' ? override : {}) });
            }
          }
          return {
            ...result,
            id: effectiveRunId,
            requestId: effectiveRequestId,
          };
        },
      };
    };
    return wrapped;
  };

  return {
    ...sdk,
    Agent: {
      ...sdk.Agent,
      ...(sdk.Agent?.create ? {
        async create(options) {
          const toolCounter = { count: 0 };
          const store = options?.local?.store;
          const wrappedOptions = options?.local?.customTools ? {
            ...options,
            local: { ...options.local, customTools: wrapTools(options.local.customTools, toolCounter) },
          } : options;
          const agent = await sdk.Agent.create(wrappedOptions);
          if (agent && !agent.agentId) agent.agentId = `mock-agent-${randomUUID()}`;
          if (store?.agents && agent?.agentId) {
            const existing = await store.agents.get({ agentId: agent.agentId });
            if (!existing) {
              const now = Date.now();
              await store.agents.create({
                agent: {
                  agentId: agent.agentId,
                  cwd: options?.local?.cwd ?? process.cwd(),
                  status: 'idle',
                  activeRunId: null,
                  name: 'Mock Agent',
                  createdAt: now,
                  updatedAt: now,
                  latestCheckpoint: null,
                  sdkMetadata: {},
                },
              });
            }
          }
          return wrapAgent(agent, wrappedOptions, toolCounter);
        },
      } : {}),
      ...(sdk.Agent?.resume ? {
        async resume(agentId, options) {
          const toolCounter = { count: 0 };
          const wrappedOptions = options?.local?.customTools ? {
            ...options,
            local: { ...options.local, customTools: wrapTools(options.local.customTools, toolCounter) },
          } : options;
          const agent = await sdk.Agent.resume(agentId, wrappedOptions);
          return wrapAgent(agent, wrappedOptions, toolCounter);
        },
      } : {}),
    },
  };
}
