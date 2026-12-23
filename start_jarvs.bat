@echo off
cd /d "%~dp0"
:loop
echo [HUB] Iniciando na porta 3333...
node server.cjs
if errorlevel 1 (
  echo [HUB] Encerrado com erro. Reiniciando em 2s...
  timeout /t 2 /nobreak >nul
  goto loop
)