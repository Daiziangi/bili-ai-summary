@echo off
rem 取消浏览器启动协议
reg delete "HKCU\Software\Classes\biliasr" /f >nul 2>nul
echo 已取消。
pause
