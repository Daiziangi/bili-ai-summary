@echo off
rem 停止 ASR 服务：结束运行 service.py 的 python 进程
wmic process where "CommandLine like '%%service.py%%' and Name like 'python%%'" call terminate >nul 2>nul
echo 已停止。
pause
