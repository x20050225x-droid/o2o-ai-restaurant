'use strict';
// 店家後台：營運總覽、知識庫編輯、轉接人工、訂單核銷、顧客行銷

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const time = (iso) => iso ? new Date(iso).toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit' }) : '';
const dt = (iso) => iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

const state = { data: null, kb: null, page: 'dash', selected: null, editorDirty: false };

let adminKey = localStorage.getItem('o2o-admin-key') || '';

async function api(path, body, method) {
  const headers = { 'x-admin-key': adminKey };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(path, body !== undefined ? { method: method || 'POST', headers, body: JSON.stringify(body) } : { headers });
  const j = await r.json();
  if (r.status === 401 && j.needKey) { showLogin(); throw new Error(j.error); }
  if (!r.ok) throw Object.assign(new Error(j.error || '錯誤'), { data: j });
  return j;
}

function toast(html) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerHTML = html;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), 5000);
}

// ---------- 頁面切換 ----------
function go(page) {
  state.page = page;
  document.querySelectorAll('.side button[data-page]').forEach((b) => b.classList.toggle('on', b.dataset.page === page));
  document.querySelectorAll('main > section').forEach((s) => s.classList.toggle('hidden', s.dataset.page !== page));
  if (page === 'kb' && !state.editorDirty) loadEditor().catch(() => {});
  location.hash = page;
}

// ---------- 資料 ----------
let refreshTimer = null;
function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 150); }
async function refresh() {
  state.data = await api('/api/admin');
  renderDash();
  renderHandoffs();
  renderOrders();
  renderCRM();
  const ai = state.data.ai;
  $('#aiPill').className = 'pill ' + (ai.mode === 'claude' ? 'teal' : '');
  $('#aiPill').textContent = ai.mode === 'claude' ? 'AI：Claude ＋ RAG' : ai.mode === 'rule' ? 'AI：知識庫規則引擎' : 'AI：RAG 客服';
  $('#aiPill').title = ai.reason;
}

function renderDash() {
  const s = state.data.stats;
  $('#stats').innerHTML = [
    ['teal', 'AI 自行處理率', `${s.aiRate}<small>%</small>`, `${s.messages} 則提問中，${s.messages - s.handoffs} 則不用店員`],
    ['', '估計省下店員時間', `${s.savedMinutes}<small> 分鐘</small>`, '以每則電話／私訊 2 分鐘估算'],
    ['orange', '轉接人工', `${s.handoffs}<small> 件</small>`, `處理中 ${s.openHandoffs} 件`],
    ['', '線上訂單', `${s.orders}<small> 筆</small>`, `待取餐 ${s.waiting}｜平均客單 $${s.avgTicket}`],
  ].map(([c, k, v, sub]) => `<div class="card stat ${c}"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${esc(sub)}</div></div>`).join('');

  const max = Math.max(1, ...s.top.map((x) => x[1]));
  $('#top').innerHTML = s.top.length ? s.top.map(([n, c]) => `<div class="barrow"><span>${esc(n)}</span><div class="bar"><i style="width:${(c / max) * 100}%"></i></div><b>${c}</b></div>`).join('') : '<div class="empty">還沒有訂單</div>';
  const maxN = Math.max(1, ...s.needTags.map((x) => x[1]));
  $('#needs').innerHTML = s.needTags.length ? s.needTags.map(([n, c]) => `<div class="barrow"><span>${esc(n)}</span><div class="bar o"><i style="width:${(c / maxN) * 100}%"></i></div><b>${c}</b></div>`).join('') : '<div class="empty">還沒有對話資料</div>';
  $('#gov').innerHTML = `
    <div class="grid" style="grid-template-columns:repeat(4,1fr);gap:12px">
      <div><div class="muted" style="font-size:13px">超範圍／惡意指令攔截</div><b style="font-size:22px">${s.blocked}</b> 次</div>
      <div><div class="muted" style="font-size:13px">AI 幻覺價格攔截</div><b style="font-size:22px">${s.intercepted}</b> 次</div>
      <div><div class="muted" style="font-size:13px">轉人工（客製／客訴／過敏）</div><b style="font-size:22px">${s.handoffs}</b> 件</div>
      <div><div class="muted" style="font-size:13px">回覆引擎</div><b>Claude ${s.engine.claude || 0}｜範本 ${s.engine.rule || 0}</b></div>
    </div>
    <p class="muted" style="font-size:13px;margin:12px 0 0">防護流程：輸入檢查（拒答／轉人工）→ RAG 只檢索店家知識庫 → 生成回覆 → 價格逐一比對知識庫，不符就攔截改用範本 → 邊界問題交給店員。</p>`;
}

// ---------- 知識庫 ----------
async function loadEditor() {
  const j = await api('/api/kb/raw');
  $('#editor').value = j.text;
  state.editorDirty = false;
  $('#kbMsg').textContent = `目前版本 v${j.version.slice(0, 6)}`;
}

function renderKB() {
  const kb = state.kb;
  if (!kb) return;
  $('#kbPill').innerHTML = `<span class="dot"></span>知識庫 v${esc(kb.version.slice(0, 6))}｜${kb.items.length} 道菜｜${time(kb.updatedAt)}`;
  $('#kbWarn').innerHTML = kb.warnings.map((w) => `<div class="warn">第 ${w.line} 行：${esc(w.reason)}<br><span class="mono">${esc(w.text)}</span></div>`).join('');
  $('#quick').innerHTML = kb.items.map((it) => `
    <div class="qrow ${it.soldOut ? 'out' : ''}"><span class="n">${esc(it.name)}</span><span class="muted">$${it.price}</span>
    <button class="btn btn-sm ${it.soldOut ? 'btn-primary' : ''}" data-toggle="${it.id}">${it.soldOut ? '恢復供應' : '標記售完'}</button></div>`).join('');
}

async function saveKB() {
  try {
    const j = await api('/api/kb/raw', { text: $('#editor').value }, 'PUT');
    state.editorDirty = false;
    $('#kbMsg').textContent = `✅ 已同步 v${j.version.slice(0, 6)}（${j.items} 道菜）${j.warnings.length ? `，有 ${j.warnings.length} 行格式需要確認` : ''}`;
    toast('<b>知識庫已更新</b><br>顧客端與 AI 客服已同步');
  } catch (e) {
    $('#kbMsg').textContent = '⚠️ ' + e.message;
  }
}

// ---------- 轉接人工 ----------
function renderHandoffs() {
  const hs = state.data.handoffs;
  const open = hs.filter((h) => h.status === 'open').length;
  $('#hBadge').textContent = open;
  $('#hBadge').classList.toggle('hidden', !open);
  if (!state.selected && hs.length) state.selected = (hs.find((h) => h.status === 'open') || hs[0]).id;
  $('#hlist').innerHTML = hs.length ? hs.map((h) => `
    <div class="hitem ${h.id === state.selected ? 'on' : ''}" data-h="${h.id}">
      <div class="t">${h.status === 'open' ? '<span class="pill orange">待處理</span>' : '<span class="pill">已結束</span>'} ${esc(h.reason)}</div>
      <div class="s">${esc(h.by)}｜${dt(h.createdAt)}｜顧客 ${esc(h.sid.slice(-6))}</div>
      <div class="s" style="color:var(--text)">${esc((h.messages.filter((m) => m.role === 'user').pop() || {}).text || '')}</div>
    </div>`).join('') : '<div class="card empty">目前沒有需要人工處理的對話 🎉</div>';
  renderHandoffDetail();
}

function renderHandoffDetail() {
  const h = state.data.handoffs.find((x) => x.id === state.selected);
  if (!h) { $('#hdetail').innerHTML = '<div class="empty">從左邊選一個轉接單</div>'; return; }
  const W = { user: '顧客', assistant: 'AI 小幫手', staff: '店員', system: '' };
  const kept = $('#replyText')?.value || '';
  $('#hdetail').innerHTML = `
    <h3>${esc(h.reason)} <span class="pill">${esc(h.id)}</span><span style="flex:1"></span>
      ${h.status === 'open' ? `<button class="btn btn-sm" data-close="${h.id}">結束對話，交回 AI</button>` : '<span class="pill">已結束</span>'}</h3>
    <div class="convo" id="convo">${h.messages.map((m) => `<div class="cm ${m.role}"><span class="w">${W[m.role] || ''} ${time(m.at)}</span>${esc(m.text)}</div>`).join('')}</div>
    ${h.status === 'open' ? `
      <div class="quickreply">
        ${['可以喔！備註後幫您調整 😊', '不好意思，這道菜無法調整，推薦您改點其他品項', '已確認廚房會另外處理，避免交叉污染', '造成不便非常抱歉，到店後店長會親自為您處理'].map((t) => `<button class="btn btn-sm" data-qr="${esc(t)}">${esc(t)}</button>`).join('')}
      </div>
      <form id="replyForm" style="display:flex;gap:8px"><input class="input" id="replyText" placeholder="輸入回覆，顧客端會即時收到" maxlength="500"><button class="btn btn-orange">回覆顧客</button></form>` : ''}`;
  if ($('#replyText')) $('#replyText').value = kept;
  const c = $('#convo');
  c.scrollTop = c.scrollHeight;
}

// ---------- 訂單 ----------
function renderOrders() {
  const os = state.data.orders;
  const waiting = os.filter((o) => o.status === '待取餐').length;
  $('#oBadge').textContent = waiting;
  $('#oBadge').classList.toggle('hidden', !waiting);
  $('#orderRows').innerHTML = os.length ? os.map((o) => `
    <tr><td class="mono" style="font-size:20px;font-weight:800;color:var(--orange)">${esc(o.code)}</td>
    <td>${esc(o.name)}<br><span class="muted">${esc(o.phone.replace(/(\d{4})\d{3}(\d{3})/, '$1***$2'))}</span></td>
    <td>${o.lines.map((l) => `${esc(l.name)} ×${l.qty}`).join('<br>')}</td>
    <td>$${o.total}${o.discount ? `<br><span class="muted">折 $${o.discount}</span>` : ''}</td>
    <td>${esc(o.mode)}<br><span class="muted">${esc(o.pickupTime)}</span></td>
    <td>${o.viaAI ? '<span class="pill teal">AI 推薦</span>' : '<span class="pill">自選</span>'}</td>
    <td>${o.status === '待取餐' ? `<button class="btn btn-sm btn-orange" data-redeem="${esc(o.code)}">核銷</button>` : `<span class="pill teal">已核銷 ${time(o.redeemedAt)}</span>`}</td></tr>`).join('')
    : '<tr><td colspan="7" class="empty">還沒有線上訂單</td></tr>';
}

async function redeem(code) {
  try {
    const j = await api('/api/orders/redeem', { code });
    $('#redeemMsg').innerHTML = `<span class="pill teal">✅ ${esc(j.order.name)} 的訂單已核銷</span>`;
    $('#redeemCode').value = '';
  } catch (e) {
    $('#redeemMsg').innerHTML = `<span class="pill red">${esc(e.message)}</span>`;
  }
}

// ---------- 顧客與行銷 ----------
function renderCRM() {
  const cs = state.data.customers;
  $('#crmRows').innerHTML = cs.length ? cs.map((c) => `
    <tr><td>${esc(c.name)}<br><span class="muted">${esc(c.phone.replace(/(\d{4})\d{3}(\d{3})/, '$1***$2'))}</span></td>
    <td>${c.visits}</td><td>$${c.spent}</td><td>${c.fav.map(esc).join('、')}</td>
    <td>${c.tags.length ? c.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('') : '<span class="muted">—</span>'}</td>
    <td>${dt(c.lastAt)}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">顧客線上下單後會出現在這裡</td></tr>';

  const s = state.data.stats;
  const ideas = [];
  const tagCount = (t) => cs.filter((c) => c.tags.includes(t)).length;
  if (tagCount('素食')) ideas.push(`有 ${tagCount('素食')} 位顧客偏好素食 → 推出素食新品時，優先推播給他們。`);
  if (tagCount('不吃辣')) ideas.push(`有 ${tagCount('不吃辣')} 位顧客不吃辣 → 推薦清燉、清淡系列，避免推播麻辣新品。`);
  const reg = cs.filter((c) => c.visits >= 2).length;
  if (reg) ideas.push(`有 ${reg} 位回頭客 → 可發放「第 5 次來店送小菜」集點優惠。`);
  if (s.top[0]) ideas.push(`「${s.top[0][0]}」是線上最熱賣品項 → 適合做成套餐主打，提升客單價。`);
  if (s.needTags.find(([t]) => t === '有預算考量')) ideas.push('不少顧客會先講預算 → 可設計 100／150／300 元的固定套餐，AI 推薦更快。');
  if (!ideas.length) ideas.push('累積幾筆線上訂單與 AI 對話後，這裡會自動產生行銷建議。');
  $('#ideas').innerHTML = `<ul style="margin:0;padding-left:20px">${ideas.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
}

// ---------- 即時推播 ----------
let es = null;
function connect() {
  es?.close();
  es = new EventSource('/api/events?role=admin&key=' + encodeURIComponent(adminKey));
  es.addEventListener('kb', (e) => {
    const kb = JSON.parse(e.data);
    const changed = state.kb && state.kb.version !== kb.version;
    state.kb = kb;
    renderKB();
    if (changed && state.page === 'kb' && !state.editorDirty) loadEditor();
  });
  es.addEventListener('handoff', (e) => {
    const h = JSON.parse(e.data);
    toast(`🧑‍🍳 <b>新的轉接：${esc(h.reason)}</b><br>${esc((h.messages.filter((m) => m.role === 'user').pop() || {}).text || '')}`);
    state.selected = h.id;
    refreshSoon();
  });
  es.addEventListener('chat', refreshSoon);
  es.addEventListener('order', (e) => { const o = JSON.parse(e.data); toast(`🧾 <b>新訂單 ${esc(o.code)}</b><br>${esc(o.name)}｜$${o.total}｜${esc(o.mode)}`); refreshSoon(); });
  es.addEventListener('refresh', refreshSoon);
}

// ---------- 事件 ----------
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button, .hitem');
  if (!b) return;
  if (b.dataset.page) go(b.dataset.page);
  if (b.dataset.h) { state.selected = b.dataset.h; renderHandoffs(); }
  if (b.dataset.toggle) {
    if (state.editorDirty && !confirmDiscard()) return;
    await api('/api/kb/toggle', { id: b.dataset.toggle });
    state.editorDirty = false;
  }
  if (b.dataset.close) { await api(`/api/handoff/${b.dataset.close}/close`, {}); }
  if (b.dataset.qr) { $('#replyText').value = b.dataset.qr; $('#replyText').focus(); }
  if (b.dataset.redeem) redeem(b.dataset.redeem);
  if (b.id === 'saveKB') saveKB();
  if (b.id === 'reloadKB') loadEditor();
  if (b.id === 'reset') {
    b.textContent = '再按一次確認清除';
    if (b.dataset.armed) { await api('/api/demo/reset', {}); b.textContent = '已清除'; delete b.dataset.armed; return; }
    b.dataset.armed = '1';
    setTimeout(() => { delete b.dataset.armed; b.textContent = '清除展示資料'; }, 3000);
  }
});
function confirmDiscard() {
  // 編輯器有未儲存的修改時，一鍵售完會以檔案為準；提示使用者先存檔
  $('#kbMsg').textContent = '⚠️ 編輯器有未儲存的修改，請先「儲存並同步」或「放棄修改」';
  return false;
}
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (e.target.id === 'replyForm') {
    const text = $('#replyText').value.trim();
    if (!text) return;
    await api(`/api/handoff/${state.selected}/reply`, { text });
    $('#replyText').value = '';
  }
  if (e.target.id === 'redeemForm') redeem($('#redeemCode').value.trim());
});
$('#editor').addEventListener('input', () => { state.editorDirty = true; $('#kbMsg').textContent = '有未儲存的修改'; });
$('#editor').addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveKB(); } });

// ---------- 登入（只有從手機或公開網址進來才需要）----------
function showLogin(msg) {
  if ($('#login')) { if (msg) $('#loginMsg').textContent = msg; return; }
  const d = document.createElement('div');
  d.className = 'modal-back';
  d.id = 'login';
  d.innerHTML = `<form class="modal" id="loginForm">
    <div class="eyebrow">店家後台</div>
    <h2 style="margin:6px 0 4px">請輸入後台密碼</h2>
    <p class="muted" style="margin:0 0 14px;font-size:14px">密碼顯示在電腦上執行網站的視窗裡（6 位數字）</p>
    <input class="input mono" id="loginKey" inputmode="numeric" autocomplete="off" style="font-size:24px;text-align:center;letter-spacing:.3em" maxlength="20">
    <div id="loginMsg" style="color:var(--red);font-size:13px;min-height:20px;margin:6px 0">${esc(msg || '')}</div>
    <button class="btn btn-primary" style="width:100%">進入後台</button>
    <p style="margin:12px 0 0;font-size:13px"><a href="/order.html">← 我是顧客，前往點餐</a></p>
  </form>`;
  document.body.appendChild(d);
  $('#loginKey').focus();
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    adminKey = $('#loginKey').value.trim();
    const j = await (await fetch('/api/admin-check', { headers: { 'x-admin-key': adminKey } })).json();
    if (!j.ok) { $('#loginMsg').textContent = '密碼不正確'; return; }
    localStorage.setItem('o2o-admin-key', adminKey);
    d.remove();
    start();
  });
}

let started = false;
function start() {
  connect();
  refresh().catch(() => {});
  if (!started) { started = true; setInterval(() => refresh().catch(() => {}), 15000); }
  if (state.page === 'kb') loadEditor().catch(() => {});
}

(async () => {
  const j = await (await fetch('/api/admin-check', { headers: { 'x-admin-key': adminKey } })).json();
  if (j.ok) start(); else showLogin();
})();
go(['dash', 'kb', 'handoff', 'orders', 'crm'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'dash');
