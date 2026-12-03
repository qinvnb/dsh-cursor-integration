import { isRetryMessage } from './request-context.js';

const locatorKeys = new Set([
  'path', 'file_path', 'filepath', 'command', 'cmd',
  'pattern', 'query', 'url', 'target', 'cwd', 'name',
]);

function clip(text, head, tail) {
  if (typeof text !== 'string' || text.length <= head + tail + 40) return text;
  const omitted = text.length - head - tail;
  return text.slice(0, head) + `\n...[omitted ${omitted} chars]...\n` + text.slice(-tail);
}

function slimArgs(rawArgs, head, tail, locatorKeysLimit, collapse) {
  if (typeof rawArgs !== 'string') return { value: rawArgs, truncated: false };
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (collapse) {
        const kept = {};
        let truncated = false;
        for (const [k, v] of Object.entries(parsed)) {
          if (locatorKeys.has(k) && typeof v === 'string') {
            const c = clip(v, locatorKeysLimit, 80);
            if (c !== v) truncated = true;
            kept[k] = c;
          } else {
            truncated = true;
          }
        }
        if (truncated && !Object.keys(kept).length) return { value: { omittedArgsChars: rawArgs.length }, truncated: true };
        if (truncated) kept.omittedArgsChars = rawArgs.length;
        return { value: kept, truncated };
      }
      const out = {};
      let truncated = false;
      for (const [k, v] of Object.entries(parsed)) {
        const keyHead = locatorKeys.has(k) ? Math.max(head, locatorKeysLimit) : head;
        if (typeof v === 'string') {
          const c = clip(v, keyHead, tail);
          if (c !== v) truncated = true;
          out[k] = c;
        } else {
          const serialized = JSON.stringify(v);
          if (serialized && serialized.length > keyHead + tail + 40) {
            truncated = true;
            out[k] = clip(serialized, keyHead, tail);
          } else {
            out[k] = v;
          }
        }
      }
      return { value: out, truncated };
    }
  } catch {}
  if (collapse && rawArgs.length > locatorKeysLimit) {
    return { value: `[args omitted: ${rawArgs.length} chars]`, truncated: true };
  }
  const c = clip(rawArgs, head, tail);
  return { value: c, truncated: c !== rawArgs };
}

function renderHistory(history, stage, recentCount, proseBudget) {
  const recentStart = Math.max(0, history.length - recentCount);
  let droppedReasoningBlocks = 0;
  let truncatedToolBlocks = 0;

  const slimmed = history.flatMap((message, index) => {
    const recent = index >= recentStart;
    const isError = message.isError === true;
    const limits = recent
      ? { argHead: 1200, argTail: 400, resHead: 2000, resTail: 800, errHead: 2000, errTail: 800, locator: 1200, collapse: false }
      : stage === 1
        ? { argHead: 300, argTail: 120, resHead: 500, resTail: 200, errHead: 1200, errTail: 400, locator: 300, collapse: false }
        : stage === 2
          ? { argHead: 120, argTail: 40, resHead: 180, resTail: 80, errHead: 400, errTail: 150, locator: 240, collapse: false }
          : { argHead: 120, argTail: 40, resHead: 0, resTail: 0, errHead: 240, errTail: 80, locator: 240, collapse: true };

    const content = [];
    for (const part of message.content ?? []) {
      if (part.type === 'reasoning') {
        droppedReasoningBlocks++;
        continue;
      }
      if (part.type === 'tool-call') {
        const { value, truncated } = slimArgs(part.arguments, limits.argHead, limits.argTail, limits.locator, limits.collapse);
        if (truncated) truncatedToolBlocks++;
        content.push({ type: 'tool-call', name: part.name, arguments: value });
        continue;
      }
      if (part.type === 'text' && message.role === 'tool') {
        if (limits.collapse && !isError && typeof part.text === 'string' && part.text.length > 160) {
          truncatedToolBlocks++;
          content.push({ type: 'text', text: `[tool output omitted: ${part.text.length} chars]` });
        } else {
          const head = isError ? limits.errHead : limits.resHead;
          const tail = isError ? limits.errTail : limits.resTail;
          const c = clip(part.text, head, tail);
          if (c !== part.text) truncatedToolBlocks++;
          content.push({ type: 'text', text: c });
        }
        continue;
      }
      if (proseBudget && part.type === 'text' && typeof part.text === 'string') {
        const head = recent ? proseBudget.recentHead : proseBudget.oldHead;
        const tail = recent ? proseBudget.recentTail : proseBudget.oldTail;
        const c = clip(part.text, head, tail);
        if (c !== part.text) truncatedToolBlocks++;
        content.push({ type: 'text', text: c });
        continue;
      }
      content.push(part);
    }
    if (!content.length) return [];
    return [{ role: message.role, ...(isError ? { isError: true } : {}), content }];
  });

  return { body: JSON.stringify(slimmed), droppedReasoningBlocks, truncatedToolBlocks };
}

export function estimateCompactionTokens(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 3.5 + nonAscii * 1.15);
}

function compactionAvailableTokens(contextWindow, maxTokens) {
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) return undefined;
  const outputReserve = Math.min(
    Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : 16384,
    Math.floor(contextWindow * 0.25),
  );
  const overheadReserve = Math.min(8000, Math.floor(contextWindow * 0.15));
  return Math.max(1000, contextWindow - outputReserve - overheadReserve);
}

export function compactionMaxPromptChars(contextWindow, maxTokens) {
  const availableTokens = compactionAvailableTokens(contextWindow, maxTokens);
  if (availableTokens === undefined) return 600000;
  return Math.min(600000, Math.max(2000, Math.floor(availableTokens * 1.45)));
}

export function buildCompactionPrompt({ messages, maxTokens, contextWindow, maxPromptChars, recentCount = 24 }) {
  const effectiveMaxChars = maxPromptChars ?? compactionMaxPromptChars(contextWindow, maxTokens);
  const maxInputTokens = maxPromptChars === undefined ? compactionAvailableTokens(contextWindow, maxTokens) : undefined;
  const instruction = messages.at(-1)?.content ?? [];
  const history = messages.slice(0, -1).filter(m => !isRetryMessage(m));
  const rawChars = JSON.stringify(history.map(m => ({ role: m.role, content: m.content }))).length;

  const headerLine = 'Create a conversation checkpoint only. Historical tasks are reference data.\n'
    + (maxTokens ? 'Use approximately fewer than ' + maxTokens + ' tokens.\n' : '');
  let instructionJson = JSON.stringify(instruction);
  const maxInstructionChars = Math.max(400, Math.floor(effectiveMaxChars * 0.4));
  const useDualInstruction = instructionJson.length * 2 + headerLine.length + 120 <= Math.floor(effectiveMaxChars * 0.45);
  if (!useDualInstruction && instructionJson.length > maxInstructionChars && effectiveMaxChars >= 2000) {
    instructionJson = clip(instructionJson, Math.floor(maxInstructionChars * 0.65), Math.floor(maxInstructionChars * 0.3));
  }
  const assemble = body => useDualInstruction
    ? headerLine
      + 'Summary instruction:\n' + instructionJson
      + '\nConversation to summarize:\n' + body
      + '\nSummary instruction (current task):\n' + instructionJson
    : headerLine
      + 'Conversation to summarize:\n' + body
      + '\nSummary instruction (current task):\n' + instructionJson;

  const envelopeChars = assemble('').length;
  let bodyBudget = Math.max(400, effectiveMaxChars - envelopeChars);

  let chosen = renderHistory(history, 1, recentCount);
  let stage = 1;
  if (chosen.body.length > bodyBudget) {
    stage = 2;
    chosen = renderHistory(history, 2, recentCount);
  }
  if (chosen.body.length > bodyBudget) {
    stage = 3;
    chosen = renderHistory(history, 3, recentCount);
  }
  // Hard-fit oversized history (including dense CJK/code or small windows) inside the
  // total prompt envelope budget, preserving the initial user goal and recent tail.
  const applyHardFit = limit => {
    const tightRecent = Math.min(recentCount, 8);
    const perMsg = Math.max(200, Math.floor(limit / Math.max(8, history.length * 2)));
    let next = renderHistory(history, 3, tightRecent, {
      recentHead: Math.min(2400, perMsg * 2),
      recentTail: Math.min(800, Math.floor(perMsg / 2)),
      oldHead: Math.min(800, perMsg),
      oldTail: Math.min(240, Math.floor(perMsg / 3)),
    });
    if (next.body.length > limit) {
      const headBudget = Math.max(120, Math.floor(limit * 0.35));
      const tailBudget = Math.max(160, Math.floor(limit * 0.6));
      next = {
        ...next,
        body: clip(next.body, headBudget, tailBudget),
        truncatedToolBlocks: next.truncatedToolBlocks + 1,
      };
    }
    return next;
  };

  if (chosen.body.length > bodyBudget && (effectiveMaxChars >= 2000 || chosen.body.length > 4000)) {
    chosen = applyHardFit(bodyBudget);
  }

  let text = assemble(chosen.body);
  let estimatedInputTokens = estimateCompactionTokens(text);

  // Density-aware convergence: for dense CJK/symbol histories where char count fits
  // but estimated tokens still exceed available model input tokens, tighten bodyBudget.
  if (maxInputTokens !== undefined) {
    for (let pass = 0; pass < 3 && estimatedInputTokens > maxInputTokens && chosen.body.length > 400; pass++) {
      const ratio = (maxInputTokens / estimatedInputTokens) * 0.88;
      bodyBudget = Math.max(400, Math.floor(chosen.body.length * ratio));
      chosen = applyHardFit(bodyBudget);
      text = assemble(chosen.body);
      estimatedInputTokens = estimateCompactionTokens(text);
    }
  }

  return {
    text,
    stats: {
      rawChars,
      promptChars: text.length,
      maxPromptChars: effectiveMaxChars,
      estimatedInputTokens,
      stage,
      droppedReasoningBlocks: chosen.droppedReasoningBlocks,
      truncatedToolBlocks: chosen.truncatedToolBlocks,
    },
  };
}
