@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Precisas de instalar o Node.js primeiro: https://nodejs.org  ^(versao LTS^)
  pause
  exit /b 1
)
if not exist node_modules (
  echo A instalar dependencias...
  call npm install --omit=dev
)
node server.js
pause
