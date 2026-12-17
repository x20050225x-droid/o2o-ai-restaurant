// 產生 GitHub Pages 用的純前端展示版到 docs/
// 用法：node build-static.js
'use strict';
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'docs');
const PAGES_URL = process.env.PAGES_URL || 'https://x20050225x-droid.github.io/o2o-ai-restaurant/';

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT);

// 1) 把 lib/*.js（Node 模組）包成瀏覽器可用的檔案，和伺服器版用同一套邏輯
const mods = ['kb', 'guard', 'assistant'];
let bundle = `// 自動產生，請改 lib/ 後重新執行 node build-static.js\n(function () {\n'use strict';\nconst process = { env: { AI_MODE: 'rule' } };\nconst defs = {}, cache = {};\n` +
  `function req(n) { n = n.replace(/^\\.\\//, '').replace(/\\.js$/, ''); if (!defs[n]) throw new Error('瀏覽器版沒有模組 ' + n); if (!cache[n]) { const module = { exports: {} }; cache[n] = module; defs[n](module, module.exports, req); } return cache[n].exports; }\n`;
for (const m of mods) {
  bundle += `defs['${m}'] = function (module, exports, require) {\n${fs.readFileSync(path.join(ROOT, 'lib', m + '.js'), 'utf8')}\n};\n`;
}
bundle += `window.O2O = { kb: req('kb'), guard: req('guard'), assistant: req('assistant') };\n})();\n`;
fs.writeFileSync(path.join(OUT, 'lib.js'), bundle);

// 2) 預設菜單（店家在展示版後台修改後存在各自瀏覽器）
fs.writeFileSync(path.join(OUT, 'menu.js'), `window.O2O_DEFAULT_MENU = ${JSON.stringify(fs.readFileSync(path.join(ROOT, 'data', 'menu.txt'), 'utf8'))};\n`);
fs.copyFileSync(path.join(ROOT, 'static', 'static-api.js'), path.join(OUT, 'static-api.js'));

// 3) 網頁：絕對路徑改成相對路徑（GitHub Pages 在 /o2o-ai-restaurant/ 底下），並載入模擬 API
const relink = (s) => s
  .replace(/(["'(])\/(order|admin|index)\.html/g, '$1$2.html')
  .replace(/href="\/"/g, 'href="index.html"')
  .replace(/(["'])\/(style\.css|order\.js|admin\.js)/g, '$1$2');
const inject = '<script src="lib.js"></script>\n<script src="menu.js"></script>\n<script src="static-api.js"></script>\n';
for (const f of fs.readdirSync(path.join(ROOT, 'public'))) {
  let s = fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');
  s = relink(s);
  if (f.endsWith('.html')) s = s.replace('</head>', inject + '</head>');
  fs.writeFileSync(path.join(OUT, f), s);
}

// 4) QR Code 與 GitHub Pages 設定
QRCode.toString(PAGES_URL + 'order.html', { type: 'svg', margin: 1, color: { dark: '#171f1d', light: '#ffffff' } }).then((svg) => {
  fs.writeFileSync(path.join(OUT, 'qr-order.svg'), svg);
  fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
  console.log('已產生 docs/：', fs.readdirSync(OUT).join('、'));
});
