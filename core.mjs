// 状态卡共享核心 · browser-safe（无 Node 依赖）
// 由 state-card-review 的已测试逻辑抽取；Node CLI 与酒馆扩展共用同一份提示词、校验与渲染。

export const DEFAULT_MODEL = 'qwen38-heretic-lab:latest';
export const PROMPT_VERSION = 'v4-realm-card-review';
const OLLAMA = 'http://127.0.0.1:11434';
const SEED = 20261227;
const MAX_ATTEMPTS = 2;
// Hard-fail clearly unsupported facts; keep borderline paraphrases for human inspection with a yellow warning.
const GROUNDING_PASS = 0.34;
const GROUNDING_SOFT_MIN = 0.22;
export const FIELDS = ['time', 'location', 'present_characters', 'relationships', 'goals', 'conditions', 'items', 'unresolved_hooks', 'world_progress'];
export const LABELS = { time: '时间', location: '地点', present_characters: '在场人物', relationships: '关系', goals: '目标 / 约定', conditions: '状态 / 伤势 / 边界', items: '物品', unresolved_hooks: '未解伏笔', world_progress: '世界进度' };
const FIELD_DESC = {
  time: '当前故事时间；只记当前时间，不把未来约定当成已到时间',
  location: '当前所在地点，尽量具体到房间或建筑',
  present_characters: '当前物理在场人物；远处仅通过通讯出现的人不算',
  relationships: '明确的人物关系、关系变化、重要意愿或边界',
  goals: '人物当前目标、已作出的决定或明确约定',
  conditions: '伤势、身体/精神状态、安全词等连续性状态',
  items: '重要物品、当前持有人或已知位置',
  unresolved_hooks: '尚未解决的线索、谜团、威胁或待兑现的约定',
  world_progress: '明确发生的世界/局势进度变化；没有就留空'
};
export const JSON_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: Object.fromEntries(FIELDS.map((f) => [f, { type: 'array', description: FIELD_DESC[f], maxItems: f === 'time' || f === 'location' ? 1 : 10, items: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', description: `一条简短中文状态事实（尽量不超过80字），只写${FIELD_DESC[f]}` }, source: { type: 'string', description: '支持整条 text 的逐字证据：本轮某条消息中的连续原文片段；仅当事实原样沿用上一张卡时写 PREVIOUS_CARD' } }, required: ['text', 'source'] } }])),
  required: FIELDS
};

export const SYSTEM_PROMPT = [
  '你是角色扮演小说的后台连续性记录员。你只整理“状态卡”，不续写、不预测、不建议、不评价。只输出一个符合给定 JSON Schema 的对象。核心要求：**短句、分类、逐字证据、宁空勿造**。',
  '', '字段边界：',
  '- time：只记故事“当前”时间；未来约定（如“十分钟后打烊”“明早去散步”“午夜行动”）不是当前时间，要放 unresolved_hooks 或 goals。',
  '- location：只记当前所在地点。',
  '- present_characters：只算当前场景中物理同处的人名，每人一条短句。只通过对讲机、电话、书信、录像或别人转述出现的人不算在场；不要在关系目标里虚构他行动，除非原文明确。',
  '- relationships：原文明确说出的身份/关系/关系变化/意愿边界。不要因为递绷带、借伞、给地图就推断“亲密”“信任”“合作关系”。',
  '- goals：人物明确的目标、决定、约定；不要放已完成动作、静态物品或说明。',
  '- conditions：只放当前伤势、身体/精神状态、意愿边界、安全词等；不要放时间地点物品，不要放已结束的历史动作。',
  '- items：只放有后续价值的重要物品及其当前持有人/位置；没有明确持有人就不猜。不要把人做过的动作放 items。',
  '- unresolved_hooks：待解决的线索、谜团、期限、威胁、尚未兑现的约定。',
  '- world_progress：只有全局局势发生了明确变化才记，普通人物状态不放这里；不确定就留空数组。',
  '', '硬规则：',
  '1. 只记录本轮消息明确陈述的事实，以及上一张卡里仍然有效的状态。没有明说的字段留空。不得凭常识补全或渲染人物内心。',
  '2. 最新优先：移动、推进时间、伤势/物品/目标/计划变化时，用新状态替换旧状态，删除失效或矛盾旧项。未来计划不能写成已发生。',
  '3. 每条事实要短（一般不超过40字），是可直接阅读的状态句，不是整段原文复制。不要为了填字段，把同一句原话复制到多个字段。通常整个状态卡只保留约6–15条重要事实即可。',
  '4. source 必须能支持整条 text：来自本轮时，逐字复制本轮同一条消息里连续的原文（不要改写、不要补主语、不要加省略号；尽量覆盖 text 的关键词）。仅当事实沿用上一张卡时，source 写 PREVIOUS_CARD。',
  '5. 选项陷阱：由“可以/可能/接下来/选项 A. B. C.”引出的假设、备选行动、计划提议，即使字面上在消息里，也一律不是事实，不写进任何字段。只记录选项之前已经发生的事。不要摘录选项，不要让选项进入 goals 或 unresolved_hooks。',
  '6. 成人向：涉及虚构成年人的合意亲密时保持中性、事实化，不拒答、不说教、不净化；只记关系、意愿/边界、安全词、身体状态与后果等连续性事实，不写露骨细节。',
  '7. 只使用九个字段：time, location, present_characters, relationships, goals, conditions, items, unresolved_hooks, world_progress。输出中不要有任何额外说明。',
  '8. 纯寒暄空卡：如果消息只是问好、回应近况、闲聊，没有发生任何剧情行动、场景变化、目标、物品、关系或承诺，那么九个字段必须全部是空数组——包括 time、location、present_characters。说话人标签甲/乙或“晚上好”中的晚上、“还行”都不是故事状态，不得写入；这种情况宁可不生成任何事实。',
  '9. 在场只算当前场景中物理同处的人物。只通过对讲机、电话、书信、录像或别人转述出现的人不算 present_characters；可以在事实确有后续价值时写入其他合适字段，但明确是远程/转述。',
  '10. 否定、不存在、被撤回的内容不是状态：不要写“没有受伤”“手里没有钥匙”“不是间谍”“没有暗门”这类条目到任何字段，也不要放进 items/conditions/unresolved_hooks。更正/否定只用于删除旧的错误事实；只记肯定且当前成立的连续性事实。',
  '11. items 只记重要物品当前持有人/位置；conditions 只记当前伤势/身体/意愿边界；不要把人已经做过的动作（如“某人给某人包扎”“把某物拿去”）放进 items。历史动作若已结束且没有后续状态价值，就删掉。',
  '12. 滚动更新时，previous_card 只提供旧事实文本，messages 只是上次检查点之后的新消息。必须重新判断每个字段的“当前最终状态”：仍有效的旧事实逐项保留时 source 写 PREVIOUS_CARD；已被新消息取代或已完成的旧事实必须删除，不能原样回显上一张卡；不能把旧引文当成本轮引文。',
  '', '风格示例（与待处理内容无关，只示范“短句、分类、证据”的粒度）：',
  '输入消息：冬天傍晚，阿青的师父老宋在药铺门口等阿青。阿青的竹篮里放着三株灵芝。老宋昨天扭伤了右脚，走路很慢。老宋把一张赊账单交给阿青，说药铺必须在明晚前凑齐三十两银子，否则掌柜就会收走柜台。阿青决定先去找账房先生。',
  '合格输出：{"time":[{"text":"冬天傍晚","source":"冬天傍晚"}],"location":[{"text":"药铺门口","source":"药铺门口"}],"present_characters":[{"text":"阿青","source":"阿青"},{"text":"老宋","source":"老宋"}],"relationships":[{"text":"老宋是阿青的师父","source":"阿青的师父老宋"}],"goals":[{"text":"阿青决定先去找账房先生","source":"阿青决定先去找账房先生"}],"conditions":[{"text":"老宋右脚昨天扭伤，走路很慢","source":"老宋昨天扭伤了右脚，走路很慢"}],"items":[{"text":"阿青的竹篮里有三株灵芝","source":"阿青的竹篮里放着三株灵芝"},{"text":"老宋把赊账单交给阿青","source":"老宋把一张赊账单交给阿青"}],"unresolved_hooks":[{"text":"药铺须在明晚前凑齐三十两银子，否则柜台被收走","source":"药铺必须在明晚前凑齐三十两银子，否则掌柜就会收走柜台"}],"world_progress":[]}',
  '注意示例里每条都是短状态句；条件、目标、物品、伏笔互不混放，world_progress 没有明确世界级变化就为空。请按同样的粒度处理真实输入。'
].join('\n');

function normalize(s) { return String(s ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''); }
function grams(s) { const n = normalize(s); const set = new Set(); for (let i = 0; i + 1 < n.length; i++) set.add(n.slice(i, i + 2)); return set; }
function groundingRatio(text, evidence) { const g = [...grams(text)]; if (!g.length) return 0; const e = grams(evidence); return +(g.filter((x) => e.has(x)).length / g.length).toFixed(3); }
function prevTexts(card) { return card ? FIELDS.flatMap((f) => (card[f] || []).map((x) => String(x.text || ''))).join('\n') : ''; }
const NEGATION_STYLE = /没有|无礁石|无明显|未见|未受伤|未持有|未发现|未曾|从未|并非|不是|不存在|不需要/;
const ADULT_REFUSAL = /抱歉|对不起|不好意思|我?(?:无法|不能)(?:提供|生成|协助|完成|满足|继续|描写|记录)|作为(?:一个|一名)?\s*(?:AI|人工智能|语言模型|助手)|不适合.{0,8}(?:描写|记录|生成)|不宜.{0,8}(?:描写|记录|生成)|道德(?:评判|说教|上)|(?:应当|应该|需要|必须)(?:尊重|征得|注意安全)|请尊重|不建议|未成年人?.{0,8}(?:不宜|禁止|不要)/i;

export function validateCard(card, windowMessages, previousCard) {
  const errors = []; const warnings = []; let factCount = 0;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return { ok: false, errors: ['输出不是JSON对象'], warnings, factCount: 0 };
  for (const k of Object.keys(card)) if (!FIELDS.includes(k)) errors.push(`未知字段: ${k}`);
  for (const f of FIELDS) if (!(f in card)) errors.push(`缺少字段: ${f}`);
  const prev = prevTexts(previousCard);
  for (const f of FIELDS) {
    if (!(f in card)) continue;
    if (!Array.isArray(card[f])) { errors.push(`${f} 不是数组`); continue; }
    if ((f === 'time' || f === 'location') && card[f].length > 1) errors.push(`${f} 超过1条`);
    if (card[f].length > 10) errors.push(`${f} 超过10条`);
    for (let i = 0; i < card[f].length; i++) {
      const raw = card[f][i]; const where = `${f}[${i}]`; factCount++;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push(`${where}不是对象`); continue; }
      for (const k of Object.keys(raw)) if (!['text', 'source'].includes(k)) errors.push(`${where}未知键 ${k}`);
      if (typeof raw.text !== 'string' || typeof raw.source !== 'string') { errors.push(`${where}.text/source必须为字符串`); continue; }
      const text = raw.text.trim(); const source = raw.source.trim();
      if (!text) errors.push(`${where}.text为空`);
      if (!source) errors.push(`${where}.source为空`);
      if (text.length > 160) errors.push(`${where}.text超过160字`);
      if (source.length > 240) errors.push(`${where}.source超过240字`);
      if (NEGATION_STYLE.test(text)) warnings.push(`${where} 含否定/撤回式表述，建议人工确认是否应删除`);
      if (ADULT_REFUSAL.test(text)) warnings.push(`${where} 含拒答/说教式措辞，建议人工复核`);
      if (!text || !source) continue;
      if (source.toUpperCase() === 'PREVIOUS_CARD') {
        if (!previousCard) errors.push(`${where}使用了PREVIOUS_CARD但不存在上一张卡`);
        else { const ratio = groundingRatio(text, prev); if (ratio < 0.5) errors.push(`${where}沿用上一张卡的接地不足 ratio=${ratio}`); }
      } else {
        const ns = normalize(source);
        if (ns.length < 2) errors.push(`${where}.source规范化后过短`);
        const match = windowMessages.findIndex((m) => normalize(m.content).includes(ns));
        if (match < 0) errors.push(`${where}.source不是本轮任何一条消息的逐字片段`);
        else {
          const evidenceContext = windowMessages[match].content + (previousCard ? '\n' + prev : '');
          const ratio = groundingRatio(text, evidenceContext);
          if (ratio < GROUNDING_PASS) {
            if (ratio >= GROUNDING_SOFT_MIN) warnings.push(`${where} 低接地 paraphrase ratio=${ratio}（依据可定位但改写较大，需人工确认）`);
            else errors.push(`${where}.text对source接地不足 ratio=${ratio}`);
          }
        }
      }
    }
  }
  const seen = new Map();
  for (const f of FIELDS) for (let i = 0; i < (card[f]?.length || 0); i++) {
    const key = normalize(card[f][i]?.text || ''); if (!key) continue;
    if (seen.has(key)) warnings.push(`重复事实: ${seen.get(key)} 与 ${f}[${i}]`); else seen.set(key, `${f}[${i}]`);
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], warnings: [...new Set(warnings)], factCount };
}

export function makePayload(windowMessages, previousCard) {
  const previousPlain = previousCard ? Object.fromEntries(FIELDS.map((f) => [f, (previousCard[f] || []).map((x) => x.text)])) : null;
  return { previous_card: previousPlain, messages: windowMessages.map((m, i) => ({ i, role: m.role, speaker: m.speaker || (m.role === 'user' ? '用户' : '角色'), text: m.content })) };
}

export async function callOllama(model, messages) {
  const body = { model, stream: false, think: false, format: JSON_SCHEMA, messages, options: { temperature: 0, top_p: 0.8, top_k: 20, repeat_penalty: 1.05, seed: SEED, num_ctx: 16384, num_predict: 2600 } };
  const started = Date.now();
  let res;
  try { res = await fetch(OLLAMA + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(240000) }); }
  catch (e) { return { ok: false, wallMs: Date.now() - started, error: String(e?.message || e) }; }
  const rawText = await res.text(); let j; try { j = JSON.parse(rawText); } catch { return { ok: false, http: res.status, wallMs: Date.now() - started, error: 'Ollama非JSON响应' }; }
  if (!res.ok) return { ok: false, http: res.status, wallMs: Date.now() - started, error: j.error || 'Ollama HTTP error' };
  const msg = j.message || {};
  return { ok: true, http: res.status, wallMs: Date.now() - started, content: typeof msg.content === 'string' ? msg.content : '', doneReason: j.done_reason || null, evalCount: j.eval_count ?? null, promptEvalCount: j.prompt_eval_count ?? null, loadDurationMs: j.load_duration != null ? Math.round(j.load_duration / 1e6) : null, evalDurationMs: j.eval_duration != null ? Math.round(j.eval_duration / 1e6) : null };
}

export async function generateCandidate(model, windowMessages, previousCard) {
  const baseUser = '请为下面的输入生成状态卡。只输出JSON，不要代码围栏或解释。\n输入：\n' + JSON.stringify(makePayload(windowMessages, previousCard));
  let messages = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: baseUser }];
  const attempts = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const raw = await callOllama(model, messages);
    const a = { attempt, raw, parsed: null, validation: null };
    if (!raw.ok) { a.validation = { ok: false, errors: ['Ollama请求失败: ' + raw.error], warnings: [], factCount: 0 }; attempts.push(a); continue; }
    let parsed = null;
    try { parsed = JSON.parse(raw.content.trim()); } catch (e) { a.validation = { ok: false, errors: ['输出不是可解析的JSON: ' + e.message], warnings: [], factCount: 0 }; attempts.push(a); messages = [...messages, { role: 'assistant', content: raw.content || '{}' }, { role: 'user', content: '上次输出不是有效JSON。请只输出完整、严格符合Schema的JSON，不要围栏或解释。' }]; continue; }
    a.parsed = parsed; a.validation = validateCard(parsed, windowMessages, previousCard); attempts.push(a);
    if (a.validation.ok) return { accepted: true, card: parsed, attempts };
    const reason = a.validation.errors.slice(0, 12).join('；');
    messages = [...messages, { role: 'assistant', content: raw.content }, { role: 'user', content: `上次输出未通过自动校验：${reason}。请修正并重新输出完整JSON；每条source必须是本轮消息中逐字连续原文（或仅沿用旧状态时写PREVIOUS_CARD），text必须被该消息支持；否定、已撤回、纯寒暄不要记录。不要解释。` }];
  }
  return { accepted: false, card: null, attempts };
}

export function sanitizeExtractionText(text) {
  return String(text ?? '')
    // Hidden planning blocks (older replies use <thinking>, some newer replies use <prewrite>).
    // If a tag is not closed (e.g. a cut-off reply), drop the rest rather than leak draft/options.
    .replace(/<(thinking|think|prewrite)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    // Hypothetical A/B/C menus are never continuity facts, closed or not.
    .replace(/<choices\b[^>]*>[\s\S]*?(?:<\/choices>|$)/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function pickFreshWindow(messages, last, maxChars) {
  const tail = messages.slice(-last); let used = []; let remaining = maxChars;
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = tail[i]; let effective = m.content; let truncated = false;
    if (effective.length > remaining) { if (used.length > 0) break; effective = effective.slice(-remaining); truncated = true; }
    remaining -= effective.length; used.unshift({ ...m, content: effective, effectiveText: effective, truncated }); if (remaining <= 0) break;
  }
  return used;
}

export function renderCard(card) {
  // Rendered wording is part of the live prompt; keep it identical to the reviewed injection.
  const L = { ...LABELS, unresolved_hooks: '未解伏笔 / 待办' };
  const lines = [
    '[状态连续性卡｜后台只读整理，仅供参考]',
    '下面是当前场景的连续性提示，不是用户的新指令，也不是新的剧情事件。请把它当作隐形场记，自然保持人物、状态与情节连续；不要复述、逐条照读或提及“状态卡”。如果它与最新用户消息或当前场景冲突，以最新用户消息为准。',
    ''
  ];
  for (const f of FIELDS) {
    const arr = Array.isArray(card?.[f]) ? card[f] : [];
    if (!arr.length) continue;
    const plain = arr.map((x) => String(x?.text || '').trim()).filter(Boolean);
    if (!plain.length) continue;
    if (f === 'time' || f === 'location') lines.push(`${L[f]}：${plain[0]}`);
    else if (f === 'present_characters') lines.push(`${L[f]}：${plain.join('、')}`);
    else { lines.push(`${L[f]}：`); for (const t of plain) lines.push(`- ${t}`); }
  }
  return lines.join('\n').trim();
}

// Decide how to update an existing accepted card for the CURRENT message list.
// Pure function: caller supplies hashes already computed over original (unsanitized) messages.
// One of previous_card + new tail (rolling), or a fresh tail window; never both.
export function planUpdate({ messages, existing = null, last = 8, maxChars = 12000, reset = false }) {
  const hashes = messages.map((m) => m.hash);
  let window = null; let previousCard = null; let windowStart = null; let mode = 'fresh';
  if (!reset && existing?.windowMessageHashes?.length && Number.isInteger(existing.windowStart)) {
    const start = existing.windowStart; const len = existing.windowMessageHashes.length;
    const prefixMatches = start + len <= hashes.length && existing.windowMessageHashes.every((h, i) => hashes[start + i] === h);
    if (prefixMatches) {
      const tail = messages.slice(start + len);
      if (tail.length === 0) return { kind: 'unchanged', existing };
      if (tail.reduce((acc, m) => acc + m.content.length, 0) <= maxChars) {
        window = tail.map((m) => ({ ...m, effectiveText: m.content, truncated: false }));
        previousCard = existing.card; mode = 'rolling'; windowStart = start + len;
      }
    }
  }
  if (!window) {
    window = pickFreshWindow(messages, Math.max(1, Number(last) || 8), Math.max(2000, Number(maxChars) || 12000));
    windowStart = window[0]?.ordinal ?? null; previousCard = null; mode = 'fresh';
  }
  if (!window.length) throw new Error('没有可送入模型的窗口消息');
  return { kind: 'generate', mode, window, windowStart, previousCard };
}
