@echo off
rem 注册浏览器启动协议：浏览器/油猴脚本访问 biliasr://start 即可拉起转写服务（系统会弹一次确认框）
rem 仅写当前用户注册表（HKCU），无需管理员；取消运行 取消浏览器启动协议.bat
set "BASE=%~dp0"
set "VBS=%BASE%启动服务.vbs"
reg add "HKCU\Software\Classes\biliasr" /ve /d "URL:BiliAsr Service" /f >nul
reg add "HKCU\Software\Classes\biliasr" /v "URL Protocol" /d "" /f >nul
reg add "HKCU\Software\Classes\biliasr\shell\open\command" /ve /d "wscript.exe \"%VBS%\"" /f >nul
echo 已注册。浏览器里访问 biliasr://start 即可启动服务（首次会弹确认框，勾选“始终允许”以后就静默拉起）。
pause
