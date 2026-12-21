# B站语音转写服务（Whisper 本地 ASR）
# 为「B站 AI 视频总结」油猴脚本提供无字幕视频的文字稿。
# 接口：
#   GET  /health                 -> {status, model, ready}
#   POST /transcribe {"bvid": "BV..."} 或 {"url": "..."}
#       -> {ok, text, segments: [{start, end, text}], cached, seconds}
# 结果按视频缓存（cache/<bvid>.json），同一视频只转写一次。
import json
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

from fastapi import FastAPI, Response, HTTPException
from pydantic import BaseModel

BASE = Path(__file__).resolve().parent
CACHE = BASE / "cache"
CACHE.mkdir(exist_ok=True)
CONFIG_PATH = BASE / "config.json"

DEFAULT_CONFIG = {
    "port": 8687,
    "model": "small",          # tiny/base/small/medium，small 精度与速度较均衡（CPU）
    "device": "cpu",
    "compute_type": "int8",    # CPU 量化，省内存
    "yt_dlp": "yt-dlp",        # PATH 里的 yt-dlp，或填绝对路径
    "cookies_from_browser": "",  # 如 "chrome"：音频需要登录态时填写；留空则匿名
    "hf_endpoint": "https://hf-mirror.com",  # 国内下载 Whisper 模型用镜像
}

def load_config():
    if CONFIG_PATH.exists():
        cfg = {**DEFAULT_CONFIG, **json.loads(CONFIG_PATH.read_text(encoding="utf-8"))}
    else:
        cfg = dict(DEFAULT_CONFIG)
        CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    return cfg

CFG = load_config()
app = FastAPI()
_lock = threading.Lock()      # 同一时刻只跑一个转写任务
_asr = None                   # 懒加载的 Whisper 模型

def get_asr():
    global _asr
    if _asr is None:
        import os
        os.environ.setdefault("HF_ENDPOINT", CFG["hf_endpoint"])
        from faster_whisper import WhisperModel
        _asr = WhisperModel(CFG["model"], device=CFG["device"], compute_type=CFG["compute_type"])
    return _asr

def bv_from(url_or_bv: str) -> str:
    m = re.search(r"(BV[0-9A-Za-z]{10})", url_or_bv)
    if not m:
        raise ValueError("无法从输入中解析 BV 号: " + url_or_bv)
    return m.group(1)

def yt_dlp_exe() -> str:
    cand = CFG["yt_dlp"]
    # 配置是裸命令名且 PATH 找不到时，回退到本项目 .venv\Scripts 里的 yt-dlp
    import shutil, os
    if os.path.sep not in cand and not shutil.which(cand):
        venv_exe = BASE / ".venv" / "Scripts" / (cand + (".exe" if os.name == "nt" else ""))
        if venv_exe.exists():
            return str(venv_exe)
    return cand

PROGRESS = {}  # bvid -> {stage, pct}，供前端轮询

def fetch_audio(bvid: str) -> Path:
    out = CACHE / f"{bvid}.m4a"
    if not out.exists():
        cmd = [yt_dlp_exe(), "-f", "bestaudio", "-x", "--audio-format", "m4a",
               "-o", str(out), "--no-playlist", "--quiet", "--no-warnings",
               "--newline", "--progress-template", "dl-pct:%(progress._percent_str)s",
               f"https://www.bilibili.com/video/{bvid}"]
        if CFG.get("cookies_from_browser"):
            cmd += ["--cookies-from-browser", CFG["cookies_from_browser"]]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, encoding="utf-8", errors="replace")
        for line in proc.stdout:
            if line.startswith("dl-pct:"):
                try:
                    PROGRESS[bvid] = {"stage": "download", "pct": min(99.0, float(line.strip().split(":")[1].rstrip("%").strip()))}
                except ValueError:
                    pass
        rc = proc.wait(timeout=1800)
        if rc != 0 or not out.exists():
            raise RuntimeError("yt-dlp 抽取音频失败（exit " + str(rc) + "），查看 service.log 或尝试在 config.json 配置 cookies_from_browser")
    return out

def fmt_ts(sec: float) -> str:
    sec = int(sec)
    return f"{sec // 3600:02d}:{sec % 3600 // 60:02d}:{sec % 60:02d}" if sec >= 3600 else f"{sec // 60:02d}:{sec % 60:02d}"

def prune_cache(max_json_files: int = 200):
    # 清理策略：转写完成即删音频（占大头）；json 文字稿很小，按修改时间留最近 200 个
    try:
        jsons = sorted(CACHE.glob("*.json"), key=lambda p: p.stat().st_mtime)
        for p in jsons[:-max_json_files] if len(jsons) > max_json_files else []:
            p.unlink()
        for a in CACHE.glob("*.m4a"):
            a.unlink()
    except OSError:
        pass

class TranscribeIn(BaseModel):
    bvid: str = ""
    url: str = ""

@app.get("/health")
def health():
    return {"status": "ok", "model": CFG["model"], "device": CFG["device"], "ready": True}

@app.get("/mermaid.min.js")
def mermaid_js():
    f = BASE / "static" / "mermaid.min.js"
    if f.exists():
        return Response(f.read_bytes(), media_type="application/javascript")
    raise HTTPException(404)

@app.get("/progress")
def progress(bvid: str = ""):
    return PROGRESS.get(bvid, {"stage": "idle", "pct": 0})

@app.post("/transcribe")
def transcribe(inp: TranscribeIn):
    t0 = time.time()
    key = inp.bvid or inp.url
    bvid = bv_from(key)
    cache_file = CACHE / f"{bvid}.json"
    if cache_file.exists():
        data = json.loads(cache_file.read_text(encoding="utf-8"))
        data["cached"] = True
        return data
    with _lock:
        if cache_file.exists():  # 双重检查：等锁期间别人已完成
            data = json.loads(cache_file.read_text(encoding="utf-8"))
            data["cached"] = True
            return data
        audio = fetch_audio(bvid)
        model = get_asr()
        total = 0
        try:
            segments_iter, info = model.transcribe(str(audio), language="zh", vad_filter=True,
                                                   beam_size=5, initial_prompt="以下是普通话视频内容。")
            total = getattr(info, "duration", 0) or 0
            PROGRESS[bvid] = {"stage": "transcribe", "pct": 0}
            segments = []
            for s in segments_iter:
                if s.text.strip():
                    segments.append({"start": s.start, "end": s.end, "text": s.text.strip()})
                    if total:
                        PROGRESS[bvid] = {"stage": "transcribe", "pct": min(99.0, round(s.end / total * 100, 1))}
        finally:
            try: audio.unlink()
            except OSError: pass
    text = "\n".join(f"[{fmt_ts(s['start'])}] {s['text']}" for s in segments)
    if not segments:
        # 未检测到语音（如纯音乐）：不缓存，明确返回，避免下次永远命中空稿
        return {"ok": False, "bvid": bvid, "msg": "未检测到语音内容（可能是纯音乐/无声视频）", "segments": [],
                "duration": getattr(info, "duration", 0), "seconds": round(time.time() - t0, 1), "cached": False}
    data = {"ok": True, "bvid": bvid, "text": text,
            "segments": segments, "duration": getattr(info, "duration", 0),
            "seconds": round(time.time() - t0, 1), "cached": False}
    cache_file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    prune_cache()
    PROGRESS[bvid] = {"stage": "done", "pct": 100}
    return data

@app.post("/shutdown")
def shutdown():
    # 浏览器/脚本可调用：延迟半秒退出，让响应先送达
    threading.Timer(0.5, os_exit).start()
    return {"ok": True, "msg": "服务即将退出"}

def os_exit():
    import os
    os._exit(0)

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=CFG["port"], log_level="warning")
