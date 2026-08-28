"""
NihonBridge - 日語影片轉中文字幕
FastAPI 後端服務 · 支援 Gemini API / Ollama / Google Translate 多引擎
支援繁體中文 SRT 字幕生成與 MP4 影片字幕燒錄（硬字幕）
"""

import os
import re
import time
import uuid
import threading
import shutil
import logging
import subprocess
import urllib.parse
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

# ── 中文字型與 Fontconfig 環境設定 ─────────────────────────────────────────────
FONTS_DIR = Path("fonts").resolve()
FONTS_DIR.mkdir(exist_ok=True)

def _setup_font_env():
    """
    確保繁體中文字型 (Noto Sans TC) 已正確設定並載入至使用者字型庫及 fontconfig 快取中，
    避免 Linux/無預設 CJK 字型環境下 FFmpeg (libass) 燒錄中文字幕時因缺少字型而無法繪製文字。
    """
    noto_font_path = FONTS_DIR / "NotoSansTC.ttf"
    if not noto_font_path.exists() or noto_font_path.stat().st_size < 1000:
        import urllib.request
        logger.info("正在下載繁體中文字型 (Noto Sans TC)...")
        font_url = "https://github.com/google/fonts/raw/main/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf"
        try:
            urllib.request.urlretrieve(font_url, noto_font_path)
            logger.info(f"中文字型下載完成: {noto_font_path.stat().st_size / 1024 / 1024:.2f}MB")
        except Exception as e:
            logger.warning(f"中文字型下載失敗: {e}")

    # 同步至 ~/.local/share/fonts 與 ~/.fonts
    user_dirs = [Path.home() / ".local/share/fonts", Path.home() / ".fonts"]
    for d in user_dirs:
        try:
            d.mkdir(parents=True, exist_ok=True)
            if noto_font_path.exists():
                shutil.copy(noto_font_path, d / "NotoSansTC.ttf")
        except Exception:
            pass

    try:
        subprocess.run(["fc-cache", "-fv"], capture_output=True, timeout=10)
        logger.info("Fontconfig 字型快取更新成功")
    except Exception as e:
        logger.debug(f"fc-cache 執行提示: {e}")

_setup_font_env()

# ── CUDA / cuDNN 環境設定 ──────────────────────────────────────────────────────
def _setup_cuda_env():
    """載入虛擬環境中 nvidia 套件提供的 CUDA/cuDNN 函式庫，確保 CTranslate2 可直接調用 GPU。"""
    import sys
    import site
    import glob
    import ctypes

    search_dirs = []
    try:
        search_dirs.extend(site.getsitepackages())
    except Exception:
        pass
    if hasattr(site, "getusersitepackages"):
        try:
            search_dirs.append(site.getusersitepackages())
        except Exception:
            pass

    for base in search_dirs:
        for libdir in glob.glob(os.path.join(base, "nvidia", "*", "lib")):
            if not os.path.isdir(libdir):
                continue
            if sys.platform == "win32":
                if hasattr(os, "add_dll_directory"):
                    try:
                        os.add_dll_directory(libdir)
                    except Exception:
                        pass
                os.environ["PATH"] = libdir + os.pathsep + os.environ.get("PATH", "")
            else:
                for so_file in sorted(glob.glob(os.path.join(libdir, "*.so*"))):
                    try:
                        ctypes.CDLL(so_file, mode=ctypes.RTLD_GLOBAL)
                    except Exception:
                        pass

# ── 啟動時載入 Whisper 模型（優先 CUDA，自動降級 CPU）────────────────────────
def _load_whisper_model():
    """
    載入 Whisper 模型：優先使用 CUDA (float16) 進行 GPU 硬體加速，
    若無可用 GPU 或 CUDA 初始化失敗，自動安全降級為 CPU (int8) 運算。
    """
    _setup_cuda_env()
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            logger.info("檢測到可用 GPU，正在載入 Whisper 模型 (CUDA float16)...")
            model = WhisperModel("small", device="cuda", compute_type="float16")
            logger.info("Whisper 模型載入完成 (使用 CUDA GPU 加速)")
            return model, "cuda"
    except Exception as e:
        logger.warning(f"CUDA 模型載入失敗，將自動降級為 CPU 模式：{e}")

    logger.info("正在載入 Whisper 模型 (CPU int8)...")
    model = WhisperModel("small", device="cpu", compute_type="int8")
    logger.info("Whisper 模型載入完成 (使用 CPU)")
    return model, "cpu"

_whisper_model, _whisper_device = _load_whisper_model()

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


# ── FFmpeg 字幕燒錄 ────────────────────────────────────────────────────────────

def burn_subtitles_to_video(
    video_in: Path,
    srt_file: Path,
    video_out: Path,
    font_size: int = 20,
) -> Path:
    """
    使用 FFmpeg 將繁體中文字幕燒錄至影片（硬字幕），輸出相容性極佳的 MP4 格式。
    """
    # 對路徑中的特殊字元進行轉義（FFmpeg filter 規則）
    escaped_srt = (
        str(srt_file.resolve())
        .replace("\\", "/")
        .replace(":", "\\:")
        .replace("'", "\\'")
        .replace("[", "\\[")
        .replace("]", "\\]")
    )
    escaped_fonts_dir = (
        str(FONTS_DIR)
        .replace("\\", "/")
        .replace(":", "\\:")
        .replace("'", "\\'")
        .replace("[", "\\[")
        .replace("]", "\\]")
    )

    # 字幕樣式：指定 Noto Sans TC 中文字型、白字、黑邊、適度陰影、置中底部、高清晰度
    style = (
        f"Fontname=Noto Sans TC,"
        f"Fontsize={font_size},"
        f"PrimaryColour=&H00FFFFFF,"
        f"OutlineColour=&H00000000,"
        f"BackColour=&H80000000,"
        f"BorderStyle=1,"
        f"Outline=2.2,"
        f"Shadow=1.0,"
        f"MarginV=28,"
        f"Bold=1,"
        f"Alignment=2"
    )
    vf_filter = f"subtitles='{escaped_srt}':fontsdir='{escaped_fonts_dir}':force_style='{style}'"

    cmd = [
        "ffmpeg",
        "-y",
        "-i", str(video_in),
        "-vf", vf_filter,
        "-c:v", "libx264",
        "-preset", "fast",
        "-crf", "20",
        "-pix_fmt", "yuv420p",
        "-c:a", "copy",
        "-movflags", "+faststart",
        str(video_out),
    ]

    logger.info(f"開始執行 FFmpeg 影片字幕燒錄: {video_out.name}")
    res = subprocess.run(cmd, capture_output=True, text=True)

    if res.returncode != 0:
        logger.warning(f"FFmpeg 音訊複製模式失敗，切換為 AAC 重新編碼: {res.stderr[-200:]}")
        cmd_fallback = [
            "ffmpeg",
            "-y",
            "-i", str(video_in),
            "-vf", vf_filter,
            "-c:v", "libx264",
            "-preset", "fast",
            "-crf", "20",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-b:a", "192k",
            "-movflags", "+faststart",
            str(video_out),
        ]
        res2 = subprocess.run(cmd_fallback, capture_output=True, text=True)
        if res2.returncode != 0:
            raise RuntimeError(f"FFmpeg 影片字幕燒錄失敗：{res2.stderr[-300:]}")

    logger.info(f"FFmpeg 影片字幕燒錄完成: {video_out} ({video_out.stat().st_size / 1024 / 1024:.2f}MB)")
    return video_out


# ── 翻譯引擎常數 ───────────────────────────────────────────────────────────────

DEFAULT_GEMINI_MODEL = "gemini-3.1-flash-lite"
DEFAULT_OLLAMA_MODEL = "qwen2.5:7b"
DEFAULT_OLLAMA_URL   = "http://localhost:11434"


# ── 本地 Ollama 批次翻譯 (Qwen 2.5 7B) ──────────────────────────────────────────

def translate_with_ollama(
    segments: list,
    job_id: str,
    model: str = DEFAULT_OLLAMA_MODEL,
    base_url: str = DEFAULT_OLLAMA_URL,
) -> list[str]:
    """
    使用本地 Ollama（預設 Qwen 2.5 7B）批次翻譯日語字幕段落為繁體中文（台灣用語）。
    """
    import httpx
    model_name = (model or DEFAULT_OLLAMA_MODEL).strip()
    api_endpoint = f"{base_url.rstrip('/')}/api/generate"
    translations = [""] * len(segments)
    batch_size   = 25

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
            "你是專業字幕翻譯師。將以下編號日語字幕翻譯成繁體中文（台灣習慣用語）。\n"
            "規則：\n"
            "- 只回傳翻譯結果，格式為「編號. 翻譯文字」\n"
            "- 每行一個，維持相同編號\n"
            "- 不要加解釋、前言或多餘文字\n"
            "- 口語化表達，符合影視字幕閱讀習慣\n\n"
            f"{numbered}"
        )

        try:
            with httpx.Client(timeout=120.0) as client:
                resp = client.post(
                    api_endpoint,
                    json={
                        "model": model_name,
                        "prompt": prompt,
                        "stream": False,
                        "options": {
                            "temperature": 0.3,
                        },
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                result = data.get("response", "").strip()

            for line in result.splitlines():
                line = line.strip()
                match = re.match(r"^(\d+)[.\uff0e]\s*(.+)$", line)
                if match:
                    idx = int(match.group(1)) - 1
                    if 0 <= idx < len(batch):
                        translations[batch_start + idx] = match.group(2).strip()

            logger.info(
                f"[{job_id[:8]}] Ollama batch {batch_start//batch_size + 1} ({model_name}): "
                f"{min(batch_size, len(batch))} segments translated"
            )

        except Exception as e:
            logger.error(f"[{job_id[:8]}] Ollama error in batch: {e}")
            # 該批次失敗：保留原文
            for i, seg in enumerate(batch):
                if not translations[batch_start + i]:
                    translations[batch_start + i] = seg["text"].strip()

        # 更新進度 (50% ~ 80%)
        done_ratio = (batch_start + len(batch)) / len(segments)
        update_job(job_id, progress=50 + int(done_ratio * 30))

    # 補齊空白（fallback 原文）
    for i, (t, seg) in enumerate(zip(translations, segments)):
        if not t:
            translations[i] = seg["text"].strip()

    return translations


# ── Gemini 批次翻譯 ────────────────────────────────────────────────────────────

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

        # 更新進度 (50% ~ 80%)
        done_ratio = (batch_start + len(batch)) / len(segments)
        update_job(job_id, progress=50 + int(done_ratio * 30))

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

        # 更新進度 (50% ~ 80%)
        progress = 50 + int((i + 1) / len(segments) * 30)
        update_job(job_id, progress=progress)

    return translations


# ── 主處理流程 ─────────────────────────────────────────────────────────────────

def process_video(
    job_id: str,
    video_path: str,
    original_filename: str,
    engine_type: str = "ollama",
    ollama_model: str = DEFAULT_OLLAMA_MODEL,
    ollama_url: str = DEFAULT_OLLAMA_URL,
    gemini_api_key: str = "",
    gemini_model: str = "",
    burn_video: bool = True,
    font_size: int = 20,
):
    """
    1. Whisper 轉錄日語（CUDA 加速 / CPU 自動降級）
    2. Ollama (Qwen 2.5 7B) / Gemini / Google Translate 翻譯
    3. 輸出 SRT 字幕檔
    4. 燒錄中文字幕至影片（產生含字幕 MP4）
    5. 記錄全程及各階段耗時
    """
    t_start = time.time()
    elapsed_whisper = 0.0
    elapsed_translation = 0.0
    elapsed_burn = 0.0
    has_video = False
    video_size = 0
    video_filename = ""

    try:
        # 決定引擎顯示名稱
        if engine_type == "ollama":
            engine_name = f"Ollama ({ollama_model or DEFAULT_OLLAMA_MODEL})"
        elif engine_type == "gemini":
            engine_name = f"Gemini ({gemini_model or DEFAULT_GEMINI_MODEL})"
        else:
            engine_name = "Google Translate"

        # ── 步驟 1：載入 Whisper ───────────────────────────────────────────────
        dev_label = _whisper_device.upper()
        update_job(job_id,
            status="processing",
            stage=f"載入 AI 語音辨識模型 ({dev_label})",
            stage_index=1,
            progress=5,
            engine=engine_name,
            device=_whisper_device,
        )

        # ── 步驟 2：Whisper 轉錄 ──────────────────────────────────────────────
        update_job(job_id, stage=f"辨識日語語音內容 ({dev_label})", stage_index=2, progress=15)

        t_whisper_start = time.time()
        raw_segments, _ = _whisper_model.transcribe(video_path, language="ja")
        segments = [{"start": s.start, "end": s.end, "text": s.text} for s in raw_segments]
        elapsed_whisper = round(time.time() - t_whisper_start, 2)

        if not segments:
            raise ValueError("無法識別音訊，請確認影片包含日語語音")

        logger.info(f"[{job_id[:8]}] Whisper found {len(segments)} segments in {elapsed_whisper}s ({dev_label})")

        # ── 步驟 3：翻譯 ──────────────────────────────────────────────────────
        stage_label = f"翻譯字幕（{engine_name}）"
        update_job(job_id, stage=stage_label, stage_index=3, progress=50, elapsed_whisper=elapsed_whisper)

        t_trans_start = time.time()
        if engine_type == "ollama":
            translations = translate_with_ollama(
                segments=segments,
                job_id=job_id,
                model=ollama_model or DEFAULT_OLLAMA_MODEL,
                base_url=ollama_url or DEFAULT_OLLAMA_URL,
            )
        elif engine_type == "gemini":
            translations = translate_with_gemini(
                segments=segments,
                api_key=gemini_api_key,
                job_id=job_id,
                model=gemini_model or DEFAULT_GEMINI_MODEL,
            )
        else:
            translations = translate_with_google(segments, job_id)
        elapsed_translation = round(time.time() - t_trans_start, 2)

        logger.info(f"[{job_id[:8]}] Translation finished in {elapsed_translation}s ({engine_name})")

        # ── 步驟 4：產生 SRT ──────────────────────────────────────────────────
        update_job(job_id, stage="產生字幕檔案", stage_index=4, progress=82, elapsed_translation=elapsed_translation)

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

        # ── 步驟 5：燒錄中文字幕至影片（可選） ──────────────────────────────────
        if burn_video:
            update_job(job_id,
                stage="燒錄中文字幕至影片 (FFmpeg)",
                stage_index=5,
                progress=88,
                elapsed_whisper=elapsed_whisper,
                elapsed_translation=elapsed_translation,
            )
            t_burn_start = time.time()
            subtitled_video_path = OUTPUT_DIR / f"{job_id}_subtitled.mp4"
            burn_subtitles_to_video(
                video_in=Path(video_path),
                srt_file=output_path,
                video_out=subtitled_video_path,
                font_size=font_size,
            )
            elapsed_burn = round(time.time() - t_burn_start, 2)
            has_video = True
            video_size = subtitled_video_path.stat().st_size
            video_filename = f"{stem}_中文字幕.mp4"
            logger.info(f"[{job_id[:8]}] Video burn finished in {elapsed_burn}s ({video_filename})")

        elapsed_total = round(time.time() - t_start, 2)
        logger.info(f"[{job_id[:8]}] All tasks completed! (Total elapsed: {elapsed_total}s)")

        update_job(job_id,
            status="completed",
            stage="字幕生成完成！",
            stage_index=5 if burn_video else 4,
            progress=100,
            output_filename=output_filename,
            has_video=has_video,
            video_filename=video_filename,
            video_size=video_size,
            segment_count=srt_index - 1,
            engine=engine_name,
            device=_whisper_device,
            elapsed_total=elapsed_total,
            elapsed_whisper=elapsed_whisper,
            elapsed_translation=elapsed_translation,
            elapsed_burn=elapsed_burn,
        )

    except Exception as e:
        elapsed_total = round(time.time() - t_start, 2)
        logger.error(f"[{job_id[:8]}] Error: {e}", exc_info=True)
        update_job(job_id,
            status="error",
            stage="處理失敗",
            error=str(e),
            progress=0,
            elapsed_total=elapsed_total,
            device=_whisper_device,
        )
    finally:
        if os.path.exists(video_path):
            try:
                os.remove(video_path)
            except Exception:
                pass


# ── API 路由 ───────────────────────────────────────────────────────────────────

@app.get("/api/health")
async def health_check():
    return {
        "status": "ok",
        "service": "NihonBridge",
        "version": "2.0.0",
        "device": _whisper_device,
        "is_cpu": (_whisper_device == "cpu"),
        "warning": "未檢測到可用 GPU，目前使用 CPU 模式進行語音辨識，處理速度可能較慢。" if _whisper_device == "cpu" else None,
    }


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


@app.get("/api/ollama/models")
async def list_ollama_models(url: str = DEFAULT_OLLAMA_URL):
    """取得本地 Ollama 的可用模型清單"""
    import httpx
    target_url = f"{url.rstrip('/')}/api/tags"
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            resp = await client.get(target_url)
            if resp.status_code == 200:
                data = resp.json()
                models = [m.get("name") for m in data.get("models", []) if m.get("name")]
                return {
                    "available": True,
                    "models": models,
                    "default": DEFAULT_OLLAMA_MODEL if DEFAULT_OLLAMA_MODEL in models else (models[0] if models else DEFAULT_OLLAMA_MODEL),
                }
    except Exception as e:
        logger.debug(f"Ollama not reachable at {url}: {e}")
    return {"available": False, "models": [], "default": DEFAULT_OLLAMA_MODEL}


@app.post("/api/validate-ollama")
async def validate_ollama(
    ollama_url: str = Form(default=DEFAULT_OLLAMA_URL),
    ollama_model: str = Form(default=DEFAULT_OLLAMA_MODEL),
):
    """驗證 Ollama 連線與指定模型是否可用"""
    import httpx
    model_name = ollama_model.strip() or DEFAULT_OLLAMA_MODEL
    target_url = f"{ollama_url.rstrip('/')}/api/tags"
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(target_url)
            if resp.status_code != 200:
                raise HTTPException(status_code=400, detail=f"Ollama 回應狀態碼：{resp.status_code}")
            data = resp.json()
            models = [m.get("name") for m in data.get("models", []) if m.get("name")]

        return {"valid": True, "model": model_name, "url": ollama_url, "models": models}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"無法連線至 Ollama ({ollama_url})：{str(e)}")


@app.post("/api/upload")
async def upload_video(
    file: UploadFile = File(...),
    engine_type: str    = Form(default="ollama"),
    ollama_model: str   = Form(default=DEFAULT_OLLAMA_MODEL),
    ollama_url: str     = Form(default=DEFAULT_OLLAMA_URL),
    gemini_api_key: str = Form(default=""),
    gemini_model: str   = Form(default=""),
    burn_video: bool    = Form(default=True),
    font_size: int      = Form(default=20),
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

    if engine_type == "ollama":
        m_name = ollama_model.strip() or DEFAULT_OLLAMA_MODEL
        engine_label = f"Ollama ({m_name})"
    elif engine_type == "gemini":
        m_name = gemini_model.strip() or DEFAULT_GEMINI_MODEL
        engine_label = f"Gemini ({m_name})"
    else:
        engine_label = "Google Translate"

    dev_label = _whisper_device.upper()
    logger.info(
        f"[{job_id[:8]}] Upload: {original_filename} ({file_size/1024/1024:.1f}MB) "
        f"engine={engine_label} device={dev_label} burn_video={burn_video}"
    )

    jobs[job_id] = {
        "status":        "queued",
        "stage":         "排隊等待處理",
        "stage_index":   0,
        "progress":      0,
        "filename":      original_filename,
        "file_size":     file_size,
        "engine":        engine_label,
        "device":        _whisper_device,
        "burn_video":    burn_video,
        "start_time":    time.time(),
        "elapsed_total": 0,
        "elapsed_whisper": 0,
        "elapsed_translation": 0,
        "elapsed_burn":  0,
    }

    thread = threading.Thread(
        target=process_video,
        args=(
            job_id,
            str(video_path),
            original_filename,
            engine_type,
            ollama_model,
            ollama_url,
            gemini_api_key,
            gemini_model,
            burn_video,
            font_size,
        ),
        daemon=True,
    )
    thread.start()

    return {
        "job_id": job_id,
        "filename": original_filename,
        "file_size": file_size,
        "engine": engine_label,
        "burn_video": burn_video,
    }


@app.get("/api/status/{job_id}")
async def get_status(job_id: str):
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="找不到此任務")
    return jobs[job_id]


@app.get("/api/download/{job_id}")
@app.get("/api/download/srt/{job_id}")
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


@app.get("/api/download/video/{job_id}")
async def download_video(job_id: str):
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="找不到此任務")
    job = jobs[job_id]
    if job["status"] != "completed":
        raise HTTPException(status_code=400, detail="任務尚未完成")
    video_path = OUTPUT_DIR / f"{job_id}_subtitled.mp4"
    if not video_path.exists():
        raise HTTPException(status_code=404, detail="含字幕影片不存在或未選擇燒錄影片")

    filename = job.get("video_filename", "video_subtitled.mp4")
    encoded_fn = urllib.parse.quote(filename)
    return FileResponse(
        path=str(video_path),
        media_type="video/mp4",
        filename=filename,
        headers={
            "Content-Disposition": f'attachment; filename="{encoded_fn}"; filename*=UTF-8\'\'{encoded_fn}'
        },
    )


@app.get("/api/video/{job_id}")
async def stream_video(job_id: str):
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="找不到此任務")
    video_path = OUTPUT_DIR / f"{job_id}_subtitled.mp4"
    if not video_path.exists():
        raise HTTPException(status_code=404, detail="影片檔案不存在")
    return FileResponse(
        path=str(video_path),
        media_type="video/mp4",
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
