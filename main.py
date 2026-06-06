"""
NihonBridge - 日語影片轉中文字幕
FastAPI 後端服務 · 支援 Gemini API / Google Translate 雙引擎
"""

import os
import re
import uuid
import threading
import shutil
import logging
from pathlib import Path

from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from fastapi.middleware.cors import CORSMiddleware
from faster_whisper import WhisperModel

# ── 日誌設定 ──────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger(__name__)

# ── 啟動時載入 Whisper 模型（避免每次任務重新載入）─────────────────────────────
logger.info("載入 Whisper 模型中...")
_whisper_model = WhisperModel("small", device="cpu", compute_type="int8")
logger.info("Whisper 模型載入完成")

# ── 應用程式初始化 ─────────────────────────────────────────────────────────────
app = FastAPI(
    title="NihonBridge API",
    description="日語影片轉中文字幕服務（Gemini / Google Translate）",
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── 目錄設定 ───────────────────────────────────────────────────────────────────
UPLOAD_DIR = Path("uploads")
OUTPUT_DIR = Path("outputs")
UPLOAD_DIR.mkdir(exist_ok=True)
OUTPUT_DIR.mkdir(exist_ok=True)

# ── 任務儲存 ───────────────────────────────────────────────────────────────────
jobs: dict[str, dict] = {}

# ── 工具函式 ───────────────────────────────────────────────────────────────────

def format_srt_time(seconds: float) -> str:
    """秒數 → SRT 時間格式 HH:MM:SS,mmm"""
    hours   = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs    = int(seconds % 60)
    millis  = int((seconds % 1) * 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def update_job(job_id: str, **kwargs):
    if job_id in jobs:
        jobs[job_id].update(kwargs)
    logger.info(f"[{job_id[:8]}] {kwargs}")


# ── Gemini 批次翻譯 ────────────────────────────────────────────────────────────

DEFAULT_GEMINI_MODEL = "gemini-3.1-flash-lite"

def translate_with_gemini(segments: list, api_key: str, job_id: str, model: str = DEFAULT_GEMINI_MODEL) -> list[str]:
    """
    使用指定的 Gemini 模型批次翻譯日語字幕段落為繁體中文。
    """
    import google.generativeai as genai
    genai.configure(api_key=api_key)
    model_name = model or DEFAULT_GEMINI_MODEL
    model_obj  = genai.GenerativeModel(model_name)

    translations = [""] * len(segments)
    batch_size   = 30

    for batch_start in range(0, len(segments), batch_size):
        batch = segments[batch_start : batch_start + batch_size]
        texts = [seg["text"].strip() for seg in batch]

        # 組合帶編號的日文段落
        numbered = "\n".join(
            f"{i + 1}. {t}" for i, t in enumerate(texts) if t
        )
        if not numbered.strip():
            continue

        prompt = (
            "你是專業字幕翻譯師。將以下編號日語字幕翻譯成繁體中文（台灣用語）。\n"
            "規則：\n"
            "- 只回傳翻譯結果，格式為「編號. 翻譯文字」\n"
            "- 每行一個，維持相同編號\n"
            "- 不要加解釋或多餘文字\n"
            "- 口語化表達，符合字幕習慣\n\n"
            f"{numbered}"
        )

        try:
            response = model_obj.generate_content(prompt)
            result   = response.text.strip()

            for line in result.splitlines():
                line  = line.strip()
                match = re.match(r"^(\d+)[.\uff0e]\s*(.+)$", line)
                if match:
                    idx = int(match.group(1)) - 1
                    if 0 <= idx < len(batch):
                        translations[batch_start + idx] = match.group(2).strip()

            logger.info(
                f"[{job_id[:8]}] Gemini batch {batch_start//batch_size + 1} ({model_name}): "
                f"{min(batch_size, len(batch))} segments translated"
            )

        except Exception as e:
            logger.error(f"[{job_id[:8]}] Gemini error in batch: {e}")
            # 該批次失敗：保留原文
            for i, seg in enumerate(batch):
                if not translations[batch_start + i]:
                    translations[batch_start + i] = seg["text"].strip()

        # 更新進度 (55% ~ 90%)
        done_ratio = (batch_start + len(batch)) / len(segments)
        update_job(job_id, progress=55 + int(done_ratio * 35))

    # 補齊空白（fallback 原文）
    for i, (t, seg) in enumerate(zip(translations, segments)):
        if not t:
            translations[i] = seg["text"].strip()

    return translations


# ── Google Translate 逐段翻譯 ──────────────────────────────────────────────────

def translate_with_google(segments: list, job_id: str) -> list[str]:
    """使用 deep-translator（免費 Google Translate）逐段翻譯"""
    from deep_translator import GoogleTranslator
    translator   = GoogleTranslator(source="ja", target="zh-TW")
    translations = []

    for i, segment in enumerate(segments):
        text = segment["text"].strip()
        try:
            translated = translator.translate(text) if text else text
            translations.append(translated or text)
        except Exception as e:
            logger.warning(f"[{job_id[:8]}] Google Translate seg {i} error: {e}")
            translations.append(text)

        # 更新進度 (55% ~ 90%)
        progress = 55 + int((i + 1) / len(segments) * 35)
        update_job(job_id, progress=progress)

    return translations


# ── 主處理流程 ─────────────────────────────────────────────────────────────────

def process_video(job_id: str, video_path: str, original_filename: str, gemini_api_key: str = "", gemini_model: str = ""):
    """
    1. Whisper 轉錄日語
    2. Gemini / Google Translate 翻譯
    3. 輸出 SRT
    """
    try:
        # ── 步驟 1：載入 Whisper ───────────────────────────────────────────────
        engine      = f"Gemini ({gemini_model or DEFAULT_GEMINI_MODEL})" if gemini_api_key else "Google Translate"
        update_job(job_id,
            status="processing",
            stage="載入 AI 語音辨識模型",
            stage_index=1,
            progress=5,
            engine=engine,
        )

        # ── 步驟 2：Whisper 轉錄 ──────────────────────────────────────────────
        update_job(job_id, stage="辨識日語語音內容", stage_index=2, progress=15)

        raw_segments, _ = _whisper_model.transcribe(video_path, language="ja")
        segments = [{"start": s.start, "end": s.end, "text": s.text} for s in raw_segments]

        if not segments:
            raise ValueError("無法識別音訊，請確認影片包含日語語音")

        logger.info(f"[{job_id[:8]}] Whisper found {len(segments)} segments")

        # ── 步驟 3：翻譯 ──────────────────────────────────────────────────────
        stage_label = f"翻譯字幕（{engine}）"
        update_job(job_id, stage=stage_label, stage_index=3, progress=55)

        if gemini_api_key:
            translations = translate_with_gemini(segments, gemini_api_key, job_id, gemini_model or DEFAULT_GEMINI_MODEL)
        else:
            translations = translate_with_google(segments, job_id)

        # ── 步驟 4：產生 SRT ──────────────────────────────────────────────────
        update_job(job_id, stage="產生字幕檔案", stage_index=4, progress=93)

        srt_lines = []
        srt_index = 1
        for segment, translated in zip(segments, translations):
            text = translated.strip()
            if not text:
                continue
            start_t = format_srt_time(segment["start"])
            end_t   = format_srt_time(segment["end"])
            srt_lines.extend([str(srt_index), f"{start_t} --> {end_t}", text, ""])
            srt_index += 1

        srt_content     = "\n".join(srt_lines)
        stem            = Path(original_filename).stem
        output_filename = f"{stem}.srt"
        output_path     = OUTPUT_DIR / f"{job_id}.srt"

        with open(output_path, "w", encoding="utf-8-sig") as f:
            f.write(srt_content)

        logger.info(f"[{job_id[:8]}] SRT saved: {output_path}")

        update_job(job_id,
            status="completed",
            stage="字幕生成完成！",
            stage_index=5,
            progress=100,
            output_filename=output_filename,
            segment_count=srt_index - 1,
            engine=engine,
        )

    except Exception as e:
        logger.error(f"[{job_id[:8]}] Error: {e}", exc_info=True)
        update_job(job_id, status="error", stage="處理失敗", error=str(e), progress=0)
    finally:
        if os.path.exists(video_path):
            try:
                os.remove(video_path)
            except Exception:
                pass


# ── API 路由 ───────────────────────────────────────────────────────────────────

@app.get("/api/health")
async def health_check():
    return {"status": "ok", "service": "NihonBridge", "version": "2.0.0"}


@app.post("/api/validate-key")
async def validate_gemini_key(
    api_key: str = Form(...),
    gemini_model: str = Form(default=""),
):
    """快速驗證 Gemini API Key 與指定模型是否可用"""
    if not api_key or len(api_key) < 10:
        raise HTTPException(status_code=400, detail="API Key 格式不正確")
    model_name = gemini_model.strip() or DEFAULT_GEMINI_MODEL
    try:
        import google.generativeai as genai
        genai.configure(api_key=api_key)
        model    = genai.GenerativeModel(model_name)
        response = model.generate_content("Hi")
        return {"valid": True, "model": model_name}
    except Exception as e:
        err = str(e)
        if "API_KEY_INVALID" in err or "invalid" in err.lower():
            raise HTTPException(status_code=401, detail="API Key 無效，請確認後重試")
        if "not found" in err.lower() or "404" in err:
            raise HTTPException(status_code=404, detail=f"找不到模型 '{model_name}'，請確認模型名稱")
        raise HTTPException(status_code=400, detail=f"驗證失敗：{err[:120]}")


@app.post("/api/upload")
async def upload_video(
    file: UploadFile = File(...),
    gemini_api_key: str = Form(default=""),
    gemini_model: str   = Form(default=""),
):
    """上傳影片並開始處理"""
    allowed_ext = {".mp4", ".avi", ".mov", ".mkv", ".webm", ".m4v"}
    file_ext    = Path(file.filename or "").suffix.lower()

    if file_ext not in allowed_ext:
        raise HTTPException(status_code=400, detail=f"不支援的格式。請上傳: {', '.join(allowed_ext)}")

    job_id           = str(uuid.uuid4())
    original_filename = file.filename or f"video{file_ext}"
    video_path       = UPLOAD_DIR / f"{job_id}{file_ext}"

    try:
        with open(video_path, "wb") as f:
            shutil.copyfileobj(file.file, f)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"檔案儲存失敗: {e}")

    file_size = video_path.stat().st_size
    model_name = gemini_model.strip() or DEFAULT_GEMINI_MODEL
    engine     = f"Gemini ({model_name})" if gemini_api_key else "Google Translate"
    logger.info(f"[{job_id[:8]}] Upload: {original_filename} ({file_size/1024/1024:.1f}MB) engine={engine}")

    jobs[job_id] = {
        "status":    "queued",
        "stage":     "排隊等待處理",
        "stage_index": 0,
        "progress":  0,
        "filename":  original_filename,
        "file_size": file_size,
        "engine":    engine,
    }

    thread = threading.Thread(
        target=process_video,
        args=(job_id, str(video_path), original_filename, gemini_api_key, gemini_model),
        daemon=True,
    )
    thread.start()

    return {"job_id": job_id, "filename": original_filename, "file_size": file_size, "engine": engine}


@app.get("/api/status/{job_id}")
async def get_status(job_id: str):
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="找不到此任務")
    return jobs[job_id]


@app.get("/api/download/{job_id}")
async def download_srt(job_id: str):
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="找不到此任務")
    job = jobs[job_id]
    if job["status"] != "completed":
        raise HTTPException(status_code=400, detail="任務尚未完成")
    srt_path = OUTPUT_DIR / f"{job_id}.srt"
    if not srt_path.exists():
        raise HTTPException(status_code=404, detail="字幕檔案不存在")
    return FileResponse(
        path=str(srt_path),
        media_type="text/plain; charset=utf-8",
        filename=job.get("output_filename", "subtitles.srt"),
    )


@app.get("/api/preview/{job_id}")
async def preview_srt(job_id: str):
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="找不到此任務")
    job = jobs[job_id]
    if job["status"] != "completed":
        raise HTTPException(status_code=400, detail="任務尚未完成")
    srt_path = OUTPUT_DIR / f"{job_id}.srt"
    if not srt_path.exists():
        raise HTTPException(status_code=404, detail="字幕檔案不存在")
    with open(srt_path, "r", encoding="utf-8-sig") as f:
        content = f.read()
    return {"content": content, "filename": job.get("output_filename", "subtitles.srt")}


# ── 靜態檔案 ───────────────────────────────────────────────────────────────────
app.mount("/", StaticFiles(directory="static", html=True), name="static")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
