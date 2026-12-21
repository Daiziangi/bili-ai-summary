@echo off
rem 由 启动服务.vbs 隐藏调用；也可直接双击（会显示控制台窗口）
cd /d %~dp0
".venv\Scripts\python.exe" service.py >> service.log 2>&1
