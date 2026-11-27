@echo off
chcp 65001 >nul
title Valorant Remote
cd /d "%~dp0"
where node >nul 2>nul || (echo O Node.js nao esta instalado. Baixe em https://nodejs.org - ou use o ValorantRemote.exe. & pause & exit /b 1)
if not exist node_modules (echo Instalando... & call npm install --omit=dev --no-fund --no-audit || (pause & exit /b 1))
node server.js
pause
