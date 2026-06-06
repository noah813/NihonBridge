# NihonBridge 🌸

> 日語影片 → 繁體中文字幕 SRT 自動轉換工具

使用 AI 技術（faster-whisper + Gemini / Google 翻譯）將日語影片自動生成繁體中文 `.srt` 字幕檔案。

---

## 功能特色

- 🎙️ **AI 語音辨識**：使用 faster-whisper 精確辨識日語語音（比原版 Whisper 快約 4 倍）
- 🌐 **雙引擎翻譯**：Gemini API（高品質）或免費 Google 翻譯
- 📄 **標準 SRT 輸出**：與 VLC、Premiere、DaVinci Resolve 等軟體相容
- 🔒 **本地處理**：影片不上傳至雲端，完成後自動刪除

## 支援格式

| 輸入 | 輸出 |
|------|------|
| MP4、AVI、MOV、MKV、WebM | `.srt` 字幕檔 |

---

## 安裝與啟動

### 前置需求

- Python 3.14+
- [uv](https://docs.astral.sh/uv/) 套件管理器
- FFmpeg（Whisper 依賴）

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
3. 點擊「開始生成字幕」
4. 等待 AI 處理（依影片長度約需 2–15 分鐘）
5. 下載 `.srt` 字幕檔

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
├── outputs/         # 生成的 SRT 檔案
└── pyproject.toml   # 專案設定
```

### API 端點

| 方法 | 路徑 | 說明 |
|------|------|------|
| GET  | `/api/health` | 服務狀態檢查 |
| POST | `/api/upload` | 上傳影片並開始處理 |
| GET  | `/api/status/{job_id}` | 查詢處理進度 |
| GET  | `/api/preview/{job_id}` | 預覽 SRT 內容 |
| GET  | `/api/download/{job_id}` | 下載 SRT 檔案 |

---

## 授權

MIT License
