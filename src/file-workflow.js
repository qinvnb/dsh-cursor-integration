import { isRetryMessage, isRuntimeContext } from './request-context.js';

// Only add advice to DSH's file tools. Other integrations can reuse these names.
export function fileToolKind(tool) {
  const fields = tool?.name === 'write' ? ['file_path', 'content']
    : tool?.name === 'edit' ? ['file_path', 'old_string', 'new_string'] : null;
  const schema = tool?.parameters;
  if (fields && schema?.type === 'object' && Array.isArray(schema.required) && fields.every(key =>
    schema.required.includes(key) && schema.properties?.[key]?.type === 'string'
  )) return tool.name;
}

const writeAdvice = 'Keep small writes simple. For a large new file plan logical sections first. Where comments are valid, write a small skeleton with unique DSH_PENDING_NAME comments (e.g. <!-- DSH_PENDING_CHARTS -->), then fill one section per edit, sequentially. Otherwise build complete modules when allowed. Prefer targeted edits to existing files. Never append by overwriting.';
const editAdvice = 'Make one coherent change per edit. Use unique exact context. For a staged file replace the whole pending comment, preserve other sections, and wait for success before editing the same file again.';
const verifyAdvice = 'On interruption or mismatch, inspect the current file before continuing. Never replay completed changes. Before delivery, check all sections, remove pending comments and verify syntax with available DSH tools. Report any unverified work.';

export function fileToolGuidance(tools) {
  const kinds = new Set(tools.map(fileToolKind));
  const edit = kinds.has('edit');
  const write = kinds.has('write');
  if (!edit && !write) return tools;
  return tools.map(tool => {
    const kind = fileToolKind(tool);
    if (!kind) return tool;
    const advice = kind === 'edit' ? editAdvice : edit ? writeAdvice
      : 'For large output prefer independently complete modules if allowed. This tool overwrites the file. Never use repeated writes as appends.';
    const verification = kind === 'edit' || !edit ? ' ' + verifyAdvice : '';
    const desc = (typeof tool.description === 'string' && tool.description.trim()) || tool.name;
    return { ...tool, description: desc + '\n' + advice + verification };
  });
}

// The marker is a convention for staged files, never a signal to run a tool.
// Record counts from confirmed host operations only. Text fragments and file
// paths must never be exported to replay summaries or request diagnostics.
function markers(text) {
  if (typeof text !== 'string' || !text.includes('DSH_PENDING_')) return [];
  const names = [];
  const pattern = /(?:<!--|\/\*|\/\/|#)[ \t]*(DSH_PENDING_[A-Z0-9_]{1,64})\b/g;
  for (const match of text.matchAll(pattern)) names.push(match[1]);
  return names;
}

export function fileChange(tool, args) {
  const kind = fileToolKind(tool);
  if (!kind || typeof args.file_path !== 'string') return;
  return {
    path: args.file_path,
    kind,
    remove: kind === 'edit' ? markers(args.old_string) : [],
    add: markers(kind === 'edit' ? args.new_string : args.content),
  };
}

// Each pending SDK call is consumed once by NativeBridge.resume, after the
// entire batch has passed ID, argument and result validation.
export function recordFileResult(files, stats, change, result, prior) {
  if (!change) return;
  const counts = stats.fileWrites ??= { confirmed: 0, failed: 0, remaining: 0 };
  if (result.isError !== false) {
    if (result.isError === true) counts.failed++;
    return;
  }
  counts.confirmed++;
  const { path, kind, remove, add } = change;
  // Only carry a previous plan forward after DSH confirms replacement of
  // a matching marker in the same file. An unrelated new task stays clean.
  const previous = prior?.get(path);
  if (previous) {
    prior.delete(path);
    if (kind === 'edit' && remove.some(name => previous.has(name))) {
      files.set(path, new Map(previous));
      for (const n of previous.values()) counts.remaining += n;
    }
  }
  const sections = files.get(path) ?? new Map();
  const staged = sections.size || remove.length || add.length;
  if (!staged) return;
  if (kind === 'write') {
    for (const n of sections.values()) counts.remaining -= n;
    sections.clear();
  }
  for (const name of remove) {
    const n = sections.get(name);
    if (!n) continue;
    if (n === 1) sections.delete(name);
    else sections.set(name, n - 1);
    counts.remaining--;
  }
  for (const name of add) {
    sections.set(name, (sections.get(name) ?? 0) + 1);
    counts.remaining++;
  }
  if (sections.size) files.set(path, sections);
  else files.delete(path);
  return counts.remaining
    ? 'DSH staged writes: ' + counts.remaining + ' pending section marker(s) across this run. Check the current files and fill missing sections sequentially; never repeat completed writes.'
    : 'DSH staged write: verify the actual file with available DSH tools before delivery. Check for leftover DSH_PENDING_ markers, missing sections and syntax errors. Report any checks you cannot perform.';
}

// A restart can lose SDK state. Use the latest unfinished DSH exchange only
// as a recovery hint, never as proof of what is currently on disk.
export function recoverFilePlan(messages, tools) {
  if (!tools.some(fileToolKind)) return;
  const successful = [];
  const results = new Map();
  const seen = new Set();
  let retry = false, sawAssistant = false, interrupted = false;
  for (let i = messages.length - 1; i >= 0 && i >= messages.length - 128; i--) {
    const m = messages[i];
    if (isRuntimeContext(m)) continue;
    if (isRetryMessage(m)) { retry = true; continue; }
    if (m.role === 'user') {
      if (sawAssistant) break;
      continue;
    }
    if (m.role === 'tool') {
      results.set(m.toolCallId, results.has(m.toolCallId) ? null : m);
      continue;
    }
    if (m.role !== 'assistant') continue;
    const response = m.source?.replayState?.response;
    if (response?.protocol !== 'cursor-native-v1') break;
    const calls = m.content.filter(part => part.type === 'tool-call');
    if (!calls.length) {
      if (sawAssistant || !response.attempts?.at?.(-1)?.upstream?.toolBridge?.fileWrites?.remaining) break;
      interrupted = true;
    }
    sawAssistant = true;
    // Reverse the calls as well as the messages so replay preserves batch order.
    for (const call of calls.reverse()) {
      if (!call.id || seen.has(call.id)) return new Map();
      seen.add(call.id);
      if (call.name !== 'write' && call.name !== 'edit') continue;
      interrupted = true;
      const result = results.get(call.id);
      if (result?.isError === false && typeof call.arguments === 'string') successful.push([call, result]);
    }
    results.clear();
  }
  if (!retry && !interrupted) return;
  const files = new Map(), stats = {};
  for (const [call, result] of successful.reverse()) {
    if (!files.size && !call.arguments.includes('DSH_PENDING_')) continue;
    const tool = tools.find(t => t.name === call.name && fileToolKind(t));
    if (!tool) continue;
    let args;
    try { args = JSON.parse(call.arguments); } catch { return new Map(); }
    if (!args || typeof args !== 'object') continue;
    recordFileResult(files, stats, fileChange(tool, args), result);
  }
  return files;
}

export const fileRecoveryAdvice = 'If continuing interrupted file work, check the current workspace and inspect the actual file using available DSH tools first. Treat successful tool results as prior progress only. Resume missing sections with small sequential edits. Preserve user changes, do not replay writes, and verify the final file. Do not resume unrelated tasks or bypass approvals.';
