# NihonBridge 🌸

> 日語影片 → 繁體中文字幕 MP4 / SRT 自動轉換工具

使用 AI 技術（faster-whisper CUDA + 本地 Ollama Qwen 2.5 7B / Gemini / Google 翻譯）將日語影片自動生成繁體中文 `.srt` 字幕檔案，並透過 FFmpeg 快速燒錄輸出含中文字幕的 `.mp4` 影片。

---

## 功能特色

- 🎙️ **GPU 加速語音辨識**：使用 faster-whisper (CUDA float16) 高速精確辨識日語語音
- 🦙 **本地 Ollama AI 翻譯（預設推薦）**：支援 `qwen2.5:7b` 本地大模型，完全免費、離線且極致保護影音隱私
- 🌐 **多引擎翻譯支援**：本地 Ollama、Google Gemini API、或免費 Google 翻譯
- 🎬 **一鍵燒錄中文字幕至影片**：透過 FFmpeg 將高品質繁體中文字幕（清晰描邊、最適字體）直接嵌入影片輸出 MP4，手機/電視/播放器隨處可看
- 📄 **標準 SRT 輸出**：相容 VLC、Premiere、DaVinci Resolve 等專業剪輯軟體
- 🔒 **本地端全流程處理**：影片在本地伺服器處理，完成後自動刪除上傳暫存

## 支援格式

| 輸入 | 輸出 |
|------|------|
| MP4、AVI、MOV、MKV、WebM | 含中文字幕 `.mp4` 影片檔、`.srt` 字幕檔 |

---

## 安裝與啟動

### 前置需求

- Python 3.14+
- [uv](https://docs.astral.sh/uv/) 套件管理器
- FFmpeg（Whisper 語音辨識與影片字幕燒錄依賴）

### 安裝 FFmpeg（Windows）

```powershell
winget install --id=Gyan.FFmpeg -e
```

### 啟動服務

```powershell
# 安裝依賴
uv sync

# 啟動伺服器
uv run uvicorn main:app --host 0.0.0.0 --port 8000

# 開啟瀏覽器
start http://localhost:8000
```

---

## 使用方式

1. 開啟瀏覽器，前往 `http://localhost:8000`
2. 拖曳日語影片或點擊選擇檔案
3. 確認勾選「🎬 燒錄中文字幕至影片（輸出含中文字幕 MP4 影片）」
4. 點擊「開始生成字幕與影片」
5. 等待 AI 處理完成
6. 點擊「🎬 下載含字幕影片 (.mp4)」或「📄 下載 SRT 字幕檔」

---

## 技術架構

```
NihonBridge/
├── main.py          # FastAPI 後端 API
├── static/
│   ├── index.html   # 前端頁面
│   ├── style.css    # 日系風格樣式
│   └── app.js       # 前端互動邏輯
├── uploads/         # 暫存上傳影片（處理後刪除）
├── outputs/         # 生成的 SRT 與含字幕 MP4 檔案
└── pyproject.toml   # 專案設定
```

### API 端點

| 方法 | 路徑 | 說明 |
|------|------|------|
| GET  | `/api/health` | 服務狀態檢查 |
| POST | `/api/upload` | 上傳影片並開始處理（支援 burn_video / font_size 參數） |
| GET  | `/api/status/{job_id}` | 查詢處理進度與階段 |
| GET  | `/api/preview/{job_id}` | 預覽 SRT 內容 |
| GET  | `/api/download/{job_id}` | 下載 SRT 檔案 |
| GET  | `/api/download/video/{job_id}` | 下載含中文字幕 MP4 影片 |
| GET  | `/api/video/{job_id}` | 線上播放含字幕影片串流 |

---

## 授權

MIT License
