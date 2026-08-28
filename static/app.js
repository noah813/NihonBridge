/* ═══════════════════════════════════════════════════════════════════
   NihonBridge · app.js
   前端邏輯：上傳、輪詢進度、下載 SRT
═══════════════════════════════════════════════════════════════════ */

'use strict';

// ── 常數 ─────────────────────────────────────────────────────────────
const API_BASE       = '';          // 同源 API
const POLL_INTERVAL  = 1500;        // ms
const MAX_POLL_TRIES = 600;         // 15 分鐘上限

// ── DOM 元素 ──────────────────────────────────────────────────────────
const dropZone      = document.getElementById('drop-zone');
const fileInput     = document.getElementById('file-input');
const browseBtn     = document.getElementById('browse-btn');
const fileInfo      = document.getElementById('file-info');
const fileName      = document.getElementById('file-name');
const fileSize      = document.getElementById('file-size');
const fileRemove    = document.getElementById('file-remove');
const startBtn      = document.getElementById('start-btn');

const uploadCard    = document.getElementById('upload-card');
const progressCard  = document.getElementById('progress-card');
const resultCard    = document.getElementById('result-card');

const statusBadge   = document.getElementById('status-badge');
const progressFill  = document.getElementById('progress-fill');
const progressGlow  = document.getElementById('progress-glow');
const progressStage = document.getElementById('progress-stage');
const progressPct   = document.getElementById('progress-pct');
const errorBox      = document.getElementById('error-box');
const errorMsg      = document.getElementById('error-msg');

const statTime        = document.getElementById('stat-time');
const statSegments    = document.getElementById('stat-segments');
const statFilesize    = document.getElementById('stat-filesize');
const timeBreakdown   = document.getElementById('time-breakdown');
const timeWhisper     = document.getElementById('time-whisper');
const timeTranslation = document.getElementById('time-translation');
const timeBurn        = document.getElementById('time-burn');
const timeDevice      = document.getElementById('time-device');

const systemCpuWarning    = document.getElementById('system-cpu-warning');
const progressTimer       = document.getElementById('progress-timer');
const progressDeviceBadge = document.getElementById('progress-device-badge');
const progressCpuAlert    = document.getElementById('progress-cpu-alert');

const srtPreview              = document.getElementById('srt-preview');
const copyBtn                 = document.getElementById('copy-btn');
const downloadBtn             = document.getElementById('download-btn');
const downloadVideoBtn        = document.getElementById('download-video-btn');
const previewDownloadVideoBtn = document.getElementById('preview-download-video-btn');
const resetBtn                = document.getElementById('reset-btn');

// ── 影片燒錄選項 DOM ──────────────────────────────────────────────────
const burnVideoToggle = document.getElementById('burn-video-toggle');
const burnOptionsSub  = document.getElementById('burn-options-sub');
const fontSizeSelect  = document.getElementById('font-size-select');

// ── 影片預覽 DOM ─────────────────────────────────────────────────────
const videoCard       = document.getElementById('video-card');
const previewVideo    = document.getElementById('preview-video');
const previewTrack    = document.getElementById('preview-track');
const subtitleOverlay = document.getElementById('subtitle-overlay');
const nowPlayingSub   = document.getElementById('now-playing-sub');
const nowPlayingText  = document.getElementById('now-playing-text');
const subToggle       = document.getElementById('sub-toggle');

// ── 引擎設定 DOM ─────────────────────────────────────────────────────
const apikeyHeader      = document.getElementById('apikey-header');
const apikeyBody        = document.getElementById('apikey-body');
const apikeyChevron     = document.getElementById('apikey-chevron');
const engineBadge       = document.getElementById('engine-badge');

const tabOllama         = document.getElementById('tab-ollama');
const tabGemini         = document.getElementById('tab-gemini');
const tabGoogle         = document.getElementById('tab-google');
const panelOllama       = document.getElementById('panel-ollama');
const panelGemini       = document.getElementById('panel-gemini');
const panelGoogle       = document.getElementById('panel-google');

const ollamaModelInput  = document.getElementById('ollama-model-input');
const ollamaUrlInput    = document.getElementById('ollama-url-input');
const ollamaTestBtn     = document.getElementById('ollama-test-btn');
const ollamaStatus      = document.getElementById('ollama-status');
const ollamaDatalist    = document.getElementById('ollama-model-suggestions');

const apikeyInput       = document.getElementById('apikey-input');
const apikeyEye         = document.getElementById('apikey-eye');
const apikeyValidateBtn = document.getElementById('apikey-validate-btn');
const apikeyClearBtn    = document.getElementById('apikey-clear-btn');
const apikeyStatus      = document.getElementById('apikey-status');
const modelInput        = document.getElementById('model-input');

// ── 狀態 ──────────────────────────────────────────────────────────────
let selectedFile    = null;
let currentJobId    = null;
let pollTimer       = null;
let pollCount       = 0;
let videoObjectUrl  = null;  // 影片 ObjectURL（需手動釋放）
let vttObjectUrl    = null;  // WebVTT ObjectURL（需手動釋放）
let currentEngine   = 'ollama'; // 'ollama' | 'gemini' | 'google'

// ── 工具函式 ──────────────────────────────────────────────────────────

/**
 * 將 SRT 格式字幕轉換為 WebVTT 格式
 * 差異：VTT 使用 "." 而非 "," 分隔毫秒；開頭需 "WEBVTT" 標頭
 */
function srtToVtt(srt) {
  const body = srt
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // 時間軸：00:00:00,000 → 00:00:00.000
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .trim();
  return 'WEBVTT\n\n' + body;
}

function formatBytes(bytes) {
  if (bytes < 1024)        return `${bytes} B`;
  if (bytes < 1048576)     return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function formatDuration(sec) {
  if (sec === undefined || sec === null || isNaN(sec) || Number(sec) <= 0) return '—';
  const num = Number(sec);
  if (num < 60) return `${num.toFixed(1)} 秒`;
  const mins = Math.floor(num / 60);
  const secs = (num % 60).toFixed(1);
  return `${mins} 分 ${secs} 秒`;
}

// ── 即時計時器 ────────────────────────────────────────────────────────
let timerInterval    = null;
let processStartTime = 0;

function startLiveTimer() {
  processStartTime = Date.now();
  clearInterval(timerInterval);
  updateLiveTimer();
  timerInterval = setInterval(updateLiveTimer, 200);
}

function updateLiveTimer() {
  const elapsedMs = Date.now() - processStartTime;
  const totalSecs = Math.floor(elapsedMs / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  if (progressTimer) {
    progressTimer.textContent = `⏱️ 處理耗時：${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
}

function stopLiveTimer() {
  clearInterval(timerInterval);
  timerInterval = null;
}

function showToast(msg, duration = 2500) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), duration);
}

function showCard(card) {
  card.classList.remove('card-hidden');
  requestAnimationFrame(() => {
    requestAnimationFrame(() => card.classList.add('card-visible'));
  });
}

function hideCard(card) {
  card.classList.remove('card-visible');
  card.classList.add('card-hidden');
}

function setProgress(pct, stageName) {
  pct = Math.max(0, Math.min(100, pct));
  progressFill.style.width = `${pct}%`;
  progressGlow.style.left  = `calc(${pct}% - 15px)`;
  progressPct.textContent  = `${pct}%`;
  if (stageName) progressStage.textContent = stageName;
}

function setStageIndicator(stageIndex) {
  // stageIndex: 1–4
  document.querySelectorAll('.stage').forEach((el, idx) => {
    const n = idx + 1;
    el.classList.toggle('done',   n < stageIndex);
    el.classList.toggle('active', n === stageIndex);
  });
  document.querySelectorAll('.stage-line').forEach((el, idx) => {
    el.classList.toggle('done', (idx + 1) < stageIndex);
  });
}

// ── 檔案選擇 ──────────────────────────────────────────────────────────

function handleFileSelect(file) {
  if (!file) return;
  const allowed = ['video/mp4','video/avi','video/quicktime','video/x-matroska','video/webm','video/x-m4v'];
  // 也允許依副檔名判斷（某些瀏覽器 MIME 不準確）
  const ext = file.name.split('.').pop().toLowerCase();
  const allowedExt = ['mp4','avi','mov','mkv','webm','m4v'];
  if (!allowedExt.includes(ext)) {
    showToast('⚠️ 不支援此檔案格式，請選擇影片檔案');
    return;
  }
  selectedFile = file;
  fileName.textContent = file.name;
  fileSize.textContent = formatBytes(file.size);
  fileInfo.hidden = false;
  dropZone.style.display = 'none';
  startBtn.disabled = false;
}

function clearFile() {
  selectedFile = null;
  fileInput.value = '';
  fileInfo.hidden = true;
  dropZone.style.display = '';
  startBtn.disabled = true;
}

// 點擊瀏覽
browseBtn.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('click', (e) => {
  if (e.target !== browseBtn) fileInput.click();
});
dropZone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') fileInput.click();
});

fileInput.addEventListener('change', () => {
  if (fileInput.files?.[0]) handleFileSelect(fileInput.files[0]);
});

fileRemove.addEventListener('click', clearFile);

// 拖放
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (file) handleFileSelect(file);
});

// ── 燒錄設定事件監聽 ──────────────────────────────────────────────────
if (burnVideoToggle && burnOptionsSub) {
  burnVideoToggle.addEventListener('change', () => {
    burnOptionsSub.style.display = burnVideoToggle.checked ? 'flex' : 'none';
  });
}

// ── 上傳與開始處理 ────────────────────────────────────────────────────

startBtn.addEventListener('click', startProcessing);

async function startProcessing() {
  if (!selectedFile) return;

  startBtn.disabled = true;
  errorBox.hidden = true;
  if (progressCpuAlert) progressCpuAlert.hidden = true;

  // 顯示進度卡片並啟動即時計時
  showCard(progressCard);
  setProgress(0, '上傳影片中...');
  setStageIndicator(0);
  startLiveTimer();

  // 建立上傳遮罩
  const overlay = createUploadOverlay();
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('visible'));

  try {
    const formData = new FormData();
    formData.append('file', selectedFile);
    formData.append('engine_type', currentEngine);

    const burnVideo = burnVideoToggle ? burnVideoToggle.checked : true;
    const fontSize  = fontSizeSelect ? fontSizeSelect.value : '20';
    formData.append('burn_video', burnVideo);
    formData.append('font_size', fontSize);

    if (currentEngine === 'ollama') {
      const oModel = ollamaModelInput.value.trim() || 'qwen2.5:7b';
      const oUrl   = ollamaUrlInput.value.trim() || 'http://localhost:11434';
      formData.append('ollama_model', oModel);
      formData.append('ollama_url', oUrl);
    } else if (currentEngine === 'gemini') {
      const key   = apikeyInput.value.trim();
      const model = modelInput.value.trim();
      if (key) formData.append('gemini_api_key', key);
      if (model) formData.append('gemini_model', model);
    }

    const res = await fetch(`${API_BASE}/api/upload`, {
      method: 'POST',
      body: formData,
    });

    overlay.classList.remove('visible');
    setTimeout(() => overlay.remove(), 400);

    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: '上傳失敗' }));
      throw new Error(err.detail || '上傳失敗');
    }

    const data = await res.json();
    currentJobId = data.job_id;

    if (data.device && progressDeviceBadge) {
      const isCuda = data.device === 'cuda';
      progressDeviceBadge.textContent = isCuda ? '⚡ CUDA 加速' : '⚠️ CPU 模式';
      progressDeviceBadge.classList.toggle('cpu', !isCuda);
      if (progressCpuAlert) progressCpuAlert.hidden = isCuda;
    }

    setProgress(3, '已上傳，開始處理...');
    startPolling(currentJobId);

  } catch (err) {
    stopLiveTimer();
    overlay.classList.remove('visible');
    setTimeout(() => overlay.remove(), 400);
    showError(err.message);
    startBtn.disabled = false;
  }
}

function createUploadOverlay() {
  const div = document.createElement('div');
  div.className = 'upload-progress-overlay';
  div.innerHTML = `
    <div class="upload-progress-box">
      <div class="spinner"></div>
      <p>上傳影片中，請稍候...</p>
    </div>
  `;
  return div;
}

// ── 進度輪詢 ──────────────────────────────────────────────────────────

function startPolling(jobId) {
  pollCount = 0;
  clearInterval(pollTimer);
  pollTimer = setInterval(() => pollStatus(jobId), POLL_INTERVAL);
}

async function pollStatus(jobId) {
  if (pollCount++ > MAX_POLL_TRIES) {
    clearInterval(pollTimer);
    stopLiveTimer();
    showError('處理超時，請重試');
    return;
  }

  try {
    const res  = await fetch(`${API_BASE}/api/status/${jobId}`);
    if (!res.ok) return;
    const data = await res.json();

    const pct        = data.progress ?? 0;
    const stageName  = data.stage   ?? '';
    const stageIndex = data.stage_index ?? 0;

    setProgress(pct, stageName);
    setStageIndicator(stageIndex);

    // 運算裝置與警告提示
    if (data.device && progressDeviceBadge) {
      const isCuda = data.device === 'cuda';
      progressDeviceBadge.textContent = isCuda ? '⚡ CUDA 加速' : '⚠️ CPU 模式';
      progressDeviceBadge.classList.toggle('cpu', !isCuda);
      if (progressCpuAlert) progressCpuAlert.hidden = isCuda;
    }

    if (data.status === 'completed') {
      clearInterval(pollTimer);
      onCompleted(jobId, data);
    } else if (data.status === 'error') {
      clearInterval(pollTimer);
      stopLiveTimer();
      showError(data.error || '處理時發生錯誤');
    }

  } catch (_) { /* 網路暫時中斷，繼續輪詢 */ }
}

// ── 完成處理 ──────────────────────────────────────────────────────────

async function onCompleted(jobId, jobData) {
  stopLiveTimer();

  setProgress(100, '字幕與影片生成完成！');
  setStageIndicator(6);
  statusBadge.textContent = '完成';
  statusBadge.classList.add('status-success');
  statusBadge.style.animation = 'none';

  // 耗時與統計資料
  const totalSec = jobData.elapsed_total || ((Date.now() - processStartTime) / 1000);
  if (statTime) statTime.textContent = formatDuration(totalSec);
  statSegments.textContent = jobData.segment_count ?? '—';
  if (statFilesize) {
    statFilesize.textContent = jobData.video_size ? formatBytes(jobData.video_size) : (jobData.output_filename ?? 'subtitles.srt');
  }

  // 耗時詳細拆解
  if (timeBreakdown) {
    if (timeWhisper)     timeWhisper.textContent     = `🎙️ 語音辨識：${formatDuration(jobData.elapsed_whisper)}`;
    if (timeTranslation) timeTranslation.textContent = `🌸 字幕翻譯：${formatDuration(jobData.elapsed_translation)}`;
    if (timeBurn) {
      if (jobData.elapsed_burn) {
        timeBurn.textContent = `🎞️ 影片燒錄：${formatDuration(jobData.elapsed_burn)}`;
        timeBurn.style.display = '';
      } else {
        timeBurn.style.display = 'none';
      }
    }
    const dev = (jobData.device || 'cuda').toUpperCase();
    if (timeDevice)      timeDevice.textContent      = `⚡ 運算裝置：${dev}${dev === 'CUDA' ? ' (GPU)' : ' (CPU)'}`;
    timeBreakdown.hidden = false;
  }

  // 載入 SRT 內容（預覽 + 影片字幕兩用）
  let srtContent = '';
  try {
    const res = await fetch(`${API_BASE}/api/preview/${jobId}`);
    if (res.ok) {
      const preview = await res.json();
      srtContent = preview.content || '';
      srtPreview.textContent = srtContent || '（無內容）';
    }
  } catch (_) {}

  // 下載含字幕影片按鈕
  if (downloadVideoBtn) {
    if (jobData.has_video) {
      downloadVideoBtn.style.display = '';
      downloadVideoBtn.onclick = () => {
        const a = document.createElement('a');
        a.href = `${API_BASE}/api/download/video/${jobId}`;
        a.download = jobData.video_filename ?? 'video_subtitled.mp4';
        a.click();
      };
    } else {
      downloadVideoBtn.style.display = 'none';
    }
  }

  // 影片卡片頂部下載按鈕
  if (previewDownloadVideoBtn) {
    if (jobData.has_video) {
      previewDownloadVideoBtn.style.display = '';
      previewDownloadVideoBtn.onclick = () => {
        const a = document.createElement('a');
        a.href = `${API_BASE}/api/download/video/${jobId}`;
        a.download = jobData.video_filename ?? 'video_subtitled.mp4';
        a.click();
      };
    } else {
      previewDownloadVideoBtn.style.display = 'none';
    }
  }

  // 下載 SRT 按鈕
  downloadBtn.onclick = () => {
    const a = document.createElement('a');
    a.href = `${API_BASE}/api/download/${jobId}`;
    a.download = jobData.output_filename ?? 'subtitles.srt';
    a.click();
  };

  // 顯示結果卡片
  showCard(resultCard);
  showToast(jobData.has_video ? '🎉 字幕與影片生成完成！已可下載含字幕 MP4' : '🎉 字幕生成完成！可以下載了');

  // ── 影片預覽 ─────────────────────────────────────────────────────
  if (selectedFile && srtContent) {
    setupVideoPreview(selectedFile, srtContent, jobId, jobData.has_video);
  }
}

// ── 重設 ──────────────────────────────────────────────────────────────

resetBtn.addEventListener('click', () => {
  clearInterval(pollTimer);
  stopLiveTimer();
  currentJobId = null;

  // 重設進度 UI
  setProgress(0, '準備中...');
  setStageIndicator(0);
  statusBadge.textContent = '處理中';
  statusBadge.classList.remove('status-success');
  statusBadge.style.animation = '';
  errorBox.hidden = true;
  srtPreview.textContent = '';

  if (progressTimer) progressTimer.textContent = '⏱️ 處理耗時：00:00';
  if (progressCpuAlert) progressCpuAlert.hidden = true;
  if (timeBreakdown) timeBreakdown.hidden = true;
  if (statTime) statTime.textContent = '—';
  if (statFilesize) statFilesize.textContent = '—';

  // 重設上傳 UI
  clearFile();
  startBtn.disabled = true;

  // 清理影片播放器
  teardownVideoPreview();

  hideCard(progressCard);
  hideCard(resultCard);
  hideCard(videoCard);
});

// ── 複製字幕 ──────────────────────────────────────────────────────────

copyBtn.addEventListener('click', async () => {
  const text = srtPreview.textContent;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copyBtn.textContent = '✓ 已複製';
    copyBtn.classList.add('copied');
    setTimeout(() => {
      copyBtn.textContent = '複製全文';
      copyBtn.classList.remove('copied');
    }, 2000);
  } catch (_) {
    showToast('複製失敗，請手動選取文字');
  }
});

// ── 錯誤顯示 ──────────────────────────────────────────────────────────

function showError(msg) {
  errorMsg.textContent = msg;
  errorBox.hidden = false;
  statusBadge.textContent = '失敗';
  statusBadge.style.background = 'rgba(255,107,107,0.12)';
  statusBadge.style.color      = 'var(--clr-error)';
  statusBadge.style.borderColor = 'rgba(255,107,107,0.3)';
  statusBadge.style.animation   = 'none';
  showToast('⚠️ ' + msg, 4000);
}

// ── 櫻花動畫 ──────────────────────────────────────────────────────────

(function initSakura() {
  const canvas  = document.getElementById('sakura-canvas');
  const ctx     = canvas.getContext('2d');
  let W, H;
  const PETAL_COUNT = 28;
  const petals = [];

  function resize() {
    W = canvas.width  = window.innerWidth;
    H = canvas.height = window.innerHeight;
  }
  resize();
  window.addEventListener('resize', resize);

  class Petal {
    constructor() { this.reset(true); }

    reset(init = false) {
      this.x     = Math.random() * W;
      this.y     = init ? Math.random() * H : -20;
      this.size  = 4 + Math.random() * 7;
      this.speedY = 0.4 + Math.random() * 0.8;
      this.speedX = (Math.random() - 0.5) * 0.6;
      this.rot    = Math.random() * Math.PI * 2;
      this.rotSpd = (Math.random() - 0.5) * 0.03;
      this.alpha  = 0.15 + Math.random() * 0.25;
      this.wobble = Math.random() * Math.PI * 2;
      this.wobbleSpd = 0.02 + Math.random() * 0.02;
    }

    update() {
      this.wobble += this.wobbleSpd;
      this.x += this.speedX + Math.sin(this.wobble) * 0.5;
      this.y += this.speedY;
      this.rot += this.rotSpd;
      if (this.y > H + 20) this.reset();
    }

    draw() {
      ctx.save();
      ctx.translate(this.x, this.y);
      ctx.rotate(this.rot);
      ctx.globalAlpha = this.alpha;

      // 畫一個簡單的花瓣形狀
      ctx.beginPath();
      const s = this.size;
      ctx.ellipse(0, -s * 0.5, s * 0.45, s, 0, 0, Math.PI * 2);
      ctx.fillStyle = `hsl(${340 + Math.random() * 20}, 85%, 78%)`;
      ctx.fill();

      ctx.restore();
    }
  }

  for (let i = 0; i < PETAL_COUNT; i++) petals.push(new Petal());

  function animate() {
    ctx.clearRect(0, 0, W, H);
    petals.forEach(p => { p.update(); p.draw(); });
    requestAnimationFrame(animate);
  }
  animate();
})();

// ── 影片播放器初始化 ───────────────────────────────────────────────────

/**
 * 設定影片預覽播放器
 * @param {File}   file       - 使用者上傳的影片 File 物件
 * @param {string} srtContent - SRT 格式字幕文字
 */
function setupVideoPreview(file, srtContent, jobId = null, hasVideo = false) {
  // 釋放舊的 ObjectURL
  teardownVideoPreview(false);

  // 將 SRT 轉換為 WebVTT
  const vttContent = srtToVtt(srtContent);
  const vttBlob    = new Blob([vttContent], { type: 'text/vtt' });
  vttObjectUrl     = URL.createObjectURL(vttBlob);

  if (hasVideo && jobId) {
    // 若已成功燒錄字幕影片，直接載入伺服器端 MP4
    previewVideo.src = `${API_BASE}/api/video/${jobId}`;
    previewTrack.src = '';
    previewTrack.src = vttObjectUrl;
    // 預設設為 hidden 避免與硬字幕重疊，但保留 cue 以供即時追蹤列使用
    previewTrack.mode = 'hidden';
  } else if (file) {
    // 建立本地影片 ObjectURL
    videoObjectUrl   = URL.createObjectURL(file);
    previewVideo.src = videoObjectUrl;

    previewTrack.src  = '';
    previewTrack.src  = vttObjectUrl;
    previewTrack.mode = 'showing';

    // 等 video metadata 就緒後確認 track 啟用
    previewVideo.addEventListener('loadedmetadata', () => {
      const tracks = previewVideo.textTracks;
      if (tracks.length > 0) {
        tracks[0].mode = 'showing';
      }
    }, { once: true });
  }

  // 顯示影片卡片
  showCard(videoCard);

  // 滾動至影片區域
  setTimeout(() => {
    videoCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 400);

  // 設定 timeupdate 監聽：同步當前字幕到下方字幕列
  setupSubtitleTracker();
}

/**
 * 清理影片播放器資源
 */
function teardownVideoPreview(hideCard_ = true) {
  previewVideo.pause();
  previewVideo.src        = '';
  previewTrack.src        = '';
  subtitleOverlay.innerHTML = '';
  nowPlayingText.textContent = '—';
  nowPlayingSub.classList.remove('active');

  if (videoObjectUrl) { URL.revokeObjectURL(videoObjectUrl); videoObjectUrl = null; }
  if (vttObjectUrl)   { URL.revokeObjectURL(vttObjectUrl);   vttObjectUrl   = null; }
  if (hideCard_) hideCard(videoCard);
}

/**
 * 監聽播放時間，更新「當前字幕」列
 */
function setupSubtitleTracker() {
  // 移除舊的監聽器（用 named 函式）
  previewVideo.removeEventListener('timeupdate', onTimeUpdate);
  previewVideo.addEventListener('timeupdate', onTimeUpdate);
}

function onTimeUpdate() {
  const tracks = previewVideo.textTracks;
  if (!tracks || tracks.length === 0) return;

  const track = tracks[0];
  if (!track || track.mode === 'disabled') return;

  const cues = track.activeCues;
  if (cues && cues.length > 0) {
    const text = Array.from(cues).map(c => c.text).join('\n');
    nowPlayingText.textContent = text;
    nowPlayingSub.classList.add('active');
  } else {
    nowPlayingText.textContent = '—';
    nowPlayingSub.classList.remove('active');
  }
}

// ── 字幕開關 Toggle ────────────────────────────────────────────────────

subToggle.addEventListener('change', () => {
  const tracks = previewVideo.textTracks;
  if (!tracks || tracks.length === 0) return;
  tracks[0].mode = subToggle.checked ? 'showing' : 'hidden';
  nowPlayingSub.style.opacity = subToggle.checked ? '1' : '0.4';
});

// ── 翻譯引擎面板邏輯 ──────────────────────────────────────────────────

/* 折疊/展開設定卡片 */
function toggleApikeyPanel(open) {
  const isOpen = open ?? apikeyBody.hidden;
  apikeyBody.hidden = !isOpen;
  apikeyChevron.classList.toggle('open', isOpen);
  apikeyHeader.setAttribute('aria-expanded', String(isOpen));
}

apikeyHeader.addEventListener('click', () => toggleApikeyPanel());
apikeyHeader.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleApikeyPanel(); }
});

/* 切換引擎 Tab */
function switchEngine(engine) {
  currentEngine = engine;
  sessionStorage.setItem('nihon_engine', engine);

  // Tab 樣式
  tabOllama.classList.toggle('active', engine === 'ollama');
  tabGemini.classList.toggle('active', engine === 'gemini');
  tabGoogle.classList.toggle('active', engine === 'google');

  // 面板顯示
  panelOllama.hidden = engine !== 'ollama';
  panelGemini.hidden = engine !== 'gemini';
  panelGoogle.hidden = engine !== 'google';

  updateEngineBadge();
}

tabOllama.addEventListener('click', () => switchEngine('ollama'));
tabGemini.addEventListener('click', () => switchEngine('gemini'));
tabGoogle.addEventListener('click', () => switchEngine('google'));

/* 即時更新 Header 徽章 */
function updateEngineBadge() {
  if (currentEngine === 'ollama') {
    const m = ollamaModelInput.value.trim() || 'qwen2.5:7b';
    engineBadge.textContent = `🦙 Ollama (${m})`;
    engineBadge.className = 'engine-badge ollama';
  } else if (currentEngine === 'gemini') {
    const key = apikeyInput.value.trim();
    const m = modelInput.value.trim() || 'gemini-3.1-flash-lite';
    const hasKey = key && key.length > 10;
    engineBadge.textContent = hasKey ? `✦ ${m}` : 'Gemini (未填 Key)';
    engineBadge.className = hasKey ? 'engine-badge gemini' : 'engine-badge';
  } else {
    engineBadge.textContent = 'Google Translate';
    engineBadge.className = 'engine-badge';
  }
}

// ── 本地 Ollama 相關 ──────────────────────────────────────────────────

function setOllamaStatus(cls, msg) {
  ollamaStatus.className = `apikey-status ${cls}`;
  ollamaStatus.textContent = msg;
}

/* 自動探測本機 Ollama 狀態與模型清單 */
async function autoDetectOllama() {
  const url = ollamaUrlInput.value.trim() || 'http://localhost:11434';
  try {
    const res = await fetch(`${API_BASE}/api/ollama/models?url=${encodeURIComponent(url)}`);
    if (res.ok) {
      const data = await res.json();
      if (data.available && data.models?.length > 0) {
        // 更新 datalist
        ollamaDatalist.innerHTML = data.models.map(m => `<option value="${m}">`).join('');
        // 若使用者尚未自行指定模型，自動設定為 qwen2.5:7b 或第一個模型
        if (!sessionStorage.getItem('nihon_ollama_model')) {
          const preferred = data.models.find(m => m.includes('qwen2.5:7b') || m.includes('qwen2.5')) || data.default || 'qwen2.5:7b';
          ollamaModelInput.value = preferred;
        }
        setOllamaStatus('ok', `✓ 已連線 Ollama（找到 ${data.models.length} 個模型）`);
        updateEngineBadge();
        return;
      }
    }
  } catch (_) {}
  setOllamaStatus('', '');
}

/* 測試連線按鈕 */
ollamaTestBtn.addEventListener('click', async () => {
  const url   = ollamaUrlInput.value.trim() || 'http://localhost:11434';
  const model = ollamaModelInput.value.trim() || 'qwen2.5:7b';

  ollamaTestBtn.disabled = true;
  setOllamaStatus('validating', '⟳ 連線測試中...');

  try {
    const formData = new FormData();
    formData.append('ollama_url', url);
    formData.append('ollama_model', model);

    const res = await fetch(`${API_BASE}/api/validate-ollama`, { method: 'POST', body: formData });
    const data = await res.json();

    if (res.ok && data.valid) {
      setOllamaStatus('ok', `✓ 已成功連線至 Ollama (${data.model})`);
      sessionStorage.setItem('nihon_ollama_model', model);
      sessionStorage.setItem('nihon_ollama_url', url);
      updateEngineBadge();
    } else {
      throw new Error(data.detail || '連線失敗');
    }
  } catch (err) {
    setOllamaStatus('error', `✗ ${err.message}`);
  } finally {
    ollamaTestBtn.disabled = false;
  }
});

ollamaModelInput.addEventListener('input', () => {
  const val = ollamaModelInput.value.trim();
  if (val) sessionStorage.setItem('nihon_ollama_model', val);
  updateEngineBadge();
});

ollamaUrlInput.addEventListener('input', () => {
  const val = ollamaUrlInput.value.trim();
  if (val) sessionStorage.setItem('nihon_ollama_url', val);
});

// ── Gemini 相關 ───────────────────────────────────────────────────────

/* 顯示/隱藏 Key */
apikeyEye.addEventListener('click', () => {
  const isHidden = apikeyInput.type === 'password';
  apikeyInput.type = isHidden ? 'text' : 'password';
  apikeyEye.textContent = isHidden ? '🙈' : '👁️';
});

/* 監聽 Key 輸入 */
apikeyInput.addEventListener('input', () => {
  const val = apikeyInput.value.trim();
  updateEngineBadge();
  apikeyInput.classList.remove('valid', 'invalid');
  setApikeyStatus('', '');
  if (val) sessionStorage.setItem('nihon_gemini_key', val);
  else     sessionStorage.removeItem('nihon_gemini_key');
});

modelInput.addEventListener('input', () => {
  const val = modelInput.value.trim();
  if (val) sessionStorage.setItem('nihon_gemini_model', val);
  else     sessionStorage.removeItem('nihon_gemini_model');
  updateEngineBadge();
});

function setApikeyStatus(cls, msg) {
  apikeyStatus.className = `apikey-status ${cls}`;
  apikeyStatus.textContent = msg;
}

/* 驗證 Key 按鈕 */
apikeyValidateBtn.addEventListener('click', async () => {
  const key = apikeyInput.value.trim();
  if (!key) {
    setApikeyStatus('error', '⚠ 請先輸入 API Key');
    return;
  }
  apikeyValidateBtn.disabled = true;
  setApikeyStatus('validating', '⟳ 驗證中...');

  try {
    const formData = new FormData();
    formData.append('api_key', key);
    const model = modelInput.value.trim();
    if (model) formData.append('gemini_model', model);
    const res  = await fetch(`${API_BASE}/api/validate-key`, { method: 'POST', body: formData });
    const data = await res.json();

    if (res.ok && data.valid) {
      apikeyInput.classList.add('valid');
      apikeyInput.classList.remove('invalid');
      setApikeyStatus('ok', `✓ 驗證成功（${data.model}）`);
      sessionStorage.setItem('nihon_gemini_key', key);
    } else {
      throw new Error(data.detail || '驗證失敗');
    }
  } catch (err) {
    apikeyInput.classList.add('invalid');
    apikeyInput.classList.remove('valid');
    setApikeyStatus('error', `✗ ${err.message}`);
  } finally {
    apikeyValidateBtn.disabled = false;
  }
});

/* 清除按鈕 */
apikeyClearBtn.addEventListener('click', () => {
  apikeyInput.value = '';
  apikeyInput.type  = 'password';
  apikeyEye.textContent = '👁️';
  apikeyInput.classList.remove('valid', 'invalid');
  modelInput.value  = '';
  setApikeyStatus('', '');
  updateEngineBadge();
  sessionStorage.removeItem('nihon_gemini_key');
  sessionStorage.removeItem('nihon_gemini_model');
});

// ── 初始載入設定 ──────────────────────────────────────────────────────

async function checkSystemHealth() {
  try {
    const res = await fetch(`${API_BASE}/api/health`);
    if (res.ok) {
      const data = await res.json();
      const isCpu = Boolean(data.is_cpu || data.device === 'cpu');
      if (systemCpuWarning) {
        systemCpuWarning.hidden = !isCpu;
      }
      if (isCpu) {
        showToast('⚠️ 目前系統使用 CPU 模式運算，語音辨識速度較慢', 6000);
      }
    }
  } catch (_) {}
}

(function initSettings() {
  const savedEngine = sessionStorage.getItem('nihon_engine') || 'ollama';
  const savedOllamaModel = sessionStorage.getItem('nihon_ollama_model');
  const savedOllamaUrl   = sessionStorage.getItem('nihon_ollama_url');
  const savedKey         = sessionStorage.getItem('nihon_gemini_key');
  const savedModel       = sessionStorage.getItem('nihon_gemini_model');

  if (savedOllamaModel) ollamaModelInput.value = savedOllamaModel;
  if (savedOllamaUrl)   ollamaUrlInput.value   = savedOllamaUrl;
  if (savedKey)         apikeyInput.value      = savedKey;
  if (savedModel)       modelInput.value       = savedModel;

  switchEngine(savedEngine);
  autoDetectOllama();
  checkSystemHealth();
})();
