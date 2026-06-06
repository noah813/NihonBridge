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

const statSegments  = document.getElementById('stat-segments');
const statFilename  = document.getElementById('stat-filename');
const srtPreview    = document.getElementById('srt-preview');
const copyBtn       = document.getElementById('copy-btn');
const downloadBtn   = document.getElementById('download-btn');
const resetBtn      = document.getElementById('reset-btn');

// ── 影片預覽 DOM ─────────────────────────────────────────────────────
const videoCard       = document.getElementById('video-card');
const previewVideo    = document.getElementById('preview-video');
const previewTrack    = document.getElementById('preview-track');
const subtitleOverlay = document.getElementById('subtitle-overlay');
const nowPlayingSub   = document.getElementById('now-playing-sub');
const nowPlayingText  = document.getElementById('now-playing-text');
const subToggle       = document.getElementById('sub-toggle');

// ── API Key DOM ───────────────────────────────────────────────────────
const apikeyHeader      = document.getElementById('apikey-header');
const apikeyBody        = document.getElementById('apikey-body');
const apikeyChevron     = document.getElementById('apikey-chevron');
const apikeyInput       = document.getElementById('apikey-input');
const apikeyEye         = document.getElementById('apikey-eye');
const apikeyValidateBtn = document.getElementById('apikey-validate-btn');
const apikeyClearBtn    = document.getElementById('apikey-clear-btn');
const apikeyStatus      = document.getElementById('apikey-status');
const modelInput        = document.getElementById('model-input');
const engineBadge       = document.getElementById('engine-badge');

// ── 狀態 ──────────────────────────────────────────────────────────────
let selectedFile    = null;
let currentJobId    = null;
let pollTimer       = null;
let pollCount       = 0;
let videoObjectUrl  = null;  // 影片 ObjectURL（需手動釋放）
let vttObjectUrl    = null;  // WebVTT ObjectURL（需手動釋放）
let geminiApiKey    = '';    // 當前 Gemini API Key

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

// ── 上傳與開始處理 ────────────────────────────────────────────────────

startBtn.addEventListener('click', startProcessing);

async function startProcessing() {
  if (!selectedFile) return;

  startBtn.disabled = true;
  errorBox.hidden = true;

  // 顯示進度卡片
  showCard(progressCard);
  setProgress(0, '上傳影片中...');
  setStageIndicator(0);

  // 建立上傳遮罩
  const overlay = createUploadOverlay();
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('visible'));

  try {
    const formData = new FormData();
    formData.append('file', selectedFile);
    // 附帶 Gemini Key 與模型名稱
    const key   = apikeyInput.value.trim();
    const model = modelInput.value.trim();
    if (key) formData.append('gemini_api_key', key);
    if (model) formData.append('gemini_model', model);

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

    setProgress(3, '已上傳，開始處理...');
    startPolling(currentJobId);

  } catch (err) {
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

    if (data.status === 'completed') {
      clearInterval(pollTimer);
      onCompleted(jobId, data);
    } else if (data.status === 'error') {
      clearInterval(pollTimer);
      showError(data.error || '處理時發生錯誤');
    }

  } catch (_) { /* 網路暫時中斷，繼續輪詢 */ }
}

// ── 完成處理 ──────────────────────────────────────────────────────────

async function onCompleted(jobId, jobData) {
  setProgress(100, '字幕生成完成！');
  setStageIndicator(5);
  statusBadge.textContent = '完成';
  statusBadge.classList.add('status-success');
  statusBadge.style.animation = 'none';

  // 統計資料
  statSegments.textContent = jobData.segment_count ?? '—';
  statFilename.textContent  = jobData.output_filename ?? 'subtitles.srt';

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

  // 下載按鈕
  downloadBtn.onclick = () => {
    const a = document.createElement('a');
    a.href = `${API_BASE}/api/download/${jobId}`;
    a.download = jobData.output_filename ?? 'subtitles.srt';
    a.click();
  };

  // 顯示結果卡片
  showCard(resultCard);
  showToast('🎉 字幕生成完成！可以下載了');

  // ── 影片預覽 ─────────────────────────────────────────────────────
  if (selectedFile && srtContent) {
    setupVideoPreview(selectedFile, srtContent);
  }
}

// ── 重設 ──────────────────────────────────────────────────────────────

resetBtn.addEventListener('click', () => {
  clearInterval(pollTimer);
  currentJobId = null;

  // 重設進度 UI
  setProgress(0, '準備中...');
  setStageIndicator(0);
  statusBadge.textContent = '處理中';
  statusBadge.classList.remove('status-success');
  statusBadge.style.animation = '';
  errorBox.hidden = true;
  srtPreview.textContent = '';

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
function setupVideoPreview(file, srtContent) {
  // 釋放舊的 ObjectURL
  teardownVideoPreview(false);

  // 建立影片 ObjectURL
  videoObjectUrl = URL.createObjectURL(file);

  // 將 SRT 轉換為 WebVTT
  const vttContent = srtToVtt(srtContent);
  const vttBlob    = new Blob([vttContent], { type: 'text/vtt' });
  vttObjectUrl     = URL.createObjectURL(vttBlob);

  // 設定影片來源
  previewVideo.src = videoObjectUrl;

  // 設定字幕軌道
  // 需先移除舊 track 再重新加入，否則瀏覽器不重新載入
  previewTrack.src     = '';
  previewTrack.src     = vttObjectUrl;
  previewTrack.mode    = 'showing';

  // 等 video metadata 就緒後確認 track 啟用
  previewVideo.addEventListener('loadedmetadata', () => {
    const tracks = previewVideo.textTracks;
    if (tracks.length > 0) {
      tracks[0].mode = 'showing';
    }
  }, { once: true });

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

// ── Gemini API Key 面板 ───────────────────────────────────────────────

/* 從 sessionStorage 恢復 Key 和 Model */
(function restoreApiKey() {
  const savedKey   = sessionStorage.getItem('nihon_gemini_key');
  const savedModel = sessionStorage.getItem('nihon_gemini_model');
  if (savedKey)   { apikeyInput.value = savedKey; updateEngineBadge(savedKey); }
  if (savedModel) { modelInput.value  = savedModel; }
})();


/* 折疊/展開面板 */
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

/* 顯示/隱藏 Key */
apikeyEye.addEventListener('click', () => {
  const isHidden = apikeyInput.type === 'password';
  apikeyInput.type = isHidden ? 'text' : 'password';
  apikeyEye.textContent = isHidden ? '🙈' : '👁️';
});

/* Engine badge 即時更新 */
apikeyInput.addEventListener('input', () => {
  const val = apikeyInput.value.trim();
  updateEngineBadge(val);
  // 清除舊驗證狀態
  apikeyInput.classList.remove('valid', 'invalid');
  setApikeyStatus('', '');
  // 存到 sessionStorage
  if (val) sessionStorage.setItem('nihon_gemini_key', val);
  else     sessionStorage.removeItem('nihon_gemini_key');
});

function updateEngineBadge(key) {
  const hasKey = key && key.length > 10;
  const model = modelInput.value.trim() || 'gemini-3.1-flash-lite';
  engineBadge.textContent = hasKey ? `✦ ${model}` : 'Google Translate';
  engineBadge.classList.toggle('gemini', hasKey);
}

modelInput.addEventListener('input', () => {
  const val = modelInput.value.trim();
  if (val) sessionStorage.setItem('nihon_gemini_model', val);
  else     sessionStorage.removeItem('nihon_gemini_model');
  updateEngineBadge(apikeyInput.value.trim());
});

function setApikeyStatus(cls, msg) {
  apikeyStatus.className = `apikey-status ${cls}`;
  apikeyStatus.textContent = msg;
}

/* 驗證按鈕 */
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
  updateEngineBadge('');
  sessionStorage.removeItem('nihon_gemini_key');
  sessionStorage.removeItem('nihon_gemini_model');
});
