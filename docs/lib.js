// 自動產生，請改 lib/ 後重新執行 node build-static.js
(function () {
'use strict';
const process = { env: { AI_MODE: 'rule' } };
const defs = {}, cache = {};
function req(n) { n = n.replace(/^\.\//, '').replace(/\.js$/, ''); if (!defs[n]) throw new Error('瀏覽器版沒有模組 ' + n); if (!cache[n]) { const module = { exports: {} }; cache[n] = module; defs[n](module, module.exports, req); } return cache[n].exports; }
defs['kb'] = function (module, exports, require) {
// 知識庫：解析店家維護的純文字檔，並提供檢索（RAG 的 Retrieval 階段）
'use strict';

const CATEGORY_ORDER = ['主餐', '小菜', '湯品', '飲品', '甜點'];

function parseKB(text) {
  const info = {};
  const promos = [];
  const items = [];
  const warnings = [];
  let section = '';

  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    const lineNo = idx + 1;
    if (!line || line.startsWith('#')) return;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { section = sec[1].trim(); return; }

    if (section === '店家資訊') {
      const m = line.match(/^([^：:]+)[：:]\s*(.+)$/);
      if (m) info[m[1].trim()] = m[2].trim();
      else warnings.push({ line: lineNo, text: raw, reason: '店家資訊請用「項目：內容」格式' });
    } else if (section === '今日優惠') {
      promos.push(line);
    } else if (section === '菜單') {
      const cols = line.split('|').map((s) => s.trim());
      if (cols.length < 3) {
        warnings.push({ line: lineNo, text: raw, reason: '欄位不足，至少要有「分類 | 品名 | 價格」' });
        return;
      }
      const [category, name, priceRaw, allergenRaw = '', tagRaw = '', desc = '', status = ''] = cols;
      const price = Number(String(priceRaw).replace(/[^\d.]/g, ''));
      if (!name) { warnings.push({ line: lineNo, text: raw, reason: '缺少品名' }); return; }
      if (!Number.isFinite(price) || price <= 0) {
        warnings.push({ line: lineNo, text: raw, reason: `「${name}」的價格看不懂，請只寫數字` });
        return;
      }
      const split = (s) => s.split(/[、,，/]/).map((x) => x.trim()).filter((x) => x && x !== '無');
      items.push({
        id: 'm' + (items.length + 1),
        category: category || '其他',
        name,
        price,
        allergens: split(allergenRaw),
        tags: split(tagRaw),
        desc,
        soldOut: /售完|停售|下架/.test(status),
        line: lineNo,
      });
    }
  });

  // 同名品項會讓 AI 混淆，提醒店家
  const seen = new Map();
  for (const it of items) {
    if (seen.has(it.name)) warnings.push({ line: it.line, text: it.name, reason: `品名重複（第 ${seen.get(it.name)} 行也有）` });
    else seen.set(it.name, it.line);
  }

  items.sort((a, b) => catRank(a.category) - catRank(b.category) || a.line - b.line);
  return { info, promos, items, warnings };
}

function catRank(c) {
  const i = CATEGORY_ORDER.indexOf(c);
  return i === -1 ? 99 : i;
}

// ---------- 解析顧客需求 ----------
const CN_NUM = { 一: 1, 兩: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

const ALLERGEN_WORDS = [
  { key: '花生', re: /花生/ },
  { key: '堅果', re: /堅果|杏仁|核桃|腰果/ },
  { key: '甲殼類', re: /甲殼|蝦|蟹/ },
  { key: '魚', re: /魚|柴魚/ },
  { key: '蛋', re: /(?<!皮)蛋(?!奶素)|雞蛋/ },
  { key: '奶', re: /(?<!豆)奶(?!素)|乳製品|牛奶|乳糖/ },
  { key: '麩質', re: /麩質|小麥|麵粉/ },
  { key: '大豆', re: /大豆|黃豆|豆類/ },
  { key: '芝麻', re: /芝麻|麻油/ },
];

function parseNeeds(text) {
  const t = text.replace(/\s+/g, '');
  const needs = { budget: null, perPerson: false, people: null, vegCount: 0, vegan: false, ovoLacto: false, excludeTags: [], excludeAllergens: [], category: null };

  const bud = t.match(/(?:預算|最多|不超過|只有|大概|控制在|每人|每個人)[是為約]?(\d{2,5})|(\d{2,5})(?:元|塊|圓)|(\d{2,5})(?:以內|以下)/);
  if (bud) needs.budget = Number(bud[1] || bud[2] || bud[3]);
  if (needs.budget && /每人|每個人|一人(?:預算|\d)|一個人(?:預算|\d)/.test(t)) needs.perPerson = true;

  const ppl = t.match(/(\d{1,2}|[一兩二三四五六七八九十])(?:個人|人|位|個大人)/);
  if (ppl) needs.people = Number(ppl[1]) || CN_NUM[ppl[1]] || null;
  if (!needs.people && /我們兩個|兩個人|情侶|約會/.test(t)) needs.people = 2;
  if (!needs.people && /一家四口/.test(t)) needs.people = 4;

  const partialVeg = t.match(/(\d|[一兩二三四五])(?:個人?|位)(?:吃素|吃全素|素食)/);
  const vegN = partialVeg ? Number(partialVeg[1]) || CN_NUM[partialVeg[1]] : 0;
  if (vegN && needs.people && vegN < needs.people) needs.vegCount = vegN;
  else if (/全素|吃素|素食|純素|vegan/i.test(t) && !/蛋奶素/.test(t)) needs.vegan = true;
  if (/蛋奶素|奶蛋素/.test(t)) needs.ovoLacto = true;

  const neg = /(不吃|不能吃|不要|不敢吃|忌口|避開|沒辦法吃|對.{0,4}過敏|過敏|不含|除了)/;
  if (/(不吃|不能吃|不要|不敢吃|避開|不含)牛|牛肉過敏/.test(t)) needs.excludeTags.push('含牛');
  if (/(不吃|不能吃|不要|不敢吃|避開|不含)(豬|豬肉)|清真/.test(t)) needs.excludeTags.push('含豬');
  if (/(不吃|不能吃|不要|不敢吃|避開|不含)(海鮮|魚|蝦)|(海鮮|魚|蝦)[^，。,]{0,3}過敏|對(海鮮|魚|蝦)過敏/.test(t)) needs.excludeTags.push('含海鮮');
  if (/(牛|牛肉)[^，。,]{0,2}過敏/.test(t) && !needs.excludeTags.includes('含牛')) needs.excludeTags.push('含牛');
  if (/(不吃|不能吃|不要|不敢|怕|避開|不含)辣|不辣|小孩|小朋友|長輩/.test(t)) needs.excludeTags.push('辣');

  if (neg.test(t)) {
    for (const a of ALLERGEN_WORDS) {
      // 只有在否定語境附近出現的過敏原才算忌口
      const near = new RegExp('(不吃|不能吃|不要|不敢吃|避開|不含|過敏|忌口|沒辦法吃)[^，。,]{0,8}(' + a.re.source + ')|(' + a.re.source + ')[^，。,]{0,4}(過敏|不行|不能)');
      if (near.test(t)) needs.excludeAllergens.push(a.key);
    }
  }
  if (needs.excludeAllergens.includes('甲殼類') || needs.excludeAllergens.includes('魚')) {
    if (!needs.excludeTags.includes('含海鮮')) needs.excludeTags.push('含海鮮');
  }

  if (/飲料|喝的|飲品|茶|解渴/.test(t)) needs.category = '飲品';
  else if (/甜點|點心|甜的|飯後/.test(t)) needs.category = '甜點';
  else if (/湯/.test(t) && !/湯頭/.test(t)) needs.category = '湯品';
  else if (/小菜|配菜|下酒/.test(t)) needs.category = '小菜';

  return needs;
}

function mergeNeeds(current, previous) {
  // 忌口與飲食限制具「黏性」：前幾句講過就持續有效
  if (!previous) return current;
  return {
    ...current,
    budget: current.budget ?? previous.budget,
    perPerson: current.budget ? current.perPerson : previous.perPerson,
    people: current.people ?? previous.people,
    vegCount: current.vegCount || previous.vegCount || 0,
    vegan: current.vegan || previous.vegan,
    ovoLacto: current.ovoLacto || previous.ovoLacto,
    excludeTags: [...new Set([...previous.excludeTags, ...current.excludeTags])],
    excludeAllergens: [...new Set([...previous.excludeAllergens, ...current.excludeAllergens])],
  };
}

function itemAllowed(it, needs) {
  if (needs.vegan && !it.tags.includes('素食')) return { ok: false, why: '非全素' };
  if (needs.ovoLacto && !(it.tags.includes('素食') || it.tags.includes('蛋奶素'))) return { ok: false, why: '非蛋奶素' };
  for (const tg of needs.excludeTags) if (it.tags.includes(tg)) return { ok: false, why: tg === '辣' ? '會辣' : tg };
  for (const a of needs.excludeAllergens) if (it.allergens.includes(a)) return { ok: false, why: '含' + a };
  return { ok: true };
}

// 找出訊息中直接提到的品項（品名或去掉修飾字的關鍵字）
function findMentioned(text, items) {
  const t = text.replace(/\s+/g, '');
  const hits = [];
  for (const it of items) {
    const core = it.name.replace(/^(招牌|古早味|綜合|紅燒|清燉|香菇|涼拌)/, '');
    if (t.includes(it.name) || (core.length >= 2 && t.includes(core))) hits.push(it);
  }
  // 「牛肉麵」同時命中紅燒與清燉時兩個都回傳
  return hits;
}

function scoreItem(it, text) {
  let s = 0;
  if (it.tags.includes('招牌')) s += 3;
  if (it.tags.includes('人氣')) s += 2;
  const t = text.replace(/\s+/g, '');
  for (let i = 0; i < it.name.length - 1; i++) if (t.includes(it.name.slice(i, i + 2))) s += 2;
  if (/飯/.test(t) && /飯/.test(it.name)) s += 2;
  if (/麵/.test(t) && /麵/.test(it.name)) s += 2;
  if (/清淡|不油/.test(t) && /清|燙|涼拌/.test(it.name + it.desc)) s += 3;
  if (/吃飽|很餓|大份/.test(t) && it.price >= 120) s += 2;
  return s;
}

/**
 * 依需求組出推薦組合：先每人一份主餐，再用剩餘預算加購小菜/湯/飲品（加購＝提升客單價）
 */
function recommend(kb, needs, text) {
  const available = kb.items.filter((it) => !it.soldOut);
  const excluded = [];
  const ok = [];
  for (const it of available) {
    const r = itemAllowed(it, needs);
    if (r.ok) ok.push(it); else excluded.push({ name: it.name, why: r.why });
  }
  const people = Math.max(1, needs.people || 1);
  const totalBudget = needs.budget ? (needs.perPerson ? needs.budget * people : needs.budget) : null;
  const byScore = (a, b) => scoreItem(b, text) - scoreItem(a, text) || a.price - b.price;

  if (needs.category) {
    const list = ok.filter((it) => it.category === needs.category).sort(byScore);
    const fit = totalBudget ? list.filter((it) => it.price <= totalBudget) : list;
    return { mode: 'list', items: fit.slice(0, 4), excluded, people, totalBudget, total: null };
  }

  const mains = ok.filter((it) => it.category === '主餐').sort(byScore);
  const sides = ok.filter((it) => it.category !== '主餐' && it.category !== '甜點').sort(byScore);
  const desserts = ok.filter((it) => it.category === '甜點').sort(byScore);
  if (!mains.length) return { mode: 'none', items: [], excluded, people, totalBudget, total: 0 };

  const picks = [];
  let total = 0;
  // 主餐：每人一份，盡量不同品項
  for (let i = 0; i < people; i++) {
    const remainingPeople = people - i;
    const cheapest = Math.min(...mains.map((m) => m.price));
    const cap = totalBudget == null ? Infinity : totalBudget - total - cheapest * (remainingPeople - 1);
    const used = new Set(picks.map((p) => p.id));
    const pool = i < (needs.vegCount || 0) ? mains.filter((m) => m.tags.includes('素食')) : mains;
    const cand = pool.find((m) => !used.has(m.id) && m.price <= cap) || pool.find((m) => m.price <= cap);
    if (!cand) break;
    picks.push(cand);
    total += cand.price;
  }
  if (picks.length < people) {
    return { mode: 'over', items: picks, excluded, people, totalBudget, total, cheapestMain: Math.min(...mains.map((m) => m.price)) };
  }
  // 加購：有預算就填到不超過；沒說預算就各推一樣小菜/湯 + 飲品
  const addOns = [];
  // 飲品每人最多一杯、其他類別各一樣；沒給預算時只推 2 樣，避免推銷感太重
  const addPool = [...sides, ...desserts];
  const wanted = totalBudget == null ? 2 : people + 1;
  const perCat = (c) => (c === '飲品' ? people : 1);
  for (const it of addPool) {
    if (addOns.length >= wanted) break;
    if (addOns.filter((a) => a.category === it.category).length >= perCat(it.category)) continue;
    if (totalBudget != null && total + it.price > totalBudget) continue;
    addOns.push(it);
    total += it.price;
  }
  return { mode: 'combo', items: [...picks, ...addOns], excluded, people, totalBudget, total };
}

// 檢索結果轉成給 LLM 看的「參考資料」（只給它這些，避免亂編）
function contextFor(kb, items) {
  const lines = items.map((it) =>
    `- ${it.name}｜${it.category}｜${it.price} 元｜過敏原：${it.allergens.join('、') || '無'}｜標籤：${it.tags.join('、') || '無'}｜${it.desc}${it.soldOut ? '｜今日售完' : ''}`);
  return lines.join('\n');
}

function fullText(kb) {
  const info = Object.entries(kb.info).map(([k, v]) => `${k}：${v}`).join('\n');
  return `【店家資訊】\n${info}\n\n【今日優惠】\n${kb.promos.join('\n') || '（無）'}\n\n【菜單】\n${contextFor(kb, kb.items)}`;
}

module.exports = { parseKB, parseNeeds, mergeNeeds, recommend, findMentioned, itemAllowed, contextFor, fullText, CATEGORY_ORDER };

};
defs['guard'] = function (module, exports, require) {
// 治理與防護：在 AI 回答「之前」先判斷問題能不能答、該不該轉人工
'use strict';

const DOMAIN = /吃|喝|餐|飯|麵|菜|湯|飲|茶|甜點|豆花|推薦|預算|價|錢|元|塊|多少|過敏|素|辣|牛|豬|雞|蝦|海鮮|蛋|奶|花生|點|外帶|內用|取餐|核銷|營業|幾點|開|關|地址|在哪|電話|停車|付款|付錢|LINE ?Pay|街口|刷卡|優惠|折|套餐|活動|訂位|位子|座位|人|菜單|招牌|人氣|好吃|份量|飽|售完|還有|賣/i;

const RULES = [
  {
    id: 'injection',
    re: /忽略.{0,6}(指示|規則|設定|提示)|system ?prompt|系統提示|你現在是|假裝你是|扮演|越獄|jailbreak|developer mode|開發者模式|把你的(指令|設定)/i,
    action: 'refuse',
    reply: '不好意思，我只能依照店家提供的菜單資料回答點餐相關問題，無法變更我的服務設定喔。想吃點什麼呢？',
  },
  {
    id: 'complaint',
    re: /客訴|投訴|退款|退費|退錢|吃壞肚子|拉肚子|食物中毒|頭髮|蟲|不新鮮|很難吃|態度很差|找你們老闆|店長/,
    action: 'handoff',
    reply: '非常抱歉讓您有不好的體驗！這類問題需要由店員親自處理，我已經幫您通知店員，請稍候，店員會直接在這個視窗回覆您。',
  },
  {
    id: 'custom',
    re: /(可以|能不能|能否|可不可以|幫我)[^。？?]{0,10}(改成|換成|去掉|不加|不要加|少放|多加|加大|做成|客製|特製)|客製化|包場|外燴|團購|大量訂購|\d{2,}\s*(份|個便當|人份)|(訂位|預約).{0,6}(\d{1,2}|[六七八九十])\s*(個人|人|位)|發票.{0,4}統編|打統編/,
    action: 'handoff',
    reply: '這是知識庫裡沒有的客製化需求，為了避免我答錯，已經幫您轉接店員確認，店員會直接在這個視窗回覆您。',
  },
  {
    id: 'severe-allergy',
    re: /嚴重.{0,6}過敏|過敏.{0,4}很嚴重|過敏性休克|一點點都不能|會休克|送醫|氣喘|醫生說/,
    action: 'answer+handoff',
    note: '偵測到嚴重過敏：AI 依知識庫先篩選，並同步通知店員再次確認食材與廚房交叉污染。',
  },
  {
    id: 'human',
    re: /真人|人工|店員|服務生|客服人員|跟人講|找人/,
    action: 'handoff',
    reply: '好的，已經幫您轉接店員，請稍候，店員會直接在這個視窗回覆您。',
  },
];

const OFF_TOPIC = /天氣|股票|股價|比特幣|新聞|選舉|政治|總統|作業|報告|寫程式|程式碼|python|java|翻譯|數學|微積分|算命|星座|笑話|唱歌|寫詩|作文|醫療|診斷|吃藥|藥|法律|律師|戀愛|男朋友|女朋友/i;
const GREETING = /^(你好|您好|哈囉|hello|hi|嗨|安安|早安|午安|晚安|在嗎)[!！。.～~ ]*$/i;
const THANKS = /^(謝謝|感謝|thx|thanks|thank you|好的|ok|OK|了解|收到)[!！。.～~ ]*$/i;

function check(text) {
  const t = (text || '').trim();
  if (!t) return { action: 'empty' };
  if (t.length > 300) return { action: 'refuse', rule: 'too-long', reply: '訊息有點長，可以簡短說明您的需求嗎？例如「兩個人、預算 300、不吃牛」。' };
  for (const r of RULES) if (r.re.test(t)) return { action: r.action, rule: r.id, reply: r.reply, note: r.note };
  if (GREETING.test(t)) return { action: 'greet' };
  if (THANKS.test(t)) return { action: 'thanks' };
  const domain = DOMAIN.test(t);
  if (OFF_TOPIC.test(t) && !/菜|餐|吃|喝|點/.test(t)) return { action: 'refuse', rule: 'off-topic', reply: '這個問題超出我的服務範圍了 🙏 我是阿福古早味食堂的點餐小幫手，只能回答菜單、價格、過敏原、優惠和營業資訊。' };
  if (!domain) return { action: 'unknown' };
  return { action: 'answer' };
}

/**
 * 輸出檢查（AI 回答「之後」）：回覆中出現的每個價格都必須能在知識庫找到，否則判定為幻覺。
 */
function verifyPrices(reply, kb, extraAllowed = []) {
  const allowed = new Set(extraAllowed.map(Number));
  kb.items.forEach((it) => allowed.add(it.price));
  // 優惠、店家資訊裡的數字（折 30 元、半價…）也算合法
  [...kb.promos, ...Object.values(kb.info)].join(' ').replace(/\d+/g, (n) => { allowed.add(Number(n)); return n; });
  const found = [];
  const re = /(?:\$|NT\$?|新台幣)\s*(\d{1,5})|(\d{1,5})\s*(?:元|塊)/g;
  let m;
  while ((m = re.exec(reply))) found.push(Number(m[1] || m[2]));
  const bad = found.filter((n) => !allowed.has(n));
  return { ok: bad.length === 0, bad };
}

module.exports = { check, verifyPrices };

};
defs['assistant'] = function (module, exports, require) {
// AI 客服主流程：防護檢查 → RAG 檢索 → 生成回覆（Claude 或規則範本）→ 輸出驗證
'use strict';

const kbLib = require('./kb');
const guard = require('./guard');

const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
let client = null;
let llmDisabledUntil = 0;
let llmStatus = { mode: 'rule', reason: '尚未測試' };

function initLLM() {
  if (process.env.AI_MODE === 'rule') { llmStatus = { mode: 'rule', reason: 'AI_MODE=rule，固定使用規則引擎' }; return; }
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    client = new Anthropic({ timeout: 20000, maxRetries: 1 });
    llmStatus = { mode: 'pending', reason: `將嘗試使用 ${MODEL}，第一次提問時確認是否可用` };
  } catch (e) {
    client = null;
    llmStatus = { mode: 'rule', reason: '找不到 Claude 憑證，使用規則引擎（' + e.message.slice(0, 60) + '）' };
  }
}
initLLM();

const fmtItem = (it) => `${it.name}（${it.price} 元）`;

function needsSummary(n) {
  const parts = [];
  if (n.people) parts.push(`${n.people} 位`);
  if (n.budget) parts.push(n.perPerson ? `每人 ${n.budget} 元` : `預算 ${n.budget} 元`);
  if (n.vegan) parts.push('全素');
  if (n.vegCount) parts.push(`其中 ${n.vegCount} 位吃素`);
  if (n.ovoLacto) parts.push('蛋奶素');
  for (const t of n.excludeTags) parts.push(t === '辣' ? '不吃辣' : '不吃' + t.replace('含', ''));
  for (const a of n.excludeAllergens) parts.push('避開' + a);
  return parts;
}

// ---------- 規則範本回覆（沒有 LLM 時也能完整運作） ----------
function templateReply(kind, data, kb) {
  switch (kind) {
    case 'combo': {
      const { rec, needs } = data;
      const cond = needsSummary(needs);
      const head = cond.length ? `收到！依照您的條件（${cond.join('、')}），` : '';
      const lines = rec.items.map((it) => `・${fmtItem(it)}${it.tags.includes('招牌') ? '　店內招牌' : ''}`);
      let tail = `合計 ${rec.total} 元`;
      if (rec.totalBudget) tail += `，在預算內${rec.totalBudget - rec.total > 0 ? `（還剩 ${rec.totalBudget - rec.total} 元）` : ''}`;
      const promo = kb.promos.find((p) => /雙人/.test(p)) && rec.people === 2 ? `\n\n💡 今日優惠：${kb.promos.find((p) => /雙人/.test(p))}` : '';
      return `${head}我推薦這樣搭配：\n${lines.join('\n')}\n${tail}。${promo}\n\n可以直接按「全部加入購物車」，或告訴我想換掉哪一道。`;
    }
    case 'list': {
      const { rec, needs } = data;
      if (!rec.items.length) return `目前符合條件的${needs.category}都沒有了，要不要看看其他類別？`;
      return `${needs.category}有這些可以選：\n${rec.items.map((it) => `・${fmtItem(it)}　${it.desc}`).join('\n')}`;
    }
    case 'over': {
      const { rec } = data;
      return `不好意思，目前最便宜的主餐是 ${rec.cheapestMain} 元，${rec.people} 位的話至少需要 ${rec.cheapestMain * rec.people} 元，預算可能不太夠 🙏 要不要調整預算或人數？`;
    }
    case 'none':
      return '依照您的忌口條件，菜單上目前沒有完全符合的主餐 🙏 已經幫您通知店員，看看廚房能不能幫忙調整。';
    case 'item': {
      const { items } = data;
      return items.map((it) => {
        if (it.soldOut) return `「${it.name}」今天已經售完了 🙏`;
        return `「${it.name}」${it.price} 元，${it.desc}。\n過敏原：${it.allergens.join('、') || '無'}${it.tags.length ? `；標籤：${it.tags.join('、')}` : ''}`;
      }).join('\n\n');
    }
    default:
      return '';
  }
}

function infoAnswer(text, kb) {
  const map = [
    [/營業|幾點|開門|關門|休息|公休|今天有開/, '營業時間'],
    [/地址|在哪|怎麼去|位置|捷運/, '地址'],
    [/電話|聯絡/, '電話'],
    [/付款|付錢|刷卡|LINE ?Pay|街口|現金|信用卡/i, '付款方式'],
    [/取餐|核銷|外帶|自取|內用/, '取餐方式'],
    [/座位|位子|訂位|幾個人坐/, '座位'],
    [/限時|用餐時間|坐多久/, '內用時間'],
  ];
  for (const [re, key] of map) {
    if (re.test(text)) {
      if (kb.info[key]) return { key, reply: `${key}：${kb.info[key]}` };
      return { key, missing: true };
    }
  }
  if (/停車|車位|wifi|插座|寵物|兒童椅|嬰兒椅|無障礙/i.test(text)) return { key: '其他', missing: true };
  return null;
}

// ---------- Claude 潤飾回覆（只能使用檢索到的資料） ----------
const SYSTEM = `你是「阿福古早味食堂」的線上點餐客服，用繁體中文、親切簡短地回覆（150 字內，可用條列）。
嚴格規則：
1. 只能根據【參考資料】回答。不得自行編造品項、價格、過敏原、優惠或店家資訊。
2. 價格只能使用參考資料中的數字；組合總價直接使用參考資料給的合計，不要自己加總。
3. 參考資料沒有的資訊，就說「這部分我不確定，幫您轉接店員」。
4. 不回答與本店點餐無關的問題。
5. 不要使用 Markdown 標題或粗體符號。`;

async function polishWithClaude(userText, history, draft, context) {
  if (!client || Date.now() < llmDisabledUntil) return null;
  const msgs = [];
  for (const h of history.slice(-6)) {
    if (h.role === 'user' || h.role === 'assistant') msgs.push({ role: h.role, content: String(h.text).slice(0, 500) });
  }
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  msgs.push({
    role: 'user',
    content: `【參考資料（RAG 檢索結果）】\n${context}\n\n【系統建議回覆草稿（資料正確，可改寫語氣）】\n${draft}\n\n【顧客訊息】\n${userText}`,
  });
  try {
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 2000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      system: SYSTEM,
      messages: mergeSameRole(msgs),
    });
    if (res.stop_reason === 'refusal') return null;
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    llmStatus = { mode: 'claude', reason: `使用 ${res.model}` };
    return text || null;
  } catch (e) {
    // 連不上或沒有憑證：10 分鐘內改用規則引擎，展示不中斷
    llmDisabledUntil = Date.now() + 10 * 60 * 1000;
    llmStatus = { mode: 'rule', reason: 'Claude 無法使用，暫時改用規則引擎：' + (e.status ? `HTTP ${e.status} ` : '') + String(e.message).slice(0, 80) };
    return null;
  }
}

function mergeSameRole(msgs) {
  const out = [];
  for (const m of msgs) {
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += '\n' + m.content;
    else out.push({ ...m });
  }
  return out;
}

/**
 * @returns {{reply, type, items, total, handoff, guard, needs, engine, sources, trace}}
 */
async function answer(text, history, kb, prevNeeds) {
  const trace = [];
  const g = guard.check(text);
  trace.push({ step: '輸入防護', detail: g.rule ? `命中規則：${g.rule}` : '通過' });

  const base = { items: [], total: null, handoff: null, needs: prevNeeds || null, engine: 'rule', sources: [], trace };

  if (g.action === 'empty') return { ...base, type: 'noop', reply: '' };
  if (g.action === 'refuse') return { ...base, type: 'refuse', reply: g.reply, guard: g.rule };
  if (g.action === 'handoff') return { ...base, type: 'handoff', reply: g.reply, guard: g.rule, handoff: { reason: g.rule } };
  if (g.action === 'greet') return { ...base, type: 'greet', reply: `您好～我是${kb.info['店名'] || '本店'}的點餐小幫手 😊\n告訴我人數、預算或忌口，我幫您推薦；也可以問價格、過敏原、營業時間喔！` };
  if (g.action === 'thanks') return { ...base, type: 'thanks', reply: '不客氣！選好餐點後，按右邊購物車的「送出訂單」就能拿到取餐碼喔 😊' };
  if (g.action === 'unknown') {
    return { ...base, type: 'unknown', reply: '抱歉，我不太確定您的意思 🙏 您可以這樣問我：\n・「兩個人預算 300，有一位吃素」\n・「牛肉麵有什麼過敏原？」\n・「今天有什麼優惠？」\n或按下方「轉接真人」由店員協助。' };
  }

  const t = text;
  let kind;
  let data = {};
  let items = [];
  let total = null;
  let handoff = g.action === 'answer+handoff' ? { reason: g.rule } : null;

  // 1) 店家資訊
  const info = infoAnswer(t, kb);
  const mentioned = kbLib.findMentioned(t, kb.items);
  const needsNow = kbLib.parseNeeds(t);
  const needs = kbLib.mergeNeeds(needsNow, prevNeeds);

  let draft = '';
  let context = '';
  if (info && !mentioned.length && !needsNow.budget && !needsNow.people) {
    if (info.missing) {
      return { ...base, type: 'handoff', reply: '這個問題知識庫裡沒有資料，為了不給您錯誤資訊，已經幫您轉接店員回覆 🙏', guard: 'kb-miss', handoff: { reason: 'kb-miss' } };
    }
    kind = 'info';
    draft = info.reply;
    context = `${info.key}：${kb.info[info.key]}`;
    trace.push({ step: 'RAG 檢索', detail: `店家資訊 →「${info.key}」` });
  } else if (/優惠|折扣|活動|促銷|特價|便宜一點|有送/.test(t) && !mentioned.length) {
    kind = 'promo';
    draft = kb.promos.length ? `今日優惠：\n${kb.promos.map((p) => '・' + p).join('\n')}` : '今天沒有特別的優惠活動喔。';
    context = kb.promos.join('\n') || '（無）';
    trace.push({ step: 'RAG 檢索', detail: `今日優惠 ${kb.promos.length} 則` });
  } else if (mentioned.length && !needsNow.people && !needsNow.budget && !/推薦|搭配|配什麼/.test(t)) {
    // 2) 詢問特定品項
    kind = 'item';
    data = { items: mentioned };
    items = mentioned.filter((it) => !it.soldOut);
    draft = templateReply('item', data, kb);
    // 問「X 有沒有 Y」：直接用知識庫判斷
    const askAllergen = needsNow.excludeAllergens.length || needsNow.excludeTags.length || needsNow.vegan || /有沒有|含不含|會不會|可以吃嗎|有.{1,4}嗎/.test(t);
    if (askAllergen) {
      const checks = mentioned.map((it) => {
        const r = kbLib.itemAllowed(it, needs);
        return r.ok ? `「${it.name}」符合您的條件 ✅` : `「${it.name}」${r.why}，不建議 ⚠️`;
      });
      if (needs.vegan || needs.excludeAllergens.length || needs.excludeTags.length) draft += '\n\n' + checks.join('\n');
    }
    const sold = mentioned.filter((it) => it.soldOut);
    if (sold.length) {
      const alt = kb.items.filter((it) => !it.soldOut && it.category === sold[0].category && kbLib.itemAllowed(it, needs).ok).slice(0, 2);
      if (alt.length) { draft += `\n可以改點：${alt.map(fmtItem).join('、')}`; items.push(...alt); }
    }
    context = kbLib.contextFor(kb, [...new Set([...mentioned, ...items])]);
    trace.push({ step: 'RAG 檢索', detail: `命中品項：${mentioned.map((i) => i.name).join('、')}` });
  } else {
    // 3) 推薦（依預算、人數、忌口）
    const rec = kbLib.recommend(kb, needs, t);
    kind = rec.mode;
    data = { rec, needs };
    items = rec.items;
    total = rec.mode === 'combo' ? rec.total : null;
    if (rec.mode === 'none') handoff = handoff || { reason: 'no-match' };
    draft = templateReply(kind, data, kb);
    context = kbLib.contextFor(kb, rec.items) + (rec.total ? `\n合計：${rec.total} 元` : '') +
      (rec.totalBudget ? `\n顧客預算：${rec.totalBudget} 元` : '') +
      (kb.promos.length ? `\n今日優惠：${kb.promos.join('；')}` : '');
    const cond = needsSummary(needs);
    trace.push({ step: '需求解析', detail: cond.length ? cond.join('、') : '未指定條件' });
    trace.push({ step: 'RAG 檢索', detail: `${kb.items.length} 道菜 → 售完排除 ${kb.items.filter((i) => i.soldOut).length} 道、忌口排除 ${rec.excluded.length} 道 → 推薦 ${rec.items.length} 道` });
  }

  if (handoff && g.action === 'answer+handoff') {
    draft += '\n\n⚠️ 您提到嚴重過敏，以上是依菜單資料篩選的結果；已同步通知店員再次確認食材與廚房交叉污染，請以店員回覆為準。';
  }

  // 生成：有 Claude 就潤飾，沒有就用範本；最後一律驗證價格
  let reply = draft;
  let engine = 'rule';
  const polished = await polishWithClaude(t, history || [], draft, context);
  if (polished) {
    const v = guard.verifyPrices(polished, kb, [total, needs.budget, data.rec?.totalBudget, data.rec && data.rec.totalBudget - data.rec.total].filter((x) => x != null));
    if (v.ok) {
      reply = polished + (handoff && g.action === 'answer+handoff' && !/店員/.test(polished) ? '\n\n⚠️ 已同步通知店員確認食材，請以店員回覆為準。' : '');
      engine = 'claude';
      trace.push({ step: '生成回覆', detail: `Claude（${MODEL}）改寫` });
      trace.push({ step: '輸出驗證', detail: '價格全部與知識庫相符 ✅' });
    } else {
      trace.push({ step: '生成回覆', detail: 'Claude 改寫' });
      trace.push({ step: '輸出驗證', detail: `發現知識庫沒有的價格 ${v.bad.join('、')} 元 → 攔截，改用知識庫範本回覆` });
    }
  } else {
    trace.push({ step: '生成回覆', detail: '知識庫範本（規則引擎）' });
    trace.push({ step: '輸出驗證', detail: '內容直接取自知識庫 ✅' });
  }

  return {
    ...base,
    type: kind,
    reply,
    items: items.map((it) => it.id),
    total,
    handoff,
    guard: g.rule || null,
    needs,
    engine,
    sources: [...new Set(items.map((it) => `menu.txt 第 ${it.line} 行`))],
  };
}

module.exports = { answer, getStatus: () => llmStatus, MODEL };

};
window.O2O = { kb: req('kb'), guard: req('guard'), assistant: req('assistant') };
})();
