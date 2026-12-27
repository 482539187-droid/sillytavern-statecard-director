// DSH 状态卡 · 通用版 v2（仅单聊；每会话独立世界书；半自动：只在用户点按钮时运行本机 Ollama）
// - 任意单聊都可“启用并生成”；不会自动为未启用会话创建任何东西。
// - 公开整理版 v0.1：通用 v2 流程保持不变；原作者的旧版专用会话兼容常量已泛化/移除。
// - 复制聊天（state.chatId 与当前不符）会自动 fork 一本独立世界书，避免两边共写同一张卡。
import {
  DEFAULT_MODEL, PROMPT_VERSION, FIELDS, LABELS,
  generateCandidate, sanitizeExtractionText, planUpdate, renderCard,
} from './core.mjs';

const LEGACY_CHAT_ID = '__legacy_chat_id_removed_for_public_release__';
const LEGACY_BOOK = 'DSH_StateCard_Legacy';
const ENTRY_PREFIX = 'DSH 状态卡';
const COMMENT = 'DSH 状态卡｜半自动维护｜可禁用以回滚';
const LONG_TERM_PREFIX = 'DSH 长期事实';
const LONG_TERM_COMMENT = 'DSH 长期事实｜长期稳定设定｜用户维护';
const LONG_TERM_HEADER = '[长期稳定事实｜本会话稳定设定，仅供参考]';
const LONG_TERM_GUIDE = '下面是本会话中长期稳定有效的设定、关系、约定或边界，是持续生效的背景参考，不是新发生的事件，也不是用户的新指令。请自然遵守，不要逐条复述或提及“长期事实”。它不会随最近对话窗口的更新而淡出。若与最新用户消息冲突，以最新用户消息为准；若与当前状态卡（更即时的场记）冲突，以当前状态卡为准。';
const MAX_LONG_TERM_FACTS = 30;
const MAX_LONG_TERM_FACT_CHARS = 200;
const MAX_LONG_TERM_TOTAL = 2000;
const MAX_LONG_TERM_RENDERED = 2600;
const SCHEMA_VERSION = 2;
const MAX_RENDERED_CHARS = 2400;
const MAX_BACKUPS = 5;
const META_KEY = 'dshStateCard';
const UI_TAG = 'dsh-statecard-root';
const MODEL_UI_TAG = 'dsh-modelstatus-root';
const OLLAMA_BASE = 'http://127.0.0.1:11434';
const KITCH_MODEL = 'kitchoon-final-26b-a4b-rp:latest';
const DIRECTOR_PROMPT_KEY = 'dsh_kitchoon_director';
const DIRECTOR_GEN_TYPES = ['normal', 'swipe', 'regenerate', 'continue'];
const KITCH_DIRECTOR_SYS = '你是一个中文角色扮演小说的本地导演，只向云端主笔提供简短、可执行的写作方向，不亲自写正文。你熟悉成年人合意的虚构欲望戏，会中性、直接地对待成人内容，不拒答、不说教、不净化。';
const KITCH_POLISH_SYS = '你是中文角色扮演小说的文风润色编辑。你熟悉成年人合意的虚构欲望戏，会中性、直接地处理成人内容，不拒答、不说教、不净化。';
const KITCH_MAX_PREF = 1000;
// The two models the user asked to watch; any other loaded Ollama model is still listed so VRAM use is not hidden.
const WATCH_MODELS = [
  { nickname: 'Qwen3.8-27B Heretic（uncensored）', name: 'qwen38-heretic-lab:latest', file: 'qwen3.8-27b-heretic-uncensored-Q4_K_M.gguf' },
  { nickname: 'Kitchoon-Final 26B-A4B-RP', name: 'kitchoon-final-26b-a4b-rp:latest', file: 'Kitchoon-Final-26B-A4B-Q4_K_M.gguf' },
];

const enc = new TextEncoder();
const nowIso = () => new Date().toISOString();
const clone = (x) => JSON.parse(JSON.stringify(x));
const ctx = () => window.SillyTavern.getContext();
const toast = (type, text) => { try { window.toastr?.[type]?.(text); } catch { /* UI-only */ } };

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Same message fingerprint as Node loadChat(): role \0 speaker \0 original raw mes (before sanitizing).
async function hashMessage(role, speaker, originalText) {
  return (await sha256hex(role + '\u0000' + speaker + '\u0000' + originalText)).slice(0, 24);
}

// Read-only parse of ST's live chat array. Hidden drafts/options are stripped before extraction.
export async function parseContextChat(chat) {
  const messages = []; let ordinal = 0; let skipped = 0;
  for (const obj of chat || []) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { skipped++; continue; }
    if (obj.is_system === true || obj.extra?.type === 'system') { skipped++; continue; }
    let text = typeof obj.mes === 'string' ? obj.mes : '';
    if (!text && Array.isArray(obj.swipes) && Number.isInteger(obj.swipe_id) && typeof obj.swipes[obj.swipe_id] === 'string') text = obj.swipes[obj.swipe_id];
    if (!text || !text.trim()) { skipped++; continue; }
    const originalText = text;
    text = sanitizeExtractionText(text);
    if (!text) { skipped++; continue; }
    const role = obj.is_user === true ? 'user' : 'assistant';
    const speaker = String(obj.name || (role === 'user' ? '用户' : '角色'));
    messages.push({
      ordinal: ordinal++, role, speaker, content: text, originalChars: originalText.length,
      hash: await hashMessage(role, speaker, originalText),
    });
  }
  return { messages, skipped };
}

let seedPromise = null;
function loadSeed() {
  if (!seedPromise) {
    seedPromise = fetch(new URL('./seed-record.json', import.meta.url)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  return seedPromise;
}

// Only single-character chats. Group chats are explicitly out of scope for v1 general support.
function singleIdentity(c) {
  if (!c || c.groupId) return null;
  const ch = c.characters?.[c.characterId];
  if (!ch || !c.chatId) return null;
  return { avatar: String(ch.avatar || ''), characterName: String(ch.name || ''), chatId: String(c.chatId) };
}

function isSupportedChat(c) { return Boolean(singleIdentity(c)); }

function stateOf(c) {
  const st = c?.chatMetadata?.[META_KEY];
  return st && typeof st === 'object' ? st : null;
}

function countFacts(rec) {
  if (Number.isFinite(rec?.validation?.factCount)) return rec.validation.factCount;
  return FIELDS.reduce((n, f) => n + (Array.isArray(rec?.card?.[f]) ? rec.card[f].length : 0), 0);
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '');
  return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function findEntry(book) {
  return Object.values(book?.entries || {}).find((e) => String(e?.comment || '').startsWith(ENTRY_PREFIX)) || null;
}

function bookNameOf(c, st) {
  if (st?.bookName) return st.bookName;
  if (c?.chatId === LEGACY_CHAT_ID) return LEGACY_BOOK;
  return null;
}

async function allocateBookName(c, id) {
  const h = await sha256hex('DSH-StateCard-v2|' + id.avatar + '|' + id.chatId);
  const base = 'DSH_StateCard_' + h.slice(0, 10);
  const names = new Set(c.getWorldInfoNames ? c.getWorldInfoNames() : []);
  let name = base;
  for (let i = 1; i < 100; i++) {
    if (!names.has(name)) return name;
    name = base + '_' + i;
  }
  throw new Error('无法分配独立世界书名称');
}

// First record for this chat: live state wins; legacy manual seed only for the legacy chat if state was lost (public release: no seed file).
async function currentRecord(c) {
  const st = stateOf(c);
  if (st?.record) return { record: st.record, state: st, fromState: true };
  if (c?.chatId === LEGACY_CHAT_ID && c?.chatMetadata?.world_info === LEGACY_BOOK) {
    const seed = await loadSeed();
    if (seed && seed.chatTitle === LEGACY_CHAT_ID) return { record: seed, state: st, fromState: false };
  }
  return { record: null, state: st, fromState: false };
}

async function saveState(c, nextState) {
  c.chatMetadata[META_KEY] = nextState;
  await c.saveMetadata();
}

// ---------- legacy charLore cleanup + v1→v2 migration + clone fork ----------

let wiModulePromise = null;
function wiModule() {
  if (!wiModulePromise) wiModulePromise = import('/scripts/world-info.js');
  return wiModulePromise;
}

async function cleanupLegacyCharLore() {
  const wi = await wiModule();
  const lore = wi.world_info?.charLore || [];
  let changed = false;
  for (const item of [...lore]) {
    if (Array.isArray(item.extraBooks) && item.extraBooks.includes(LEGACY_BOOK)) {
      wi.charSetAuxWorlds(item.name, item.extraBooks.filter((x) => x !== LEGACY_BOOK));
      changed = true;
    }
  }
  return changed;
}

async function forkStateForIdentity(c, id, st) {
  const oldBook = bookNameOf(c, st);
  const oldData = oldBook ? await c.loadWorldInfo(oldBook) : null;
  const newBook = await allocateBookName(c, id);
  if (oldData && Object.keys(oldData.entries || {}).length) {
    const copied = clone(oldData);
    for (const e of Object.values(copied.entries || {})) {
      if (e?.extensions?.dshStateCardMeta) {
        e.extensions.dshStateCardMeta = { ...e.extensions.dshStateCardMeta, chatId: id.chatId, characterName: id.characterName, avatar: id.avatar };
      }
      if (e?.extensions?.dshLongTermMeta) {
        e.extensions.dshLongTermMeta = { ...e.extensions.dshLongTermMeta, chatId: id.chatId, characterName: id.characterName, avatar: id.avatar };
      }
    }
    await c.saveWorldInfo(newBook, copied, true);
    try { await c.updateWorldInfoList(); } catch (e) { console.warn('[DSH状态卡] updateWorldInfoList', e); }
  }
  const next = { ...clone(st), schemaVersion: SCHEMA_VERSION, bookName: newBook, avatar: id.avatar, characterName: id.characterName, chatId: id.chatId, forkedFromBook: oldBook || null, updatedAt: nowIso() };
  if (next.record) next.record = { ...next.record, chatTitle: id.chatId };
  const oldBinding = c.chatMetadata.world_info;
  if (next.paused === true) {
    if (oldBinding === oldBook) delete c.chatMetadata.world_info;
  } else if (!oldBinding || oldBinding === oldBook) {
    c.chatMetadata.world_info = newBook;
  }
  c.chatMetadata[META_KEY] = next;
  await c.saveMetadata();
  return next;
}

async function migrateStateForChat(c) {
  const id = singleIdentity(c);
  if (!id) return null;
  let st = stateOf(c);
  if (!st && id.chatId === LEGACY_CHAT_ID && c.chatMetadata.world_info === LEGACY_BOOK) {
    const seed = await loadSeed();
    if (seed) st = { schemaVersion: 1, record: seed, backups: [], pending: null, lastError: null, updatedAt: nowIso(), paused: false };
  }
  if (!st) return null;
  let changed = false;
  if ((st.schemaVersion || 1) < SCHEMA_VERSION) {
    let bookName = st.bookName;
    if (!bookName) bookName = id.chatId === LEGACY_CHAT_ID ? LEGACY_BOOK : await allocateBookName(c, id);
    st = {
      ...st, schemaVersion: SCHEMA_VERSION, bookName, avatar: id.avatar, characterName: id.characterName, chatId: id.chatId,
      createdAt: st.createdAt || st.updatedAt || nowIso(), forkedFromBook: st.forkedFromBook || null,
    };
    changed = true;
  }
  if (!st.bookName) {
    st = { ...st, bookName: id.chatId === LEGACY_CHAT_ID ? LEGACY_BOOK : await allocateBookName(c, id) };
    changed = true;
  }
  if (st.chatId !== id.chatId || st.avatar !== id.avatar || st.characterName !== id.characterName) {
    return await forkStateForIdentity(c, id, st);
  }
  if (changed) { c.chatMetadata[META_KEY] = st; await c.saveMetadata(); }
  return st;
}

// Ensure the managed book is the current chat-bound lorebook. Never overwrites another chat-bound book.
async function ensureChatBinding(c) {
  const id = singleIdentity(c);
  if (!id) return { supported: false, bound: false, changed: false };
  const st = stateOf(c);
  if (!st || !st.record) return { supported: true, bound: false, changed: false, reason: st?.pending ? 'pending' : 'unmanaged' };
  if (st.paused === true) return { supported: true, bound: false, changed: false, reason: 'paused' };
  const bookName = bookNameOf(c, st);
  if (!bookName) return { supported: true, bound: false, changed: false, reason: 'no-book' };
  if (c.chatMetadata.world_info === bookName) return { supported: true, bound: true, changed: false };
  if (c.chatMetadata.world_info) return { supported: true, bound: false, changed: false, reason: 'conflict', existing: c.chatMetadata.world_info };
  c.chatMetadata.world_info = bookName;
  await c.saveMetadata();
  return { supported: true, bound: true, changed: true };
}

async function syncBindingOnChatChange({ announce = false } = {}) {
  try {
    const legacy = await cleanupLegacyCharLore();
    const c = ctx();
    let migrated = false; let boundNow = false;
    if (isSupportedChat(c)) {
      const before = stateOf(c)?.schemaVersion || 0;
      const st = await migrateStateForChat(c);
      migrated = Boolean(st) && before < SCHEMA_VERSION;
      if (st?.record) {
        const r = await ensureChatBinding(c);
        boundNow = r.changed === true;
        if (r.reason === 'conflict') console.warn('[DSH状态卡] 本会话已绑定其他聊天世界书，未自动覆盖：' + r.existing);
      }
    }
    if (announce && (migrated || legacy || boundNow)) toast('info', '状态卡：本会话已就绪');
    return { legacy, migrated, boundNow };
  } catch (e) {
    console.warn('[DSH状态卡] 绑定/迁移失败', e);
    return { error: String(e?.message || e) };
  }
}

// ---------- records ----------

function buildRecord(c, existing, plan, gen, messages, contextSignature, durationMs, identity) {
  const finalAttempt = gen.attempts[gen.attempts.length - 1];
  const finalVal = finalAttempt.validation;
  const raw = finalAttempt.raw || null;
  return {
    schemaVersion: 1,
    id: existing?.id || (crypto.randomUUID ? crypto.randomUUID().replaceAll('-', '').slice(0, 16) : String(Date.now())),
    demo: false,
    source: 'sillytavern-extension',
    chatTitle: c.chatId,
    characterName: identity?.characterName || '',
    chatPath: null,
    generatedAt: nowIso(),
    model: DEFAULT_MODEL,
    promptVersion: PROMPT_VERSION,
    mode: plan.mode,
    activeMessageCount: messages.length,
    windowStart: plan.windowStart,
    windowMessageHashes: plan.window.map((m) => m.hash),
    windowSummary: plan.window.map((m) => ({ role: m.role, speaker: m.speaker, chars: m.content.length, truncated: !!m.truncated })),
    contextSignature,
    card: gen.card,
    validation: { ok: true, factCount: finalVal.factCount, warnings: [...(finalVal.warnings || [])], errors: [] },
    attempts: gen.attempts.length,
    durationMs,
    timing: raw ? {
      wallMs: raw.wallMs, evalCount: raw.evalCount, promptEvalCount: raw.promptEvalCount,
      loadDurationMs: raw.loadDurationMs, evalDurationMs: raw.evalDurationMs,
    } : null,
    isolation: '酒馆扩展按钮触发；仅本机 Ollama；只写本会话独立世界书条目与聊天元数据；不改聊天正文/主世界书/记忆。',
  };
}

function recordMatchesCurrent(record, messages) {
  if (!record || record.activeMessageCount !== messages.length || !Number.isInteger(record.windowStart)) return false;
  if (!Array.isArray(record.windowMessageHashes)) return false;
  return record.windowMessageHashes.every((h, i) => messages[record.windowStart + i]?.hash === h);
}

// First creation only: a dedicated single-entry world book for this chat (same placement/flags as reviewed v1 card).
function makeManagedEntry(content) {
  return {
    key: [], keysecondary: [], comment: COMMENT, content,
    constant: true, vectorized: false, selective: false, selectiveLogic: 0, addMemo: true,
    order: 999, position: 4, disable: false, ignoreBudget: true, excludeRecursion: true, preventRecursion: true,
    matchPersonaDescription: false, matchCharacterDescription: false, matchCharacterPersonality: false, matchCharacterDepthPrompt: false,
    matchScenario: false, matchCreatorNotes: false, delayUntilRecursion: false, probability: 100, useProbability: true,
    depth: 2, outletName: '', group: '', groupOverride: false, groupWeight: 100, scanDepth: 2, caseSensitive: null, matchWholeWords: null,
    useGroupScoring: null, automationId: '', role: 0, sticky: null, cooldown: null, delay: null, triggers: [],
    uid: 0, displayIndex: 0,
    extensions: { scan_depth: 2, exclude_recursion: true, prevent_recursion: true, probability: 100, useProbability: true, ignore_budget: true },
  };
}

// ---------- long-term stable facts (second layer, second entry in the same chat-dedicated book) ----------

function longTermFacts(st) {
  const arr = Array.isArray(st?.longTerm?.facts) ? st.longTerm.facts : [];
  return arr.map((f) => (typeof f === 'string' ? { id: '', text: f.trim(), createdAt: null } : { id: String(f?.id || ''), text: String(f?.text || '').trim(), createdAt: f?.createdAt || null })).filter((f) => f.text);
}

// Pure renderer for the long-term entry content. Kept stable so the layout is predictable in the World Info panel.
function renderLongTerm(facts) {
  const texts = (facts || []).map((f) => (typeof f === 'string' ? f : f?.text)).map((t) => String(t ?? '').trim()).filter(Boolean);
  if (!texts.length) return '';
  return [LONG_TERM_HEADER, LONG_TERM_GUIDE, '', ...texts.map((t) => '★ ' + t)].join('\n').trim();
}

function parseLongTermInput(raw) {
  const lines = String(raw ?? '').split(/\r?\n/)
    .map((s) => s.replace(/^\s*(?:[-*•·★☆⭐]+\s*)+/, '').trim())
    .filter(Boolean);
  const facts = []; const seen = new Set();
  for (const line of lines) {
    const key = line.replace(/\s+/g, ' ');
    if (seen.has(key)) continue;
    seen.add(key); facts.push(line);
  }
  const errors = [];
  if (facts.length > MAX_LONG_TERM_FACTS) errors.push('最多 ' + MAX_LONG_TERM_FACTS + ' 条（当前 ' + facts.length + ' 条）');
  const tooLong = facts.filter((f) => f.length > MAX_LONG_TERM_FACT_CHARS).length;
  if (tooLong) errors.push('有 ' + tooLong + ' 条超过 ' + MAX_LONG_TERM_FACT_CHARS + ' 字');
  const total = facts.reduce((n, f) => n + f.length, 0);
  if (total > MAX_LONG_TERM_TOTAL) errors.push('总字数 ' + total + ' 超过 ' + MAX_LONG_TERM_TOTAL);
  if (!errors.length && renderLongTerm(facts).length > MAX_LONG_TERM_RENDERED) errors.push('渲染后超过 ' + MAX_LONG_TERM_RENDERED + ' 字符');
  return { facts, errors, total };
}

function makeLongTermEntry(content) {
  const e = makeManagedEntry(content);
  e.comment = LONG_TERM_COMMENT;
  e.order = 998;
  e.depth = 3; // one step further from the newest message than the live state card (depth 2): background layer
  e.uid = 1;
  e.displayIndex = 1;
  return e;
}

function findLongTermEntry(book) {
  return Object.values(book?.entries || {}).find((e) => e?.extensions?.dshLongTermMeta?.managedBy === 'DSH-StateCard' || String(e?.comment || '').startsWith(LONG_TERM_PREFIX)) || null;
}

function nextWorldEntryKey(book) {
  let i = 0;
  while (Object.prototype.hasOwnProperty.call(book.entries || {}, String(i))) i++;
  return String(i);
}

// Save the user's curated long-term facts: write/update the second entry, then state.longTerm.
// Clearing the list removes the managed entry (leaving the state card entry untouched).
async function persistLongTermFacts(c, rawText) {
  const id = singleIdentity(c);
  if (!id) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  if (!st?.record) throw new Error('本会话尚未启用状态卡');
  const parsed = parseLongTermInput(rawText);
  if (parsed.errors.length) throw new Error(parsed.errors.join('；'));
  const at = nowIso();
  const bookName = bookNameOf(c, st);
  if (!bookName) throw new Error('缺少本会话世界书名称');
  let existingBook = null;
  try { existingBook = await c.loadWorldInfo(bookName); } catch (e) { console.warn('[DSH状态卡] 读取世界书失败（长期事实）', e); }
  const book = existingBook && typeof existingBook === 'object' ? existingBook : { entries: {} };
  if (!book.entries || typeof book.entries !== 'object') book.entries = {};
  let entry = findLongTermEntry(book);
  const oldKey = entry ? (Object.keys(book.entries).find((k) => book.entries[k] === entry) || null) : null;
  const oldSnapshot = entry ? { key: oldKey, content: entry.content, comment: entry.comment, meta: entry.extensions?.dshLongTermMeta ? clone(entry.extensions.dshLongTermMeta) : null } : null;

  if (!parsed.facts.length) {
    if (entry && oldKey !== null) {
      delete book.entries[oldKey];
      await c.saveWorldInfo(bookName, book, true);
    }
    try {
      await saveState(c, { ...st, longTerm: { facts: [], updatedAt: at } });
    } catch (e) {
      if (oldSnapshot && oldSnapshot.key !== null) {
        try { const rb = (await c.loadWorldInfo(bookName)) || { entries: {} }; rb.entries = rb.entries || {}; rb.entries[oldSnapshot.key] = entry; await c.saveWorldInfo(bookName, rb, true); } catch (rollbackErr) { console.error('[DSH状态卡] 恢复长期事实条目失败', rollbackErr); }
      }
      throw e;
    }
    return { status: 'cleared', count: 0, entryChars: 0, facts: [] };
  }

  const oldByText = new Map(longTermFacts(st).map((f) => [f.text, f]));
  const facts = parsed.facts.map((text) => {
    const old = oldByText.get(text);
    const fid = old?.id || (crypto.randomUUID ? crypto.randomUUID().replaceAll('-', '').slice(0, 12) : ('lt' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)));
    return { id: fid, text, createdAt: old?.createdAt || at };
  });
  const rendered = renderLongTerm(facts);
  const meta = { managedBy: 'DSH-StateCard', schemaVersion: 1, kind: 'longTerm', chatId: id.chatId, avatar: id.avatar, characterName: id.characterName, factCount: facts.length, updatedAt: at };
  if (entry) {
    entry.content = rendered; entry.comment = LONG_TERM_COMMENT;
    if (!entry.extensions || typeof entry.extensions !== 'object') entry.extensions = {};
    entry.extensions.dshLongTermMeta = meta;
  } else {
    entry = makeLongTermEntry(rendered);
    entry.extensions.dshLongTermMeta = meta;
    book.entries[nextWorldEntryKey(book)] = entry;
  }
  let worldSaved = false;
  try {
    await c.saveWorldInfo(bookName, book, true);
    worldSaved = true;
    await saveState(c, { ...st, longTerm: { facts, updatedAt: at } });
  } catch (e) {
    if (worldSaved) {
      try {
        const rb = await c.loadWorldInfo(bookName);
        if (rb && rb.entries) {
          const re = findLongTermEntry(rb);
          if (oldSnapshot && re) {
            re.content = oldSnapshot.content; re.comment = oldSnapshot.comment;
            if (oldSnapshot.meta === null) { if (re.extensions) delete re.extensions.dshLongTermMeta; }
            else { if (!re.extensions) re.extensions = {}; re.extensions.dshLongTermMeta = clone(oldSnapshot.meta); }
            await c.saveWorldInfo(bookName, rb, true);
          } else if (!oldSnapshot && re) {
            for (const k of Object.keys(rb.entries)) if (rb.entries[k] === re) delete rb.entries[k];
            await c.saveWorldInfo(bookName, rb, true);
          }
        }
      } catch (rollbackErr) { console.error('[DSH状态卡] 恢复长期事实世界书失败', rollbackErr); }
    }
    throw e;
  }
  return { status: 'saved', count: facts.length, entryChars: rendered.length, rendered, facts };
}

// Core write: world book entry first, chat metadata second (with in-memory attempt to restore on failure).
async function applyRecord(c, record, baseState) {
  const rendered = renderCard(record.card);
  if (!rendered || rendered.length > MAX_RENDERED_CHARS) throw new Error('卡片渲染长度异常（' + rendered.length + ' 字符），未写入');
  const id = singleIdentity(c);
  if (!id) throw new Error('当前不是单聊会话，未写入');
  const st = baseState || stateOf(c);
  if (!st?.bookName) throw new Error('缺少本会话世界书名称，未写入');
  const bookName = st.bookName;
  if (st.paused !== true && c.chatMetadata.world_info && c.chatMetadata.world_info !== bookName) {
    throw new Error('本会话已绑定其他聊天世界书（' + c.chatMetadata.world_info + '）；为免冲突未写入。请先在酒馆解绑');
  }
  const existingBook = await c.loadWorldInfo(bookName);
  const book = existingBook ? existingBook : { entries: {} };
  let entry = existingBook ? findEntry(existingBook) : null;
  const isFirstCreation = !entry;
  const oldContent = entry?.content;
  const oldComment = entry?.comment;
  const oldMeta = entry?.extensions?.dshStateCardMeta ? clone(entry.extensions.dshStateCardMeta) : null;
  if (entry && st.record && oldContent !== renderCard(st.record.card)) {
    throw new Error('世界书条目内容与已知状态卡不一致（可能被手动改过）；为避免覆盖手改内容，本次不自动写入');
  }
  let backups = Array.isArray(st.backups) ? st.backups : [];
  if (!isFirstCreation) {
    backups = [...backups, { at: nowIso(), content: oldContent, comment: oldComment, meta: oldMeta, record: st.record ? clone(st.record) : null }].slice(-MAX_BACKUPS);
  }
  const meta = {
    managedBy: 'DSH-StateCard', schemaVersion: SCHEMA_VERSION, chatId: id.chatId, avatar: id.avatar, characterName: id.characterName,
    generatedAt: record.generatedAt, mode: record.mode, factCount: countFacts(record), warnings: record.validation?.warnings?.length || 0,
  };
  if (isFirstCreation) {
    entry = makeManagedEntry(rendered);
    entry.extensions.dshStateCardMeta = meta;
    book.entries = book.entries || {};
    book.entries['0'] = entry;
  } else {
    entry.content = rendered;
    entry.comment = COMMENT;
    if (!entry.extensions || typeof entry.extensions !== 'object') entry.extensions = {};
    entry.extensions.dshStateCardMeta = meta;
  }
  const newState = {
    ...st, schemaVersion: SCHEMA_VERSION, bookName, avatar: id.avatar, characterName: id.characterName, chatId: id.chatId,
    record: clone(record), backups, pending: null, lastError: null, updatedAt: nowIso(), paused: st.paused === true,
    createdAt: st.createdAt || nowIso(),
  };
  let worldSaved = false;
  try {
    await c.saveWorldInfo(bookName, book, true);
    worldSaved = true;
    if (isFirstCreation) {
      try { await c.updateWorldInfoList(); } catch (e) { console.warn('[DSH状态卡] 更新世界书列表失败（不影响注入）', e); }
    }
    if (newState.paused !== true) c.chatMetadata.world_info = bookName;
    await saveState(c, newState);
  } catch (e) {
    if (worldSaved && !isFirstCreation) {
      try {
        const rb = await c.loadWorldInfo(bookName);
        const re = findEntry(rb);
        if (re) {
          re.content = oldContent; re.comment = oldComment;
          if (oldMeta === null) { if (re.extensions) delete re.extensions.dshStateCardMeta; }
          else { if (!re.extensions) re.extensions = {}; re.extensions.dshStateCardMeta = oldMeta; }
          await c.saveWorldInfo(bookName, rb, true);
        }
      } catch (restoreErr) { console.error('[DSH状态卡] 恢复世界书失败', restoreErr); }
    }
    throw e;
  }
  return newState;
}

// ---------- UI ----------

const ui = {
  open: false, busy: false, message: '', tone: '', timer: null, phaseStart: 0, lastResult: null,
  modelOpen: false, modelLoading: false, modelData: null, modelTimer: null, modelLastAttempt: 0,
  kbusy: null, kmessage: '', ktone: '', kstart: 0, capturedSelection: null, kReveal: null,
  mainGenActive: false, directorConsumed: false,
  kabort: null, ktimer: null, kwait: null, kcancelPending: false,
  prefChatKey: '', prefDirty: false,
  ltmessage: '', lttone: '', ltDirty: false, ltChatKey: '',
  tab: 'state',
};

const HTML = [
  '<button id="dsh-statecard-fab" type="button" title="状态卡：本会话独立世界书；本地 Qwen 整理"><span class="dsh-dot"></span><span id="dsh-statecard-fab-label">状态卡</span></button>',
  '<section id="dsh-statecard-panel" hidden>',
  '  <div class="dsh-top">',
  '  <div class="dsh-head">',
  '    <h3>状态卡 <span class="dsh-badge">仅本会话</span></h3>',
  '    <button id="dsh-sc-close" class="dsh-close" type="button" title="收起">×</button>',
  '  </div>',
  '  <div id="dsh-tabs" class="dsh-tabs" role="tablist">',
  '    <button id="dsh-tab-state" class="dsh-tab active" type="button" role="tab" aria-selected="true">状态卡</button>',
  '    <button id="dsh-tab-director" class="dsh-tab" type="button" role="tab" aria-selected="false">导演便签<span id="dsh-tab-director-dot" class="dsh-tab-dot" hidden></span></button>',
  '    <button id="dsh-tab-polish" class="dsh-tab" type="button" role="tab" aria-selected="false">润色<span id="dsh-tab-polish-dot" class="dsh-tab-dot" hidden></span></button>',
  '  </div>',
  '  <div id="dsh-k-runbar" class="dsh-runbar">',
  '    <div id="dsh-k-msg" class="dsh-msg" hidden></div>',
  '    <button id="dsh-k-cancel" class="dsh-btn dsh-quiet dsh-k-cancel" type="button" hidden>取消</button>',
  '  </div>',
  '  </div>',
  '  <div id="dsh-tab-pane-state" class="dsh-pane" role="tabpanel">',
  '    <div id="dsh-sc-info" class="dsh-body"></div>',
  '    <div id="dsh-sc-msg" class="dsh-msg" hidden></div>',
  '    <div id="dsh-sc-warnbox" class="dsh-msg warn" hidden></div>',
  '    <div id="dsh-sc-actions" class="dsh-actions">',
  '      <button id="dsh-sc-update" class="dsh-btn dsh-primary" type="button">更新状态卡</button>',
  '      <button id="dsh-sc-pause" class="dsh-btn dsh-quiet" type="button">暂停注入</button>',
  '      <button id="dsh-sc-undo" class="dsh-btn dsh-quiet" type="button">撤销上次</button>',
  '    </div>',
  '    <div id="dsh-sc-warnactions" class="dsh-actions" hidden>',
  '      <button id="dsh-sc-confirm" class="dsh-btn dsh-warn-btn" type="button">已核对，仍然应用</button>',
  '      <button id="dsh-sc-discard" class="dsh-btn" type="button">放弃候选</button>',
  '    </div>',
  '    <details id="dsh-lt-box" class="dsh-lt" hidden>',
  '      <summary>长期稳定事实 ★<span id="dsh-lt-state" class="dsh-lt-state"></span></summary>',
  '      <div class="dsh-lt-desc">当前状态卡只重读最近窗口，远一点的设定容易淡出。这里写你希望本会话<strong>长期一直生效</strong>的稳定设定、关系、约定或边界（一行一条，最多 30 条 / 每条 200 字内）。保存后写入本会话独立世界书的第二条目并持续注入；不会自动抓取，也请在面板里编辑。</div>',
  '      <div class="dsh-actions"><button id="dsh-lt-pick-toggle" class="dsh-btn" type="button">从当前卡挑选…</button></div>',
  '      <div id="dsh-lt-pickwrap" class="dsh-lt-pickwrap" hidden>',
  '        <div class="dsh-lt-picktitle">勾选要“置顶”为长期稳定事实的当前卡条目：</div>',
  '        <div id="dsh-lt-picklist" class="dsh-lt-picklist"></div>',
  '        <div class="dsh-actions"><button id="dsh-lt-pick-add" class="dsh-btn" type="button">加入所选</button><button id="dsh-lt-pick-close" class="dsh-btn dsh-quiet" type="button">收起</button></div>',
  '      </div>',
  '      <textarea id="dsh-lt-text" rows="4" maxlength="2600" placeholder="一行一条，例：\n主角是一名独居的自由撰稿人。\n对方不知道主角的笔名。\n两人是邻居，关系还在试探。"></textarea>',
  '      <div class="dsh-lt-foot"><span id="dsh-lt-hint" class="dsh-lt-hint"></span><button id="dsh-lt-save" class="dsh-btn dsh-primary" type="button">保存长期事实</button></div>',
  '      <div id="dsh-lt-msg" class="dsh-msg" hidden></div>',
  '      <div class="dsh-lt-tip">注入顺序：最新用户消息 ＞ 当前状态卡（即时场记）＞ 长期稳定事实（背景）。清空文本并保存 = 移除该条目、停止注入。</div>',
  '    </details>',
  '    <details id="dsh-sc-preview"><summary id="dsh-sc-preview-label">查看当前卡</summary><pre id="dsh-sc-previewpre"></pre></details>',
  '  </div>',
  '  <div id="dsh-tab-pane-director" class="dsh-pane" role="tabpanel" hidden>',
  '    <div id="dsh-kitchoon-section" class="dsh-k-block">',
  '      <div class="dsh-k-title">Kitchoon 导演便签 <span class="dsh-k-badge">本地 · thinking ON</span></div>',
  '      <div class="dsh-k-row dsh-k-muted">给云端主笔的下一轮方向：3–5 条短句，不写正文。生成后先审阅；采纳的便签只随下一轮云端生成生效一次，原文会留在下方可回看。</div>',
  '      <div class="dsh-actions"><button id="dsh-k-director-btn" class="dsh-btn dsh-primary" type="button">写导演便签</button></div>',
  '      <div id="dsh-k-adopted" class="dsh-k-card dsh-k-adopted" hidden>',
  '        <div class="dsh-k-card-title">已采纳的导演便签<span id="dsh-k-adopted-meta" class="dsh-k-meta"></span></div>',
  '        <div id="dsh-k-adopted-text" class="dsh-k-text"></div>',
  '        <div id="dsh-k-adopted-status" class="dsh-k-label"></div>',
  '        <div class="dsh-actions"><button id="dsh-k-director-cancel" class="dsh-btn" type="button">撤销采纳</button></div>',
  '      </div>',
  '      <div id="dsh-k-director-box" class="dsh-k-card" hidden>',
  '        <div class="dsh-k-card-title">导演便签候选（审阅后采纳）<span id="dsh-k-director-meta" class="dsh-k-meta"></span></div>',
  '        <div id="dsh-k-director-text" class="dsh-k-text"></div>',
  '        <div class="dsh-actions"><button id="dsh-k-director-adopt" class="dsh-btn dsh-warn-btn" type="button">采纳，下一轮生效</button><button id="dsh-k-director-discard" class="dsh-btn" type="button">丢弃便签</button></div>',
  '      </div>',
  '      <details id="dsh-k-history" class="dsh-k-history" hidden>',
  '        <summary>最近用过的导演便签<span id="dsh-k-history-count" class="dsh-k-meta"></span></summary>',
  '        <div id="dsh-k-history-list" class="dsh-k-history-list"></div>',
  '      </details>',
  '      <details id="dsh-k-pref-box" class="dsh-k-pref">',
  '        <summary>副导演偏好（仅本会话）<span id="dsh-k-pref-state" class="dsh-k-meta"></span></summary>',
  '        <div class="dsh-k-label">只约束 Kitchoon 的导演便签 / 润色方向，不改状态卡事实，不改云端主配置。例：别替用户推进决定；不要把某位角色写成一味被动顺从；少用比喻和重复动作。</div>',
  '        <textarea id="dsh-k-pref-text" rows="2" maxlength="1000" placeholder="例：别替用户推进决定；不要把某位角色写成一味被动顺从；少用比喻和重复动作。"></textarea>',
  '        <div class="dsh-actions"><button id="dsh-k-pref-save" class="dsh-btn" type="button">保存偏好</button><span id="dsh-k-pref-hint" class="dsh-k-meta"></span></div>',
  '      </details>',
  '    </div>',
  '  </div>',
  '  <div id="dsh-tab-pane-polish" class="dsh-pane" role="tabpanel" hidden>',
  '    <div id="dsh-kitchoon-polish-section" class="dsh-k-block">',
  '      <div class="dsh-k-title">Kitchoon 润色 <span class="dsh-k-badge">本地 · thinking ON</span></div>',
  '      <div id="dsh-k-info" class="dsh-k-row dsh-k-muted"></div>',
  '      <div class="dsh-actions"><button id="dsh-k-polish-btn" class="dsh-btn dsh-primary" type="button">润色选中段落</button></div>',
  '      <div id="dsh-k-polish-box" class="dsh-k-card" hidden>',
  '        <div class="dsh-k-card-title">润色候选<span id="dsh-k-polish-meta" class="dsh-k-meta"></span></div>',
  '        <div class="dsh-k-label">原文（消息 #<span id="dsh-k-polish-mid"></span>）</div>',
  '        <div id="dsh-k-polish-orig" class="dsh-k-text dsh-k-orig"></div>',
  '        <div class="dsh-k-label">Kitchoon 润色稿</div>',
  '        <div id="dsh-k-polish-cand" class="dsh-k-text"></div>',
  '        <div class="dsh-k-label">差异（− 删除 / + 新增）</div>',
  '        <div id="dsh-k-polish-diff" class="dsh-k-diff"></div>',
  '        <div class="dsh-actions"><button id="dsh-k-polish-adopt" class="dsh-btn dsh-warn-btn" type="button">采纳替换原文</button><button id="dsh-k-polish-discard" class="dsh-btn" type="button">丢弃候选</button></div>',
  '      </div>',
  '      <div id="dsh-k-polish-undo-box" class="dsh-k-card dsh-k-undo" hidden>',
  '        <div class="dsh-k-card-title">已采纳润色 · 可撤销<span id="dsh-k-polish-undo-meta" class="dsh-k-meta"></span></div>',
  '        <div class="dsh-k-label">本次改动（− 删除 / + 新增）</div>',
  '        <div id="dsh-k-polish-undo-diff" class="dsh-k-diff"></div>',
  '        <div class="dsh-actions"><button id="dsh-k-polish-undo" class="dsh-btn dsh-warn-btn" type="button">撤销本次润色</button><button id="dsh-k-polish-undo-dismiss" class="dsh-btn" type="button">保留改动，不再显示</button></div>',
  '        <div id="dsh-k-polish-undo-note" class="dsh-k-label"></div>',
  '      </div>',
  '      <div class="dsh-k-tip">副导演偏好也会作用于润色；可在「导演便签」页的“副导演偏好”里修改。</div>',
  '    </div>',
  '  </div>',
  '  <div class="dsh-foot">本地 Qwen / Kitchoon · 不上传云端 · 只改本会话数据</div>',
  '</section>',
].join('\n');

const MODEL_HTML = [
  '<button id="dsh-modelstatus-fab" type="button" title="本地 Ollama 模型运行状态（只读）"><span class="dsh-dot"></span><span>本地模型</span><span id="dsh-modelstatus-count" hidden></span></button>',
  '<section id="dsh-modelstatus-panel" hidden>',
  '  <h3>本地模型 <span class="dsh-badge" id="dsh-model-updated">读取中…</span><button id="dsh-model-close" class="dsh-close" type="button" title="收起">×</button></h3>',
  '  <div id="dsh-model-summary" class="dsh-row dsh-muted">正在读取本机 Ollama…</div>',
  '  <div id="dsh-model-list"></div>',
  '  <div id="dsh-model-error" class="dsh-msg" hidden></div>',
  '  <div class="dsh-actions"><button id="dsh-model-refresh" class="dsh-btn" type="button">刷新</button></div>',
  '  <div class="dsh-foot">只读本机 Ollama：/api/ps（已载入显存）· /api/tags（已安装）。每 4 秒自动刷新。</div>',
  '</section>',
].join('\n');

function $id(x) { return document.getElementById(x); }

function ensureUi() {
  if (!document.getElementById(UI_TAG)) {
    const root = document.createElement('div');
    root.id = UI_TAG;
    root.className = 'dsh-hidden';
    root.innerHTML = HTML;
    document.body.appendChild(root);
    $id('dsh-statecard-fab').addEventListener('click', () => {
      ui.open = !ui.open;
      if (ui.open) { ui.modelOpen = false; const mp = $id('dsh-modelstatus-panel'); if (mp) mp.hidden = true; }
      $id('dsh-statecard-panel').hidden = !ui.open;
      renderUI();
    });
    $id('dsh-sc-close').addEventListener('click', () => { ui.open = false; $id('dsh-statecard-panel').hidden = true; });
    $id('dsh-sc-update').addEventListener('click', () => { runUpdate().catch((e) => showMessage('操作失败：' + (e?.message || e), 'error')); });
    $id('dsh-sc-confirm').addEventListener('click', () => { confirmPending().catch((e) => showMessage('应用失败：' + (e?.message || e), 'error')); });
    $id('dsh-sc-discard').addEventListener('click', () => { discardPending().catch((e) => showMessage('放弃失败：' + (e?.message || e), 'error')); });
    $id('dsh-sc-undo').addEventListener('click', () => { undoLast().catch((e) => showMessage('撤销失败：' + (e?.message || e), 'error')); });
    $id('dsh-sc-pause').addEventListener('click', () => { togglePaused().catch((e) => showMessage('切换失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-director-btn').addEventListener('click', () => { runKitchoonDirector().catch((e) => { setKMessage('Kitchoon 导演便签失败：' + (e?.message || e), 'error'); }); });
    $id('dsh-k-polish-btn').addEventListener('click', () => { runKitchoonPolish().catch((e) => { setKMessage('Kitchoon 润色失败：' + (e?.message || e), 'error'); }); });
    $id('dsh-k-director-adopt').addEventListener('click', () => { adoptDirectorDraft().catch((e) => setKMessage('采纳失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-director-discard').addEventListener('click', () => { discardDirectorDraft().catch((e) => setKMessage('丢弃失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-director-cancel').addEventListener('click', () => { cancelAdoptedDirector().catch((e) => setKMessage('撤销采纳失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-polish-adopt').addEventListener('click', () => { adoptPolishDraft().catch((e) => setKMessage('采纳润色失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-polish-discard').addEventListener('click', () => { discardPolishDraft().catch((e) => setKMessage('丢弃失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-cancel').addEventListener('click', () => { cancelKitchoonTask(); });
    $id('dsh-k-pref-save').addEventListener('click', () => { saveDirectorPreferences().catch((e) => setKMessage('保存偏好失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-pref-text').addEventListener('input', () => { ui.prefDirty = true; renderKitchoonUI(); });
    $id('dsh-k-polish-undo').addEventListener('click', () => { undoLastPolish().catch((e) => setKMessage('撤销润色失败：' + (e?.message || e), 'error')); });
    $id('dsh-k-polish-undo-dismiss').addEventListener('click', () => { dismissPolishUndo().catch((e) => setKMessage('收起失败：' + (e?.message || e), 'error')); });
    $id('dsh-lt-save').addEventListener('click', () => { saveLongTermFromTextarea().catch((e) => setLtMessage('保存长期事实失败：' + (e?.message || e), 'error')); });
    $id('dsh-lt-text').addEventListener('input', () => { ui.ltDirty = true; renderLongTermUI(); });
    $id('dsh-lt-pick-toggle').addEventListener('click', () => { const w = $id('dsh-lt-pickwrap'); if (!w) return; if (w.hidden) { renderLongTermPicker(); } else { w.hidden = true; } });
    $id('dsh-lt-pick-add').addEventListener('click', () => { addPickedLongTermFacts(); });
    $id('dsh-lt-pick-close').addEventListener('click', () => { const w = $id('dsh-lt-pickwrap'); if (w) w.hidden = true; });
    for (const t of ['state', 'director', 'polish']) {
      const btn = $id('dsh-tab-' + t);
      if (btn) btn.addEventListener('click', () => { activateTab(t); });
    }
  }
  if (!document.getElementById(MODEL_UI_TAG)) {
    const mroot = document.createElement('div');
    mroot.id = MODEL_UI_TAG;
    mroot.dataset.tone = 'idle';
    mroot.innerHTML = MODEL_HTML;
    document.body.appendChild(mroot);
    $id('dsh-modelstatus-fab').addEventListener('click', () => {
      ui.modelOpen = !ui.modelOpen;
      $id('dsh-modelstatus-panel').hidden = !ui.modelOpen;
      if (ui.modelOpen) {
        ui.open = false; const sp = $id('dsh-statecard-panel'); if (sp) sp.hidden = true;
        refreshModelStatus();
      }
      renderModelPanel();
    });
    $id('dsh-model-close').addEventListener('click', () => { ui.modelOpen = false; $id('dsh-modelstatus-panel').hidden = true; });
    $id('dsh-model-refresh').addEventListener('click', () => { refreshModelStatus(); });
  }
  window.removeEventListener('resize', positionModelFab);
  window.addEventListener('resize', positionModelFab);
  positionModelFab();
  return true;
}

function showMessage(text, tone = 'info') { ui.message = text || ''; ui.tone = tone || ''; paintMessage(); }

function paintMessage() {
  const el = $id('dsh-sc-msg');
  if (!el) return;
  if (!ui.message) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.className = 'dsh-msg ' + (ui.tone || '');
  el.textContent = ui.message;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

// ---------- local Ollama model status (read-only widget, independent of the state-card scope) ----------

function positionModelFab() {
  const mr = $id(MODEL_UI_TAG);
  if (!mr) return;
  const sr = $id(UI_TAG);
  const stateVisible = Boolean(sr && !sr.classList.contains('dsh-hidden'));
  let right = 18;
  if (stateVisible) {
    const fr = $id('dsh-statecard-fab');
    const w = fr ? fr.getBoundingClientRect().width : 82;
    right = 18 + Math.ceil(w) + 8;
  }
  mr.style.right = right + 'px';
}

const fmtGB = (n) => (Number(n || 0) / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
const normModelName = (s) => String(s || '').replace(/:latest$/i, '');

function fmtCountdown(expiresAt) {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return '即将卸载';
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? (m + '分' + String(s % 60).padStart(2, '0') + '秒') : (s + '秒');
}

async function refreshModelStatus(force = false) {
  if (ui.modelLoading) return;
  if (!force && Date.now() - ui.modelLastAttempt < 800) return;
  ui.modelLoading = true; ui.modelLastAttempt = Date.now();
  const btn = $id('dsh-model-refresh');
  if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
  try {
    const [psRes, tagsRes] = await Promise.all([
      fetch(OLLAMA_BASE + '/api/ps', { cache: 'no-store' }),
      fetch(OLLAMA_BASE + '/api/tags', { cache: 'no-store' }),
    ]);
    if (!psRes.ok || !tagsRes.ok) throw new Error('HTTP ' + (psRes.ok ? tagsRes.status : psRes.status));
    const ps = await psRes.json(), tags = await tagsRes.json();
    ui.modelData = { ok: true, at: Date.now(), loaded: Array.isArray(ps.models) ? ps.models : [], installed: Array.isArray(tags.models) ? tags.models : [] };
  } catch (e) {
    ui.modelData = { ok: false, at: Date.now(), error: String(e?.message || e), loaded: [], installed: [] };
  }
  ui.modelLoading = false;
  const btn2 = $id('dsh-model-refresh');
  if (btn2) { btn2.disabled = false; btn2.textContent = '刷新'; }
  renderModelPanel();
}

function makeModelRow(watch, tag, proc) {
  const row = document.createElement('div');
  row.className = 'dsh-model-row' + (proc ? ' loaded' : '');
  const head = document.createElement('div'); head.className = 'dsh-model-head';
  const name = document.createElement('div'); name.className = 'dsh-model-name';
  name.textContent = watch ? watch.nickname : (tag?.name || proc?.name || '未命名模型');
  const state = document.createElement('span'); state.className = 'dsh-state';
  state.textContent = proc ? '● 运行中' : ((tag || proc) ? '未运行' : '未安装');
  head.appendChild(name); head.appendChild(state); row.appendChild(head);
  const subParts = [];
  if (tag?.name || proc?.name) subParts.push(tag?.name || proc?.name);
  if (watch?.file) subParts.push('GGUF ' + watch.file);
  if (tag?.details?.parameter_size) subParts.push(tag.details.parameter_size);
  if (tag?.details?.quantization_level) subParts.push(tag.details.quantization_level);
  if (!proc && tag?.size) subParts.push('磁盘 ' + fmtGB(tag.size));
  const sub = document.createElement('div'); sub.className = 'dsh-model-sub'; sub.textContent = subParts.join(' · '); row.appendChild(sub);
  const stats = document.createElement('div'); stats.className = 'dsh-model-stats' + (proc ? '' : ' off');
  if (proc) {
    const vram = Number(proc.size_vram) || 0; const mem = Number(proc.size) || 0;
    let s = '已载入显存 ' + fmtGB(vram);
    if (mem > vram + 1e8) s += '（总占用 ' + fmtGB(mem) + '）';
    if (proc.context_length) s += ' · 上下文 ' + proc.context_length;
    const exp = proc.expires_at ? new Date(proc.expires_at).getTime() : NaN;
    if (Number.isFinite(exp)) s += ' · 约 ' + fmtCountdown(proc.expires_at) + ' 后自动卸载（' + new Date(exp).toLocaleTimeString('zh-CN', { hour12: false }) + '）';
    stats.textContent = s;
  } else {
    stats.textContent = tag ? ('未载入显存 · 需要时由请求/调用方加载') : '未在 Ollama 的已安装列表中找到';
  }
  row.appendChild(stats);
  return row;
}

function renderModelPanel() {
  const root = $id(MODEL_UI_TAG); if (!root) return;
  const d = ui.modelData;
  const loaded = d?.loaded || [], installed = d?.installed || [];
  const count = loaded.length;
  root.dataset.tone = !d ? 'idle' : (d.ok ? (count ? 'ok' : 'idle') : 'warn');
  const badge = $id('dsh-modelstatus-count');
  if (badge) { badge.hidden = count === 0; badge.textContent = count ? String(count) : ''; }
  const updated = $id('dsh-model-updated'); if (updated) updated.textContent = d ? ('更新 ' + new Date(d.at).toLocaleTimeString('zh-CN', { hour12: false })) : '读取中…';
  const summary = $id('dsh-model-summary'), list = $id('dsh-model-list'), err = $id('dsh-model-error');
  if (!summary || !list || !err) return;
  summary.textContent = ''; list.textContent = ''; err.hidden = true;
  if (!d) { summary.textContent = '正在读取本机 Ollama…'; return; }
  if (!d.ok) {
    summary.textContent = '本机 Ollama 状态不可用';
    err.hidden = false; err.textContent = '无法连接 http://127.0.0.1:11434 ：' + d.error;
    return;
  }
  const vramTotal = loaded.reduce((a, m) => a + (Number(m.size_vram) || 0), 0);
  summary.textContent = 'Ollama 在线 · 已载入 ' + count + ' 个 · 显存合计 ' + fmtGB(vramTotal) + ' · 已安装 ' + installed.length + ' 个';
  const usedTags = new Set();
  for (const w of WATCH_MODELS) {
    const tag = installed.find((m) => normModelName(m.name) === normModelName(w.name)) || null;
    const proc = loaded.find((m) => normModelName(m.name) === normModelName(w.name) || normModelName(m.model) === normModelName(w.name)) || null;
    if (tag) usedTags.add(tag.name);
    list.appendChild(makeModelRow(w, tag, proc));
  }
  const extras = installed.filter((m) => !usedTags.has(m.name));
  for (const m of loaded) {
    if (WATCH_MODELS.some((w) => normModelName(w.name) === normModelName(m.name) || normModelName(w.name) === normModelName(m.model))) continue;
    if (extras.some((e) => normModelName(e.name) === normModelName(m.name))) continue;
    list.appendChild(makeModelRow(null, null, m));
  }
  if (extras.length) {
    const sep = el('div', 'dsh-row dsh-muted', '其他已安装');
    sep.style.marginTop = '12px';
    list.appendChild(sep);
    for (const m of extras) {
      const proc = loaded.find((p) => normModelName(p.name) === normModelName(m.name) || normModelName(p.model) === normModelName(m.name)) || null;
      list.appendChild(makeModelRow(null, m, proc));
    }
  }
}

function startModelPolling() {
  if (ui.modelTimer) return;
  refreshModelStatus(true);
  ui.modelTimer = setInterval(() => { if (!document.hidden) refreshModelStatus(); }, 4000);
}

// ---------- Kitchoon assistant director: thinking ON, manual adoption only ----------

function kitchoonOf(c) {
  const k = c?.chatMetadata?.dshKitchoon;
  return k && typeof k === 'object' ? k : null;
}

async function saveKitchoon(c, next) {
  if (next) c.chatMetadata.dshKitchoon = next; else delete c.chatMetadata.dshKitchoon;
  await c.saveMetadata();
}

// Per-chat director preferences: plain text the user maintains; never written into the state card or world book.
function directorPreferences(c) {
  return String(kitchoonOf(c)?.preferences || '').trim().slice(0, KITCH_MAX_PREF);
}

// Character-level diff for the polish review/undo UI. Returns runs: {type: 'same'|'del'|'ins', text}.
// A small prefix/suffix trim keeps the DP small for the typical 2-500 char selection.
function diffChars(a, b) {
  const A0 = Array.from(String(a ?? '')), B0 = Array.from(String(b ?? ''));
  const runs = [];
  const push = (type, ch) => { const last = runs[runs.length - 1]; if (last && last.type === type) last.text += ch; else runs.push({ type, text: ch }); };
  if (!A0.length || !B0.length) { if (A0.length) push('del', A0.join('')); if (B0.length) push('ins', B0.join('')); return runs; }
  let pre = 0;
  while (pre < A0.length && pre < B0.length && A0[pre] === B0[pre]) pre++;
  let suf = 0;
  while (suf < A0.length - pre && suf < B0.length - pre && A0[A0.length - 1 - suf] === B0[B0.length - 1 - suf]) suf++;
  for (let i = 0; i < pre; i++) push('same', A0[i]);
  const A = A0.slice(pre, A0.length - suf), B = B0.slice(pre, B0.length - suf);
  const N = A.length, M = B.length;
  if (N && M && N * M <= 4000000) {
    const w = M + 1;
    const dp = new Uint16Array((N + 1) * w);
    for (let i = N - 1; i >= 0; i--) {
      for (let j = M - 1; j >= 0; j--) {
        dp[i * w + j] = A[i] === B[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < N && j < M) {
      if (A[i] === B[j]) { push('same', A[i]); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { push('del', A[i]); i++; }
      else { push('ins', B[j]); j++; }
    }
    while (i < N) push('del', A[i++]);
    while (j < M) push('ins', B[j++]);
  } else {
    if (N) push('del', A.join(''));
    if (M) push('ins', B.join(''));
  }
  for (let i = A0.length - suf; i < A0.length; i++) push('same', A0[i]);
  return runs;
}

const diffCache = new Map();
function diffCharsCached(a, b) {
  const key = a.length + ':' + b.length + ':' + a + '\u0000' + b;
  if (diffCache.has(key)) return diffCache.get(key);
  const runs = diffChars(a, b);
  diffCache.set(key, runs);
  while (diffCache.size > 6) diffCache.delete(diffCache.keys().next().value);
  return runs;
}

function paintDiff(container, a, b) {
  if (!container) return;
  container.textContent = '';
  for (const r of diffCharsCached(String(a ?? ''), String(b ?? ''))) {
    if (!r.text) continue;
    if (r.type === 'same') container.appendChild(document.createTextNode(r.text));
    else container.appendChild(el(r.type === 'del' ? 'del' : 'ins', '', r.text));
  }
}

// Compose an optional user abort signal with the 300s request timeout (AbortSignal.any when available).
function combineKitchSignals(userSignal) {
  const timeout = AbortSignal.timeout(300000);
  if (!userSignal) return { signal: timeout, cleanup: () => {} };
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([userSignal, timeout]), cleanup: () => {} };
  const ctl = new AbortController();
  const onAbort = () => { try { ctl.abort(userSignal.reason); } catch { ctl.abort(); } };
  const timer = setTimeout(() => { try { ctl.abort(timeout.reason); } catch { ctl.abort(); } }, 300000);
  if (userSignal.aborted) onAbort(); else userSignal.addEventListener('abort', onAbort, { once: true });
  return { signal: ctl.signal, cleanup: () => { clearTimeout(timer); userSignal.removeEventListener('abort', onAbort); } };
}

function visibleProseFromMes(raw) {
  let s = String(raw ?? '')
    .replace(/<(thinking|think|prewrite)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/<choices\b[^>]*>[\s\S]*?(?:<\/choices>|$)/gi, '');
  const m = s.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i);
  let text = m ? m[1] : s;
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function latestCloudProse(c) {
  const chat = c.chat || [];
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat[i];
    if (!m || m.is_user || m.is_system) continue;
    const text = visibleProseFromMes(m.mes);
    if (text) return { messageId: i, text };
  }
  return null;
}

function latestUserText(c) {
  const chat = c.chat || [];
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat[i];
    if (!m || !m.is_user) continue;
    const t = String(m.mes || '').replace(/<[^>]+>/g, '').trim();
    if (t) return t;
  }
  return '';
}

function cleanKitchoonText(text) {
  return String(text || '').trim().replace(/^```[a-zA-Z]*\s*/i, '').replace(/\s*```\s*$/i, '').trim();
}

async function callKitchoonThinking(messages, { temperature = 0.7, top_p = 0.9, num_predict = 4096, signal = null } = {}) {
  const body = {
    model: KITCH_MODEL, stream: false, think: true, messages,
    options: { num_ctx: 16384, temperature, top_p, num_predict },
  };
  const t0 = Date.now();
  const combined = combineKitchSignals(signal);
  const cancelledError = () => { const err = new Error('已取消'); err.name = 'AbortError'; err.cancelled = true; return err; };
  try {
    let res;
    try { res = await fetch(OLLAMA_BASE + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: combined.signal }); }
    catch (e) { if (signal?.aborted) throw cancelledError(); throw new Error('连不上本机 Ollama（127.0.0.1:11434）：' + String(e?.message || e)); }
    let raw;
    try { raw = await res.text(); }
    catch (e) { if (signal?.aborted) throw cancelledError(); throw new Error('读取本机 Ollama 返回失败：' + String(e?.message || e)); }
    let j; try { j = JSON.parse(raw); } catch { throw new Error('Ollama 返回非 JSON（HTTP ' + res.status + '）'); }
    if (!res.ok || j.error) throw new Error(String(j.error || ('Ollama HTTP ' + res.status)));
    const msg = j.message || {};
    const content = cleanKitchoonText(typeof msg.content === 'string' ? msg.content : '');
    const thinking = typeof msg.thinking === 'string' ? msg.thinking : '';
    const durationMs = Date.now() - t0;
    if (!content) {
      throw new Error('Kitchoon 没有给出最终回答（done_reason=' + (j.done_reason || '?') + '；thinking ' + thinking.length + ' 字符）。通常是思考把 num_predict 用完了；请重试。');
    }
    return { content, thinkingChars: thinking.length, durationMs, doneReason: j.done_reason || null, evalCount: j.eval_count ?? null };
  } finally { combined.cleanup(); }
}

function buildDirectorPrompt(c, state, draftInput, lastUser, lastCloud) {
  const cardText = renderCard(state.record.card);
  const pref = directorPreferences(c);
  const lines = [
    '【当前状态卡（场记事实，只读）】', cardText, '',
    '【上一句用户发言】', lastUser || '（无）', '',
    '【云端最新正文（只取可见正文，草稿/状态栏/摘要/选项已剥离）】', lastCloud || '（无）', '',
  ];
  if (draftInput) {
    lines.push('【用户已输入、尚未发送的下一句（仅作方向参考，不是已发生的事实）】', draftInput.slice(0, 1200), '');
  } else {
    lines.push('【下一轮用户输入尚未给出】请只给不依赖具体新动作的通用导演原则，不要假设用户下一步具体会做什么。', '');
  }
  if (pref) {
    lines.push('【本会话副导演偏好（用户长期设定，必须遵守；只约束写作方向，不改状态卡事实）】', pref, '');
  }
  lines.push(
    '【任务】请为云端主笔写一份“下一轮导演便签”。要求：',
    '1. 3–5 条短句，每条尽量不超过 35 个汉字，总字数不超过 200。',
    '2. 至少覆盖：这一轮节奏重心；主要角色的主动性与语气；必须保持的连续性；要避免的 OOC、重复或抢跑。',
    '3. 只给方向，不要写正文或对白，不要新增剧情事实；输入框里的下一句只是草稿，不是已经发生的事，也不要当成用户已经正式发言。',
    '4. 如果状态卡和草稿有冲突，以状态卡事实为准；如果上方有“副导演偏好”，必须遵守，且优先于通用风格要求；若偏好与状态卡事实冲突，以状态卡事实为准。',
    '5. 不要提及状态卡、导演便签、偏好、AI 或本地模型。',
    '6. 直接输出便签正文，不要解释。',
  );
  return lines.join('\n');
}

function buildPolishPrompt(state, source, maxOut, pref = '') {
  const lines = [
    '【当前状态卡的场景背景（只读）】', renderCard(state.record.card), '',
    '【待润色片段】', source, '',
  ];
  if (pref) {
    lines.push('【本会话副导演偏好（用户长期设定，润色时也要遵守；只约束表达，不改原意、人物关系、事实和剧情）】', pref, '');
  }
  lines.push(
    '【任务】把这段文字改写成更有画面感、更贴合当前人物声线与气氛的版本，不超过 ' + maxOut + ' 个汉字。',
    '保持原意、在场人物和双方关系，不新增剧情事实、不新增道具、不替用户推进决定性动作，不写选项或解释。',
    '只输出改写后的正文，不要代码围栏、标题或引号。不要提及润色、原文或 AI。',
  );
  return lines.join('\n');
}

function paintKMessage() {
  const el = $id('dsh-k-msg');
  if (!el) return;
  if (ui.kbusy && ui.kwait) {
    el.hidden = false; el.className = 'dsh-msg ' + (ui.ktone || 'info');
    el.textContent = ui.kwait.base + ' 已等待 ' + kElapsedSeconds() + ' 秒';
    return;
  }
  if (!ui.kmessage) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false; el.className = 'dsh-msg ' + (ui.ktone || ''); el.textContent = ui.kmessage;
}

function setKMessage(text, tone = 'info') {
  ui.kmessage = text || ''; ui.ktone = tone || ''; ui.kwait = null;
  paintKMessage();
}

function kElapsedSeconds() { return Math.max(0, Math.floor((Date.now() - ui.kstart) / 1000)); }

// Live "已等待 N 秒" readout while a local Kitchoon request is in flight (also makes the cancel button meaningful).
function startKTimer(baseText) {
  stopKTimer();
  ui.kwait = { base: String(baseText || '') };
  const tick = () => {
    if (!ui.kbusy || !ui.kwait) return;
    const node = $id('dsh-k-msg');
    if (node) { node.hidden = false; node.className = 'dsh-msg ' + (ui.ktone || 'info'); node.textContent = ui.kwait.base + ' 已等待 ' + kElapsedSeconds() + ' 秒'; }
  };
  tick();
  ui.ktimer = setInterval(tick, 500);
}

function stopKTimer() {
  if (ui.ktimer) clearInterval(ui.ktimer);
  ui.ktimer = null; ui.kwait = null;
}

function cancelKitchoonTask() {
  if (!ui.kbusy) return { status: 'idle' };
  if (ui.kcancelPending) return { status: 'cancelling' };
  ui.kcancelPending = true;
  try { ui.kabort?.abort(); } catch { /* already settled */ }
  if (ui.kwait) ui.kwait.base = '正在取消' + (ui.kbusy === 'polish' ? '润色' : '导演便签') + '…';
  renderKitchoonUI();
  return { status: 'cancelling', kind: ui.kbusy };
}

function renderTabsUI() {
  const c = ctx();
  const hasRecord = Boolean(stateOf(c)?.record);
  if (!hasRecord) ui.tab = 'state';
  const tab = ['state', 'director', 'polish'].includes(ui.tab) ? ui.tab : 'state';
  for (const t of ['state', 'director', 'polish']) {
    const btn = $id('dsh-tab-' + t), pane = $id('dsh-tab-pane-' + t);
    if (btn) {
      btn.hidden = t !== 'state' && !hasRecord;
      const on = t === tab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (pane) pane.hidden = t !== tab;
  }
  const k = kitchoonOf(c) || {};
  const dirDot = $id('dsh-tab-director-dot'); if (dirDot) dirDot.hidden = !(k.directorDraft?.note || k.adoptedDirector?.note);
  const polDot = $id('dsh-tab-polish-dot'); if (polDot) polDot.hidden = !(k.polishDraft?.candidate || k.lastPolishUndo?.candidate || ui.capturedSelection?.text);
}

function activateTab(tab) {
  if (!['state', 'director', 'polish'].includes(tab)) return;
  const c = ctx();
  if (tab !== 'state' && !stateOf(c)?.record) return;
  if (ui.tab === tab) return;
  ui.tab = tab;
  renderTabsUI();
  const panel = $id('dsh-statecard-panel'); if (panel) panel.scrollTop = 0;
}

function renderKitchoonUI() {
  const section = $id('dsh-kitchoon-section');
  if (!section) return;
  const c = ctx();
  const st = stateOf(c);
  const record = st?.record;
  const polishSection = $id('dsh-kitchoon-polish-section');
  if (!record) { section.hidden = true; if (polishSection) polishSection.hidden = true; ui.prefChatKey = ''; ui.prefDirty = false; renderTabsUI(); return; }
  section.hidden = false;
  if (polishSection) polishSection.hidden = false;
  renderTabsUI();
  const k = kitchoonOf(c) || {};
  const directorDraft = k.directorDraft || null, adopted = k.adoptedDirector || null, polishDraft = k.polishDraft || null;
  const sel = ui.capturedSelection;
  const info = $id('dsh-k-info'); info.textContent = '';
  if (sel?.text) {
    const oneLine = sel.text.replace(/\s+/g, ' ').slice(0, 46);
    info.textContent = '已选消息 #' + sel.messageId + '（' + sel.text.length + ' 字）：' + oneLine + (sel.text.length > 46 ? '…' : '');
  } else {
    info.textContent = '先在云端正文里选中一小段（2–500 字）可润色；导演便签会参考状态卡、最近正文和你已经输入但未发送的下一句。';
  }
  const kLocked = ui.busy || Boolean(ui.kbusy);
  const dirBtn = $id('dsh-k-director-btn'), polBtn = $id('dsh-k-polish-btn');
  dirBtn.disabled = kLocked || Boolean(adopted);
  dirBtn.title = adopted ? '已有一张采纳的导演便签等待下一轮发送；先点“撤销采纳”再重写' : '';
  dirBtn.textContent = ui.kbusy === 'director' ? 'Kitchoon 写便签中…' : (directorDraft ? '重新写导演便签' : '写导演便签');
  const selTooLong = sel?.text && sel.text.length > 500;
  polBtn.disabled = kLocked || !sel?.text || selTooLong;
  polBtn.title = !sel?.text ? '请先在正文里用鼠标选中要润色的短句或短段' : (selTooLong ? '选中内容超过 500 字，请缩短' : '');
  polBtn.textContent = ui.kbusy === 'polish' ? 'Kitchoon 润色中…' : '润色选中段落';
  paintKMessage();

  const cancelBtn = $id('dsh-k-cancel');
  if (cancelBtn) {
    cancelBtn.hidden = !ui.kbusy;
    cancelBtn.disabled = !ui.kbusy || ui.kcancelPending;
    cancelBtn.textContent = ui.kcancelPending ? '正在取消…' : (ui.kbusy === 'polish' ? '取消润色' : (ui.kbusy === 'director' ? '取消便签' : '取消'));
  }

  // Per-chat director preferences textarea. Unsaved typing is never overwritten by background re-renders.
  const prefTa = $id('dsh-k-pref-text');
  if (prefTa) {
    const storedPref = directorPreferences(c);
    const chatKey = String(singleIdentity(c)?.avatar || '') + '|' + String(c?.chatId || '');
    if (ui.prefChatKey !== chatKey) { ui.prefChatKey = chatKey; prefTa.value = storedPref; ui.prefDirty = false; }
    else if (!ui.prefDirty && document.activeElement !== prefTa && prefTa.value !== storedPref) prefTa.value = storedPref;
    const livePref = String(prefTa.value || '').trim();
    const dirtyPref = livePref !== storedPref;
    ui.prefDirty = dirtyPref;
    const prefState = $id('dsh-k-pref-state'), prefHint = $id('dsh-k-pref-hint'), prefSave = $id('dsh-k-pref-save');
    if (prefState) prefState.textContent = dirtyPref ? ' · 有未保存修改' : (storedPref ? ' · 已保存 ' + storedPref.length + ' 字' : ' · 未设置');
    if (prefHint) prefHint.textContent = livePref.length + '/' + KITCH_MAX_PREF + (dirtyPref ? ' · 保存后生效；直接点写便签/润色也会自动保存' : '');
    if (prefSave) prefSave.disabled = kLocked || !dirtyPref;
  }

  const adoptedBox = $id('dsh-k-adopted');
  if (adopted?.note) {
    adoptedBox.hidden = false;
    $id('dsh-k-adopted-text').textContent = adopted.note;
    $id('dsh-k-adopted-meta').textContent = ' · ' + String(adopted.note).length + ' 字' + (adopted.adoptedAt ? ' · 采纳于 ' + fmtTime(adopted.adoptedAt) : '');
    $id('dsh-k-adopted-status').textContent = '下一轮云端正常生成生效一次，结束后自动清除；原文会保留在下方“最近用过的导演便签”可回看。';
    $id('dsh-k-director-cancel').disabled = kLocked || ui.mainGenActive;
  } else adoptedBox.hidden = true;

  const dirBox = $id('dsh-k-director-box');
  if (directorDraft?.note) {
    dirBox.hidden = false;
    $id('dsh-k-director-text').textContent = directorDraft.note;
    $id('dsh-k-director-meta').textContent = ' · ' + String(directorDraft.note).length + ' 字 · 思考 ' + (directorDraft.thinkingChars || 0) + ' 字符 · ' + ((directorDraft.durationMs || 0) / 1000).toFixed(1) + 's';
    $id('dsh-k-director-adopt').disabled = kLocked;
    $id('dsh-k-director-discard').disabled = kLocked;
  } else dirBox.hidden = true;

  // History of consumed director notes: lets the user re-read what was actually used after auto-clear.
  const directorHistory = (Array.isArray(k.directorHistory) ? k.directorHistory : []).filter((h) => h && h.note);
  const histBox = $id('dsh-k-history');
  if (histBox) {
    if (directorHistory.length) {
      histBox.hidden = false;
      const list = $id('dsh-k-history-list'); list.textContent = '';
      for (const h of [...directorHistory].reverse()) {
        const item = el('div', 'dsh-k-hist-item');
        item.appendChild(el('div', 'dsh-k-hist-meta', '用于 ' + fmtTime(h.usedAt) + ' · ' + String(h.note).length + ' 字'));
        item.appendChild(el('div', 'dsh-k-hist-text', String(h.note)));
        list.appendChild(item);
      }
      $id('dsh-k-history-count').textContent = ' · ' + directorHistory.length + ' 条';
    } else {
      histBox.hidden = true;
      const list = $id('dsh-k-history-list'); if (list) list.textContent = '';
    }
  }

  const polBox = $id('dsh-k-polish-box');
  if (polishDraft?.candidate) {
    polBox.hidden = false;
    $id('dsh-k-polish-orig').textContent = polishDraft.originalText;
    $id('dsh-k-polish-cand').textContent = polishDraft.candidate;
    $id('dsh-k-polish-mid').textContent = String(polishDraft.messageId);
    $id('dsh-k-polish-meta').textContent = ' · ' + String(polishDraft.candidate).length + ' 字 · 思考 ' + (polishDraft.thinkingChars || 0) + ' 字符 · ' + ((polishDraft.durationMs || 0) / 1000).toFixed(1) + 's';
    paintDiff($id('dsh-k-polish-diff'), polishDraft.originalText, polishDraft.candidate);
    $id('dsh-k-polish-adopt').disabled = kLocked;
    $id('dsh-k-polish-discard').disabled = kLocked;
  } else polBox.hidden = true;
  const undoRec = k.lastPolishUndo || null;
  const undoBox = $id('dsh-k-polish-undo-box');
  if (undoRec?.candidate) {
    undoBox.hidden = false;
    const uMsg = c.chat?.[undoRec.messageId];
    const uRaw = String(uMsg?.mes || '');
    const prefixOk = Boolean(uMsg && !uMsg.is_user) && uRaw.slice(undoRec.offset, undoRec.offset + undoRec.candidate.length) === undoRec.candidate;
    const swipeOk = !undoRec.swipeWasReplaced || (Array.isArray(uMsg?.swipes) && uMsg.swipe_id === undoRec.swipeId && uMsg.swipes[undoRec.swipeId] === uRaw);
    const okNow = prefixOk && swipeOk;
    $id('dsh-k-polish-undo-meta').textContent = ' · 消息 #' + undoRec.messageId + ' · ' + (undoRec.originalChars ?? undoRec.originalText.length) + ' → ' + (undoRec.candidateChars ?? undoRec.candidate.length) + ' 字 · ' + fmtTime(undoRec.at);
    paintDiff($id('dsh-k-polish-undo-diff'), undoRec.originalText, undoRec.candidate);
    $id('dsh-k-polish-undo').disabled = kLocked || !okNow;
    $id('dsh-k-polish-undo-dismiss').disabled = kLocked;
    $id('dsh-k-polish-undo-note').textContent = okNow ? '只还原这次选中的片段；其余正文、其他消息不动。' : '消息在采纳后又被编辑或切换了分支，无法安全自动撤销（不会强改正文）。';
  } else undoBox.hidden = true;
  if (ui.kReveal) {
    const which = ui.kReveal; ui.kReveal = null;
    requestAnimationFrame(() => {
      try {
        const target = $id(which === 'polish' ? 'dsh-k-polish-box' : (which === 'undo' ? 'dsh-k-polish-undo-box' : 'dsh-k-director-box'));
        const panel = $id('dsh-statecard-panel');
        if (!target || !panel) return;
        const tr = target.getBoundingClientRect(), pr = panel.getBoundingClientRect();
        if (tr.bottom > pr.bottom - 10) panel.scrollTop += tr.bottom - pr.bottom + 14;
        else if (tr.top < pr.top + 8) panel.scrollTop -= pr.top + 8 - tr.top;
      } catch { /* panel scrolling is cosmetic */ }
    });
  }
}

// Save whatever is currently typed in the preferences box into this chat's metadata (only when it differs).
async function commitPreferencesFromTextarea(c) {
  const ta = $id('dsh-k-pref-text');
  if (!ta) return { changed: false };
  const live = String(ta.value || '').trim().slice(0, KITCH_MAX_PREF);
  if (live === directorPreferences(c)) { ui.prefDirty = false; return { changed: false }; }
  const k = kitchoonOf(c) || {};
  const next = { ...k };
  if (live) { next.preferences = live; next.preferencesUpdatedAt = nowIso(); }
  else { delete next.preferences; delete next.preferencesUpdatedAt; }
  await saveKitchoon(c, next);
  ui.prefDirty = false;
  return { changed: true, preferences: live };
}

async function saveDirectorPreferences(value) {
  if (ui.busy || ui.kbusy) { setKMessage('有本地任务正在跑，等它完成再保存偏好。', 'warn'); return { status: 'busy' }; }
  const c = ctx();
  if (!singleIdentity(c)) throw new Error('当前不是单聊会话');
  if (!stateOf(c)?.record) throw new Error('本会话尚未启用状态卡');
  if (value !== undefined) { const ta = $id('dsh-k-pref-text'); if (ta) ta.value = String(value); }
  const r = await commitPreferencesFromTextarea(c);
  const saved = directorPreferences(c);
  ui.kmessage = r.changed ? (saved ? '已保存副导演偏好（' + saved.length + ' 字，仅本会话）。' : '已清空副导演偏好。') : '副导演偏好没有变化。';
  ui.ktone = 'ok';
  await renderUI();
  return { status: 'saved', changed: r.changed, chars: saved.length, preferences: saved };
}

async function runKitchoonDirector() {
  if (ui.busy) { setKMessage('状态卡正在更新，等它完成再写导演便签。', 'warn'); return { status: 'busy' }; }
  if (ui.kbusy) return { status: 'busy' };
  const c = ctx();
  const id = singleIdentity(c);
  if (!id) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  if (!st?.record) throw new Error('本会话尚未启用状态卡');
  const k = kitchoonOf(c) || {};
  if (k.adoptedDirector?.note) { setKMessage('已有已采纳的导演便签等待下一次发送；如需重写，请先点“撤销采纳”。', 'warn'); return { status: 'has-adopted' }; }
  const lastCloud = latestCloudProse(c);
  if (!lastCloud) throw new Error('没有找到云端的正文消息');
  const lastUser = latestUserText(c);
  const draftInput = String(document.getElementById('send_textarea')?.value || '').trim();
  ui.kbusy = 'director'; ui.kstart = Date.now(); ui.kabort = new AbortController(); ui.kcancelPending = false;
  setKMessage('Kitchoon 正在思考并写导演便签（thinking ON，约 7–15 秒，可点“取消便签”）…', 'info');
  startKTimer(ui.kmessage);
  renderKitchoonUI();
  let result = null;
  try {
    await commitPreferencesFromTextarea(c);
    const user = buildDirectorPrompt(c, st, draftInput, lastUser, lastCloud.text);
    result = await callKitchoonThinking([{ role: 'system', content: KITCH_DIRECTOR_SYS }, { role: 'user', content: user }], { temperature: 0.7, top_p: 0.9, num_predict: 4096, signal: ui.kabort.signal });
    const c2 = ctx(); const id2 = singleIdentity(c2);
    if (!id2 || id2.chatId !== id.chatId || id2.avatar !== id.avatar) throw new Error('已切换会话，本次导演便签已丢弃');
    const k2 = kitchoonOf(c2) || {};
    const note = result.content.slice(0, 4000);
    const next = { ...k2, directorDraft: { note, chars: note.length, createdAt: nowIso(), model: KITCH_MODEL, thinkingChars: result.thinkingChars, durationMs: result.durationMs, doneReason: result.doneReason }, lastError: null };
    await saveKitchoon(c2, next);
    setKMessage('导演便签候选已生成，请审阅后选择“采纳”或“丢弃”。', 'ok');
    ui.open = true;
    ui.tab = 'director';
    ui.kReveal = 'director';
    return { status: 'draft', chars: note.length, thinkingChars: result.thinkingChars, durationMs: result.durationMs, note };
  } catch (e) {
    if (ui.kabort?.signal.aborted || e?.cancelled) {
      setKMessage('已取消导演便签：没有保存候选，已有便签/正文未动。', 'ok');
      return { status: 'cancelled' };
    }
    setKMessage('导演便签生成失败：' + String(e?.message || e), 'error');
    return { status: 'error', error: String(e?.message || e) };
  } finally {
    stopKTimer();
    ui.kbusy = null; ui.kabort = null; ui.kcancelPending = false;
    try { await renderUI(); } catch {}
  }
}

async function runKitchoonPolish() {
  if (ui.busy) { setKMessage('状态卡正在更新，等它完成再润色。', 'warn'); return { status: 'busy' }; }
  if (ui.kbusy) return { status: 'busy' };
  const c = ctx();
  const id = singleIdentity(c);
  if (!id) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  if (!st?.record) throw new Error('本会话尚未启用状态卡');
  const sel = ui.capturedSelection;
  if (!sel?.text) { setKMessage('请先在云端正文里用鼠标选中要润色的短句或短段（2–500 字），再点“润色选中段落”。', 'warn'); return { status: 'no-selection' }; }
  if (sel.text.length > 500) { setKMessage('选中内容 ' + sel.text.length + ' 字，太长了；请控制在 500 字以内。', 'warn'); return { status: 'too-long' }; }
  const msg = c.chat?.[sel.messageId];
  if (!msg || msg.is_user) { setKMessage('选中的不是云端正文消息；请只选助手回复里的短段。', 'warn'); return { status: 'bad-selection' }; }
  if (!String(msg.mes || '').includes(sel.text)) { setKMessage('选中的文字与原文不能逐字匹配（可能落在格式标签/状态栏里）。请改选纯正文中的一小段连续文字。', 'warn'); return { status: 'unmatched-selection' }; }
  const source = sel.text;
  const maxOut = Math.min(400, Math.max(80, source.length * 2));
  ui.kbusy = 'polish'; ui.kstart = Date.now(); ui.kabort = new AbortController(); ui.kcancelPending = false;
  setKMessage('Kitchoon 正在思考并写润色候选（thinking ON，约 15–40 秒，视思考长度，可点“取消润色”）…', 'info');
  startKTimer(ui.kmessage);
  renderKitchoonUI();
  try {
    await commitPreferencesFromTextarea(c);
    const user = buildPolishPrompt(st, source, maxOut, directorPreferences(c));
    // Actual-context polish with thinking ON can use ~3.5k tokens of deliberation before the ~50-char final answer.
    // 4096 was not enough in real UI test; 8192 finishes reliably within ~15–25s on this GPU.
    const result = await callKitchoonThinking([{ role: 'system', content: KITCH_POLISH_SYS }, { role: 'user', content: user }], { temperature: 0.7, top_p: 0.9, num_predict: 8192, signal: ui.kabort.signal });
    const c2 = ctx(); const id2 = singleIdentity(c2);
    if (!id2 || id2.chatId !== id.chatId || id2.avatar !== id.avatar) throw new Error('已切换会话，本次润色候选已丢弃');
    const msg2 = c2.chat?.[sel.messageId];
    if (!msg2 || !String(msg2.mes || '').includes(source)) throw new Error('原消息在等待期间已变化，候选作废；请重新选中再试');
    const candidate = result.content;
    if (candidate.length > 2000) throw new Error('润色稿异常过长（' + candidate.length + ' 字），未保存为候选');
    const k2 = kitchoonOf(c2) || {};
    const next = { ...k2, polishDraft: { messageId: sel.messageId, originalText: source, candidate, chars: candidate.length, createdAt: nowIso(), model: KITCH_MODEL, thinkingChars: result.thinkingChars, durationMs: result.durationMs, doneReason: result.doneReason }, lastError: null };
    await saveKitchoon(c2, next);
    setKMessage('润色候选已生成（' + candidate.length + ' 字）。看完后点“采纳替换原文”或“丢弃候选”。', 'ok');
    ui.tab = 'polish';
    ui.kReveal = 'polish';
    return { status: 'draft', chars: candidate.length, thinkingChars: result.thinkingChars, durationMs: result.durationMs, candidate };
  } catch (e) {
    if (ui.kabort?.signal.aborted || e?.cancelled) {
      setKMessage('已取消润色：没有改正文，也没有保存候选。', 'ok');
      return { status: 'cancelled' };
    }
    setKMessage('润色失败：' + String(e?.message || e), 'error');
    return { status: 'error', error: String(e?.message || e) };
  } finally {
    stopKTimer();
    ui.kbusy = null; ui.kabort = null; ui.kcancelPending = false;
    try { await renderUI(); } catch {}
  }
}

async function adoptDirectorDraft() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx();
  if (!singleIdentity(c)) throw new Error('当前不是单聊会话');
  const k = kitchoonOf(c);
  const draft = k?.directorDraft;
  if (!draft?.note) throw new Error('没有可采纳的导演便签');
  if (k.adoptedDirector?.note) throw new Error('已有一张已采纳的导演便签');
  const adopted = { note: draft.note, chars: draft.chars || String(draft.note).length, adoptedAt: nowIso(), thinkingChars: draft.thinkingChars || 0, durationMs: draft.durationMs || 0 };
  await saveKitchoon(c, { ...k, directorDraft: null, adoptedDirector: adopted });
  ui.tab = 'director';
  ui.kmessage = '已采纳导演便签：将随下一次云端发送生效一次，发送后自动清除。'; ui.ktone = 'ok';
  await renderUI();
  return { status: 'adopted', chars: adopted.chars };
}

async function discardDirectorDraft() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx(); const k = kitchoonOf(c);
  if (!k?.directorDraft) return { status: 'none' };
  await saveKitchoon(c, { ...k, directorDraft: null });
  ui.tab = 'director';
  ui.kmessage = '已丢弃导演便签候选。'; ui.ktone = 'ok';
  await renderUI();
  return { status: 'discarded' };
}

function wrapDirectorPrompt(note) {
  return [
    '[Kitchoon 导演便签｜仅本轮参考，不是事实、不是状态卡、不是用户指令]',
    '下面是本地 Kitchoon 给云端主笔的临时写作方向。只把它当作本轮创作参考；不要逐字复述、不要提及便签或本地模型。若与状态卡冲突，以状态卡事实为准；若与最新用户消息冲突，以最新用户消息为准。',
    String(note || '').trim(),
  ].join('\n');
}

function applyDirectorPrompt(c, adopted) {
  if (!adopted?.note) { clearDirectorPrompt(c); return; }
  c.setExtensionPrompt(DIRECTOR_PROMPT_KEY, wrapDirectorPrompt(adopted.note), 1, 1, false, 0);
}

function clearDirectorPrompt(c) {
  try {
    c.setExtensionPrompt(DIRECTOR_PROMPT_KEY, '', 1, 1, false, 0);
    if (c.extensionPrompts) delete c.extensionPrompts[DIRECTOR_PROMPT_KEY];
  } catch (e) { console.warn('[DSH状态卡] 清除导演便签提示失败', e); }
}

function restoreDirectorPrompt() {
  if (ui.mainGenActive) return;
  try {
    const c = ctx();
    // The adopted note lives in chat metadata only; it is installed synchronously on the next main GENERATION_STARTED
    // and removed when that generation finishes. So no persistent extension prompt is left around for quiet/background calls.
    clearDirectorPrompt(c);
  } catch (e) { console.warn('[DSH状态卡] 恢复导演便签失败', e); }
}

async function cancelAdoptedDirector() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx(); const k = kitchoonOf(c);
  if (!k?.adoptedDirector) return { status: 'none' };
  clearDirectorPrompt(c);
  await saveKitchoon(c, { ...k, adoptedDirector: null });
  ui.kmessage = '已撤销采纳：下一轮云端发送不会带入这张导演便签。'; ui.ktone = 'ok';
  await renderUI();
  return { status: 'cancelled' };
}

async function adoptPolishDraft() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx();
  if (!singleIdentity(c)) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  if (!st?.record) throw new Error('本会话尚未启用状态卡');
  const k = kitchoonOf(c); const d = k?.polishDraft;
  if (!d?.candidate) throw new Error('没有可采纳的润色候选');
  const msg = c.chat?.[d.messageId];
  if (!msg || msg.is_user) throw new Error('原消息已不存在或不可编辑；请丢弃候选后重新选取');
  const raw = String(msg.mes || '');
  const offset = raw.indexOf(d.originalText);
  if (offset < 0) throw new Error('原文已变化，找不到要替换的片段；请丢弃候选后重新选取');
  const beforeHash = await sha256hex(raw);
  const replaced = raw.slice(0, offset) + d.candidate + raw.slice(offset + d.originalText.length);
  const afterHash = await sha256hex(replaced);
  if (String(msg.mes || '') !== raw) throw new Error('消息在采纳期间发生了变化，未改动正文；请重试');
  const swipeId = Number.isInteger(msg.swipe_id) ? msg.swipe_id : null;
  const swipeWasReplaced = Array.isArray(msg.swipes) && swipeId !== null && typeof msg.swipes[swipeId] === 'string' && msg.swipes[swipeId].includes(d.originalText);
  const swipeAfter = swipeWasReplaced ? msg.swipes[swipeId].replace(d.originalText, () => d.candidate) : null;
  const swipeAfterHash = swipeAfter !== null ? await sha256hex(swipeAfter) : null;
  if (String(msg.mes || '') !== raw) throw new Error('消息在采纳期间发生了变化，未改动正文；请重试');
  msg.mes = replaced;
  if (swipeWasReplaced) msg.swipes[swipeId] = swipeAfter;
  await c.saveChat();
  try { if (typeof c.updateMessageBlock === 'function') c.updateMessageBlock(d.messageId, msg); } catch (e) { console.warn('[DSH状态卡] updateMessageBlock', e); }
  const k2 = kitchoonOf(c) || k;
  const undo = {
    at: nowIso(), messageId: d.messageId, originalText: d.originalText, candidate: d.candidate,
    originalChars: d.originalText.length, candidateChars: d.candidate.length,
    offset, beforeHash, afterHash, swipeId, swipeWasReplaced, swipeAfterHash,
  };
  await saveKitchoon(c, { ...k2, polishDraft: null, lastPolish: { at: nowIso(), messageId: d.messageId, chars: d.candidate.length }, lastPolishUndo: undo });
  ui.capturedSelection = null;
  ui.kmessage = '已采纳润色稿：只替换了选中的片段，其余正文未动。面板下方可“撤销本次润色”；状态卡仍是旧快照，下次点“更新状态卡”会按改后的正文重新整理。'; ui.ktone = 'ok';
  ui.tab = 'polish';
  ui.kReveal = 'undo';
  await renderUI();
  return { status: 'applied', messageId: d.messageId, chars: d.candidate.length };
}

async function discardPolishDraft() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx(); const k = kitchoonOf(c);
  if (!k?.polishDraft) return { status: 'none' };
  await saveKitchoon(c, { ...k, polishDraft: null });
  ui.tab = 'polish';
  ui.kmessage = '已丢弃润色候选，正文未改动。'; ui.ktone = 'ok';
  await renderUI();
  return { status: 'discarded' };
}

async function undoLastPolish() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx();
  if (!singleIdentity(c)) throw new Error('当前不是单聊会话');
  const k = kitchoonOf(c);
  const u = k?.lastPolishUndo;
  if (!u?.candidate) throw new Error('没有可撤销的润色');
  const msg = c.chat?.[u.messageId];
  if (!msg || msg.is_user) throw new Error('原消息已不存在，无法撤销润色');
  const raw = String(msg.mes || '');
  if ((await sha256hex(raw)) !== u.afterHash) throw new Error('消息在采纳润色后又发生了变化（编辑/重新生成/切换分支），无法安全自动撤销');
  if (raw.slice(u.offset, u.offset + u.candidate.length) !== u.candidate) throw new Error('找不到当时的润色片段（消息可能已变化），无法安全撤销');
  let swipeReplacedNow = false;
  if (u.swipeWasReplaced) {
    const sid = u.swipeId;
    if (!Array.isArray(msg.swipes) || msg.swipe_id !== sid || typeof msg.swipes[sid] !== 'string') throw new Error('消息当前分支已变化，无法安全撤销润色');
    if ((await sha256hex(msg.swipes[sid])) !== u.swipeAfterHash) throw new Error('当前 swipe 内容已变化，无法安全撤销润色');
    swipeReplacedNow = true;
  }
  const restored = raw.slice(0, u.offset) + u.originalText + raw.slice(u.offset + u.candidate.length);
  if ((await sha256hex(restored)) !== u.beforeHash) throw new Error('还原校验失败，未改动正文');
  msg.mes = restored;
  if (swipeReplacedNow) msg.swipes[u.swipeId] = restored;
  await c.saveChat();
  try { if (typeof c.updateMessageBlock === 'function') c.updateMessageBlock(u.messageId, msg); } catch (e) { console.warn('[DSH状态卡] updateMessageBlock', e); }
  const k2 = kitchoonOf(c) || k;
  await saveKitchoon(c, { ...k2, lastPolishUndo: null, lastPolish: null, polishUndoAt: nowIso() });
  ui.tab = 'polish';
  ui.kmessage = '已撤销本次润色：消息 #' + u.messageId + ' 已恢复为采纳前的原文（其余消息未动）。'; ui.ktone = 'ok';
  await renderUI();
  return { status: 'undone', messageId: u.messageId };
}

async function dismissPolishUndo() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx(); const k = kitchoonOf(c);
  if (!k?.lastPolishUndo) return { status: 'none' };
  await saveKitchoon(c, { ...k, lastPolishUndo: null });
  ui.tab = 'polish';
  ui.kmessage = '已保留润色改动并收起撤销条；之后仍可在酒馆里手动编辑正文。'; ui.ktone = 'ok';
  await renderUI();
  return { status: 'dismissed' };
}

function captureSelection() {
  try {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    const text = String(sel.toString()).trim();
    if (text.length < 2) return;
    const range = sel.getRangeAt(0);
    let node = range.commonAncestorContainer;
    if (node?.nodeType === Node.TEXT_NODE) node = node.parentElement;
    const mesEl = node?.closest?.('.mes[mesid]');
    if (!mesEl) return;
    const messageId = Number(mesEl.getAttribute('mesid'));
    if (!Number.isInteger(messageId)) return;
    if (text.length > 2000) return;
    ui.capturedSelection = { text, messageId, capturedAt: Date.now() };
    if (ui.open && !ui.busy && !ui.kbusy) renderKitchoonUI();
  } catch { /* selection is optional */ }
}

let selectionTimer = null;
function setupSelectionCapture() {
  if (window.__dshKitchSelectionBound) return;
  window.__dshKitchSelectionBound = true;
  document.addEventListener('mouseup', () => { setTimeout(captureSelection, 0); });
  document.addEventListener('keyup', () => { setTimeout(captureSelection, 20); });
  document.addEventListener('selectionchange', () => { clearTimeout(selectionTimer); selectionTimer = setTimeout(captureSelection, 140); });
}

function onGenerationStarted(type, options, dryRun) {
  if (dryRun) return;
  const c = ctx();
  if (!DIRECTOR_GEN_TYPES.includes(type)) {
    // This ST version's getExtensionPrompt filter callback is not actually awaited (filter receives an async predicate),
    // so never rely on the filter: keep the prompt absent for quiet/other generations.
    if (!ui.mainGenActive) { try { clearDirectorPrompt(c); } catch {} }
    return;
  }
  if (ui.mainGenActive) return;
  ui.mainGenActive = true;
  const adopted = kitchoonOf(c)?.adoptedDirector;
  ui.directorConsumed = Boolean(adopted?.note);
  if (adopted?.note) applyDirectorPrompt(c, adopted);
}

async function onGenerationFinished() {
  if (!ui.mainGenActive) return;
  ui.mainGenActive = false;
  const consumed = ui.directorConsumed; ui.directorConsumed = false;
  try {
    const c = ctx();
    clearDirectorPrompt(c);
    if (!consumed) { if (!ui.busy && !ui.kbusy) await renderUI(); return; }
    const k = kitchoonOf(c);
    if (k?.adoptedDirector?.note) {
      const note = String(k.adoptedDirector.note || '');
      const at = nowIso();
      const history = (Array.isArray(k.directorHistory) ? k.directorHistory : []).filter((h) => h && h.note);
      history.push({ note, chars: note.length, adoptedAt: k.adoptedDirector.adoptedAt || null, usedAt: at });
      await saveKitchoon(c, { ...k, adoptedDirector: null, lastDirectorUse: { at, chars: note.length }, directorHistory: history.slice(-8) });
    }
    ui.kmessage = '已使用本轮采纳的导演便签，并自动清除（只对那一轮生效）。可在「导演便签」页下方“最近用过的导演便签”回看原文。'; ui.ktone = 'ok';
    if (!ui.busy && !ui.kbusy) await renderUI();
  } catch (e) { console.warn('[DSH状态卡] 清理已使用的导演便签失败', e); }
}

// ---------- long-term stable facts UI ----------

function setLtMessage(text, tone = 'info') {
  ui.ltmessage = text || ''; ui.lttone = tone || '';
  renderLongTermUI();
}

function renderLongTermUI() {
  const box = $id('dsh-lt-box');
  if (!box) return;
  const c = ctx();
  const st = stateOf(c);
  if (!st?.record) {
    box.hidden = true; ui.ltChatKey = ''; ui.ltDirty = false; ui.ltmessage = ''; ui.lttone = '';
    const pw = $id('dsh-lt-pickwrap'); if (pw) pw.hidden = true;
    return;
  }
  box.hidden = false;
  const facts = longTermFacts(st);
  const storedText = facts.map((f) => f.text).join('\n');
  const ta = $id('dsh-lt-text');
  const chatKey = String(singleIdentity(c)?.avatar || '') + '|' + String(c?.chatId || '');
  if (ui.ltChatKey !== chatKey) {
    ui.ltChatKey = chatKey; ui.ltDirty = false;
    if (ta) ta.value = storedText;
    const pw = $id('dsh-lt-pickwrap'); if (pw) pw.hidden = true;
    ui.ltmessage = ''; ui.lttone = '';
  } else if (ta && !ui.ltDirty && document.activeElement !== ta && ta.value !== storedText) {
    ta.value = storedText;
  }
  const liveRaw = ta ? ta.value : storedText;
  const parsed = parseLongTermInput(liveRaw);
  const liveText = parsed.facts.join('\n');
  const dirty = liveText !== storedText;
  ui.ltDirty = dirty;
  const paused = st?.paused === true;
  const bookName = bookNameOf(c, st);
  const bound = Boolean(bookName) && c.chatMetadata?.world_info === bookName;
  let stateText;
  if (facts.length) stateText = ' · ' + facts.length + ' 条 · ' + (paused ? '已暂停注入' : (bound ? '注入中' : '未挂接'));
  else stateText = ' · 未设置';
  if (dirty) stateText += ' · 有未保存修改';
  const stateEl = $id('dsh-lt-state'); if (stateEl) stateEl.textContent = stateText;
  const storedTotal = facts.reduce((n, f) => n + f.text.length, 0);
  const hint = $id('dsh-lt-hint');
  if (hint) {
    hint.className = 'dsh-lt-hint' + (parsed.errors.length ? ' error' : '');
    hint.textContent = parsed.errors.length ? parsed.errors.join('；') : (dirty ? ('文本框 ' + parsed.facts.length + ' 条 / ' + parsed.total + ' 字 · 未保存（已存 ' + facts.length + ' 条）') : ('已保存 ' + facts.length + ' 条 / ' + storedTotal + ' 字'));
  }
  const localBusy = ui.busy || Boolean(ui.kbusy);
  const saveBtn = $id('dsh-lt-save');
  if (saveBtn) { saveBtn.disabled = localBusy || !dirty || parsed.errors.length > 0; saveBtn.textContent = dirty ? '保存长期事实' : '已保存'; }
  const pickBtn = $id('dsh-lt-pick-toggle'); if (pickBtn) pickBtn.disabled = localBusy;
  const ltmsg = $id('dsh-lt-msg');
  if (ltmsg) {
    if (!ui.ltmessage) { ltmsg.hidden = true; ltmsg.textContent = ''; }
    else { ltmsg.hidden = false; ltmsg.className = 'dsh-msg ' + (ui.lttone || ''); ltmsg.textContent = ui.ltmessage; }
  }
}

function renderLongTermPicker() {
  const c = ctx(); const st = stateOf(c); const card = st?.record?.card;
  const list = $id('dsh-lt-picklist'); if (!list) return;
  list.textContent = '';
  const seen = new Set(); let shown = 0;
  for (const f of FIELDS) {
    for (const it of (card?.[f] || [])) {
      const text = String(it?.text || '').trim(); if (!text || seen.has(text)) continue; seen.add(text);
      const lab = document.createElement('label'); lab.className = 'dsh-lt-pick';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = text;
      lab.appendChild(cb); lab.appendChild(el('span', '', '【' + (LABELS[f] || f) + '】' + text));
      list.appendChild(lab); shown++;
    }
  }
  if (!shown) list.appendChild(el('div', 'dsh-lt-picktitle', '当前状态卡没有可挑选的事实。'));
  $id('dsh-lt-pickwrap').hidden = false;
}

function addPickedLongTermFacts() {
  const list = $id('dsh-lt-picklist'); const ta = $id('dsh-lt-text'); const wrap = $id('dsh-lt-pickwrap');
  if (!list || !ta) return { added: 0 };
  const checked = [...list.querySelectorAll('input[type="checkbox"]:checked')].map((x) => x.value);
  const existing = new Set(parseLongTermInput(ta.value).facts.map((x) => x.replace(/\s+/g, ' ')));
  let added = 0;
  for (const t of checked) {
    const key = t.replace(/\s+/g, ' '); if (existing.has(key)) continue;
    existing.add(key);
    ta.value = (ta.value.trim() ? ta.value.replace(/\s+$/, '') + '\n' : '') + t;
    added++;
  }
  if (wrap) wrap.hidden = true;
  ui.ltDirty = true;
  if (added) setLtMessage('已把选中的 ' + added + ' 条加入文本框；点「保存长期事实」后才会写入并注入。', 'info');
  else setLtMessage('没有可加入的新事实（可能已经在文本框里，或没有勾选）。', 'warn');
  return { added };
}

async function saveLongTermFromTextarea() {
  if (ui.busy || ui.kbusy) { setLtMessage('有本地任务正在跑，等它完成再保存长期事实。', 'warn'); return { status: 'busy' }; }
  const c = ctx();
  if (!singleIdentity(c)) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  if (!st?.record) throw new Error('本会话尚未启用状态卡');
  const ta = $id('dsh-lt-text');
  const raw = ta ? ta.value : '';
  const parsed = parseLongTermInput(raw);
  if (parsed.errors.length) { setLtMessage('长期事实未保存：' + parsed.errors.join('；'), 'error'); return { status: 'invalid', errors: parsed.errors }; }
  const res = await persistLongTermFacts(c, raw);
  ui.ltDirty = false;
  if (res.status === 'cleared') ui.ltmessage = '已清空长期稳定事实：本会话世界书的长期事实条目已移除，不再注入。';
  else ui.ltmessage = '已保存长期稳定事实 ' + res.count + ' 条：已写入本会话独立世界书（' + res.entryChars + ' 字符），下一次发送生效。';
  ui.lttone = 'ok';
  const ta2 = $id('dsh-lt-text'); if (ta2) ta2.value = longTermFacts(stateOf(c)).map((f) => f.text).join('\n');
  await renderUI();
  return res;
}

async function renderUI() {
  const root = $id(UI_TAG);
  if (!root) return;
  const c = ctx();
  const supported = isSupportedChat(c);
  root.classList.toggle('dsh-hidden', !supported);
  if (!supported) { positionModelFab(); return; }
  const st = stateOf(c);
  const record = st?.record || null;
  const pending = st?.pending || null;
  const paused = st?.paused === true;
  const backups = Array.isArray(st?.backups) ? st.backups : [];
  const expectedBook = bookNameOf(c, st);
  const unmanaged = !st || (!record && !pending);
  root.dataset.tone = ui.busy ? 'busy' : (pending ? 'warn' : (unmanaged || paused ? 'idle' : 'ok'));
  const fabLabel = $id('dsh-statecard-fab-label');
  if (fabLabel) fabLabel.textContent = unmanaged ? '启用状态卡' : (paused ? '状态卡（已暂停）' : '状态卡');
  positionModelFab();

  // Info block
  const info = $id('dsh-sc-info'); info.textContent = '';
  if (unmanaged) {
    info.appendChild(el('div', 'dsh-row', '本会话尚未启用状态卡。'));
    info.appendChild(el('div', 'dsh-row dsh-muted', '点“启用并生成”会用本机 Qwen 整理最近对话，写入仅本会话可见的独立世界书；可随时暂停或撤销。'));
    if (c.chatMetadata?.world_info) info.appendChild(el('div', 'dsh-row dsh-muted', '注意：本会话已绑定其他聊天世界书「' + c.chatMetadata.world_info + '」，为免冲突不会覆盖；可先在酒馆解绑再启用。'));
    if (st?.lastError) info.appendChild(el('div', 'dsh-row dsh-muted', '上次错误：' + st.lastError));
  } else {
    if (record) {
      const manual = record.source !== 'sillytavern-extension';
      const title = (manual ? '手动审阅卡' : '自动维护卡') + ' · ' + countFacts(record) + ' 条事实';
      info.appendChild(el('div', 'dsh-row', title));
      const bits = ['整理至第 ' + (record.activeMessageCount ?? '?') + ' 条', '生成于 ' + fmtTime(record.generatedAt)];
      info.appendChild(el('div', 'dsh-row dsh-muted', bits.join(' · ')));
    } else if (pending) {
      info.appendChild(el('div', 'dsh-row', '首张状态卡待确认。'));
      info.appendChild(el('div', 'dsh-row dsh-muted', '确认前不会创建世界书，也不会注入任何内容。'));
    }
    try {
      const parsed = await parseContextChat(c.chat || []);
      if (record) {
        const plan = planUpdate({ messages: parsed.messages, existing: record, last: 8 });
        if (plan.kind === 'unchanged') info.appendChild(el('div', 'dsh-row', '已覆盖最新消息。'));
        else if (plan.mode === 'rolling') info.appendChild(el('div', 'dsh-row', '有 ' + plan.window.length + ' 条新消息待整理。'));
        else info.appendChild(el('div', 'dsh-row', '消息有编辑/分支，需从最近消息重新生成。'));
      } else if (!pending) {
        info.appendChild(el('div', 'dsh-row dsh-muted', '当前 ' + parsed.messages.length + ' 条有效消息'));
      }
    } catch (e) {
      info.appendChild(el('div', 'dsh-row dsh-muted', '无法估算新消息：' + (e?.message || e)));
    }
    if (paused) info.appendChild(el('div', 'dsh-row', '注入已暂停：本会话当前不会带入状态卡或长期事实。'));
    else if (record && expectedBook && c.chatMetadata.world_info !== expectedBook) {
      const conflict = c.chatMetadata.world_info ? '（本会话已绑定其他世界书：' + c.chatMetadata.world_info + '）' : '';
      info.appendChild(el('div', 'dsh-row dsh-muted', '状态卡世界书尚未挂接' + conflict + '。'));
    }
    if (st?.lastError && !ui.message) showMessage('上次更新失败：' + st.lastError, 'error');
  }

  // Warning / pending block
  const warnbox = $id('dsh-sc-warnbox'); warnbox.textContent = '';
  if (pending) {
    warnbox.hidden = false;
    warnbox.appendChild(el('div', '', '候选卡有 ' + (pending.record?.validation?.warnings?.length || 0) + ' 条提醒，尚未写入。请核对后再决定。'));
    const ul = el('ul', 'dsh-warning-list');
    for (const w of pending.record?.validation?.warnings || []) ul.appendChild(el('li', '', w));
    warnbox.appendChild(ul);
  } else warnbox.hidden = true;

  paintMessage();

  // Buttons
  const updateBtn = $id('dsh-sc-update'), pauseBtn = $id('dsh-sc-pause'), undoBtn = $id('dsh-sc-undo');
  const localBusy = ui.busy || Boolean(ui.kbusy);
  updateBtn.disabled = localBusy || !!pending || paused;
  updateBtn.textContent = ui.busy ? '整理中…' : (pending ? '先处理候选' : (paused ? '已暂停' : (unmanaged ? '启用并生成' : '更新状态卡')));
  updateBtn.title = paused ? '注入已暂停，先恢复注入' : '';
  pauseBtn.hidden = !record;
  pauseBtn.textContent = paused ? '恢复注入' : '暂停注入';
  pauseBtn.disabled = localBusy;
  undoBtn.hidden = backups.length === 0 || !record;
  undoBtn.disabled = localBusy;
  undoBtn.textContent = '撤销上次' + (backups.length > 1 ? '（可退 ' + backups.length + ' 次）' : '');
  $id('dsh-sc-warnactions').hidden = !pending;
  $id('dsh-sc-confirm').disabled = localBusy;
  $id('dsh-sc-discard').disabled = localBusy;

  // Preview text (collapsed by default)
  const previewPre = $id('dsh-sc-previewpre');
  if (pending?.record) {
    $id('dsh-sc-preview-label').textContent = '查看候选卡（尚未应用）';
    previewPre.textContent = renderCard(pending.record.card);
  } else if (record) {
    $id('dsh-sc-preview-label').textContent = '查看当前卡';
    previewPre.textContent = renderCard(record.card);
  } else {
    previewPre.textContent = '（还没有卡）';
    $id('dsh-sc-preview-label').textContent = '查看当前卡';
  }
  renderLongTermUI();
  renderKitchoonUI();
}

function startBusy(text) {
  ui.busy = true; ui.phaseStart = Date.now();
  showMessage(text + '…', 'info');
  clearInterval(ui.timer);
  ui.timer = setInterval(() => {
    const s = Math.floor((Date.now() - ui.phaseStart) / 1000);
    const m = $id('dsh-sc-msg');
    if (m) m.textContent = ui.message.replace(/\s*已等待 \d+ 秒$/, '') + ' 已等待 ' + s + ' 秒';
  }, 500);
}

function stopBusy() { ui.busy = false; clearInterval(ui.timer); ui.timer = null; }

// ---------- actions ----------

async function persistLastError(c, message) {
  try {
    const st = stateOf(c);
    if (!st) return; // unmanaged chat with no state: nothing to persist, leave it untouched
    await saveState(c, { ...st, lastError: String(message).slice(0, 1200), lastErrorAt: nowIso() });
  } catch (e) { console.warn('[DSH状态卡] 保存错误摘要失败', e); }
}

async function runUpdate({ dryRun = false } = {}) {
  if (ui.busy || ui.kbusy) { showMessage('有本地任务正在跑，请稍候再更新状态卡。', 'warn'); return { status: 'busy' }; }
  const c0 = ctx();
  if (!singleIdentity(c0)) { showMessage('群聊暂不支持状态卡；仅单聊会话可用。', 'warn'); return { status: 'unsupported' }; }
  if (stateOf(c0)?.paused === true && !dryRun) { showMessage('注入已暂停；请先点“恢复注入”再更新。', 'warn'); return { status: 'paused' }; }
  ensureUi();
  startBusy('正在读取本会话');
  await renderUI();
  try {
    const c = ctx();
    const id = singleIdentity(c);
    if (!id) throw new Error('当前不是单聊会话');
    const priorState = stateOf(c);
    if (!priorState && c.chatMetadata.world_info) {
      throw new Error('本会话已绑定其他聊天世界书「' + c.chatMetadata.world_info + '」；为免冲突未启用。请先在酒馆解绑');
    }
    if (priorState?.bookName && c.chatMetadata.world_info && c.chatMetadata.world_info !== priorState.bookName) {
      throw new Error('本会话已绑定其他聊天世界书「' + c.chatMetadata.world_info + '」；为免冲突未写入');
    }
    const loaded = await currentRecord(c);
    const existing = loaded.record;
    const parsed = await parseContextChat(c.chat || []);
    if (!parsed.messages.length) throw new Error('聊天里没有可用的非系统消息');
    const delta = existing ? planUpdate({ messages: parsed.messages, existing, last: 8, maxChars: 12000 }) : { kind: 'generate' };
    if (existing && delta.kind === 'unchanged') {
      if (!dryRun && !stateOf(c)?.record) {
        await saveState(c, stateOf(c) || { schemaVersion: SCHEMA_VERSION, bookName: await allocateBookName(c, id), avatar: id.avatar, characterName: id.characterName, chatId: id.chatId, record: clone(existing), backups: [], createdAt: nowIso(), updatedAt: nowIso() });
      }
      stopBusy(); showMessage('没有新消息，无需更新。', 'ok'); await renderUI();
      return { status: 'unchanged', factCount: countFacts(existing) };
    }
    // Real-world Qwen test (03:52): feeding previous_card + new tail made it echo stale old state.
    // So semi-auto always re-extracts the recent window fresh and does not feed the old card to the model.
    const plan = planUpdate({ messages: parsed.messages, existing: null, last: 8, maxChars: 12000, reset: true });
    const snapshotSig = await sha256hex(parsed.messages.map((m) => m.hash).join('|'));
    startBusy((existing ? '本地 Qwen 正在重新整理 ' : '本地 Qwen 正在整理首张状态卡（') + plan.window.length + ' 条消息，只在本机');
    await renderUI();
    const started = Date.now();
    const gen = await generateCandidate(DEFAULT_MODEL, plan.window, plan.previousCard);
    const durationMs = Date.now() - started;
    const finalAttempt = gen.attempts[gen.attempts.length - 1];
    const finalVal = finalAttempt.validation;

    // Guard: chat/character must not have changed while the local model was running.
    const c2 = ctx();
    const idAfter = singleIdentity(c2);
    if (!idAfter || idAfter.chatId !== id.chatId || idAfter.avatar !== id.avatar) throw new Error('已切换会话，本次候选已丢弃');
    const parsedAfter = await parseContextChat(c2.chat || []);
    const sigAfter = await sha256hex(parsedAfter.messages.map((m) => m.hash).join('|'));
    if (sigAfter !== snapshotSig) throw new Error('整理期间聊天发生了变化，本次候选已丢弃，请重新点击');

    if (!gen.accepted) {
      const errors = finalVal?.errors || ['模型未返回通过校验的卡'];
      const msg = errors.slice(0, 6).join('；');
      if (!dryRun) await persistLastError(c2, msg);
      stopBusy(); showMessage('未通过校验，' + (existing ? '旧卡未改动' : '未启用') + '：' + msg, 'error'); await renderUI();
      return { status: 'rejected', errors, attempts: gen.attempts.length, durationMs };
    }

    const record = buildRecord(c2, existing, plan, gen, parsedAfter.messages, sigAfter, durationMs, idAfter);
    let warnings = [...(record.validation.warnings || [])];
    const rendered = renderCard(record.card);
    if (rendered.length > MAX_RENDERED_CHARS) {
      const msg = '候选卡内容 ' + rendered.length + ' 字符，超过 ' + MAX_RENDERED_CHARS + ' 字符上限';
      if (!dryRun) await persistLastError(c2, msg);
      stopBusy(); showMessage(msg + '，未写入。', 'error'); await renderUI();
      return { status: 'rejected', errors: [msg], durationMs };
    }
    const prevCount = countFacts(existing);
    if (prevCount > 0 && record.validation.factCount === 0) warnings.push('候选是空卡（0 条事实），与前一张差异很大，需人工确认');
    else if (prevCount >= 6 && record.validation.factCount < prevCount / 2) warnings.push('事实数从 ' + prevCount + ' 降到 ' + record.validation.factCount + '，变化较大，需人工确认');
    warnings = [...new Set(warnings)];
    record.validation.warnings = warnings;

    ui.lastResult = { at: nowIso(), mode: record.mode, factCount: record.validation.factCount, warnings, durationMs, attempts: gen.attempts.length, dryRun: !!dryRun, wouldEnable: !existing };
    if (dryRun) {
      stopBusy(); showMessage('试运行完成（未写入）：' + record.validation.factCount + ' 条事实，' + warnings.length + ' 条提醒。', warnings.length ? 'warn' : 'ok'); await renderUI();
      return { status: 'dry-run', ...ui.lastResult, card: record.card, rendered };
    }

    let stBase = stateOf(c2);
    if (!stBase) {
      if (c2.chatMetadata.world_info) throw new Error('本会话已绑定其他聊天世界书「' + c2.chatMetadata.world_info + '」；为免冲突未启用');
      stBase = {
        schemaVersion: SCHEMA_VERSION, bookName: await allocateBookName(c2, idAfter), avatar: idAfter.avatar, characterName: idAfter.characterName,
        chatId: idAfter.chatId, record: null, backups: [], pending: null, lastError: null, paused: false, createdAt: nowIso(), updatedAt: nowIso(),
      };
    }
    if (warnings.length) {
      const next = { ...stBase, pending: { record: clone(record), createdAt: nowIso() }, lastError: null, updatedAt: nowIso() };
      await saveState(c2, next);
      stopBusy(); showMessage('有 ' + warnings.length + ' 条提醒，候选卡已暂存但未写入' + (existing ? '' : '、尚未启用注入') + '。请核对。', 'warn');
      ui.open = true; $id('dsh-statecard-panel').hidden = false;
      await renderUI();
      return { status: 'pending', ...ui.lastResult };
    }
    await applyRecord(c2, record, stBase);
    stopBusy(); showMessage((existing ? '已更新：' : '已启用并生成首张卡：') + record.validation.factCount + ' 条事实，用时 ' + (durationMs / 1000).toFixed(1) + ' 秒；下一次发送生效。', 'ok');
    await renderUI();
    return { status: existing ? 'applied' : 'enabled', ...ui.lastResult, renderedChars: rendered.length };
  } catch (e) {
    const msg = String(e?.message || e);
    stopBusy(); showMessage((stateOf(ctx())?.record ? '更新失败，旧卡未动：' : '操作失败：') + msg, 'error');
    try { await renderUI(); } catch {}
    return { status: 'error', error: msg };
  }
}

async function confirmPending() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx();
  const id = singleIdentity(c);
  if (!id) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  const pending = st?.pending;
  if (!pending?.record) throw new Error('没有待确认的候选卡');
  const parsed = await parseContextChat(c.chat || []);
  if (!recordMatchesCurrent(pending.record, parsed.messages) ||
      (pending.record.contextSignature && (await sha256hex(parsed.messages.map((m) => m.hash).join('|'))) !== pending.record.contextSignature)) {
    throw new Error('聊天在生成候选后发生了变化，这张候选已过期；请“放弃候选”后重新更新');
  }
  startBusy('正在应用已核对的候选卡'); await renderUI();
  try {
    const wasNew = !st.record;
    await applyRecord(c, pending.record, st);
    stopBusy(); showMessage((wasNew ? '已启用并应用首张卡：' : '已应用候选卡：') + countFacts(pending.record) + ' 条事实。', 'ok'); await renderUI();
    return { status: wasNew ? 'enabled' : 'applied', factCount: countFacts(pending.record) };
  } catch (e) { stopBusy(); showMessage('应用失败，当前状态未动：' + (e?.message || e), 'error'); await renderUI(); return { status: 'error', error: String(e?.message || e) }; }
}

async function discardPending() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx();
  if (!singleIdentity(c)) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  if (!st?.pending) return { status: 'none' };
  if (!st.record && !(Array.isArray(st.backups) && st.backups.length)) {
    delete c.chatMetadata[META_KEY];
    await c.saveMetadata();
    showMessage('已放弃候选；本会话未启用，未创建世界书。', 'ok'); await renderUI();
    return { status: 'discarded-unmanaged' };
  }
  await saveState(c, { ...st, pending: null, updatedAt: nowIso() });
  showMessage('已放弃候选，旧卡保持不变。', 'ok'); await renderUI();
  return { status: 'discarded' };
}

async function undoLast() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx();
  if (!singleIdentity(c)) throw new Error('当前不是单聊会话');
  const st = stateOf(c);
  const backups = Array.isArray(st?.backups) ? st.backups : [];
  if (!st?.record || !backups.length) throw new Error('没有可撤销的上一次更新');
  const backup = backups[backups.length - 1];
  if (!backup?.record || typeof backup.content !== 'string') throw new Error('备份不完整，无法撤销');
  const bookName = bookNameOf(c, st);
  const book = await c.loadWorldInfo(bookName);
  const entry = findEntry(book);
  if (!entry) throw new Error('找不到状态卡世界书条目');
  if (entry.content !== renderCard(st.record.card)) throw new Error('世界书条目当前内容与已知卡不一致，可能被手动改过；为免覆盖不自动撤销');
  entry.content = backup.content;
  entry.comment = backup.comment || COMMENT;
  if (backup.meta === null || backup.meta === undefined) { if (entry.extensions) delete entry.extensions.dshStateCardMeta; }
  else { if (!entry.extensions) entry.extensions = {}; entry.extensions.dshStateCardMeta = clone(backup.meta); }
  let worldSaved = false;
  try {
    await c.saveWorldInfo(bookName, book, true); worldSaved = true;
    const newState = { ...st, record: clone(backup.record), backups: backups.slice(0, -1), pending: null, lastError: null, updatedAt: nowIso(), lastUndoAt: nowIso() };
    await saveState(c, newState);
    showMessage('已撤销上一次更新，恢复到之前的卡。', 'ok');
  } catch (e) {
    if (worldSaved) { try { const rb = await c.loadWorldInfo(bookName); const re = findEntry(rb); if (re) { re.content = renderCard(st.record.card); re.comment = COMMENT; await c.saveWorldInfo(bookName, rb, true); } } catch {} }
    throw e;
  }
  await renderUI();
  return { status: 'undone' };
}

async function togglePaused() {
  if (ui.busy || ui.kbusy) return { status: 'busy' };
  const c = ctx();
  if (!singleIdentity(c)) return { status: 'unsupported' };
  const st = stateOf(c);
  if (!st?.record) throw new Error('本会话尚无已生成的状态卡');
  const bookName = bookNameOf(c, st);
  if (!bookName) throw new Error('缺少世界书名称');
  const isPausedNow = st?.paused === true || c.chatMetadata.world_info !== bookName;
  if (isPausedNow) {
    if (c.chatMetadata.world_info && c.chatMetadata.world_info !== bookName) throw new Error('本会话已绑定其他聊天世界书：' + c.chatMetadata.world_info + '，不自动覆盖');
    c.chatMetadata.world_info = bookName;
    await saveState(c, { ...st, paused: false, updatedAt: nowIso() });
    showMessage('已恢复注入：下一次发送会带入当前状态卡。', 'ok');
  } else {
    if (c.chatMetadata.world_info === bookName) delete c.chatMetadata.world_info;
    await saveState(c, { ...st, paused: true, updatedAt: nowIso() });
    showMessage('已暂停注入：本会话下一次发送不再带此卡；聊天记录和状态都不受影响。', 'ok');
  }
  await renderUI();
  return { status: isPausedNow ? 'resumed' : 'paused' };
}

// ---------- boot ----------

let booted = false;
function bindEvents(c) {
  const es = c.eventSource, et = c.eventTypes || {};
  if (!es || es.__dshStateCardBound) return;
  es.__dshStateCardBound = true;
  for (const key of ['CHAT_CHANGED']) if (et[key]) es.on(et[key], () => { backendDebounce(); });
  if (et.GENERATION_STARTED) es.on(et.GENERATION_STARTED, (type, options, dryRun) => { onGenerationStarted(type, options, dryRun); });
  if (et.GENERATION_ENDED) es.on(et.GENERATION_ENDED, () => { onGenerationFinished(); });
  if (et.GENERATION_STOPPED) es.on(et.GENERATION_STOPPED, () => { onGenerationFinished(); });
  for (const key of ['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'GENERATION_ENDED']) {
    if (et[key]) es.on(et[key], () => { refreshDebounced(); });
  }
}

let refreshTimer = null;
function refreshDebounced() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { if (!ui.busy) renderUI().catch((e) => console.warn('[DSH状态卡] renderUI', e)); }, 220);
}
let backendTimer = null;
function backendDebounce() {
  clearTimeout(backendTimer);
  backendTimer = setTimeout(async () => {
    await syncBindingOnChatChange();
    restoreDirectorPrompt();
    if (!ui.busy) await renderUI().catch((e) => console.warn('[DSH状态卡] renderUI', e));
  }, 220);
}

async function boot() {
  if (booted) return;
  booted = true;
  ensureUi();
  const c = ctx();
  bindEvents(c);
  await syncBindingOnChatChange({ announce: true });
  restoreDirectorPrompt();
  setupSelectionCapture();
  await renderUI();
  startModelPolling();
  console.log('[DSH状态卡] 通用半自动扩展已加载（单聊）；本地模型监视 + Kitchoon副导演已就绪。');
}

window.DSHStateCard = {
  update: runUpdate,
  refresh: renderUI,
  confirmPending,
  discardPending,
  undoLast,
  togglePaused,
  refreshModels: refreshModelStatus,
  modelData: () => ui.modelData,
  director: runKitchoonDirector,
  polish: runKitchoonPolish,
  adoptDirectorDraft,
  discardDirectorDraft,
  cancelAdoptedDirector,
  adoptPolishDraft,
  discardPolishDraft,
  cancelKitchoon: cancelKitchoonTask,
  savePreferences: saveDirectorPreferences,
  undoPolish: undoLastPolish,
  dismissPolishUndo,
  saveLongTerm: saveLongTermFromTextarea,
  debug: {
    parseContextChat, planUpdate, hashMessage, loadSeed, currentRecord, stateOf, isSupportedChat, singleIdentity,
    renderCard, bookNameOf, findEntry, allocateBookName, migrateStateForChat, kitchoonOf, visibleProseFromMes,
    clearDirectorPrompt, restoreDirectorPrompt, onGenerationStarted, onGenerationFinished, ui,
    diffChars, buildDirectorPrompt, buildPolishPrompt, directorPreferences,
    longTermFacts, renderLongTerm, parseLongTermInput, findLongTermEntry, nextWorldEntryKey,
    persistLongTermFacts, renderLongTermPicker, addPickedLongTermFacts,
  },
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { boot().catch((e) => console.error('[DSH状态卡] boot', e)); }, { once: true });
else boot().catch((e) => console.error('[DSH状态卡] boot', e));
