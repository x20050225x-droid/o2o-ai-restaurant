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
