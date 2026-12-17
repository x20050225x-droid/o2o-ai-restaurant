// O2O 智慧服務系統 ─ 伺服器（Node.js，無框架）
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const kbLib = require('./lib/kb');
const assistant = require('./lib/assistant');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = __dirname;
const MENU_FILE = path.join(ROOT, 'data', 'menu.txt');
const STORE_FILE = path.join(ROOT, 'data', 'store.json');
const PUBLIC = path.join(ROOT, 'public');

// ---------- 店家後台密碼 ----------
// 在本機直接開（localhost）不用密碼；透過 ngrok 等公開網址連進來才需要。
const KEY_FILE = path.join(ROOT, 'data', 'admin-key.txt');
let ADMIN_KEY = process.env.ADMIN_KEY || '';
if (!ADMIN_KEY) {
  try { ADMIN_KEY = fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch { /* 沒有就產生 */ }
  if (!ADMIN_KEY) { ADMIN_KEY = String(crypto.randomInt(100000, 1000000)); fs.writeFileSync(KEY_FILE, ADMIN_KEY + '\n'); }
}
function isLocal(req) {
  const ra = req.socket.remoteAddress || '';
  const loop = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
  // ngrok 也是從本機轉進來，但會帶 X-Forwarded-For 等標頭
  return loop && !req.headers['x-forwarded-for'] && !req.headers['ngrok-trace-id'] && !req.headers['x-forwarded-host'];
}
function isAdmin(req, url) {
  if (isLocal(req)) return true;
  const k = req.headers['x-admin-key'] || url.searchParams.get('key') || '';
  const a = Buffer.from(String(k));
  const b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- 防濫用：每個來源每分鐘最多 20 則聊天 ----------
const hits = new Map();
function rateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const t = Date.now();
  const arr = (hits.get(ip) || []).filter((x) => t - x < 60000);
  arr.push(t);
  hits.set(ip, arr);
  return arr.length > 20;
}

// ---------- 公開網址（給手機掃 QR Code）----------
async function publicUrl() {
  try {
    const r = await fetch('http://127.0.0.1:4040/api/tunnels', { signal: AbortSignal.timeout(800) });
    const j = await r.json();
    const t = (j.tunnels || []).find((x) => x.public_url.startsWith('https'));
    if (t) return { url: t.public_url, via: 'ngrok' };
  } catch { /* ngrok 沒開 */ }
  return { url: null, via: null };
}

// ---------- 知識庫（純文字檔）----------
let kb = null;
let kbVersion = '';
let kbUpdatedAt = null;
let lastMenuText = '';

function loadKB(reason) {
  const text = fs.readFileSync(MENU_FILE, 'utf8');
  if (text === lastMenuText && kb) return false;
  lastMenuText = text;
  kb = kbLib.parseKB(text);
  kbVersion = crypto.createHash('sha1').update(text).digest('hex').slice(0, 8);
  kbUpdatedAt = new Date().toISOString();
  console.log(`[知識庫] ${reason}：${kb.items.length} 道菜、${kb.warnings.length} 個格式提醒（版本 ${kbVersion}）`);
  broadcast('all', 'kb', publicKB());
  return true;
}

function publicKB() {
  return { version: kbVersion, updatedAt: kbUpdatedAt, info: kb.info, promos: kb.promos, items: kb.items, warnings: kb.warnings, categories: kbLib.CATEGORY_ORDER };
}

// 店員用記事本直接改檔也會同步（不一定要用後台）
let watchTimer = null;
fs.watch(path.dirname(MENU_FILE), (ev, file) => {
  if (file && file !== 'menu.txt') return;
  clearTimeout(watchTimer);
  watchTimer = setTimeout(() => { try { loadKB('偵測到檔案變更'); } catch (e) { console.error(e.message); } }, 150);
});

// ---------- 資料（訂單、轉接、對話紀錄、顧客）----------
let store = { orders: [], handoffs: [], chats: {}, customers: {}, stats: { messages: 0, handoffs: 0, blocked: 0, intercepted: 0, needTags: {}, engine: { claude: 0, rule: 0 } } };
try { store = { ...store, ...JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) }; } catch { /* 第一次啟動 */ }
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(STORE_FILE, JSON.stringify(store, null, 2), () => {}), 300);
}

// ---------- 即時推播（Server-Sent Events）----------
const clients = new Set(); // {res, role, sid}
function broadcast(target, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (target === 'all' || target === c.role || target === 'sid:' + c.sid) c.res.write(payload);
  }
}
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25000);

// ---------- 工具 ----------
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('內容太大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('JSON 格式錯誤')); }
    });
  });
}
const now = () => new Date().toISOString();
const sidOk = (s) => typeof s === 'string' && /^[a-z0-9-]{6,40}$/i.test(s);

function chatOf(sid) {
  if (!store.chats[sid]) store.chats[sid] = { messages: [], needs: null, createdAt: now() };
  return store.chats[sid];
}

function openHandoff(sid, reason, by) {
  const exist = store.handoffs.find((h) => h.sid === sid && h.status === 'open');
  if (exist) return exist;
  const h = { id: 'H' + Date.now().toString(36).toUpperCase(), sid, reason, by, status: 'open', createdAt: now() };
  store.handoffs.unshift(h);
  store.stats.handoffs++;
  broadcast('admin', 'handoff', { ...h, messages: chatOf(sid).messages.slice(-12) });
  broadcast('sid:' + sid, 'handoff-status', { status: 'open', id: h.id });
  return h;
}

const REASON_TEXT = { complaint: '客訴／退款', custom: '客製化需求', 'severe-allergy': '嚴重過敏確認', human: '顧客要求真人', 'kb-miss': '知識庫查無資料', 'no-match': '無符合餐點', manual: '顧客按下轉接' };

function genCode() {
  const used = new Set(store.orders.filter((o) => o.status === '待取餐').map((o) => o.code));
  let c;
  do { c = String(Math.floor(1000 + Math.random() * 9000)); } while (used.has(c));
  return c;
}

function computeStats() {
  const today = new Date().toISOString().slice(0, 10);
  const orders = store.orders;
  const todayOrders = orders.filter((o) => o.createdAt.slice(0, 10) === today);
  const revenue = orders.reduce((s, o) => s + o.total, 0);
  const itemCount = {};
  for (const o of orders) for (const l of o.lines) itemCount[l.name] = (itemCount[l.name] || 0) + l.qty;
  const top = Object.entries(itemCount).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const convs = Object.values(store.chats).filter((c) => c.messages.some((m) => m.role === 'user')).length;
  const handoffSids = new Set(store.handoffs.map((h) => h.sid)).size;
  const s = store.stats;
  const aiAnswered = s.messages - s.handoffs;
  return {
    orders: orders.length,
    todayOrders: todayOrders.length,
    revenue,
    avgTicket: orders.length ? Math.round(revenue / orders.length) : 0,
    waiting: orders.filter((o) => o.status === '待取餐').length,
    messages: s.messages,
    conversations: convs,
    handoffs: s.handoffs,
    openHandoffs: store.handoffs.filter((h) => h.status === 'open').length,
    blocked: s.blocked,
    intercepted: s.intercepted,
    aiRate: s.messages ? Math.round((aiAnswered / s.messages) * 100) : 0,
    convAiRate: convs ? Math.round(((convs - handoffSids) / convs) * 100) : 0,
    savedMinutes: Math.max(0, aiAnswered) * 2,
    engine: s.engine,
    top,
    needTags: Object.entries(s.needTags).sort((a, b) => b[1] - a[1]).slice(0, 8),
    customers: Object.keys(store.customers).length,
  };
}

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  // 需要店家權限的 API
  const adminOnly = (p === '/api/events' && url.searchParams.get('role') === 'admin') ||
    p === '/api/kb/raw' || p === '/api/kb/toggle' || p === '/api/orders/redeem' || p === '/api/admin' ||
    p === '/api/demo/reset' || /^\/api\/handoff\/[A-Z0-9]+\//.test(p);
  if (adminOnly && !isAdmin(req, url)) return send(res, 401, { error: '需要店家後台密碼', needKey: true });

  if (p === '/api/public-url' && m === 'GET') return send(res, 200, await publicUrl());
  if (p === '/api/qr' && m === 'GET') {
    const u = String(url.searchParams.get('u') || '').slice(0, 300);
    if (!/^https?:\/\//.test(u)) return send(res, 400, { error: '網址不正確' });
    const svg = await require('qrcode').toString(u, { type: 'svg', margin: 1, color: { dark: '#171f1d', light: '#ffffff' } });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    return res.end(svg);
  }
  if (p === '/api/admin-check' && m === 'GET') return send(res, 200, { ok: isAdmin(req, url), local: isLocal(req) });

  if (p === '/api/chat' && m === 'POST' && rateLimited(req)) {
    return send(res, 429, { error: '訊息傳太快了，請稍等一分鐘再試' });
  }

  if (p === '/api/events' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const c = { res, role: url.searchParams.get('role') === 'admin' ? 'admin' : 'customer', sid: url.searchParams.get('sid') || '' };
    clients.add(c);
    res.write(`event: kb\ndata: ${JSON.stringify(publicKB())}\n\n`);
    req.on('close', () => clients.delete(c));
    return;
  }

  if (p === '/api/kb' && m === 'GET') return send(res, 200, publicKB());
  if (p === '/api/status' && m === 'GET') return send(res, 200, { ai: assistant.getStatus(), kbVersion, kbUpdatedAt });

  if (p === '/api/kb/raw' && m === 'GET') return send(res, 200, { text: fs.readFileSync(MENU_FILE, 'utf8'), version: kbVersion });
  if (p === '/api/kb/raw' && m === 'PUT') {
    const b = await readBody(req);
    if (typeof b.text !== 'string' || b.text.length > 200000) return send(res, 400, { error: '內容格式不正確' });
    const preview = kbLib.parseKB(b.text);
    if (!preview.items.length) return send(res, 400, { error: '解析後菜單是空的，請確認有 [菜單] 區塊', warnings: preview.warnings });
    fs.writeFileSync(MENU_FILE, b.text.replace(/\r?\n/g, '\r\n'), 'utf8');
    loadKB('後台儲存');
    return send(res, 200, { ok: true, version: kbVersion, warnings: kb.warnings, items: kb.items.length });
  }
  if (p === '/api/kb/toggle' && m === 'POST') {
    // 一鍵售完／恢復：直接改純文字檔那一行的「狀態」欄
    const b = await readBody(req);
    const it = kb.items.find((x) => x.id === b.id);
    if (!it) return send(res, 404, { error: '找不到品項' });
    const lines = fs.readFileSync(MENU_FILE, 'utf8').split(/\r?\n/);
    const cols = lines[it.line - 1].split('|').map((s) => s.trim());
    while (cols.length < 7) cols.push('');
    cols[6] = it.soldOut ? '' : '售完';
    lines[it.line - 1] = cols.join(' | ').replace(/\s+$/, '');
    fs.writeFileSync(MENU_FILE, lines.join('\r\n'), 'utf8');
    loadKB(`${it.name} ${it.soldOut ? '恢復供應' : '標記售完'}`);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/chat' && m === 'POST') {
    const b = await readBody(req);
    if (!sidOk(b.sid)) return send(res, 400, { error: 'sid 不正確' });
    const text = String(b.text || '').slice(0, 500);
    const chat = chatOf(b.sid);
    chat.messages.push({ role: 'user', text, at: now() });
    // 已在人工處理中：訊息直接給店員，AI 不插話
    const open = store.handoffs.find((h) => h.sid === b.sid && h.status === 'open');
    if (open) {
      broadcast('admin', 'chat', { sid: b.sid, message: chat.messages[chat.messages.length - 1] });
      save();
      return send(res, 200, { type: 'human-queue', reply: '', handoff: { id: open.id } });
    }
    const r = await assistant.answer(text, chat.messages.slice(0, -1), kb, chat.needs);
    store.stats.messages++;
    if (r.type === 'refuse') store.stats.blocked++;
    if (r.trace.some((t) => /攔截/.test(t.detail))) store.stats.intercepted++;
    store.stats.engine[r.engine] = (store.stats.engine[r.engine] || 0) + 1;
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
    if (r.handoff) r.handoff.id = openHandoff(b.sid, REASON_TEXT[r.handoff.reason] || r.handoff.reason, 'AI 自動轉接').id;
    save();
    return send(res, 200, r);
  }

  if (p === '/api/handoff' && m === 'POST') {
    const b = await readBody(req);
    if (!sidOk(b.sid)) return send(res, 400, { error: 'sid 不正確' });
    const h = openHandoff(b.sid, REASON_TEXT.manual, '顧客');
    chatOf(b.sid).messages.push({ role: 'system', text: '顧客要求轉接真人', at: now() });
    save();
    return send(res, 200, { ok: true, id: h.id });
  }

  const hm = p.match(/^\/api\/handoff\/([A-Z0-9]+)\/(reply|close)$/);
  if (hm && m === 'POST') {
    const h = store.handoffs.find((x) => x.id === hm[1]);
    if (!h) return send(res, 404, { error: '找不到轉接單' });
    const b = await readBody(req);
    if (hm[2] === 'reply') {
      const text = String(b.text || '').trim().slice(0, 500);
      if (!text) return send(res, 400, { error: '請輸入回覆內容' });
      const msg = { role: 'staff', text, at: now() };
      chatOf(h.sid).messages.push(msg);
      broadcast('sid:' + h.sid, 'staff', msg);
    } else {
      h.status = 'closed';
      h.closedAt = now();
      chatOf(h.sid).messages.push({ role: 'system', text: '店員已結束對話，之後由 AI 小幫手繼續服務', at: now() });
      broadcast('sid:' + h.sid, 'handoff-status', { status: 'closed', id: h.id });
    }
    save();
    broadcast('admin', 'refresh', {});
    return send(res, 200, { ok: true });
  }

  if (p === '/api/orders' && m === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim().slice(0, 20);
    const phone = String(b.phone || '').replace(/\D/g, '').slice(0, 10);
    if (!name) return send(res, 400, { error: '請填寫取餐人姓名' });
    if (!/^09\d{8}$/.test(phone)) return send(res, 400, { error: '請填寫 09 開頭的 10 碼手機號碼' });
    if (!Array.isArray(b.lines) || !b.lines.length) return send(res, 400, { error: '購物車是空的' });
    // 價格一律以伺服器端知識庫為準，不相信前端傳來的金額
    const lines = [];
    for (const l of b.lines) {
      const it = kb.items.find((x) => x.id === l.id);
      const qty = Math.max(1, Math.min(20, Number(l.qty) | 0));
      if (!it) return send(res, 409, { error: '有品項已不在菜單上，請重新整理' });
      if (it.soldOut) return send(res, 409, { error: `「${it.name}」剛剛售完了，請從購物車移除` });
      lines.push({ id: it.id, name: it.name, price: it.price, qty, subtotal: it.price * qty });
    }
    const subtotal = lines.reduce((s, l) => s + l.subtotal, 0);
    // 雙人套餐：兩份主餐 + 兩杯飲品折 30（優惠仍寫在知識庫，下架優惠就不折）
    let discount = 0;
    const promoText = kb.promos.find((p) => /雙人套餐/.test(p));
    if (promoText) {
      const mains = lines.filter((l) => kb.items.find((i) => i.id === l.id).category === '主餐').reduce((s, l) => s + l.qty, 0);
      const drinks = lines.filter((l) => kb.items.find((i) => i.id === l.id).category === '飲品').reduce((s, l) => s + l.qty, 0);
      const off = Number((promoText.match(/折\s*(\d+)/) || [])[1] || 0);
      discount = Math.min(Math.floor(mains / 2), Math.floor(drinks / 2)) * off;
    }
    const mode = b.mode === '內用' ? '內用' : '外帶';
    const order = {
      id: 'O' + Date.now().toString(36).toUpperCase(),
      code: genCode(),
      name, phone, mode,
      pickupTime: String(b.pickupTime || '').slice(0, 5) || '盡快',
      note: String(b.note || '').slice(0, 100),
      lines, subtotal, discount, total: subtotal - discount,
      status: '待取餐',
      sid: sidOk(b.sid) ? b.sid : null,
      tags: sidOk(b.sid) ? chatOf(b.sid).tags || [] : [],
      viaAI: sidOk(b.sid) ? chatOf(b.sid).messages.some((x) => x.role === 'assistant') : false,
      createdAt: now(),
    };
    store.orders.unshift(order);
    // 顧客資料回流：消費紀錄與偏好 → 之後做個人化行銷
    const c = store.customers[phone] || { phone, name, visits: 0, spent: 0, items: {}, tags: [], firstAt: now() };
    c.name = name;
    c.visits++;
    c.spent += order.total;
    c.lastAt = now();
    for (const l of lines) c.items[l.name] = (c.items[l.name] || 0) + l.qty;
    c.tags = [...new Set([...c.tags, ...order.tags])];
    store.customers[phone] = c;
    save();
    broadcast('admin', 'order', order);
    return send(res, 200, { ok: true, order });
  }

  if (p === '/api/orders/redeem' && m === 'POST') {
    const b = await readBody(req);
    const code = String(b.code || '').trim();
    const o = store.orders.find((x) => x.code === code && x.status === '待取餐');
    if (!o) return send(res, 404, { error: `找不到取餐碼 ${code} 的待取餐訂單` });
    o.status = '已核銷';
    o.redeemedAt = now();
    save();
    if (o.sid) broadcast('sid:' + o.sid, 'order-status', { id: o.id, status: o.status });
    broadcast('admin', 'refresh', {});
    return send(res, 200, { ok: true, order: o });
  }

  if (p === '/api/orders/mine' && m === 'GET') {
    const sid = url.searchParams.get('sid');
    return send(res, 200, { orders: store.orders.filter((o) => o.sid && o.sid === sid).slice(0, 5) });
  }

  if (p === '/api/admin' && m === 'GET') {
    const handoffs = store.handoffs.slice(0, 30).map((h) => ({ ...h, messages: chatOf(h.sid).messages.slice(-20) }));
    const customers = Object.values(store.customers).sort((a, b) => b.spent - a.spent).slice(0, 30).map((c) => ({
      ...c, fav: Object.entries(c.items).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n),
    }));
    return send(res, 200, { stats: computeStats(), orders: store.orders.slice(0, 50), handoffs, customers, ai: assistant.getStatus() });
  }

  if (p === '/api/demo/reset' && m === 'POST') {
    store = { orders: [], handoffs: [], chats: {}, customers: {}, stats: { messages: 0, handoffs: 0, blocked: 0, intercepted: 0, needTags: {}, engine: { claude: 0, rule: 0 } } };
    save();
    broadcast('admin', 'refresh', {});
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: '找不到這個 API' });
}

// ---------- 靜態檔 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('找不到頁面'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message || '伺服器錯誤' });
  }
});

loadKB('啟動');
server.listen(PORT, HOST, () => {
  console.log(`\n阿福古早味食堂 O2O 智慧服務系統已啟動`);
  console.log(`  首頁（架構說明）  http://localhost:${PORT}/`);
  console.log(`  顧客點餐＋AI 客服  http://localhost:${PORT}/order.html`);
  console.log(`  店家後台          http://localhost:${PORT}/admin.html`);
  console.log(`  AI 引擎：${assistant.getStatus().reason}`);
  console.log(`  店家後台密碼（從手機或公開網址進後台時需要）：${ADMIN_KEY}\n`);
});
