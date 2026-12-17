// 純前端展示版（GitHub Pages 備用方案）
// 在瀏覽器裡模擬 server.js 的 API：知識庫、AI 客服、訂單都存在這台裝置的 localStorage，
// 同一個瀏覽器的分頁之間用 BroadcastChannel 即時同步（例如左邊顧客端、右邊店家後台）。
'use strict';
(function () {
  window.STATIC_DEMO = true;
  const { kb: kbLib, assistant } = window.O2O;
  const MENU_KEY = 'o2o-static-menu';
  const STORE_KEY = 'o2o-static-store';
  const bc = 'BroadcastChannel' in window ? new BroadcastChannel('o2o-static') : null;
  const listeners = new Set();
  const now = () => new Date().toISOString();

  // ---------- 知識庫 ----------
  let menuText = localStorage.getItem(MENU_KEY) || window.O2O_DEFAULT_MENU;
  let kb, kbVersion, kbUpdatedAt;
  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); }
  function loadKB(text, announce) {
    menuText = text;
    kb = kbLib.parseKB(text);
    kbVersion = hash(text);
    kbUpdatedAt = now();
    if (announce) emit('all', 'kb', publicKB());
  }
  function publicKB() { return { version: kbVersion, updatedAt: kbUpdatedAt, info: kb.info, promos: kb.promos, items: kb.items, warnings: kb.warnings, categories: kbLib.CATEGORY_ORDER }; }
  function saveMenu(text) { localStorage.setItem(MENU_KEY, text); loadKB(text, true); }
  loadKB(menuText, false);

  // ---------- 資料 ----------
  const empty = () => ({ orders: [], handoffs: [], chats: {}, customers: {}, stats: { messages: 0, handoffs: 0, blocked: 0, intercepted: 0, needTags: {}, engine: { claude: 0, rule: 0 } } });
  let store;
  try { store = { ...empty(), ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') }; } catch { store = empty(); }
  const save = () => localStorage.setItem(STORE_KEY, JSON.stringify(store));
  const chatOf = (sid) => (store.chats[sid] ||= { messages: [], needs: null, createdAt: now() });

  // ---------- 推播（取代 Server-Sent Events）----------
  function emit(target, event, data, fromRemote) {
    for (const l of listeners) {
      if (target === 'all' || target === l.role || target === 'sid:' + l.sid) l.dispatch(event, data);
    }
    if (!fromRemote && bc) bc.postMessage({ target, event, data });
  }
  if (bc) bc.onmessage = (e) => {
    const { target, event, data } = e.data;
    // 其他分頁改了資料：重新讀取
    try { store = { ...empty(), ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') }; } catch { /* 略 */ }
    const t = localStorage.getItem(MENU_KEY);
    if (t && t !== menuText) loadKB(t, false);
    emit(target, event, data, true);
  };

  class StaticEventSource {
    constructor(url) {
      const u = new URL(url, location.href);
      this.role = u.searchParams.get('role') === 'admin' ? 'admin' : 'customer';
      this.sid = u.searchParams.get('sid') || '';
      this.handlers = {};
      listeners.add(this);
      setTimeout(() => { this.onopen?.(); this.dispatch('kb', publicKB()); }, 0);
    }
    addEventListener(ev, fn) { (this.handlers[ev] ||= []).push(fn); }
    dispatch(ev, data) { (this.handlers[ev] || []).forEach((fn) => fn({ data: JSON.stringify(data) })); }
    close() { listeners.delete(this); }
  }
  window.EventSource = StaticEventSource;

  // ---------- 與 server.js 相同的商業邏輯 ----------
  const REASON_TEXT = { complaint: '客訴／退款', custom: '客製化需求', 'severe-allergy': '嚴重過敏確認', human: '顧客要求真人', 'kb-miss': '知識庫查無資料', 'no-match': '無符合餐點', manual: '顧客按下轉接' };

  function openHandoff(sid, reason, by) {
    const exist = store.handoffs.find((h) => h.sid === sid && h.status === 'open');
    if (exist) return exist;
    const h = { id: 'H' + Date.now().toString(36).toUpperCase(), sid, reason, by, status: 'open', createdAt: now() };
    store.handoffs.unshift(h);
    store.stats.handoffs++;
    save();
    emit('admin', 'handoff', { ...h, messages: chatOf(sid).messages.slice(-12) });
    emit('sid:' + sid, 'handoff-status', { status: 'open', id: h.id });
    return h;
  }

  function computeStats() {
    const orders = store.orders;
    const revenue = orders.reduce((s, o) => s + o.total, 0);
    const itemCount = {};
    for (const o of orders) for (const l of o.lines) itemCount[l.name] = (itemCount[l.name] || 0) + l.qty;
    const convs = Object.values(store.chats).filter((c) => c.messages.some((m) => m.role === 'user')).length;
    const handoffSids = new Set(store.handoffs.map((h) => h.sid)).size;
    const s = store.stats;
    const aiAnswered = s.messages - s.handoffs;
    return {
      orders: orders.length, revenue, avgTicket: orders.length ? Math.round(revenue / orders.length) : 0,
      waiting: orders.filter((o) => o.status === '待取餐').length,
      messages: s.messages, conversations: convs, handoffs: s.handoffs,
      openHandoffs: store.handoffs.filter((h) => h.status === 'open').length,
      blocked: s.blocked, intercepted: s.intercepted,
      aiRate: s.messages ? Math.round((aiAnswered / s.messages) * 100) : 0,
      convAiRate: convs ? Math.round(((convs - handoffSids) / convs) * 100) : 0,
      savedMinutes: Math.max(0, aiAnswered) * 2, engine: s.engine,
      top: Object.entries(itemCount).sort((a, b) => b[1] - a[1]).slice(0, 5),
      needTags: Object.entries(s.needTags).sort((a, b) => b[1] - a[1]).slice(0, 8),
      customers: Object.keys(store.customers).length,
    };
  }

  const ok = (body, status = 200) => ({ status, body });
  const fail = (status, error) => ({ status, body: { error } });

  async function route(method, url, body) {
    const p = url.pathname.replace(/^.*\/api\//, '/api/');
    const m = method;
    if (p === '/api/kb') return ok(publicKB());
    if (p === '/api/status') return ok({ ai: { mode: 'rule', reason: '純前端展示版：使用知識庫規則引擎' }, kbVersion, kbUpdatedAt });
    if (p === '/api/admin-check') return ok({ ok: true, local: true });
    if (p === '/api/public-url') return ok({ url: location.href.replace(/\/[^/]*$/, ''), via: 'github-pages' });
    if (p === '/api/kb/raw' && m === 'GET') return ok({ text: menuText, version: kbVersion });
    if (p === '/api/kb/raw' && m === 'PUT') {
      if (typeof body.text !== 'string') return fail(400, '內容格式不正確');
      const preview = kbLib.parseKB(body.text);
      if (!preview.items.length) return { status: 400, body: { error: '解析後菜單是空的，請確認有 [菜單] 區塊', warnings: preview.warnings } };
      saveMenu(body.text);
      return ok({ ok: true, version: kbVersion, warnings: kb.warnings, items: kb.items.length });
    }
    if (p === '/api/kb/toggle') {
      const it = kb.items.find((x) => x.id === body.id);
      if (!it) return fail(404, '找不到品項');
      const lines = menuText.split(/\r?\n/);
      const cols = lines[it.line - 1].split('|').map((s) => s.trim());
      while (cols.length < 7) cols.push('');
      cols[6] = it.soldOut ? '' : '售完';
      lines[it.line - 1] = cols.join(' | ').replace(/\s+$/, '');
      saveMenu(lines.join('\n'));
      return ok({ ok: true });
    }
    if (p === '/api/chat') {
      const text = String(body.text || '').slice(0, 500);
      const chat = chatOf(body.sid);
      chat.messages.push({ role: 'user', text, at: now() });
      const open = store.handoffs.find((h) => h.sid === body.sid && h.status === 'open');
      if (open) { save(); emit('admin', 'chat', {}); return ok({ type: 'human-queue', reply: '', handoff: { id: open.id } }); }
      const r = await assistant.answer(text, chat.messages.slice(0, -1), kb, chat.needs);
      store.stats.messages++;
      if (r.type === 'refuse') store.stats.blocked++;
      store.stats.engine.rule++;
      if (r.needs) {
        chat.needs = r.needs;
        const tags = [];
        if (r.needs.vegan || r.needs.vegCount) tags.push('素食');
        if (r.needs.ovoLacto) tags.push('蛋奶素');
        r.needs.excludeTags.forEach((t) => tags.push(t === '辣' ? '不吃辣' : '不吃' + t.replace('含', '')));
        r.needs.excludeAllergens.forEach((a) => tags.push(a + '過敏'));
        if (r.needs.budget) tags.push('有預算考量');
        const prev = new Set(chat.tags || []);
        for (const t of tags) if (!prev.has(t)) { store.stats.needTags[t] = (store.stats.needTags[t] || 0) + 1; prev.add(t); }
        chat.tags = [...prev];
      }
      chat.messages.push({ role: 'assistant', text: r.reply, at: now(), engine: r.engine, type: r.type });
      save();
      if (r.handoff) r.handoff.id = openHandoff(body.sid, REASON_TEXT[r.handoff.reason] || r.handoff.reason, 'AI 自動轉接').id;
      return ok(r);
    }
    if (p === '/api/handoff') {
      const h = openHandoff(body.sid, REASON_TEXT.manual, '顧客');
      chatOf(body.sid).messages.push({ role: 'system', text: '顧客要求轉接真人', at: now() });
      save();
      return ok({ ok: true, id: h.id });
    }
    const hm = p.match(/^\/api\/handoff\/([A-Z0-9]+)\/(reply|close)$/);
    if (hm) {
      const h = store.handoffs.find((x) => x.id === hm[1]);
      if (!h) return fail(404, '找不到轉接單');
      if (hm[2] === 'reply') {
        const text = String(body.text || '').trim().slice(0, 500);
        if (!text) return fail(400, '請輸入回覆內容');
        const msg = { role: 'staff', text, at: now() };
        chatOf(h.sid).messages.push(msg);
        save();
        emit('sid:' + h.sid, 'staff', msg);
      } else {
        h.status = 'closed';
        h.closedAt = now();
        chatOf(h.sid).messages.push({ role: 'system', text: '店員已結束對話，之後由 AI 小幫手繼續服務', at: now() });
        save();
        emit('sid:' + h.sid, 'handoff-status', { status: 'closed', id: h.id });
      }
      emit('admin', 'refresh', {});
      return ok({ ok: true });
    }
    if (p === '/api/orders' && m === 'POST') {
      const name = String(body.name || '').trim().slice(0, 20);
      const phone = String(body.phone || '').replace(/\D/g, '').slice(0, 10);
      if (!name) return fail(400, '請填寫取餐人姓名');
      if (!/^09\d{8}$/.test(phone)) return fail(400, '請填寫 09 開頭的 10 碼手機號碼');
      if (!Array.isArray(body.lines) || !body.lines.length) return fail(400, '購物車是空的');
      const lines = [];
      for (const l of body.lines) {
        const it = kb.items.find((x) => x.id === l.id);
        const qty = Math.max(1, Math.min(20, Number(l.qty) | 0));
        if (!it) return fail(409, '有品項已不在菜單上，請重新整理');
        if (it.soldOut) return fail(409, `「${it.name}」剛剛售完了，請從購物車移除`);
        lines.push({ id: it.id, name: it.name, price: it.price, qty, subtotal: it.price * qty });
      }
      const subtotal = lines.reduce((s, l) => s + l.subtotal, 0);
      let discount = 0;
      const promoText = kb.promos.find((x) => /雙人套餐/.test(x));
      if (promoText) {
        const cnt = (cat) => lines.filter((l) => kb.items.find((i) => i.id === l.id).category === cat).reduce((s, l) => s + l.qty, 0);
        discount = Math.min(Math.floor(cnt('主餐') / 2), Math.floor(cnt('飲品') / 2)) * Number((promoText.match(/折\s*(\d+)/) || [])[1] || 0);
      }
      const used = new Set(store.orders.filter((o) => o.status === '待取餐').map((o) => o.code));
      let code;
      do { code = String(Math.floor(1000 + Math.random() * 9000)); } while (used.has(code));
      const chat = body.sid ? chatOf(body.sid) : null;
      const order = {
        id: 'O' + Date.now().toString(36).toUpperCase(), code, name, phone,
        mode: body.mode === '內用' ? '內用' : '外帶', pickupTime: String(body.pickupTime || '').slice(0, 5) || '盡快',
        lines, subtotal, discount, total: subtotal - discount, status: '待取餐', sid: body.sid || null,
        tags: chat?.tags || [], viaAI: !!chat?.messages.some((x) => x.role === 'assistant'), createdAt: now(),
      };
      store.orders.unshift(order);
      const c = store.customers[phone] || { phone, name, visits: 0, spent: 0, items: {}, tags: [], firstAt: now() };
      c.name = name; c.visits++; c.spent += order.total; c.lastAt = now();
      for (const l of lines) c.items[l.name] = (c.items[l.name] || 0) + l.qty;
      c.tags = [...new Set([...c.tags, ...order.tags])];
      store.customers[phone] = c;
      save();
      emit('admin', 'order', order);
      return ok({ ok: true, order });
    }
    if (p === '/api/orders/redeem') {
      const o = store.orders.find((x) => x.code === String(body.code || '').trim() && x.status === '待取餐');
      if (!o) return fail(404, `找不到取餐碼 ${body.code} 的待取餐訂單`);
      o.status = '已核銷';
      o.redeemedAt = now();
      save();
      if (o.sid) emit('sid:' + o.sid, 'order-status', { id: o.id, status: o.status });
      emit('admin', 'refresh', {});
      return ok({ ok: true, order: o });
    }
    if (p === '/api/admin') {
      const handoffs = store.handoffs.slice(0, 30).map((h) => ({ ...h, messages: chatOf(h.sid).messages.slice(-20) }));
      const customers = Object.values(store.customers).sort((a, b) => b.spent - a.spent).slice(0, 30)
        .map((c) => ({ ...c, fav: Object.entries(c.items).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n) }));
      return ok({ stats: computeStats(), orders: store.orders.slice(0, 50), handoffs, customers, ai: { mode: 'rule', reason: '純前端展示版：使用知識庫規則引擎' } });
    }
    if (p === '/api/demo/reset') {
      store = empty();
      save();
      localStorage.removeItem(MENU_KEY);
      loadKB(window.O2O_DEFAULT_MENU, true);
      emit('admin', 'refresh', {});
      return ok({ ok: true });
    }
    return fail(404, '找不到這個 API');
  }

  document.addEventListener('DOMContentLoaded', () => {
    const bar = document.querySelector('.topbar .spacer');
    if (bar) bar.insertAdjacentHTML('beforebegin', '<span class="pill orange" title="不需要伺服器；資料只存在這台裝置的瀏覽器">備用展示版</span>');
  });

  // ---------- 攔截 fetch('/api/...') ----------
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (!/\/api\//.test(url.pathname)) return realFetch(input, init);
    let body = {};
    try { body = init.body ? JSON.parse(init.body) : {}; } catch { /* 略 */ }
    await new Promise((r) => setTimeout(r, 250)); // 模擬網路延遲，讓「查詢菜單中」看得到
    const r = await route((init.method || 'GET').toUpperCase(), url, body);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  };
})();
