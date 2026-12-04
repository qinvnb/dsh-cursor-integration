import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ProviderError } from './provider.js';

export const CHECKPOINT_STORE_VERSION = 'sqlite-v2';
const HEX64 = /^[a-f0-9]{64}$/;
const ROOT_SCHEMA = 1;
const sealedIndexes = new WeakMap();

const hash = value => createHash('sha256').update(value).digest('hex');
const hashIds = ids => hash(ids.join(''));
const idOf = bytes => bytes instanceof Uint8Array && bytes.length === 32 ? Buffer.from(bytes).toString('hex') : null;

// The SDK decodes the root through its LocalAgentStore adapter. It exposes
// turn and archive children as opaque blobs, so read only their reference
// fields and the prompt/request boundary from the pinned checkpoint schema.
function bytesFields(bytes) {
  const data = Buffer.from(bytes);
  const fields = new Map();
  let offset = 0;
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 35 && offset < data.length; shift += 7) {
      const byte = data[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Invalid checkpoint field');
  }
  function skipVarint() {
    for (let i = 0; i < 10 && offset < data.length; i++) {
      if (data[offset++] < 128) return;
    }
    throw new Error('Invalid checkpoint field');
  }
  while (offset < data.length) {
    const tag = varint(), wire = tag % 8, field = Math.floor(tag / 8);
    if (!field) throw new Error('Invalid checkpoint field');
    if (wire === 0) {
      skipVarint();
      continue;
    }
    const size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    const end = offset + size;
    if (size < 0 || end > data.length) throw new Error('Truncated checkpoint field');
    if (wire === 2) {
      if (!fields.has(field)) fields.set(field, []);
      fields.get(field).push(data.subarray(offset, end));
    }
    offset = end;
  }
  return fields;
}

function message(raw) {
  const value = JSON.parse(Buffer.from(raw).toString('utf8'));
  if (typeof value?.role !== 'string') throw new Error('Invalid checkpoint message');
  return value;
}

function messageText({ content }) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('');
}

function isAssistant(value) {
  return value.role === 'assistant' && !(Array.isArray(value.content) && value.content.some(part => part?.type === 'tool-call'));
}

function validProof(proof) {
  return proof?.storeVersion === CHECKPOINT_STORE_VERSION &&
    [proof.rootBlobId, proof.blobIndexHash, proof.turnsHash, proof.messagesHash, proof.summaryHash].every(value => HEX64.test(value ?? '')) &&
    [proof.sdkTurnCount, proof.sdkRootMsgCount].every(count => Number.isSafeInteger(count) && count > 0);
}

export function isVerifiedCheckpointMetadata(metadata) {
  return metadata?.storeVersion === CHECKPOINT_STORE_VERSION &&
    typeof metadata.agentId === 'string' && Boolean(metadata.agentId) &&
    validProof(metadata.verified);
}

function wrapCheckpointStore(rawStore, directory, createPlatform) {
  let platform;
  let closing;
  let integrityFailure = false;
  const pending = new Set();
  function owned(substore) {
    return Object.fromEntries(Object.entries(substore).map(([name, method]) => [name, (...args) => {
      if (closing) return Promise.reject(new ProviderError('CHECKPOINT_STORE_CLOSED', 'Checkpoint store is closed'));
      const work = Promise.resolve().then(() => method(...args));
      pending.add(work);
      const forget = () => { pending.delete(work); };
      void work.then(forget, forget);
      return work;
    }]));
  }
  const store = {
    storeVersion: CHECKPOINT_STORE_VERSION,
    persistRunEvents: false,
    agents: owned(rawStore.agents),
    checkpoints: owned({
      ...rawStore.checkpoints,
      async get(input) {
        const bytes = await rawStore.checkpoints.get(input);
        const sealed = sealedIndexes.get(store);
        const expected = sealed?.agentId === input.agentId && sealed.ids.has(input.blobId);
        if (bytes ? hash(bytes) !== input.blobId : expected) {
          integrityFailure = true;
          throw new ProviderError('CHECKPOINT_BLOB_CORRUPT', 'Checkpoint blob is missing or has an invalid digest');
        }
        return bytes;
      },
    }),
    runs: owned(rawStore.runs),
    runEvents: owned(rawStore.runEvents),
    retainAgent(id) {
      if (closing) throw new ProviderError('CHECKPOINT_STORE_CLOSED', 'Checkpoint store is closed');
      return rawStore.retainAgent(id);
    },
    get integrityFailure() { return integrityFailure; },
    async loadCheckpoint(agentId) {
      platform ??= createPlatform({ localStore: store, workspaceRef: directory });
      return (await platform).checkpointStore.loadLatest(agentId);
    },
    dispose() {
      return closing ??= Promise.allSettled(pending).then(() => rawStore.dispose());
    },
  };
  return store;
}

export async function openCheckpointStore(directory, { sdk, loadSqliteStore = () => import('@cursor/sdk/sqlite') } = {}) {
  const SqliteStore = sdk?.SqliteLocalAgentStore ?? (await loadSqliteStore())?.SqliteLocalAgentStore;
  if (typeof SqliteStore?.open !== 'function') {
    throw new ProviderError('CURSOR_STORE_UNAVAILABLE', 'Official @cursor/sdk/sqlite SqliteLocalAgentStore is unavailable');
  }
  const createPlatform = sdk?.createAgentPlatform ?? (await import('@cursor/sdk')).createAgentPlatform;
  const raw = await SqliteStore.open({ workspaceRef: directory, stateRoot: join(directory, 'state') });
  return wrapCheckpointStore(raw, directory, createPlatform);
}

function blobIndex(store, agentId) {
  // The SQLite implementation enumerates the agent's keys before applying
  // pagination. One call checks index integrity without hydrating old payloads.
  return store.checkpoints.list({ filter: { agentIds: [agentId], limit: Number.MAX_SAFE_INTEGER } });
}

function extendsPrefix(ids, count, digest) {
  return ids.length >= count && hashIds(ids.slice(0, count)) === digest;
}

const bad = (reason, detail) => ({ ok: false, reason, ...(detail === undefined ? {} : { detail }) });

export async function verifyCommittedCheckpoint(store, {
  agentId, runId, requestId, previous, expectedPromptText, expectedAssistantText = '',
  expectedHadTools = false, sdkSummarized = false,
} = {}) {
  if (!store?.loadCheckpoint || !agentId || !runId) return bad('store_unverifiable');
  let release;
  try {
    release = store.retainAgent(agentId);
    const agent = await store.agents.get({ agentId });
    const run = await store.runs.get({ agentId, runId });
    const ref = agent?.latestCheckpoint;
    const rootBlobId = ref?.rootBlobId;
    if (!HEX64.test(rootBlobId ?? '')) return bad('missing_latest_checkpoint');
    if (ref.schemaVersion !== ROOT_SCHEMA || run?.latestCheckpointRef?.schemaVersion !== ROOT_SCHEMA) {
      return bad('checkpoint_schema_unsupported');
    }
    if (run.status !== 'finished' || run.latestCheckpointRef.rootBlobId !== rootBlobId) {
      return bad('run_checkpoint_mismatch');
    }
    if (rootBlobId === run.startCheckpointRef?.rootBlobId || rootBlobId === previous?.rootBlobId) {
      return bad('checkpoint_not_advanced');
    }
    if (previous && run.startCheckpointRef?.rootBlobId !== previous.rootBlobId) {
      return bad('run_start_checkpoint_mismatch');
    }

    const root = await store.loadCheckpoint(agentId);
    const messages = root?.rootPromptMessagesJson?.map(idOf);
    const turns = root?.turns?.map(idOf);
    if (!messages?.length || !turns?.length) return bad('empty_conversation_state');
    const archives = [root.summaryArchive, ...root.summaryArchives].filter(bytes => bytes?.length).map(idOf);
    const summary = root.summary?.length ? idOf(root.summary) : undefined;
    const summaryHash = hash(JSON.stringify([summary, archives]));
    const summaryChanged = previous ? previous.summaryHash !== summaryHash : sdkSummarized;
    let compacted = false;
    const sameTurns = Boolean(previous && extendsPrefix(turns, previous.sdkTurnCount, previous.turnsHash));
    const sameMessages = Boolean(previous && extendsPrefix(messages, previous.sdkRootMsgCount, previous.messagesHash));
    const { items, nextCursor } = await blobIndex(store, agentId);
    if (nextCursor) return bad('checkpoint_inventory_incomplete');
    const available = new Set(items);
    const arePresent = ids => ids.every(id => available.has(id));
    if (!arePresent(messages) || !arePresent(turns) || (summary !== undefined && !available.has(summary))) {
      return bad('checkpoint_reference_missing');
    }
    const sealed = sealedIndexes.get(store);
    if (previous && sealed?.proof === previous) {
      for (const id of sealed.ids) {
        if (!available.has(id)) return bad('checkpoint_inventory_drifted');
      }
    }
    const read = async id => {
      const bytes = await store.checkpoints.get({ agentId, blobId: id });
      if (!bytes) throw new Error('Missing checkpoint blob');
      return bytes;
    };
    if (summary && summaryChanged) {
      compacted = Boolean(bytesFields(await read(summary)).get(1)?.[0]?.length);
    }
    if (!previous || previous.summaryHash !== summaryHash) {
      for (const id of new Set(archives)) {
        if (!available.has(id)) return bad('summary_archive_missing');
        const archive = bytesFields(await read(id));
        // Archive contains the compacted messages and may link to the summary.
        const refs = [...(archive.get(1) ?? []), ...(archive.get(4) ?? []).filter(bytes => bytes.length)];
        if (!arePresent(refs.map(idOf))) {
          return bad('summary_archive_reference_missing');
        }
        if (summaryChanged && (refs.length || archive.get(2)?.[0]?.length)) compacted = true;
      }
    } else if (!arePresent(archives)) {
      return bad('summary_archive_missing');
    }
    if (previous && !compacted) {
      if (!sameTurns || turns.length !== previous.sdkTurnCount + 1) return bad('turn_prefix_boundary_mismatch');
      if (!sameMessages || messages.length <= previous.sdkRootMsgCount) return bad('message_prefix_boundary_mismatch');
    }

    const turnStart = sameTurns ? Math.min(previous.sdkTurnCount, turns.length - 1) : 0;
    for (let i = turnStart; i < turns.length; i++) {
      const envelope = bytesFields(await read(turns[i]));
      const turn = envelope.get(1)?.[0];
      const fields = bytesFields(turn ?? envelope.get(2)?.[0]);
      const user = idOf(fields.get(1)?.[0]);
      if (!available.has(user) || !arePresent((fields.get(2) ?? []).map(idOf))) {
        return bad('turn_reference_missing');
      }
      if (i !== turns.length - 1) continue;
      if (expectedHadTools && !fields.get(2)?.length) return bad('turn_steps_missing');
      const expectedId = requestId ?? run.requestId;
      if (!turn || expectedId && fields.get(3)?.[0]?.toString('utf8') !== expectedId) {
        return bad('turn_request_id_mismatch');
      }
      const prompt = bytesFields(await read(user)).get(1)?.[0]?.toString('utf8') ?? '';
      if (typeof expectedPromptText === 'string' && prompt !== expectedPromptText) {
        return bad('turn_prompt_boundary_mismatch');
      }
    }

    // The SDK can carry its final assistant message outside the prompt array.
    // A pending tool request is never a terminal assistant message.
    const pending = root.pendingToolCalls;
    let final;
    if (pending.length) {
      if (pending.length !== 1 || !isAssistant(final = message(pending[0]))) return bad('pending_tool_calls_present');
    } else {
      final = message(await read(messages.at(-1)));
      if (!isAssistant(final)) return bad('final_message_not_assistant', final.role);
    }
    if (messageText(final) !== expectedAssistantText) return bad('final_assistant_text_mismatch');

    const results = new Set();
    let matchedTool = false;
    // A rewritten prompt can retain older messages. In that case stop at the
    // latest user boundary. For an append, check the full new suffix.
    const first = sameMessages ? previous.sdkRootMsgCount : 0;
    for (let i = messages.length - (pending.length ? 1 : 2); i >= first; i--) {
      const msg = message(await read(messages[i]));
      if (msg.role === 'user' && !sameMessages) break;
      if (!Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        const callId = part?.toolCallId;
        if (msg.role === 'tool' && part?.type === 'tool-result' && callId) results.add(callId);
        if (msg.role === 'assistant' && part?.type === 'tool-call') {
          if (!callId || !results.delete(callId)) return bad('unclosed_tool_calls_in_delta');
          matchedTool = true;
        }
      }
    }
    if (expectedHadTools && !matchedTool && !compacted) return bad('tool_results_missing_in_delta');

    const proof = {
      storeVersion: CHECKPOINT_STORE_VERSION, rootBlobId, blobIndexHash: hashIds(items),
      sdkTurnCount: turns.length, turnsHash: hashIds(turns),
      sdkRootMsgCount: messages.length, messagesHash: hashIds(messages), summaryHash,
    };
    sealedIndexes.set(store, { agentId, proof, ids: available });
    return { ok: true, proof };
  } catch {
    return bad(store.integrityFailure ? 'checkpoint_blob_corrupt' : 'checkpoint_read_failed');
  } finally {
    await release?.().catch(() => {});
  }
}

export async function verifyResumeCheckpoint(store, agentId, proof) {
  if (!store?.loadCheckpoint || !agentId || !validProof(proof)) return bad('missing_checkpoint_proof');
  let release;
  try {
    const ref = (await store.agents.get({ agentId }))?.latestCheckpoint;
    if (ref?.rootBlobId !== proof.rootBlobId || ref.schemaVersion !== ROOT_SCHEMA) {
      return bad('checkpoint_root_drifted');
    }
    release = store.retainAgent(agentId);
    const [root, { items, nextCursor }] = await Promise.all([
      store.checkpoints.get({ agentId, blobId: proof.rootBlobId }),
      blobIndex(store, agentId),
    ]);
    if (!root) return bad('root_blob_missing');
    if (nextCursor || hashIds(items) !== proof.blobIndexHash) return bad('checkpoint_inventory_drifted');
    sealedIndexes.set(store, { agentId, proof, ids: new Set(items) });
    return { ok: true };
  } catch {
    return bad(store.integrityFailure ? 'checkpoint_blob_corrupt' : 'checkpoint_read_failed');
  } finally {
    await release?.().catch(() => {});
  }
}
