import { ProviderError } from './provider.js';
const num = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
const str = v => typeof v === 'string' ? v : null;

export function sanitizeUsageCache(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) return null;
  if (!Number.isFinite(raw.updatedAt) || raw.updatedAt <= 0) return null;
  if (!raw.accounts || typeof raw.accounts !== 'object' || Array.isArray(raw.accounts)) return null;
  const accounts = {};
  for (const [id, entry] of Object.entries(raw.accounts)) {
    if (typeof id !== 'string' || !id || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (!Number.isFinite(entry.fetchedAt) || entry.fetchedAt <= 0) continue;
    const data = entry.data;
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.meters)) continue;
    const meters = [];
    for (const m of data.meters) {
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.key !== 'string' || !m.key || typeof m.unit !== 'string') continue;
      meters.push({
        key: m.key, label: typeof m.label === 'string' ? m.label : m.key, unit: m.unit,
        used: num(m.used), limit: num(m.limit), remaining: num(m.remaining), percent: num(m.percent),
      });
    }
    if (!meters.length) continue;
    accounts[id] = {
      fetchedAt: entry.fetchedAt,
      data: { membership: str(data.membership), periodStart: str(data.periodStart), periodEnd: str(data.periodEnd), meters },
    };
  }
  if (!Object.keys(accounts).length) return null;
  return { version: 1, updatedAt: raw.updatedAt, accounts };
}

const day = 86400000;
// Calendar days in the desktop timezone, including DST and leap years.
function serial(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / day;
}

export function cycleProgress(now = new Date(), period) {
  if (period?.periodStart && period?.periodEnd) {
    const startMs = Date.parse(period.periodStart);
    const endMs = Date.parse(period.periodEnd);
    const nowMs = now.getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs && nowMs >= startMs - day && nowMs <= endMs + day) {
      const startDate = new Date(startMs);
      const endDate = new Date(endMs);
      const days = Math.max(1, serial(endDate) - serial(startDate));
      const elapsed = Math.max(0, Math.min(days, serial(now) - serial(startDate)));
      return { elapsed, days, percent: elapsed * 100 / days, cycle: startMs };
    }
  }
  const month = now.getMonth() - Number(now.getDate() < 23);
  const start = new Date(now.getFullYear(), month, 23);
  const end = new Date(now.getFullYear(), month + 1, 23);
  const elapsed = serial(now) - serial(start);
  const days = serial(end) - serial(start);
  return { elapsed, days, percent: elapsed * 100 / days, cycle: start.getTime() };
}

function meter(row, key) {
  return row.account.status === 'ready' && row.account.data?.meters.find(item => item.key === key && Number.isFinite(item.percent));
}

export function totals(rows) {
  return ['auto', 'api', 'onDemand'].map(key => {
    const items = rows.map(row => meter(row, key)).filter(Boolean);
    const weighted = items.length > 0 && items.every(item => item.unit === 'usd' && item.limit > 0 && Number.isFinite(item.used));
    const sum = field => items.reduce((value, item) => value + item[field], 0);
    const percent = !items.length ? null : weighted ? 100 * sum('used') / sum('limit') : sum('percent') / items.length;
    const amounts = rows.filter(row => row.account.status === 'ready').map(row => row.account.data?.meters.find(item =>
      item.key === key && item.unit === 'usd' && Number.isFinite(item.used))).filter(Boolean);
    const amountSum = field => amounts.reduce((value, item) => value + item[field], 0);
    const money = amounts.length ? {
      used: amountSum('used'),
      limit: amounts.every(item => Number.isFinite(item.limit)) ? amountSum('limit') : null,
      remaining: amounts.every(item => Number.isFinite(item.remaining) || Number.isFinite(item.limit))
        ? amounts.reduce((value, item) => value + (Number.isFinite(item.remaining) ? item.remaining : Math.max(0, item.limit - item.used)), 0)
        : null,
      count: amounts.length, total: rows.length,
    } : null;
    return { key, percent, weighted, count: items.length, total: rows.length, money };
  });
}

// SDK model variants share the base model's usage pool. Pattern-based matching
// automatically routes future Cursor Auto, Composer, and Grok models to the 'auto' pool.
const cursorQuotaPattern = /^(?:default|auto(?:$|[-_])|composer(?:$|[-_])|grok(?:$|[-_]))/i;
export function quotaCategory(model) {
  const id = String(model ?? '').split('@')[0].trim().toLowerCase();
  return cursorQuotaPattern.test(id) ? 'auto' : 'api';
}

export function rank(rows, current, threshold, category = 'api') {
  const plan = rows.filter(row => meter(row, category) && meter(row, category).percent < 100);
  const demand = row => meter(row, 'onDemand')?.percent ?? Infinity;
  plan.sort((a, b) => meter(a, category).percent - meter(b, category).percent || demand(a) - demand(b) || Number(b.id === current) - Number(a.id === current));
  rows = rows.filter(row => !plan.includes(row));
  const known = rows.filter(row => meter(row, 'onDemand')).sort((a, b) => meter(a, 'onDemand').percent - meter(b, 'onDemand').percent);
  const sticky = known.find(row => row.id === current && meter(row, 'onDemand').percent < threshold);
  return [...plan, ...(sticky ? [sticky] : []), ...known.filter(row => row !== sticky), ...rows.filter(row => !known.includes(row)).sort((a, b) => Number(b.id === current) - Number(a.id === current))];
}

function resolveCooldownDuration(code, defaultDurations, meta, nowMs) {
  const fallback = defaultDurations[code];
  if (!fallback) return 0;
  if (code === 'CURSOR_RATE_LIMITED' && meta) {
    if (Number.isSafeInteger(meta.retryAfterMs) && meta.retryAfterMs > 0) {
      return Math.max(15000, Math.min(900000, meta.retryAfterMs));
    }
    if (Number.isSafeInteger(meta.rateLimit?.reset) && meta.rateLimit.reset > 0) {
      const deltaMs = meta.rateLimit.reset * 1000 - nowMs;
      if (deltaMs > 0) return Math.max(15000, Math.min(900000, deltaMs));
    }
  }
  return fallback;
}

export function createPool({ accounts, resolve, catalog, now = () => new Date(), interval = () => 5, loadDefaults = () => ({}), saveDefaults = () => {}, loadUsageCache = () => null, saveUsageCache = () => {}, onModelsChanged = () => {} }) {
  const cooldownDurations = { CURSOR_RATE_LIMITED: 300000, CURSOR_AUTH_FAILED: 600000 };
  let lastAttempt = 0, snapshot, snapshotVersion = 0, pending, timer, stopped = false, selected, manual = false, warning = '';
  let saved = loadDefaults();
  const loaded = sanitizeUsageCache(loadUsageCache());
  const cachedAccounts = new Map(
    Object.entries(loaded?.accounts ?? {}).map(([id, entry]) => [id, {
      status: 'ready', data: entry.data, error: null, checkedAt: entry.fetchedAt, fetchedAt: entry.fetchedAt,
    }]),
  );
  let lastSavedAt = loaded?.updatedAt ?? null;
  const initialRows = accounts.list();
  if (loaded && initialRows.length > 0 && initialRows.every(row => cachedAccounts.has(row.id)) && loaded.updatedAt <= now().getTime()) {
    lastAttempt = loaded.updatedAt;
  }
  const sessions = new Map();
  const cooldowns = new Map();
  const controller = new AbortController();
  const sticky = new Map();
  const isCoolingDown = ref => {
    const entry = cooldowns.get(ref);
    if (!entry) return false;
    if (entry.until <= now().getTime()) { cooldowns.delete(ref); return false; }
    return true;
  };
  function reportFailure(ref, code, meta) {
    const nowMs = now().getTime();
    const duration = resolveCooldownDuration(code, cooldownDurations, meta, nowMs);
    if (typeof ref !== 'string' || !ref || !duration) return;
    cooldowns.set(ref, { code, until: nowMs + duration });
  }
  function activePeriod() {
    const rows = snapshot ? [...snapshot.byId.values()] : [...cachedAccounts.values()].map(account => ({ account }));
    const ready = rows.find(row => row.account?.data?.periodStart && row.account?.data?.periodEnd);
    return ready?.account?.data;
  }
  const canonicalId = model => {
    const raw = typeof model === 'string' ? model.split('@')[0] : '';
    return snapshot?.aliasToId?.get(raw) ?? raw;
  };
  function orderedCandidates(modelId) {
    const canonical = canonicalId(modelId);
    const rows = accounts.list();
    const valid = new Set(rows.map(row => row.id));
    const list = [];
    const push = id => { if (id && valid.has(id) && !list.includes(id)) list.push(id); };
    if (canonical && snapshot?.rankedByModel?.has(canonical)) {
      for (const ref of snapshot.rankedByModel.get(canonical)) push(ref);
      return list;
    }
    push(canonical ? saved?.[canonical] : undefined);
    push(rows.find(row => row.active)?.id);
    for (const row of rows) push(row.id);
    return list;
  }
  const minutes = () => Math.max(1, Math.min(1440, Math.round(Number(interval()) || 5)));
  const active = () => selected;
  const info = () => ({ cycle: cycleProgress(now(), activePeriod()), warning, manual, refreshMinutes: minutes(), updatedAt: snapshot?.updatedAt ?? lastSavedAt ?? null });
  const placeholder = row => ({ ...row, account: { status: 'pending', data: null, checkedAt: null, fetchedAt: null } });
  function view() {
    const rows = accounts.list().map(meta => {
      const live = snapshot?.byId.get(meta.id);
      if (live) return live;
      const cached = cachedAccounts.get(meta.id);
      if (cached) return { ...meta, keyHint: meta.keyHint ?? '已缓存', account: cached };
      return placeholder(meta);
    });
    return { accounts: rows, totals: snapshot?.totals ?? (rows.some(row => row.account.status === 'ready') ? totals(rows) : []) };
  }
  async function rebuild() {
    const { accounts: rawRows } = await accounts.all(true);
    const rows = rawRows.map(row => {
      if (row.account?.data || !cachedAccounts.has(row.id)) return row;
      const prior = cachedAccounts.get(row.id);
      return {
        ...row,
        account: {
          ...row.account,
          data: prior.data,
          fetchedAt: row.account?.fetchedAt ?? prior.fetchedAt,
        },
      };
    });
    const candidates = new Map();
    let next = 0;
    async function collect() {
      while (next < rows.length && !stopped) {
        const row = rows[next++];
        const key = await resolve(row.id);
        if (!key) continue;
        let models;
        try { models = await catalog(key, controller.signal); } catch (error) {
          const old = snapshot?.candidates.get(row.id);
          if (error.code !== 'CURSOR_AUTH_FAILED' && old?.key === key) models = old.models;
        }
        if (models) candidates.set(row.id, { ref: row.id, key, models });
      }
    }
    await Promise.all([collect(), collect()]);
    if (stopped) return;
    const periodFromRows = rows.find(row => row.account?.data?.periodStart && row.account?.data?.periodEnd)?.account?.data;
    const progress = cycleProgress(now(), periodFromRows);
    const union = new Map();
    const aliasToId = new Map();
    const byModel = new Map();
    const rankedByModel = new Map();
    const rankedRows = rows.map(row => row.account.data && row.account.status !== 'ready' ? { ...row, account: { ...row.account, status: 'ready' } } : row);
    for (const candidate of candidates.values()) {
      for (const model of candidate.models) {
        union.set(model.id, model);
        for (const alias of model.aliases ?? []) {
          if (typeof alias === 'string' && alias && !aliasToId.has(alias)) aliasToId.set(alias, model.id);
        }
      }
    }
    for (const id of union.keys()) {
      const eligible = rankedRows.filter(row => candidates.get(row.id)?.models.some(model => model.id === id));
      const prior = sticky.get(id);
      const category = quotaCategory(id);
      const sorted = rank(eligible, prior?.cycle === progress.cycle ? prior.ref : undefined, progress.percent, category);
      rankedByModel.set(id, sorted.map(row => row.id));
      const [best] = sorted;
      if (!best) continue;
      const plan = meter(best, category), usage = meter(best, 'onDemand');
      const demand = !(plan && plan.percent < 100);
      const note = !demand ? '' : !usage ? '个人按需用量未知。' : usage.percent >= progress.percent ? '已达今日软上限，继续使用占比最低的可用账号。' : '';
      byModel.set(id, { ...candidates.get(best.id), note, demand, cycle: progress.cycle });
    }
    const nextDefaults = Object.fromEntries([...byModel].map(([id, choice]) => [id, choice.ref]));
    if (Object.keys(nextDefaults).length && JSON.stringify(nextDefaults) !== JSON.stringify(saved)) {
      try {
        saveDefaults(nextDefaults);
        saved = nextDefaults;
      } catch {
        warning = '无法保存下次启动的默认账号。';
      }
    }
    const updatedAt = now().getTime();
    const activeIds = new Set(accounts.list().map(row => row.id));
    for (const id of cachedAccounts.keys()) if (!activeIds.has(id)) cachedAccounts.delete(id);
    let hasFreshReady = false;
    for (const row of rows) {
      if (row.account?.status === 'ready' && row.account?.data) {
        hasFreshReady = true;
        const fetchedAt = row.account.fetchedAt ?? updatedAt;
        cachedAccounts.set(row.id, {
          status: 'ready', data: row.account.data, error: null, checkedAt: fetchedAt, fetchedAt,
        });
      }
    }
    if (hasFreshReady) {
      lastSavedAt = updatedAt;
      try {
        const payload = sanitizeUsageCache({
          version: 1,
          updatedAt,
          accounts: Object.fromEntries([...cachedAccounts].map(([id, entry]) => [id, { fetchedAt: entry.fetchedAt, data: entry.data }])),
        });
        if (payload) saveUsageCache(payload);
      } catch {}
    }
    const models = [...union.values()];
    const fingerprint = rows => JSON.stringify(rows?.slice().sort((a, b) => a.id.localeCompare(b.id)));
    const changed = fingerprint(snapshot?.models ?? []) !== fingerprint(models);
    snapshotVersion++;
    snapshot = { version: snapshotVersion, byModel, rankedByModel, aliasToId, candidates, models, byId: new Map(rows.map(row => [row.id, row])), totals: totals(rows), updatedAt };
    if (changed) onModelsChanged();
  }
  function refresh() {
    if (!pending && !stopped) {
      lastAttempt = now().getTime();
      pending = rebuild().finally(() => { pending = undefined; });
    }
    return pending;
  }
  function start() {
    const tick = async () => {
      const rows = accounts.list();
      const missing = rows.some(row => !snapshot?.byId.has(row.id) && !cachedAccounts.has(row.id));
      const elapsed = now().getTime() - lastAttempt;
      const due = !lastAttempt || elapsed < 0 || elapsed >= minutes() * 60000;
      try { if (missing || due) await refresh(); } catch { warning = '后台刷新失败，继续使用已有结果。'; }
      if (!stopped) { timer = setTimeout(tick, Math.min(60000, Math.max(1, lastAttempt + minutes() * 60000 - now().getTime()))); timer.unref?.(); }
    };
    void tick();
  }
  function close() { stopped = true; clearTimeout(timer); controller.abort(); }
  function effectiveRow(ref) {
    const live = snapshot?.byId.get(ref);
    const row = live ?? (cachedAccounts.has(ref) ? { id: ref, account: cachedAccounts.get(ref) } : undefined);
    const data = row?.account?.data;
    if (!data || !Array.isArray(data.meters) || !data.meters.length) return row;
    // Any quota snapshot (cold disk cache, poll-error fallback, or stale snapshot)
    // whose billing cycle has already ended is invalidated so accounts cannot stay
    // permanently locked out across cycle rollovers.
    const periodEndMs = data.periodEnd ? Date.parse(data.periodEnd) : NaN;
    if (Number.isFinite(periodEndMs) && periodEndMs <= now().getTime()) {
      return { ...row, account: { ...row.account, data: null } };
    }
    if (row.account.status !== 'ready') {
      return { ...row, account: { ...row.account, status: 'ready' } };
    }
    return row;
  }
  function classifyQuota(ref, modelId) {
    const row = effectiveRow(ref);
    const data = row?.account?.data;
    if (!row || row.account?.status !== 'ready' || !data || !Array.isArray(data.meters) || !data.meters.length) {
      return 'unknown';
    }
    const category = quotaCategory(modelId);
    const included = data.meters.find(item => item.key === category && Number.isFinite(item.percent));
    if (included && included.percent < 100) return 'included_available';
    const rawOnDemand = data.meters.find(item => item.key === 'onDemand');
    if (rawOnDemand) {
      const capOrRemainingExhausted =
        (Number.isFinite(rawOnDemand.limit) && rawOnDemand.limit <= 0) ||
        (Number.isFinite(rawOnDemand.remaining) && rawOnDemand.remaining <= 0) ||
        (Number.isFinite(rawOnDemand.percent) && rawOnDemand.percent >= 100);
      if (!capOrRemainingExhausted) return 'ondemand_available';
      if (!included || included.percent >= 100) return 'hard_exhausted';
    }
    if (included && included.percent >= 100) return 'hard_exhausted';
    return 'unknown';
  }
  function supportsCandidate(ref, binding) {
    if (typeof binding?.supportsSelection !== 'function') return true;
    const cand = snapshot?.candidates.get(ref);
    if (!cand?.models?.length) return true;
    try { return Boolean(binding.supportsSelection(cand.models)); } catch { return false; }
  }
  function orderedEligibleCandidates(id, binding) {
    const all = orderedCandidates(id);
    if (typeof binding?.supportsSelection !== 'function') return all;
    const capable = all.filter(ref => supportsCandidate(ref, binding));
    return capable.length ? capable : all;
  }
  function canKeepBoundAccount(bound, best, modelId) {
    if (!bound) return false;
    const boundState = classifyQuota(bound, modelId);
    if (boundState === 'hard_exhausted') return false;
    if (!best || bound === best) return true;
    const bestState = classifyQuota(best, modelId);
    // Preserve Included > onDemand priority: if best still has Included quota (<100%)
    // while bound does not (exhausted to onDemand or unknown), switch to best.
    if (bestState === 'included_available' && boundState !== 'included_available') {
      return false;
    }
    return true;
  }
  function bestAvailable(candidates, modelId) {
    let fallback;
    for (const ref of candidates) {
      const quota = classifyQuota(ref, modelId);
      if (quota === 'included_available') return ref;
      if (quota !== 'hard_exhausted') fallback ??= ref;
    }
    return fallback;
  }
  function plannedRef(model, binding) {
    const rows = accounts.list();
    const id = canonicalId(model);
    if (manual) return rows.find(row => row.id === selected)?.id ?? rows.find(row => row.active)?.id ?? rows[0]?.id;
    const candidates = orderedEligibleCandidates(id, binding);
    const ready = candidates.filter(ref => !isCoolingDown(ref));
    const best = bestAvailable(ready, id) ?? ready[0] ?? candidates[0];
    const bound = binding?.nativeReusable ? binding?.sessionAccountRef : undefined;
    if (bound && candidates.includes(bound) && supportsCandidate(bound, binding) && !isCoolingDown(bound) && canKeepBoundAccount(bound, best, id)) {
      return bound;
    }
    return best;
  }
  function assertAccountPresent(ref) {
    if (stopped) throw new ProviderError('DISPOSED', 'Account pool closed');
    if (!accounts.list().some(row => row.id === ref)) {
      throw new ProviderError('MISSING_CREDENTIAL', '当前账号密钥已移除。');
    }
  }
  const routeChanged = () => new ProviderError('ACCOUNT_ROUTE_CHANGED', '当前账号池状态已变更，请重试。');

  function checkedRoute(ref, key, assertDecision) {
    const original = snapshot?.candidates.get(ref);
    const models = original?.key === key ? original.models : undefined;
    return {
      ref,
      key,
      models,
      assertCurrent() {
        assertDecision();
        const current = snapshot?.candidates.get(ref);
        if (current === original) return;
        if ((!current && original) || (current && current.key !== key) ||
            (models && JSON.stringify(current?.models) !== JSON.stringify(models))) {
          throw routeChanged();
        }
      },
    };
  }

  function assertAutomaticQuota(ref, model, preview, pinned) {
    if (!pinned && !preview && !manual && classifyQuota(ref, canonicalId(model)) === 'hard_exhausted') {
      throw new ProviderError('CURSOR_RATE_LIMITED', '当前可用账号的套餐与按量额度均已达到上限，请等待额度重置或切换可用账号。');
    }
  }

  async function route(model, signal, pinned, preview = false, sessionId, binding) {
    for (let pass = 0; pass < 3; pass++) {
      signal?.throwIfAborted();
      binding?.assertRequestCurrent?.();
      const ref = pinned ?? plannedRef(model, binding);
      assertAccountPresent(ref);
      assertAutomaticQuota(ref, model, preview, pinned);
      const key = await resolve(ref);
      signal?.throwIfAborted();
      binding?.assertRequestCurrent?.();
      if (!pinned && plannedRef(model, binding) !== ref) continue;
      assertAccountPresent(ref);
      assertAutomaticQuota(ref, model, preview, pinned);
      if (!key) throw new ProviderError('MISSING_CREDENTIAL', '当前账号尚未保存密钥。');
      const assertCurrent = () => {
        binding?.assertRequestCurrent?.();
        assertAccountPresent(ref);
        if (!pinned && plannedRef(model, binding) !== ref) throw routeChanged();
        assertAutomaticQuota(ref, model, preview, pinned);
      };
      const id = canonicalId(model);
      const best = snapshot?.byModel.get(id);
      if (!pinned && !preview && !manual) {
        selected = ref;
        const boundKept = Boolean(binding?.nativeReusable && binding?.sessionAccountRef === ref && best?.ref && ref !== best.ref);
        warning = boundKept ? '' : (best?.note ?? (cachedAccounts.has(ref) ? '' : '暂用当前账号，等待后台更新账号池。'));
        if (!boundKept) {
          if (best?.demand) sticky.set(id, { ref, cycle: best.cycle });
          else sticky.delete(id);
        }
      }
      if (sessionId && !preview) { sessions.delete(sessionId); sessions.set(sessionId, { ref, model: id, time: now().getTime() }); if (sessions.size > 512) sessions.delete(sessions.keys().next().value); }
      return checkedRoute(ref, key, assertCurrent);
    }
    throw routeChanged();
  }
  async function models(signal) {
    if (snapshot?.models.length) return snapshot.models;
    const row = accounts.list().find(item => item.active) ?? accounts.list()[0];
    return row ? catalog(await resolve(row.id), signal) : [];
  }
  function choose(id) { if (id) cooldowns.delete(id); selected = id; manual = Boolean(id); warning = ''; }
  async function failover(model, signal, excludeRefs, sessionId, binding) {
    const skip = new Set(excludeRefs instanceof Set ? excludeRefs : excludeRefs ? [excludeRefs] : []);
    const nextFallback = () => {
      if (manual || stopped) return undefined;
      const id = canonicalId(model);
      const eligible = orderedEligibleCandidates(id, binding).filter(ref =>
        !skip.has(ref) && !isCoolingDown(ref) && supportsCandidate(ref, binding),
      );
      return bestAvailable(eligible, id);
    };
    let staleDecisions = 0;
    while (staleDecisions < 3) {
      signal?.throwIfAborted();
      binding?.assertRequestCurrent?.();
      const ref = nextFallback();
      if (!ref) return undefined;
      const key = await resolve(ref);
      signal?.throwIfAborted();
      binding?.assertRequestCurrent?.();
      if (!key) { skip.add(ref); continue; }
      if (nextFallback() !== ref) { staleDecisions++; continue; }
      const assertCurrent = () => {
        binding?.assertRequestCurrent?.();
        assertAccountPresent(ref);
        if (nextFallback() !== ref) throw routeChanged();
      };
      selected = ref;
      warning = '已自动切换至备用可用账号。';
      if (sessionId) { sessions.delete(sessionId); sessions.set(sessionId, { ref, model: canonicalId(model), time: now().getTime() }); if (sessions.size > 512) sessions.delete(sessions.keys().next().value); }
      return checkedRoute(ref, key, assertCurrent);
    }
    return undefined;
  }
  function defaults() {
    const ids = snapshot?.models.map(model => model.id) ?? Object.keys(saved ?? {});
    return Object.fromEntries(ids.map(id => [id, plannedRef(id) ?? null]));
  }
  return { route, active, info, choose, models, refresh, view, start, close, plannedRef, canonicalId, defaults, reportFailure, failover, session: id => sessions.get(id) };
}
