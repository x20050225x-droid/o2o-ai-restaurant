@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules call npm install
rem 另開一個視窗跑 ngrok，產生手機可用的公開網址
where ngrok >nul 2>nul && start "ngrok 公開網址" ngrok http 3000
start "" http://localhost:3000/
node server.js
pause
