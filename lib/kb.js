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
