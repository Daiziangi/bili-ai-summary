@echo off
rem 取消开机自启
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\bili-asr-service.lnk" 2>nul
echo 已取消自启。
pause
