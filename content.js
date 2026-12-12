// ============================================================
//  智能截图助手 Pro v2.3 — 页面交互与视频音频引擎（零密钥暴露加固版）
// ============================================================

const STT_CACHE_MAX_ENTRIES = 50;
const STT_CACHE_TTL_MS      = 7 * 24 * 60 * 60 * 1000; // 7 天过期

if (!window.fbsHasRun) {
  window.fbsHasRun = true;
  initScreenshotTool();
}

// ── 全局防并发状态与轻量缓存 ──────────────────────────────────
const fbsState = {
  lastActionTime: 0,
  activeModalCleanup: null,
  ocrCache: new Map(), // imgFingerprint -> { text, zh, ocrRemain }
  speechTask: {
    active: false,
    cacheKey: "",
    listeners: []
  }
};

function initScreenshotTool() {
  createFloatingBar();
}

// ── 本地时区今天日期（修复原 toISOString UTC 零点错位）──────────
function getLocalTodayStr() {
  const d = new Date();
  return d.getFullYear() + "-" +
    String(d.getMonth() + 1).padStart(2, "0") + "-" +
    String(d.getDate()).padStart(2, "0");
}

function formatDurationMMSS(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
}

function computeImageFingerprint(base64) {
  if (!base64) return "";
  const len = base64.length;
  const mid = Math.floor(len / 2);
  return len + "_" + base64.slice(32, 112) + "_" + base64.slice(mid, mid + 80) + "_" + base64.slice(-80);
}

function rememberOcrCache(fp, val) {
  if (!fp) return;
  if (fbsState.ocrCache.size >= 20) {
    const oldest = fbsState.ocrCache.keys().next().value;
    fbsState.ocrCache.delete(oldest);
  }
  fbsState.ocrCache.set(fp, val);
}

function makeRequestId(prefix) {
  return (prefix || "req") + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
}

function canTriggerBarAction() {
  const now = Date.now();
  if (now - fbsState.lastActionTime < 500) return false;
  fbsState.lastActionTime = now;
  return true;
}

// ── 平台检测（严格域名后缀匹配）────────────────────────────────
function matchesDomainSuffix(hostname, domain) {
  const h = (hostname || "").toLowerCase();
  const d = (domain || "").toLowerCase();
  return h === d || h.endsWith("." + d);
}

function detectPlatform() {
  const h = location.hostname.toLowerCase();
  if (matchesDomainSuffix(h, "facebook.com"))  return { name: "Facebook",  icon: "📘" };
  if (matchesDomainSuffix(h, "youtube.com"))   return { name: "YouTube",   icon: "▶️" };
  if (matchesDomainSuffix(h, "instagram.com")) return { name: "Instagram", icon: "📷" };
  if (matchesDomainSuffix(h, "tiktok.com"))    return { name: "TikTok",    icon: "🎵" };
  if (matchesDomainSuffix(h, "pinterest.com") || matchesDomainSuffix(h, "pinterest.co.uk")) {
    return { name: "Pinterest", icon: "📌" };
  }
  if (matchesDomainSuffix(h, "behance.net"))   return { name: "Behance",   icon: "🎨" };
  if (matchesDomainSuffix(h, "dribbble.com"))  return { name: "Dribbble",  icon: "🏀" };
  if (matchesDomainSuffix(h, "flickr.com"))    return { name: "Flickr",    icon: "🌄" };
  return { name: "Web", icon: "🌐" };
}

// ── 悬浮工具栏 ────────────────────────────────────────────────
function createFloatingBar() {
  if (document.getElementById("fbs-float-bar")) return;
  const platform = detectPlatform();

  const bar = document.createElement("div");
  bar.id = "fbs-float-bar";

  const badge = document.createElement("div");
  badge.textContent = platform.icon;
  badge.style.cssText = "font-size:14px;text-align:center;padding:2px 0 4px 0;cursor:default;";
  bar.appendChild(badge);

  const handle = document.createElement("div");
  handle.id = "fbs-drag-handle";
  [1, 2].forEach(() => {
    const l = document.createElement("div");
    l.className = "fbs-drag-line";
    handle.appendChild(l);
  });
  bar.appendChild(handle);

  const btnVideo  = createBarBtn("🎥", "截取当前视频", () => { if (canTriggerBarAction()) handleVideoCapture(false); });
  const btnArea   = createBarBtn("✂️", "自由框选截图", () => { if (canTriggerBarAction()) handleAreaCapture(false); });
  const btnSpeech = createBarBtn("🎙️", "提取视频台词 (语音转文字)", () => { if (canTriggerBarAction()) handleSpeechRecognition(); });
  bar.appendChild(btnVideo);
  bar.appendChild(btnArea);
  bar.appendChild(btnSpeech);

  document.body.appendChild(bar);
  makeElementDraggable(bar, handle);
}

function createBarBtn(icon, tip, handler) {
  const btn = document.createElement("button");
  btn.className = "fbs-float-btn";
  btn.textContent = icon;
  const tooltip = document.createElement("span");
  tooltip.className = "fbs-tooltip";
  tooltip.textContent = tip;
  btn.appendChild(tooltip);
  btn.addEventListener("click", handler);
  return btn;
}

// ── 拖拽 ──────────────────────────────────────────────────────
function makeElementDraggable(elm, handle) {
  let pos2 = 0, pos4 = 0;
  handle.onmousedown = function(e) {
    e.preventDefault();
    pos4 = e.clientY;
    document.onmouseup   = () => { document.onmouseup = null; document.onmousemove = null; };
    document.onmousemove = function(ev) {
      ev.preventDefault();
      pos2 = pos4 - ev.clientY;
      pos4 = ev.clientY;
      const t = Math.max(10, Math.min(elm.offsetTop - pos2, window.innerHeight - 150));
      elm.style.top = t + "px";
    };
  };
}

// ── 视频查找 ──────────────────────────────────────────────────
function findActiveVideo() {
  const videos = Array.from(document.querySelectorAll("video"));
  if (!videos.length) return null;
  for (const v of videos) {
    const r = v.getBoundingClientRect();
    const inView = r.top >= -50 && r.bottom <= window.innerHeight + 50 && r.width > 0 && r.height > 0;
    if (inView && !v.paused) return v;
  }
  for (const v of videos) {
    if (!v.paused) return v;
  }
  return videos.reduce((best, v) => {
    const r = v.getBoundingClientRect();
    const a = r.width * r.height;
    const bestArea = best ? best.getBoundingClientRect().width * best.getBoundingClientRect().height : 0;
    return a > bestArea ? v : best;
  }, null);
}

// ── 页面标题 ──────────────────────────────────────────────────
function getPageTitle() {
  const sel = [
    "h1.ytd-video-primary-info-renderer",
    "yt-formatted-string.ytd-video-primary-info-renderer",
    "[data-e2e='browse-video-desc']",
    ".video-meta-title"
  ];
  for (const s of sel) {
    const el = document.querySelector(s);
    if (el && el.textContent.trim()) return el.textContent.trim();
  }
  return document.title || "截图";
}

// ── 视频语音缓存键 ────────────────────────────────────────────
function getVideoSpeechKey() {
  const url = window.location.href;
  const patterns = [
    /reels\/(\d+)/, /[?&]v=([\w-]+)/, /\/video\/(\d+)/,
    /\/reel\/([\w-]+)/, /\/p\/([\w-]+)/, /\/pin\/(\d+)/, /\/shorts\/([\w-]+)/
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return "stt_" + m[1];
  }
  const clean = url.split("?")[0].split("#")[0].replace(/\/$/, "");
  return "stt_" + clean.replace(/[^a-zA-Z0-9_-]/g, "_").substring(0, 100);
}

function requestConfigStatus() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: "getConfigStatus" }, (res) => {
      if (chrome.runtime.lastError || !res) {
        resolve({ success: false, hasGasUrl: false, hasSheetConfig: false, hasGroqKey: false, hasVisionKey: false });
        return;
      }
      resolve(res);
    });
  });
}

function sanitizeUrlForCache(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const vParam = u.searchParams.get("v");
    return vParam ? (u.origin + u.pathname + "?v=" + encodeURIComponent(vParam)) : (u.origin + u.pathname);
  } catch (e) {
    return "";
  }
}

function isSpeechCacheValid(entry) {
  if (!entry || typeof entry.text !== "string" || !entry.text) return false;
  if (!entry.time || typeof entry.time !== "number") return true;
  return (Date.now() - entry.time) < STT_CACHE_TTL_MS;
}

function saveSpeechCacheBounded(cacheKey, resultData) {
  chrome.storage.local.get(null, (all) => {
    const now = Date.now();
    const toRemove = [];
    const validEntries = [];

    Object.keys(all || {}).forEach((k) => {
      if (!k.startsWith("stt_") || k === cacheKey) return;
      const item = all[k];
      const ts = (item && typeof item.time === "number") ? item.time : 0;
      if (!ts || (now - ts) >= STT_CACHE_TTL_MS) {
        toRemove.push(k);
      } else {
        validEntries.push({ key: k, time: ts });
      }
    });

    if (validEntries.length >= STT_CACHE_MAX_ENTRIES) {
      validEntries.sort((a, b) => a.time - b.time);
      const excess = validEntries.length - STT_CACHE_MAX_ENTRIES + 1;
      for (let i = 0; i < excess; i++) {
        toRemove.push(validEntries[i].key);
      }
    }

    const doSave = () => chrome.storage.local.set({ [cacheKey]: resultData });
    if (toRemove.length > 0) {
      chrome.storage.local.remove(toRemove, doSave);
    } else {
      doSave();
    }
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror   = () => reject(new Error("读取音频数据失败"));
    reader.readAsDataURL(blob);
  });
}

function finishSpeechListeners(result, fromCache) {
  const listeners = fbsState.speechTask.listeners.slice();
  fbsState.speechTask.active = false;
  fbsState.speechTask.cacheKey = "";
  fbsState.speechTask.listeners = [];
  listeners.forEach((cb) => {
    try { cb(result, fromCache); } catch (e) {}
  });
}

// ── 统一获取或提取视频台词（单实例锁 + 复用进行中任务 + 分段转写防漏）──
function getOrExtractSpeech(callback, forceRefresh) {
  const cacheKey = getVideoSpeechKey();

  // 若同一视频正在提取中且非强制刷新：直接挂接回调，严禁重复录音或重复请求 Groq
  if (!forceRefresh && fbsState.speechTask.active && fbsState.speechTask.cacheKey === cacheKey) {
    fbsState.speechTask.listeners.push(callback);
    showToast("⏳ 当前视频台词正在提取中，完成后将自动填入...", "#1877f2");
    return;
  }

  // 若其他视频正在提取中，提示用户先等待或取消
  if (fbsState.speechTask.active) {
    showToast("⚠️ 正在提取另一段视频语音，请等待完成或先取消当前录制", "#d93025");
    callback(null, false);
    return;
  }

  chrome.storage.local.get([cacheKey, "speechDuration", "speechSpeed"], async (d) => {
    // 1. 已有未过期台词缓存直接复用
    if (!forceRefresh && d[cacheKey]) {
      if (isSpeechCacheValid(d[cacheKey])) {
        callback(d[cacheKey], true);
        return;
      }
      chrome.storage.local.remove(cacheKey);
    }

    // 2. 仅通过后台布尔状态检查 Groq Key 是否已配置（内容脚本绝不读取密钥本身）
    const cfgStatus = await requestConfigStatus();
    if (!cfgStatus || !cfgStatus.hasGroqKey) {
      showToast("⚠️ 请先在插件「🔍 OCR/AI」标签页填写 Groq Key", "#d93025");
      callback(null, false);
      return;
    }

    const video = findActiveVideo();
    if (!video) {
      showToast("⚠️ 未找到正在播放的视频，请先播放视频后重试", "#d93025");
      callback(null, false);
      return;
    }

    // 标记全局任务运行中
    fbsState.speechTask.active = true;
    fbsState.speechTask.cacheKey = cacheKey;
    fbsState.speechTask.listeners = [callback];

    // speechDuration === 0 或未设置 → 完整视频模式（上限 30 分钟防直播无限录）
    const rawDuration = d.speechDuration !== undefined ? parseInt(d.speechDuration, 10) : 0;
    const isFullVideoMode = (isNaN(rawDuration) || rawDuration <= 0);
    const maxSeconds = isFullVideoMode ? 1800 : rawDuration;

    const rawSpeed = parseFloat(d.speechSpeed);
    const preferredSpeed = [1, 1.5, 2].includes(rawSpeed) ? rawSpeed : 1.5;

    // 录音悬浮控制条（全部用 DOM 创建，避免 innerHTML）
    let recordBar = document.getElementById("fbs-record-bar");
    if (recordBar) recordBar.remove();
    recordBar = document.createElement("div");
    recordBar.id = "fbs-record-bar";

    const dot = document.createElement("div");
    dot.className = "fbs-record-dot";
    const statusText = document.createElement("span");
    statusText.id = "fbs-record-text";
    statusText.textContent = "🎙️ 正在准备提取视频语音...";

    const stopBtn = document.createElement("button");
    stopBtn.className = "fbs-record-btn-stop";
    stopBtn.textContent = "⏹️ 立即识别";

    const restartBtn = document.createElement("button");
    restartBtn.className = "fbs-record-btn-restart";
    restartBtn.textContent = "⏮️ 从头识别";

    const cancelBtn = document.createElement("button");
    cancelBtn.className = "fbs-record-btn-cancel";
    cancelBtn.textContent = "✖️ 取消";

    recordBar.appendChild(dot);
    recordBar.appendChild(statusText);
    recordBar.appendChild(stopBtn);
    recordBar.appendChild(restartBtn);
    recordBar.appendChild(cancelBtn);
    document.body.appendChild(recordBar);

    let isCancelled = false;
    let controls = { stop: null, restart: null };
    const speechReqId = makeRequestId("stt");

    cancelBtn.onclick = () => {
      isCancelled = true;
      chrome.runtime.sendMessage({ action: "cancelRequest", requestId: speechReqId });
      if (controls.stop) controls.stop(true);
      recordBar.remove();
      finishSpeechListeners(null, false);
    };

    stopBtn.onclick = () => {
      if (controls.stop) controls.stop(false);
    };

    restartBtn.onclick = () => {
      if (controls.restart) {
        controls.restart();
        showToast("⏮️ 已清空前段并从 00:00 重新开始录制", "#1877f2");
      }
    };

    try {
      const recResult = await recordVideoAudioSegments(
        video,
        { maxSeconds, isFullVideoMode, preferredSpeed },
        (progress) => {
          if (progress.buffering) {
            statusText.textContent = `⏸️ 视频暂停/缓冲中（已录 ${formatDurationMMSS(progress.coveredSec)}，暂不计入时长）`;
            return;
          }
          const totalLabel = progress.videoDuration > 0
            ? formatDurationMMSS(progress.videoDuration)
            : (isFullVideoMode ? "播完停止" : formatDurationMMSS(maxSeconds));
          const segTip = progress.segmentIndex > 1 ? ` · 第${progress.segmentIndex}段` : "";
          statusText.textContent =
            `🎙️ 提取语音 ${progress.speed}x (${formatDurationMMSS(progress.coveredSec)} / ${totalLabel}${segTip})`;
        },
        (ctrl) => { controls = ctrl; }
      );

      if (isCancelled) return;
      if (!recResult || !recResult.blobs || recResult.blobs.length === 0) {
        recordBar.remove();
        showToast("❌ 未录制到有效音频数据", "#d93025");
        finishSpeechListeners(null, false);
        return;
      }

      stopBtn.style.display = "none";
      restartBtn.style.display = "none";

      // 逐段送入 Groq Whisper 转写并完整拼接
      const textParts = [];
      let detectedLang = "";
      let routeUsed = "";
      const totalSegs = recResult.blobs.length;

      for (let i = 0; i < totalSegs; i++) {
        if (isCancelled) return;
        statusText.textContent = totalSegs > 1
          ? `🔄 正在识别第 ${i + 1}/${totalSegs} 段语音 (Groq Whisper)...`
          : "🔄 正在使用 Groq Whisper 转换台词...";

        const audioBase64 = await blobToDataUrl(recResult.blobs[i]);
        if (isCancelled) return;

        const sttRes = await new Promise((resolve) => {
          chrome.runtime.sendMessage({
            action: "transcribeAudio",
            audioBase64,
            mimeType: recResult.blobs[i].type || "audio/webm",
            requestId: speechReqId
          }, resolve);
        });

        if (isCancelled || (sttRes && sttRes.cancelled)) return;
        if (!sttRes || !sttRes.success) {
          recordBar.remove();
          showToast("❌ " + (sttRes?.error || "语音识别失败"), "#d93025");
          finishSpeechListeners(null, false);
          return;
        }
        if (sttRes.text) textParts.push(sttRes.text.trim());
        if (!detectedLang && sttRes.language) detectedLang = sttRes.language;
        if (!routeUsed && sttRes.routeUsed) routeUsed = sttRes.routeUsed;
      }

      const combinedText = textParts.join("\n").trim();
      if (!combinedText) {
        recordBar.remove();
        showToast("⚠️ 视频中未识别到清晰人声台词", "#d93025");
        finishSpeechListeners(null, false);
        return;
      }

      statusText.textContent = "🔄 正在完整翻译为中文（长文本自动分块防截断）...";
      const trRes = await new Promise((resolve) => {
        chrome.runtime.sendMessage({
          action: "translateText",
          text: combinedText,
          preserveParagraphs: true,
          requestId: speechReqId
        }, resolve);
      });

      if (isCancelled || (trRes && trRes.cancelled)) return;
      recordBar.remove();

      const zh = (trRes && trRes.success && trRes.zh) ? trRes.zh : "";
      const resultData = {
        text: combinedText,
        zh,
        language: detectedLang,
        coveredSec: Math.round(recResult.coveredSec || 0),
        videoDuration: Math.round(recResult.videoDuration || 0),
        segmentsCount: totalSegs,
        routeUsed: routeUsed || (trRes && trRes.routeUsed) || "",
        url: sanitizeUrlForCache(window.location.href),
        time: Date.now()
      };

      saveSpeechCacheBounded(cacheKey, resultData);
      finishSpeechListeners(resultData, false);
    } catch (err) {
      recordBar.remove();
      if (!isCancelled) {
        showToast("❌ 提取音频失败：" + (err && err.message ? err.message : String(err)), "#d93025");
      }
      finishSpeechListeners(null, false);
    }
  });
}

// ── 高可靠视频音频录制引擎（防缓冲误计时 / 真从头重录 / 循环短视频防重复 / 长视频自动分段）──
async function recordVideoAudioSegments(video, opts, onProgress, registerControls) {
  const maxSeconds      = opts.maxSeconds || 1800;
  const preferredSpeed  = opts.preferredSpeed || 1.5;

  const origMuted        = video.muted;
  const origPlaybackRate = video.playbackRate;
  const origVolume       = video.volume;

  let stream = null;
  try {
    if (video.captureStream) stream = video.captureStream();
    else if (video.mozCaptureStream) stream = video.mozCaptureStream();
  } catch (e) {}

  let audioStream = null;
  if (stream && stream.getAudioTracks().length > 0) {
    audioStream = new MediaStream(stream.getAudioTracks());
  }

  let isTabCapture = false;
  let tabAudioCtx  = null;
  if (!audioStream) {
    try {
      const resp = await new Promise((r) => chrome.runtime.sendMessage({ action: "getTabStreamId" }, r));
      if (resp && resp.success && resp.streamId) {
        const tabStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            mandatory: {
              chromeMediaSource: "tab",
              chromeMediaSourceId: resp.streamId
            }
          },
          video: false
        });
        if (tabStream && tabStream.getAudioTracks().length > 0) {
          audioStream = tabStream;
          isTabCapture = true;
          try {
            tabAudioCtx = new AudioContext();
            const src = tabAudioCtx.createMediaStreamSource(tabStream);
            src.connect(tabAudioCtx.destination);
          } catch (e) {}
        }
      }
    } catch (e) {}
  }

  if (!audioStream) {
    throw new Error("未能捕获到视频音轨，请确保视频正在播放并有声音");
  }

  const effectiveSpeed = isTabCapture ? 1 : preferredSpeed;
  if (!isTabCapture) {
    video.muted = true;
    video.volume = 0;
    video.playbackRate = effectiveSpeed;
  }

  const restoreVideo = () => {
    try {
      video.muted        = origMuted;
      video.playbackRate = origPlaybackRate;
      video.volume       = origVolume;
    } catch (e) {}
    try {
      if (tabAudioCtx && tabAudioCtx.state !== "closed") tabAudioCtx.close();
    } catch (e) {}
  };

  function pickRecorderOptions() {
    const candidates = [
      { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 32000 },
      { mimeType: "audio/webm", audioBitsPerSecond: 32000 },
      { mimeType: "audio/webm" },
      {}
    ];
    for (const c of candidates) {
      if (!c.mimeType || (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c.mimeType))) {
        return c;
      }
    }
    return {};
  }

  return new Promise((resolve, reject) => {
    const completedBlobs = [];
    const SEGMENT_WALL_LIMIT_SEC = 240; // 每 4 分钟实录（约 4~8 分钟视频，~1MB）切一次独立 WebM，兼顾完整头部与体积上限

    let recorder = null;
    let currentChunks = [];
    let segmentWallSec = 0;
    let coveredSec = 0;
    let lastMediaTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    let startedNearBeginning = (lastMediaTime < 2);
    let stopped = false;
    let cancelMode = false;
    let rotating = false;
    let restarting = false;
    let timer = null;

    const getVideoDuration = () => (Number.isFinite(video.duration) && video.duration > 0 && video.duration < 86400)
      ? video.duration
      : 0;

    function createAndStartRecorder() {
      currentChunks = [];
      segmentWallSec = 0;
      const recOpts = pickRecorderOptions();
      try {
        recorder = new MediaRecorder(audioStream, recOpts);
      } catch (e) {
        recorder = new MediaRecorder(audioStream);
      }
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) currentChunks.push(ev.data);
      };
      recorder.onerror = (err) => {
        cleanupAndReject(err instanceof Error ? err : new Error("音频录制器异常"));
      };
      recorder.onstop = () => {
        if (cancelMode) {
          cleanupTracks();
          resolve({ blobs: [], coveredSec: 0, videoDuration: getVideoDuration() });
          return;
        }
        if (restarting) {
          restarting = false;
          currentChunks = [];
          completedBlobs.length = 0;
          coveredSec = 0;
          lastMediaTime = 0;
          startedNearBeginning = true;
          try {
            createAndStartRecorder();
          } catch (e) {
            cleanupAndReject(e);
          }
          return;
        }
        if (currentChunks.length > 0) {
          completedBlobs.push(new Blob(currentChunks, { type: recorder.mimeType || "audio/webm" }));
        }
        if (rotating && !stopped) {
          rotating = false;
          try {
            createAndStartRecorder();
          } catch (e) {
            cleanupAndReject(e);
          }
          return;
        }
        cleanupTracks();
        resolve({
          blobs: completedBlobs,
          coveredSec,
          videoDuration: getVideoDuration()
        });
      };
      recorder.start(500);
    }

    function cleanupTracks() {
      video.removeEventListener("ended", onVideoEnded);
      if (timer) { clearInterval(timer); timer = null; }
      try { audioStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      restoreVideo();
    }

    function cleanupAndReject(err) {
      if (stopped) return;
      stopped = true;
      cleanupTracks();
      reject(err);
    }

    const stop = (isCancel) => {
      if (stopped) return;
      stopped = true;
      cancelMode = Boolean(isCancel);
      video.removeEventListener("ended", onVideoEnded);
      if (timer) { clearInterval(timer); timer = null; }
      restoreVideo();
      if (recorder && recorder.state !== "inactive") {
        try { recorder.stop(); } catch (e) {
          cleanupTracks();
          resolve({ blobs: completedBlobs, coveredSec, videoDuration: getVideoDuration() });
        }
      } else {
        cleanupTracks();
        resolve({ blobs: cancelMode ? [] : completedBlobs, coveredSec, videoDuration: getVideoDuration() });
      }
    };

    const restart = () => {
      if (stopped) return;
      restarting = true;
      video.currentTime = 0;
      if (!isTabCapture) {
        video.muted = true;
        video.volume = 0;
        video.playbackRate = effectiveSpeed;
      }
      video.play().catch(() => {});
      if (recorder && recorder.state !== "inactive") {
        try { recorder.stop(); } catch (e) { restarting = false; }
      } else {
        restarting = false;
        completedBlobs.length = 0;
        coveredSec = 0;
        lastMediaTime = 0;
        startedNearBeginning = true;
        createAndStartRecorder();
      }
    };

    const onVideoEnded = () => {
      stop(false);
    };

    if (registerControls) registerControls({ stop, restart });
    video.addEventListener("ended", onVideoEnded);

    try {
      createAndStartRecorder();
    } catch (err) {
      cleanupAndReject(new Error("浏览器不支持当前音频格式录制"));
      return;
    }

    if (video.paused) video.play().catch(() => {});

    const TICK_MS = 250;
    timer = setInterval(() => {
      if (stopped || restarting || rotating) return;

      const dur = getVideoDuration();
      const curTime = Number.isFinite(video.currentTime) ? video.currentTime : lastMediaTime;
      const isPlaying = !video.paused && !video.ended && video.readyState >= 3;

      // 检测循环播放短视频（Reels / TikTok / Shorts loop=true 不会触发 ended 事件）
      if (dur > 3 && lastMediaTime > dur - 2.0 && curTime < 1.5) {
        if (startedNearBeginning || coveredSec >= dur - 2.0) {
          stop(false);
          return;
        }
      }

      if (!isPlaying) {
        if (recorder && recorder.state === "recording") {
          try { recorder.pause(); } catch (e) {}
        }
        if (onProgress) {
          onProgress({
            coveredSec,
            videoDuration: dur,
            speed: effectiveSpeed,
            segmentIndex: completedBlobs.length + 1,
            buffering: true
          });
        }
        return;
      }

      if (recorder && recorder.state === "paused") {
        try { recorder.resume(); } catch (e) {}
      }

      // 保持目标倍速（部分播放器切画质时会重置 playbackRate）
      if (!isTabCapture && Math.abs(video.playbackRate - effectiveSpeed) > 0.05) {
        try { video.playbackRate = effectiveSpeed; } catch (e) {}
      }

      const deltaMedia = curTime - lastMediaTime;
      if (deltaMedia > 0 && deltaMedia < 3) {
        coveredSec += deltaMedia;
      } else {
        coveredSec += (TICK_MS / 1000) * effectiveSpeed;
      }
      lastMediaTime = curTime;
      segmentWallSec += (TICK_MS / 1000);

      if (onProgress) {
        onProgress({
          coveredSec,
          videoDuration: dur,
          speed: effectiveSpeed,
          segmentIndex: completedBlobs.length + 1,
          buffering: false
        });
      }

      // 到达上限时长：结束录制
      if (coveredSec >= maxSeconds) {
        stop(false);
        return;
      }

      // 超长视频每 4 分钟实录安全切换下一段独立 WebM
      if (segmentWallSec >= SEGMENT_WALL_LIMIT_SEC && recorder && recorder.state === "recording") {
        rotating = true;
        try { recorder.stop(); } catch (e) { rotating = false; }
      }
    }, TICK_MS);
  });
}

// ── 悬浮工具栏：提取台词点击 ──────────────────────────────────
function handleSpeechRecognition() {
  getOrExtractSpeech((result, fromCache) => {
    if (!result) return;
    showSpeechModal(result, fromCache);
  });
}

// ── 独立台词预览弹窗（安全 DOM 渲染防吞字/XSS + 大窗口/全屏）─────
function showSpeechModal(data, fromCache) {
  const existing = document.getElementById("fbs-speech-modal");
  if (existing) existing.remove();

  const modal = document.createElement("div");
  modal.id = "fbs-speech-modal";

  const LANG_MAP = {
    english: "🇺🇸 英语", spanish: "🇪🇸 西班牙语", french: "🇫🇷 法语", german: "🇩🇪 德语",
    italian: "🇮🇹 意大利语", portuguese: "🇧🇷 葡萄牙语", russian: "🇷🇺 俄语",
    japanese: "🇯🇵 日语", korean: "🇰🇷 韩语", chinese: "🇨🇳 中文",
    arabic: "🇸🇦 阿拉伯语", hindi: "🇮🇳 印地语", dutch: "🇳🇱 荷兰语",
    polish: "🇵🇱 波兰语", turkish: "🇹🇷 土耳其语", vietnamese: "🇻🇳 越南语",
    thai: "🇹🇭 泰语", indonesian: "🇮🇩 印度尼西亚语", malay: "🇲🇾 马来语",
    ukrainian: "🇺🇦 乌克兰语", swedish: "🇸🇪 瑞典语", danish: "🇩🇰 丹麦语",
    finnish: "🇫🇮 芬兰语", norwegian: "🇳🇴 挪威语", czech: "🇨🇿 捷克语",
    slovak: "🇸🇰 斯洛伐克语", romanian: "🇷🇴 罗马尼亚语", hungarian: "🇭🇺 匈牙利语",
    greek: "🇬🇷 希腊语", hebrew: "🇮🇱 希伯来语", persian: "🇮🇷 波斯语",
    urdu: "🇵🇰 乌尔都语", bengali: "🇧🇩 孟加拉语", tamil: "🇮🇳 泰米尔语",
    swahili: "🌍 斯瓦希里语", tagalog: "🇵🇭 菲律宾语", catalan: "🇪🇸 加泰罗尼亚语",
    croatian: "🇭🇷 克罗地亚语", serbian: "🇷🇸 塞尔维亚语", bulgarian: "🇧🇬 保加利亚语",
    lithuanian: "🇱🇹 立陶宛语", latvian: "🇱🇻 拉脱维亚语", estonian: "🇪🇪 爱沙尼亚语",
    slovenian: "🇸🇮 斯洛文尼亚语", afrikaans: "🇿🇦 南非荷兰语"
  };

  const langCode  = (data.language || "").toLowerCase().trim();
  const langLabel = LANG_MAP[langCode] || (langCode ? `🌐 ${langCode}` : "");
  const fullText  = (data.zh ? data.zh + "\n----------\n" : "") + (data.text || "");

  // Header
  const header = document.createElement("div");
  header.className = "fbs-speech-header";
  const titleSpan = document.createElement("span");
  titleSpan.textContent = "🎙️ 视频台词内容";

  const headerActions = document.createElement("div");
  headerActions.className = "fbs-modal-title-actions";

  const expandBtn = document.createElement("button");
  expandBtn.type = "button";
  expandBtn.className = "fbs-expand-btn";
  expandBtn.textContent = "⤢ 全屏预览";
  expandBtn.onclick = () => {
    const expanded = modal.classList.toggle("fbs-speech-expanded");
    expandBtn.textContent = expanded ? "⤡ 还原大小" : "⤢ 全屏预览";
  };

  const closeSpan = document.createElement("span");
  closeSpan.className = "fbs-modal-close";
  closeSpan.textContent = "×";
  closeSpan.onclick = () => modal.remove();

  headerActions.appendChild(expandBtn);
  headerActions.appendChild(closeSpan);
  header.appendChild(titleSpan);
  header.appendChild(headerActions);
  modal.appendChild(header);

  // Meta badges
  const metaBar = document.createElement("div");
  metaBar.className = "fbs-speech-meta-bar";

  const statusLbl = document.createElement("div");
  statusLbl.style.cssText = `font-size:12px;color:${fromCache ? "#24b263" : "#1877f2"};font-weight:600;`;
  statusLbl.textContent = fromCache ? "⚡ 已读取本地台词缓存（未重复调用 API）" : "✅ 语音提取与翻译完成";
  metaBar.appendChild(statusLbl);

  const badgesWrap = document.createElement("div");
  badgesWrap.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;";

  if (langLabel) {
    const b = document.createElement("span");
    b.className = "fbs-speech-badge";
    b.textContent = langLabel;
    badgesWrap.appendChild(b);
  }
  if (data.coveredSec > 0) {
    const b = document.createElement("span");
    b.className = "fbs-speech-badge";
    if (data.videoDuration > 0) {
      const complete = data.coveredSec >= data.videoDuration - 2;
      b.textContent = `${complete ? "✅ 完整" : "⏱️ 已录"} ${formatDurationMMSS(data.coveredSec)} / ${formatDurationMMSS(data.videoDuration)}`;
    } else {
      b.textContent = `⏱️ 已录 ${formatDurationMMSS(data.coveredSec)}`;
    }
    badgesWrap.appendChild(b);
  }
  const lenBadge = document.createElement("span");
  lenBadge.className = "fbs-speech-badge";
  lenBadge.textContent = `📝 ${fullText.length} 字`;
  badgesWrap.appendChild(lenBadge);

  if (data.routeUsed) {
    const rBadge = document.createElement("span");
    rBadge.className = "fbs-speech-badge";
    rBadge.textContent = `🛣️ ${data.routeUsed}`;
    badgesWrap.appendChild(rBadge);
  }
  metaBar.appendChild(badgesWrap);
  modal.appendChild(metaBar);

  // Safe content container (textContent prevents <...> tag loss and XSS)
  const contentBox = document.createElement("div");
  contentBox.className = "fbs-speech-content";

  if (data.zh) {
    const zhTitle = document.createElement("div");
    zhTitle.className = "fbs-speech-section-title";
    zhTitle.textContent = "🇨🇳 中文翻译：";
    const zhBody = document.createElement("div");
    zhBody.className = "fbs-speech-section-text";
    zhBody.textContent = data.zh;
    contentBox.appendChild(zhTitle);
    contentBox.appendChild(zhBody);
  }

  const origTitle = document.createElement("div");
  origTitle.className = "fbs-speech-section-title";
  origTitle.textContent = "🔤 原文台词：";
  const origBody = document.createElement("div");
  origBody.className = "fbs-speech-section-text";
  origBody.textContent = data.text || "";
  contentBox.appendChild(origTitle);
  contentBox.appendChild(origBody);
  modal.appendChild(contentBox);

  // Footer buttons
  const btnBar = document.createElement("div");
  btnBar.style.cssText = "display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;flex-shrink:0;";

  const copyAllBtn = document.createElement("button");
  copyAllBtn.className = "fbs-btn fbs-btn-sec";
  copyAllBtn.style.flex = "1";
  copyAllBtn.textContent = "📋 复制全部";
  copyAllBtn.onclick = () => {
    navigator.clipboard.writeText(fullText).then(() => showToast("📋 全部台词与翻译已复制"));
  };

  if (data.zh) {
    const copyZhBtn = document.createElement("button");
    copyZhBtn.className = "fbs-btn fbs-btn-sec";
    copyZhBtn.textContent = "📋 仅中文";
    copyZhBtn.onclick = () => {
      navigator.clipboard.writeText(data.zh).then(() => showToast("📋 中文翻译已复制"));
    };
    btnBar.appendChild(copyZhBtn);
  }

  const reBtn = document.createElement("button");
  reBtn.className = "fbs-btn fbs-btn-sec";
  reBtn.style.flex = "1";
  reBtn.textContent = "🔄 重新提取";
  reBtn.onclick = () => {
    const cacheKey = getVideoSpeechKey();
    chrome.storage.local.remove(cacheKey, () => {
      modal.remove();
      getOrExtractSpeech((result, fc) => {
        if (!result) return;
        showSpeechModal(result, fc);
      }, true);
    });
  };

  const doneBtn = document.createElement("button");
  doneBtn.className = "fbs-btn";
  doneBtn.style.flex = "1";
  doneBtn.textContent = "完成";
  doneBtn.onclick = () => modal.remove();

  btnBar.insertBefore(copyAllBtn, btnBar.firstChild);
  btnBar.appendChild(reBtn);
  btnBar.appendChild(doneBtn);
  modal.appendChild(btnBar);

  document.body.appendChild(modal);
}

// ── 高清大图灯箱预览 ──────────────────────────────────────────
function openImageLightbox(base64) {
  const existing = document.getElementById("fbs-lightbox");
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.id = "fbs-lightbox";

  const bigImg = document.createElement("img");
  bigImg.src = base64;
  bigImg.addEventListener("click", (e) => e.stopPropagation());

  const tip = document.createElement("div");
  tip.className = "fbs-lightbox-tip";
  tip.textContent = "🔍 高清截图预览 · 点击空白处或按 ESC 关闭";

  const onKeyDown = (e) => {
    if (e.key === "Escape") closeLightbox();
  };
  function closeLightbox() {
    document.removeEventListener("keydown", onKeyDown);
    overlay.remove();
  }

  overlay.addEventListener("click", closeLightbox);
  document.addEventListener("keydown", onKeyDown);
  overlay.appendChild(bigImg);
  overlay.appendChild(tip);
  document.body.appendChild(overlay);
}

// ── 视频截图 ──────────────────────────────────────────────────
function handleVideoCapture(isContinuous) {
  const video = findActiveVideo();
  if (!video) {
    showToast("⚠️ 未检测到视频，已切换为自由框选截图", "#d93025");
    handleAreaCapture(isContinuous);
    return;
  }
  const rect = video.getBoundingClientRect();
  captureAndShow({
    title: getPageTitle(),
    url: location.href,
    platform: detectPlatform().name,
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    vw: window.innerWidth,
    vh: window.innerHeight,
    isContinuous: Boolean(isContinuous)
  }, () => handleVideoCapture(true));
}

// ── 框选截图 ──────────────────────────────────────────────────
function handleAreaCapture(isContinuous) {
  const oldOverlay = document.getElementById("fbs-select-overlay");
  if (oldOverlay) oldOverlay.remove();

  const overlay = document.createElement("div");
  overlay.id = "fbs-select-overlay";
  const box = document.createElement("div");
  box.id = "fbs-select-box";
  overlay.appendChild(box);
  document.body.appendChild(overlay);

  let sx = 0, sy = 0, drawing = false;
  overlay.addEventListener("mousedown", (e) => {
    drawing = true;
    sx = e.clientX;
    sy = e.clientY;
    box.style.cssText = "display:block;left:" + sx + "px;top:" + sy + "px;width:0;height:0;";
  });
  overlay.addEventListener("mousemove", (e) => {
    if (!drawing) return;
    box.style.width  = Math.abs(e.clientX - sx) + "px";
    box.style.height = Math.abs(e.clientY - sy) + "px";
    box.style.left   = Math.min(e.clientX, sx) + "px";
    box.style.top    = Math.min(e.clientY, sy) + "px";
  });
  overlay.addEventListener("mouseup", (e) => {
    if (!drawing) return;
    drawing = false;
    const rect = {
      x: Math.min(sx, e.clientX),
      y: Math.min(sy, e.clientY),
      width: Math.abs(sx - e.clientX),
      height: Math.abs(sy - e.clientY)
    };
    overlay.remove();
    if (rect.width > 10 && rect.height > 10) {
      captureAndShow({
        title: getPageTitle(),
        url: location.href,
        platform: detectPlatform().name,
        rect,
        vw: window.innerWidth,
        vh: window.innerHeight,
        isContinuous: Boolean(isContinuous)
      }, () => handleAreaCapture(true));
    }
  });
}

// ── 截图裁剪（遇 Chrome 截图频控自动重试一次，失败时显示明确原因）──
function captureAndShow(info, captureAgain) {
  function attemptCapture(retryLeft) {
    chrome.runtime.sendMessage({ action: "captureTab" }, (res) => {
      const runtimeErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : "";
      if (!res || !res.success) {
        const errMsg = (res && res.error) || runtimeErr || "未知错误";
        if (retryLeft > 0 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(errMsg)) {
          setTimeout(() => attemptCapture(retryLeft - 1), 600);
          return;
        }
        showToast("❌ 截图失败：" + errMsg + "（如刚更新插件，请刷新页面重试）", "#d93025");
        return;
      }
      const img = new Image();
      img.src = res.dataUrl;
      img.onload = function() {
        const canvas = document.createElement("canvas");
        canvas.width  = Math.max(1, Math.round(info.rect.width));
        canvas.height = Math.max(1, Math.round(info.rect.height));
        const ctx = canvas.getContext("2d");
        const sx = img.width  / info.vw;
        const sy = img.height / info.vh;
        ctx.drawImage(
          img,
          info.rect.x * sx, info.rect.y * sy,
          info.rect.width * sx, info.rect.height * sy,
          0, 0, canvas.width, canvas.height
        );
        showSaveModal(canvas.toDataURL("image/jpeg", 0.9), info, captureAgain);
      };
      img.onerror = function() {
        showToast("❌ 截图图片解析失败，请重试", "#d93025");
      };
    });
  }
  setTimeout(() => attemptCapture(1), 200);
}

// ── Toast ─────────────────────────────────────────────────────
function showToast(text, color) {
  let t = document.getElementById("fbs-toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "fbs-toast";
    document.body.appendChild(t);
  }
  t.textContent = text;
  t.className = "fbs-toast-show";
  t.style.backgroundColor = color || "rgba(0,0,0,0.85)";
  if (window._fbsToast) clearTimeout(window._fbsToast);
  window._fbsToast = setTimeout(() => {
    t.className = "fbs-toast-hide";
    setTimeout(() => { if (t.parentNode) t.remove(); }, 400);
  }, 3200);
}

// ── 保存弹窗（大预览图 + 灯箱 + 三档重要度 + 大内容框 + OCR 防频繁队列保护）──
function showSaveModal(base64, info, captureAgain) {
  // 关闭旧弹窗并取消旧弹窗尚未完成的 OCR / 翻译请求，避免并发触发 429
  if (typeof fbsState.activeModalCleanup === "function") {
    fbsState.activeModalCleanup();
    fbsState.activeModalCleanup = null;
  }
  const existing = document.getElementById("fbs-modal");
  if (existing) existing.remove();

  let modalClosed = false;
  let ocrDebounceTimer = null;
  let activeOcrReqId = "";
  let selectedImportance = "normal"; // normal | important | mustsee

  const modal = document.createElement("div");
  modal.id = "fbs-modal";

  function closeModalAndCleanup() {
    if (modalClosed) return;
    modalClosed = true;
    if (ocrDebounceTimer) {
      clearTimeout(ocrDebounceTimer);
      ocrDebounceTimer = null;
    }
    if (activeOcrReqId) {
      chrome.runtime.sendMessage({ action: "cancelRequest", requestId: activeOcrReqId });
      activeOcrReqId = "";
    }
    if (modal.parentNode) modal.remove();
  }
  fbsState.activeModalCleanup = closeModalAndCleanup;

  // ── 标题栏（含一键展开大窗按钮）──
  const titleBar = document.createElement("div");
  titleBar.className = "fbs-modal-title";

  const titleSpan = document.createElement("span");
  titleSpan.textContent = "💡 截图保存 · " + (info.platform || "Web");

  const titleActions = document.createElement("div");
  titleActions.className = "fbs-modal-title-actions";

  const expandBtn = document.createElement("button");
  expandBtn.type = "button";
  expandBtn.className = "fbs-expand-btn";
  expandBtn.textContent = "⤢ 放大视图";
  expandBtn.addEventListener("click", () => {
    const expanded = modal.classList.toggle("fbs-modal-expanded");
    expandBtn.textContent = expanded ? "⤡ 还原大小" : "⤢ 放大视图";
  });

  const closeBtn = document.createElement("span");
  closeBtn.className = "fbs-modal-close";
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", closeModalAndCleanup);

  titleActions.appendChild(expandBtn);
  titleActions.appendChild(closeBtn);
  titleBar.appendChild(titleSpan);
  titleBar.appendChild(titleActions);
  modal.appendChild(titleBar);

  // ── 可滚动主体区 ──
  const bodyWrap = document.createElement("div");
  bodyWrap.className = "fbs-modal-body";

  // 预览图（点击可看全屏高清大图）
  const preview = document.createElement("div");
  preview.className = "fbs-preview-container";
  const img = document.createElement("img");
  img.className = "fbs-preview-img";
  img.src = base64;
  const zoomHint = document.createElement("div");
  zoomHint.className = "fbs-preview-zoom-hint";
  zoomHint.textContent = "🔍 点击看大图";
  preview.appendChild(img);
  preview.appendChild(zoomHint);
  preview.addEventListener("click", () => openImageLightbox(base64));
  bodyWrap.appendChild(preview);

  // 分类选择
  const catLabel = document.createElement("div");
  catLabel.className = "fbs-label";
  catLabel.textContent = "选择类别";
  bodyWrap.appendChild(catLabel);

  const catRow = document.createElement("div");
  catRow.style.cssText = "display:flex;gap:6px;margin-bottom:10px;";
  const selectCat = document.createElement("select");
  selectCat.className = "fbs-input";
  selectCat.style.cssText = "margin-bottom:0!important;flex:1;";
  const addCatInline = document.createElement("button");
  addCatInline.type = "button";
  addCatInline.className = "fbs-btn fbs-btn-sec";
  addCatInline.style.cssText = "padding:0 12px!important;";
  addCatInline.textContent = "+";
  catRow.appendChild(selectCat);
  catRow.appendChild(addCatInline);
  bodyWrap.appendChild(catRow);

  // ── 快捷三档重要度标记（位于灵感边框正上方）──
  const impWrap = document.createElement("div");
  impWrap.className = "fbs-importance-wrap";
  const impTitle = document.createElement("span");
  impTitle.className = "fbs-importance-title";
  impTitle.textContent = "🏷️ 表格高亮标记";
  const impGroup = document.createElement("div");
  impGroup.className = "fbs-importance-group";

  const notesText = document.createElement("textarea");
  notesText.className = "fbs-input fbs-notes-area";
  notesText.rows = 8;
  notesText.placeholder = "写点灵感，或等待 OCR / 视频台词自动填入（右下角可拖拽拉大）...";

  const impOptions = [
    { level: "normal",    label: "⚪ 一般" },
    { level: "important", label: "⭐ 重要" },
    { level: "mustsee",   label: "🔥 必看" }
  ];
  const impButtons = [];

  function setImportance(level) {
    selectedImportance = level;
    impButtons.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.level === level);
    });
    notesText.classList.remove("fbs-notes-important", "fbs-notes-mustsee");
    if (level === "important") notesText.classList.add("fbs-notes-important");
    else if (level === "mustsee") notesText.classList.add("fbs-notes-mustsee");
  }

  impOptions.forEach((opt) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "fbs-imp-btn" + (opt.level === "normal" ? " active" : "");
    b.dataset.level = opt.level;
    b.textContent = opt.label;
    b.addEventListener("click", () => setImportance(opt.level));
    impButtons.push(b);
    impGroup.appendChild(b);
  });
  impWrap.appendChild(impTitle);
  impWrap.appendChild(impGroup);
  bodyWrap.appendChild(impWrap);

  // 随手记/内容框标签与字数统计
  const notesLabel = document.createElement("div");
  notesLabel.className = "fbs-label";
  notesLabel.textContent = "📝 随手记 / 识别内容";

  const notesMeta = document.createElement("div");
  notesMeta.className = "fbs-notes-meta";
  const charCountSpan = document.createElement("span");
  charCountSpan.textContent = "0 字 · 右下角可拖拽调高";
  const updateCharCount = () => {
    const len = notesText.value.length;
    charCountSpan.textContent = `${len} 字 · 右下角可拖拽调高`;
  };
  notesText.addEventListener("input", updateCharCount);

  const miniActions = document.createElement("div");
  miniActions.className = "fbs-notes-mini-actions";
  const copyNotesBtn = document.createElement("button");
  copyNotesBtn.type = "button";
  copyNotesBtn.className = "fbs-mini-btn";
  copyNotesBtn.textContent = "📋 复制";
  copyNotesBtn.addEventListener("click", () => {
    if (!notesText.value.trim()) { showToast("⚠️ 内容框为空"); return; }
    navigator.clipboard.writeText(notesText.value).then(() => showToast("📋 内容已复制"));
  });
  const clearNotesBtn = document.createElement("button");
  clearNotesBtn.type = "button";
  clearNotesBtn.className = "fbs-mini-btn";
  clearNotesBtn.textContent = "🗑️ 清空";
  clearNotesBtn.addEventListener("click", () => {
    notesText.value = "";
    updateCharCount();
  });
  miniActions.appendChild(copyNotesBtn);
  miniActions.appendChild(clearNotesBtn);
  notesMeta.appendChild(charCountSpan);
  notesMeta.appendChild(miniActions);

  // OCR 识别开关行
  const ocrRow = document.createElement("div");
  ocrRow.style.cssText = "display:flex;align-items:center;gap:8px;margin-bottom:8px;";
  const ocrCheck = document.createElement("input");
  ocrCheck.type = "checkbox";
  ocrCheck.id = "fbs-ocr-check";
  ocrCheck.style.cssText = "width:15px;height:15px;cursor:pointer;accent-color:#1877f2;flex-shrink:0;";
  const ocrLbl = document.createElement("label");
  ocrLbl.htmlFor = "fbs-ocr-check";
  ocrLbl.style.cssText = "font-size:12px;color:#1c1e21;cursor:pointer;flex:1;";
  ocrLbl.textContent = "🔍 识别图片文字（自动填入下方内容框）";
  const ocrSpin = document.createElement("span");
  ocrSpin.style.cssText = "font-size:11px;color:#1877f2;display:none;";
  ocrSpin.textContent = "排队识别中...";
  ocrRow.appendChild(ocrCheck);
  ocrRow.appendChild(ocrLbl);
  ocrRow.appendChild(ocrSpin);

  // ── 底部固定按钮区 ──
  const footerWrap = document.createElement("div");
  footerWrap.className = "fbs-modal-footer";

  const btnRow = document.createElement("div");
  btnRow.className = "fbs-btn-row";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "fbs-btn fbs-btn-sec";
  cancelBtn.textContent = "取消";
  cancelBtn.addEventListener("click", closeModalAndCleanup);

  const continueBtn = document.createElement("button");
  continueBtn.type = "button";
  continueBtn.className = "fbs-btn fbs-btn-green";
  continueBtn.textContent = "💾 保存并继续截图";

  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "fbs-btn";
  submitBtn.textContent = "上传";

  btnRow.appendChild(cancelBtn);
  btnRow.appendChild(continueBtn);
  btnRow.appendChild(submitBtn);

  const stateDiv = document.createElement("div");
  stateDiv.id = "fbs-state";

  footerWrap.appendChild(btnRow);
  footerWrap.appendChild(stateDiv);

  modal.appendChild(bodyWrap);
  modal.appendChild(footerWrap);

  // 加载非敏感界面配置并填充主体区（绝不读取任何 API Key 或凭据）
  chrome.storage.local.get([
    "optNotes", "categories", "lastSelectedCategory", "catDateMode",
    "ocrUsed", "ocrLimit", "ocrMonth", "ocrAutoCheck",
    "ocrSkipInContinuous"
  ], (data) => {
    if (modalClosed) return;

    if (data.optNotes !== false) {
      bodyWrap.appendChild(notesLabel);

      const now = new Date();
      const monthKey = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
      const used  = (data.ocrMonth === monthKey) ? (data.ocrUsed || 0) : 0;
      const limit = data.ocrLimit || 25000;
      const imgFp = computeImageFingerprint(base64);

      if (used < limit) {
        bodyWrap.appendChild(ocrRow);

        function runOcrFlow() {
          if (modalClosed || !ocrCheck.checked) return;

          // 命中同图缓存：0 请求直接秒填
          const cached = fbsState.ocrCache.get(imgFp);
          if (cached) {
            notesText.value = cached.zh ? (cached.zh + "\n----------\n" + cached.text) : cached.text;
            updateCharCount();
            ocrLbl.textContent = cached.empty
              ? "🔍 未识别到文字（缓存）"
              : "⚡ 已命中同图缓存（0 次消耗）";
            return;
          }

          if (activeOcrReqId) {
            chrome.runtime.sendMessage({ action: "cancelRequest", requestId: activeOcrReqId });
          }
          const reqId = makeRequestId("ocr");
          activeOcrReqId = reqId;

          ocrSpin.style.display = "inline";
          ocrSpin.textContent = "队列识别中...";
          ocrCheck.disabled = true;

          chrome.runtime.sendMessage({
            action: "recognizeText",
            imageBase64: base64,
            requestId: reqId
          }, (res) => {
            if (modalClosed || activeOcrReqId !== reqId) return;
            ocrSpin.style.display = "none";
            ocrCheck.disabled = false;

            if (res && res.cancelled) return;

            if (res && res.success) {
              if (res.empty) {
                rememberOcrCache(imgFp, { empty: true, text: "", zh: "" });
                ocrLbl.textContent = "🔍 未识别到文字";
              } else {
                notesText.value = res.text;
                updateCharCount();
                ocrLbl.textContent = "🔄 正在翻译中...";
                chrome.runtime.sendMessage({
                  action: "translateText",
                  text: res.text,
                  requestId: reqId
                }, (tr) => {
                  if (modalClosed || activeOcrReqId !== reqId) return;
                  if (tr && tr.cancelled) return;
                  if (tr && tr.success && tr.zh) {
                    notesText.value = tr.zh + "\n----------\n" + res.text;
                    updateCharCount();
                    rememberOcrCache(imgFp, { text: res.text, zh: tr.zh, ocrRemain: res.ocrRemain });
                    ocrLbl.textContent = "✅ 识别+翻译完成（本月剩余 " + res.ocrRemain + " 次）";
                  } else {
                    rememberOcrCache(imgFp, { text: res.text, zh: "", ocrRemain: res.ocrRemain });
                    ocrLbl.textContent = "✅ 识别完成（本月剩余 " + res.ocrRemain + " 次）";
                  }
                });
              }
            } else {
              ocrLbl.textContent = "❌ " + (res?.error || "识别失败");
              ocrCheck.checked = false;
            }
          });
        }

        ocrCheck.addEventListener("change", () => {
          if (ocrDebounceTimer) {
            clearTimeout(ocrDebounceTimer);
            ocrDebounceTimer = null;
          }
          if (!ocrCheck.checked) {
            if (activeOcrReqId) {
              chrome.runtime.sendMessage({ action: "cancelRequest", requestId: activeOcrReqId });
              activeOcrReqId = "";
            }
            ocrSpin.style.display = "none";
            ocrLbl.textContent = "🔍 识别图片文字（自动填入下方内容框）";
            return;
          }
          runOcrFlow();
        });

        // 自动 OCR：默认开启（可在「选项」关闭），并受「连截暂停」+ 600ms 防抖与同图缓存保护
        const skipContOcr = (data.ocrSkipInContinuous !== false);
        const shouldAutoOcr = (data.ocrAutoCheck !== false) && !(info.isContinuous && skipContOcr);

        if (shouldAutoOcr) {
          ocrCheck.checked = true;
          if (fbsState.ocrCache.has(imgFp)) {
            runOcrFlow();
          } else {
            ocrLbl.textContent = "⏳ 准备自动识别文字...";
            ocrDebounceTimer = setTimeout(() => {
              ocrDebounceTimer = null;
              runOcrFlow();
            }, 600);
          }
        } else if (info.isContinuous && skipContOcr) {
          ocrLbl.textContent = "🔍 连截模式已暂停自动 OCR（需要时手动勾选）";
        }
      } else {
        const tip = document.createElement("div");
        tip.style.cssText = "font-size:11px;color:#d93025;margin-bottom:6px;";
        tip.textContent = "⚠️ 本月 OCR 额度已用完（" + used + "/" + limit + " 次）";
        bodyWrap.appendChild(tip);
      }

      // 视频台词快捷填入行（直接读取链接已有缓存，或挂接正在进行的提取任务）
      const speechBar = document.createElement("div");
      speechBar.style.cssText = "display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;";
      const speechBtn = document.createElement("button");
      speechBtn.type = "button";
      speechBtn.style.cssText = "font-size:11.5px;padding:4px 11px;border-radius:14px;cursor:pointer;background:#f0f2f5;border:1px solid #ccd0d5;color:#1c1e21;display:flex;align-items:center;gap:4px;";
      speechBtn.textContent = "🎙️ 提取视频台词（语音转文字）";

      const currentSpeechKey = getVideoSpeechKey();
      if (fbsState.speechTask.active && fbsState.speechTask.cacheKey === currentSpeechKey) {
        speechBtn.textContent = "⏳ 台词提取中（点击订阅自动填入）";
        speechBtn.style.background = "#e7f3ff";
        speechBtn.style.borderColor = "#1877f2";
        speechBtn.style.color = "#1877f2";
      } else {
        chrome.storage.local.get([currentSpeechKey], (scData) => {
          if (modalClosed) return;
          if (scData && isSpeechCacheValid(scData[currentSpeechKey])) {
            speechBtn.textContent = "⚡ 填入已缓存台词（免提取）";
            speechBtn.style.background = "#e7f8ee";
            speechBtn.style.borderColor = "#24b263";
            speechBtn.style.color = "#1e9651";
            speechBtn.style.fontWeight = "bold";
          }
        });
      }

      speechBtn.addEventListener("click", () => {
        speechBtn.disabled = true;
        const origText = speechBtn.textContent;
        speechBtn.textContent = "⏳ 正在提取/等待台词...";
        getOrExtractSpeech((res, fromCache) => {
          if (modalClosed) return;
          speechBtn.disabled = false;
          if (res) {
            speechBtn.textContent = "✅ 已填入台词";
            speechBtn.style.background = "#e7f8ee";
            speechBtn.style.borderColor = "#24b263";
            speechBtn.style.color = "#1e9651";
            const formatted = (res.zh ? res.zh + "\n----------\n" : "") + res.text;
            if (notesText.value.trim()) {
              notesText.value += "\n\n" + formatted;
            } else {
              notesText.value = formatted;
            }
            updateCharCount();
            showToast(fromCache ? "⚡ 已直接填入缓存台词" : "✅ 语音提取并填入完成");
          } else {
            speechBtn.textContent = origText;
          }
        });
      });

      speechBar.appendChild(speechBtn);
      bodyWrap.appendChild(speechBar);

      bodyWrap.appendChild(notesText);
      bodyWrap.appendChild(notesMeta);
    }

    document.body.appendChild(modal);

    // ── 加载分类下拉（统一采用本地时区今日日期）───────────────
    const todayStr = getLocalTodayStr();
    const useDateMode = data.catDateMode !== false;

    const todayOpt = document.createElement("option");
    todayOpt.value = todayStr;
    todayOpt.textContent = "📅 " + todayStr + "（今天）";

    const list = data.categories || ["默认", "灵感素材", "竞品分析", "视频剪辑"];

    if (useDateMode) {
      selectCat.appendChild(todayOpt);
      list.filter((c) => c !== todayStr).forEach((c) => {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        selectCat.appendChild(opt);
      });
      selectCat.value = todayStr;
    } else {
      list.forEach((c) => {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        selectCat.appendChild(opt);
      });
      if (!list.includes(todayStr)) {
        selectCat.appendChild(todayOpt);
      }
      if (data.lastSelectedCategory && [...selectCat.options].some((o) => o.value === data.lastSelectedCategory)) {
        selectCat.value = data.lastSelectedCategory;
      }
    }

    selectCat.addEventListener("change", () => {
      chrome.storage.local.set({ lastSelectedCategory: selectCat.value });
    });

    addCatInline.addEventListener("click", () => {
      const val = prompt("请输入新分类名称：");
      if (!val || !val.trim()) return;
      const trimmed = val.trim();
      chrome.storage.local.get(["categories"], (d) => {
        const l = d.categories || [];
        if (!l.includes(trimmed)) l.push(trimmed);
        chrome.storage.local.set({ categories: l, lastSelectedCategory: trimmed }, () => {
          const o = document.createElement("option");
          o.value = trimmed;
          o.textContent = trimmed;
          selectCat.insertBefore(o, useDateMode ? selectCat.options[1] : selectCat.options[0]);
          selectCat.value = trimmed;
        });
      });
    });
  });

  // ── 构建上传 Payload（GAS 链接、服务账号与表格配置由后台直接读取）──
  function buildPayload(cb) {
    Promise.all([
      requestConfigStatus(),
      new Promise((resolve) => chrome.storage.local.get(["optNotes"], (d) => resolve(d || {})))
    ]).then(([status, cfg]) => {
      if (!status || !status.hasGasUrl) {
        cb(null, "❌ 请在插件弹窗「⚙️ 配置」填写有效的 GAS 部署链接 (https://script.google.com/macros/s/.../exec)");
        return;
      }
      if (!status.hasSheetConfig) {
        cb(null, "❌ 请在插件弹窗「⚙️ 配置」填写表格和网盘 ID");
        return;
      }

      const dateStr = getLocalTodayStr();

      let videoId = "";
      const patterns = [
        /reels\/(\d+)/, /[?&]v=([\w-]+)/, /\/video\/(\d+)/,
        /\/reel\/([\w-]+)/, /\/p\/([\w-]+)/, /\/pin\/(\d+)/, /\/shorts\/([\w-]+)/
      ];
      for (const p of patterns) {
        const m = info.url.match(p);
        if (m) { videoId = m[1]; break; }
      }
      if (!videoId) {
        let hash = 0;
        for (let i = 0; i < info.url.length; i++) {
          hash = (hash << 5) - hash + info.url.charCodeAt(i);
          hash |= 0;
        }
        videoId = "id_" + Math.abs(hash);
      }

      const cleanTitle = (info.title || "截图").replace(/[^a-zA-Z0-9\u4e00-\u9fa5\s_-]/g, "").substring(0, 30).trim();
      const folderName = "[" + videoId + "] " + cleanTitle;

      cb({
        imgBase64:  base64,
        videoUrl:   info.url,
        videoTitle: info.title,
        platform:   info.platform || "Web",
        date:       dateStr,
        category:   selectCat.value,
        notes:      (cfg.optNotes !== false) ? notesText.value.trim() : "",
        importance: selectedImportance,
        folderName
      }, null);
    });
  }

  function doUpload(payload, onSuccess, onFail) {
    chrome.runtime.sendMessage({ action: "uploadToGAS", payload }, (res) => {
      if (chrome.runtime.lastError) {
        onFail(chrome.runtime.lastError.message || "后台通信失败");
        return;
      }
      if (res && (res.status === "success" || res.success)) onSuccess();
      else onFail(res?.message || res?.error || "上传失败，请检查配置");
    });
  }

  submitBtn.addEventListener("click", () => {
    stateDiv.style.display = "block";
    stateDiv.style.color   = "#1877f2";
    stateDiv.textContent   = "⏳ 正在上传到谷歌网盘...";
    submitBtn.disabled = true;
    continueBtn.disabled = true;

    buildPayload((payload, err) => {
      if (err) {
        stateDiv.style.color = "#d93025";
        stateDiv.textContent = err;
        submitBtn.disabled = false;
        continueBtn.disabled = false;
        return;
      }
      doUpload(
        payload,
        () => {
          stateDiv.style.color = "#137333";
          stateDiv.textContent = "✅ 上传成功！";
          submitBtn.disabled = false;
          continueBtn.disabled = false;
        },
        (e) => {
          stateDiv.style.color = "#d93025";
          stateDiv.textContent = "❌ " + e;
          submitBtn.disabled = false;
          continueBtn.disabled = false;
        }
      );
    });
  });

  continueBtn.addEventListener("click", () => {
    buildPayload((payload, err) => {
      if (err) {
        showToast(err, "#d93025");
        return;
      }
      closeModalAndCleanup();
      showToast("📤 后台上传中...", "#1877f2");
      doUpload(
        payload,
        () => showToast("✅ 上传成功！", "#24b263"),
        (e) => showToast("❌ " + e, "#d93025")
      );
      if (captureAgain) captureAgain();
    });
  });
}
