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
