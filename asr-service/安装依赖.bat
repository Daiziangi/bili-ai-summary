@echo off
rem 首次安装：创建虚拟环境并安装依赖（需已安装 uv；无 uv 时用 pip 亦可）
cd /d %~dp0
where uv >nul 2>nul
if %errorlevel%==0 (
  uv venv .venv
  uv pip install --python .venv faster-whisper yt-dlp fastapi uvicorn pydantic
) else (
  python -m venv .venv
  .venv\Scripts\pip install faster-whisper yt-dlp fastapi uvicorn pydantic
)
echo.
echo 安装完成。运行 启动服务.vbs 即可启动（隐藏窗口）。
pause
