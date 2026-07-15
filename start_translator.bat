@echo off
setlocal
title Hangul Document Translator
echo Starting Hangul Document Translator...
start "Translator Server" wsl.exe --cd "%~dp0" bash -lc "PORT=8090 npm start"
timeout /t 3 /nobreak >nul
start "" http://127.0.0.1:8090
echo Browser opened: http://127.0.0.1:8090
endlocal
