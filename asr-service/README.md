# asr-service — B站语音转写服务

为「B站 AI 视频总结」油猴脚本提供**无字幕视频**的本地语音转写（faster-whisper，全本地、零费用、不上传任何数据）。

## 用法（全部可选，不装不影响脚本其他功能）

1. 安装依赖：双击 `安装依赖.bat`（需已安装 [uv](https://docs.astral.sh/uv/) 或 Python 3.10+）
2. 启动服务：双击 `启动服务.vbs`（隐藏窗口运行，监听 `127.0.0.1:8687`）
3. 可选：双击 `启用开机自启.vbs`（取消用 `取消开机自启.bat`）
4. 可选：双击 `注册浏览器启动协议.bat`，之后可在油猴脚本设置面板里一键「启动/停止转写服务」（启动走系统协议，首次需允许一次）
5. 油猴脚本 → 设置 → 勾选「无字幕时用本地语音转写」

## 工作方式

- 脚本遇到无 CC 字幕（含 AI 字幕）的视频时，请求本服务
- 服务用 yt-dlp 抽取音频 → faster-whisper（默认 small/int8，CPU）转写 → 带时间戳文字稿
- 转写结果缓存在 `cache/<BV号>.json`，同一视频只转写一次（长视频首次需几分钟，之后秒出）
- 文字稿时间戳在总结里可直接点击跳转

## 配置（`config.json`，首次启动自动生成）

| 项 | 默认 | 说明 |
|---|---|---|
| model | small | tiny/base/small/medium，越大越准越慢 |
| device | cpu | 有 NVIDIA 显卡可改 cuda |
| cookies_from_browser | 空 | 部分视频音频需登录态，填 `chrome` 等复用浏览器登录 |
| hf_endpoint | hf-mirror.com | 模型下载镜像（国内） |

## 接口

- `GET /health` → 健康检查
- `POST /transcribe {"bvid":"BV..."}` → `{ok, text, segments, cached, seconds}`
- `POST /shutdown` → 停止服务（油猴菜单「停止语音转写服务」即调它）

## 注意

- 转写稿由 AI 语音识别生成，可能有错别字；总结时会告知 LLM 这一点
- 请仅用于个人学习，遵守 B 站用户协议与内容版权

---

优化与维护：戴子昂（Daiziangi）· 公众号「子昂想要生活」
