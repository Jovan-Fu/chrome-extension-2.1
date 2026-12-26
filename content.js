// ============================================================
//  智能截图助手 Pro v2.4.1 — 页面交互与视频音频引擎（零密钥暴露加固版）
// ============================================================

const STT_CACHE_MAX_ENTRIES = 30;
const STT_CACHE_TTL_MS      = 7 * 24 * 60 * 60 * 1000; // 7 天过期
const DEFAULT_CATEGORIES    = ["默认", "灵感素材", "竞品分析", "视频剪辑"];

if (!window.fbsHasRun) {
  window.fbsHasRun = true;
  initScreenshotTool();
}

// ── 全局防并发状态与轻量缓存 ──────────────────────────────────
const fbsState = {
  lastActionTime: 0,
  activeModalCleanup: null,
  activeLightboxCleanup: null,
  ocrCache: new Map(), // imgFingerprint -> { text, zh, ocrRemain }
  speechTask: {
    active: false,
    token: 0,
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

// ── 拖拽（使用 addEventListener，避免覆盖宿主网页全局 mouse 事件）────────
function makeElementDraggable(elm, handle) {
  let pos2 = 0, pos4 = 0;
  handle.addEventListener("mousedown", function(e) {
    e.preventDefault();
    pos4 = e.clientY;
    const onMove = (ev) => {
      ev.preventDefault();
      pos2 = pos4 - ev.clientY;
      pos4 = ev.clientY;
      const t = Math.max(10, Math.min(elm.offsetTop - pos2, window.innerHeight - 150));
      elm.style.top = t + "px";
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// ── 视频查找（视口真实可见交集面积 + 屏幕居中优先，严禁抓取屏幕外预加载视频）──
function findActiveVideo() {
  const videos = Array.from(document.querySelectorAll("video"));
  if (!videos.length) return null;

  const vw = window.innerWidth || document.documentElement.clientWidth || 1;
  const vh = window.innerHeight || document.documentElement.clientHeight || 1;
  const cx = vw / 2;
  const cy = vh / 2;

  let bestVideo = null;
  let bestScore = -1;

  for (const v of videos) {
    const r = v.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) continue;

    // 过滤隐藏或透明的占位/预加载视频
    try {
      const style = window.getComputedStyle(v);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
        continue;
      }
    } catch (e) {}

    // 计算视频在浏览器视口内的真实可见交集面积
    const visLeft   = Math.max(0, r.left);
    const visRight  = Math.min(vw, r.right);
    const visTop    = Math.max(0, r.top);
    const visBottom = Math.min(vh, r.bottom);
    const visW = Math.max(0, visRight - visLeft);
    const visH = Math.max(0, visBottom - visTop);
    const visArea = visW * visH;
    if (visArea <= 0) continue; // 彻底排除屏幕外预加载视频

    const totalArea = Math.max(1, r.width * r.height);
    const visibleRatio = visArea / totalArea;
    if (visibleRatio < 0.15) continue; // 至少 15% 画面在视口内才算当前可见视频

    const vCx = (visLeft + visRight) / 2;
    const vCy = (visTop + visBottom) / 2;
    const distNorm = Math.hypot(vCx - cx, vCy - cy) / Math.hypot(cx, cy);
    const centerBonus = Math.max(0, 1 - distNorm);

    const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
    const hasSrc = Boolean(v.currentSrc || v.src || v.readyState >= 1);
    const areaFraction = Math.min(visArea / (vw * vh), 1);

    // 综合权重：正在播放按视口面积加权（防角落静音小广告抢占主视频），结合可见占比与居中度
    const score =
      (isPlaying ? (220 + areaFraction * 780) : 0) +
      (hasSrc ? 100 : 0) +
      visibleRatio * 300 +
      centerBonus * 250 +
      areaFraction * 260;

    if (score > bestScore) {
      bestScore = score;
      bestVideo = v;
    }
  }

  return bestVideo;
}

// ── 四平台互动数据自动提取（Facebook / YouTube / TikTok / Instagram）──
function formatCompactNumber(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1e8) return (n / 1e8).toFixed(n >= 1e9 ? 1 : 2).replace(/\.0+$/, "") + "亿";
  if (n >= 1e4) return (n / 1e4).toFixed(n >= 1e5 ? 1 : 1).replace(/\.0$/, "") + "万";
  return n.toLocaleString("en-US");
}

const METRIC_UNIT_RE_SRC = "(?:mil|mio|rb|jt|тыс|млн|천|만|[KkMmBb万萬億亿千])(?![a-zA-Z\\u00C0-\\u024F])";
const METRIC_TOKEN_RE    = new RegExp("(\\d+(?:[.,]\\d+|\\s\\d{3})*(?:\\s*" + METRIC_UNIT_RE_SRC + ")?)", "i");
const PURE_COUNT_RE      = new RegExp("^\\d+(?:[.,]\\d+|\\s\\d{3})*(?:\\s*" + METRIC_UNIT_RE_SRC + ")?$", "i");

function normalizeMetricToken(raw) {
  if (raw == null) return "";
  let s = String(raw).replace(/\u00a0/g, " ").trim();
  if (!s) return "";
  // 排除独立时间格式（如 00:36）或日期格式（如 2026-12-19），并剔除句中嵌入的时间/日期
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(s) || /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(s)) return "";
  s = s.replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ").replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ").trim();
  if (!s) return "";
  const m = s.match(METRIC_TOKEN_RE);
  if (!m || !m[1]) return "";
  const tok = m[1].replace(/\s+([KkMmBb万萬億亿千])(?![a-zA-Z\u00C0-\u024F])/g, "$1").trim();
  if (!/\d/.test(tok)) return "";
  return tok;
}

function isPureCountText(str) {
  const s = (str || "").replace(/\u00a0/g, " ").trim();
  if (!s || s.length > 22) return false;
  if (/^\d{1,2}:\d{2}/.test(s) || /^\d{4}[-/.]/.test(s)) return false;
  return PURE_COUNT_RE.test(s);
}

function formatMetricsSummary(m) {
  if (!m || typeof m !== "object") return "";
  const parts = [];
  if (m.views && m.views.trim())    parts.push("▶️ 播放 " + m.views.trim());
  if (m.likes && m.likes.trim())    parts.push("👍 赞 " + m.likes.trim());
  if (m.comments && m.comments.trim()) parts.push("💬 评 " + m.comments.trim());
  if (m.shares && m.shares.trim())  parts.push("↗️ 转 " + m.shares.trim());
  return parts.length ? ("📊 " + parts.join(" · ")) : "";
}

function countVisibleVideosIn(el) {
  if (!el || !el.querySelectorAll) return 0;
  const vw = window.innerWidth || document.documentElement.clientWidth || 1;
  const vh = window.innerHeight || document.documentElement.clientHeight || 1;
  let cnt = 0;
  const vids = el.querySelectorAll("video");
  for (const v of vids) {
    const r = v.getBoundingClientRect ? v.getBoundingClientRect() : { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    if (r.width < 40 || r.height < 40) continue;
    const visW = Math.min(vw, r.right) - Math.max(0, r.left);
    const visH = Math.min(vh, r.bottom) - Math.max(0, r.top);
    if (visW > 0 && visH > 0) cnt++;
  }
  return cnt;
}

function findScopedVideoContainer(video, selectorHint) {
  if (video && video.closest && selectorHint) {
    const direct = video.closest(selectorHint);
    if (direct && countVisibleVideosIn(direct) <= 2) return direct;
  }
  let cur = video ? video.parentElement : null;
  let best = cur || document;
  // FB Reels / IG Reels 的 <video> 与右侧互动栏常相隔 14~20 层容器
  for (let depth = 0; depth < 22 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
    const visVids = countVisibleVideosIn(cur);
    if (visVids > 2) break;
    best = cur;
    cur = cur.parentElement;
  }
  return best || document;
}

function readAdjacentCountNearButton(btn) {
  if (!btn) return "";
  // 1. 自身文本内是否含纯数字/数量
  const ownText = (btn.textContent || "").trim();
  if (ownText && isPureCountText(ownText)) return normalizeMetricToken(ownText);

  // 2. 自身内部的子 span / div
  if (btn.querySelectorAll) {
    const spans = btn.querySelectorAll("span, div");
    for (const sp of spans) {
      const t = (sp.textContent || "").trim();
      if (t && isPureCountText(t)) return normalizeMetricToken(t);
    }
  }

  // 3. 向上最多 4 层查找紧邻数字兄弟节点（适配 FB Reels / IG Reels 深层嵌套结构，且绝不跨过其他按钮）
  let cur = btn;
  for (let level = 0; level < 4 && cur && cur !== document.body; level++) {
    const nextSib = cur.nextElementSibling;
    if (nextSib && !(nextSib.querySelector && nextSib.querySelector('[role="button"], button'))) {
      const t = (nextSib.textContent || "").trim();
      if (t && isPureCountText(t)) return normalizeMetricToken(t);
    }
    const parent = cur.parentElement;
    if (!parent || parent === document.body) break;
    const siblingBtns = parent.querySelectorAll ? parent.querySelectorAll('[role="button"], button') : [];
    if (siblingBtns.length <= 2) {
      for (const ch of Array.from(parent.children || [])) {
        if (ch === cur) continue;
        if (ch.querySelector && ch.querySelector('[role="button"], button')) continue;
        const t = (ch.textContent || "").trim();
        if (t && isPureCountText(t)) return normalizeMetricToken(t);
      }
    }
    cur = parent;
  }
  return "";
}

function extractBalancedJsonObjectNear(text, anchorIdx) {
  if (!text || anchorIdx < 0) return "";
  let start = -1;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  const searchBackLimit = Math.max(0, anchorIdx - 600);
  for (let i = anchorIdx; i >= searchBackLimit; i--) {
    const ch = text[i];
    if (ch === "{") {
      start = i;
      break;
    }
  }
  if (start === -1) return "";
  const maxEnd = Math.min(text.length, start + 30000);
  for (let i = start; i < maxEnd; i++) {
    const ch = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
  }
  return text.slice(start, Math.min(text.length, start + 4000));
}

function extractYouTubeMetrics(video) {
  const res = { views: "", likes: "", comments: "", shares: "" };
  const isShorts = location.pathname.includes("/shorts/");
  const vidId = extractUniqueVideoIdFromUrl(location.href);

  if (isShorts) {
    const scope = (video && video.closest && video.closest("ytd-reel-video-renderer")) ||
      document.querySelector("ytd-reel-video-renderer[is-active]") ||
      document;

    const pickFromScope = (sels, filterFn) => {
      for (const s of sels) {
        const els = scope.querySelectorAll ? scope.querySelectorAll(s) : [];
        for (const el of els) {
          if (filterFn && !filterFn(el)) continue;
          const tok = normalizeMetricToken(el.textContent) || normalizeMetricToken(el.getAttribute && el.getAttribute("aria-label"));
          if (tok) return tok;
        }
      }
      return "";
    };

    res.likes = pickFromScope([
      "#like-button .yt-spec-button-shape-with-label__label",
      "like-button-view-model .yt-spec-button-shape-with-label__label",
      "like-button-view-model button[aria-label]",
      "#like-button button[aria-label]",
      "#like-button span"
    ]);

    res.comments = pickFromScope([
      "#comments-button .yt-spec-button-shape-with-label__label",
      "#comments-button button[aria-label]",
      "#comments-button span"
    ]);

    // Shorts 播放量：排除含 comment/reply/评论/留言 的按钮标签（避免误抓 "View 123 comments"）
    res.views = pickFromScope([
      "#factoids .factoid-value",
      '[aria-label*="view" i]',
      '[aria-label*="观看"]',
      '[aria-label*="觀看"]'
    ], (el) => {
      const lbl = ((el.getAttribute && el.getAttribute("aria-label")) || el.textContent || "").trim();
      if (/(?:comment|repl|评论|評論|留言|chat|like|赞|讚)/i.test(lbl)) return false;
      return true;
    });
  } else {
    const watchRoot = document.querySelector("ytd-watch-flexy:not([hidden])") || document;
    const viewSel = [
      "ytd-watch-metadata #info span.bold:first-child",
      "ytd-video-view-count-renderer span.view-count",
      "#info-container #info span:first-child",
      "#description-inline-expander #info span"
    ];
    for (const s of viewSel) {
      const els = watchRoot.querySelectorAll(s);
      for (const el of els) {
        const t = (el.textContent || "").trim();
        if (/(view|观看|觀看|visualizaci|vues|視聴|조회|просмотр|aufruf)/i.test(t) || isPureCountText(t)) {
          const tok = normalizeMetricToken(t);
          if (tok) { res.views = tok; break; }
        }
      }
      if (res.views) break;
    }

    const likeSel = [
      "ytd-watch-metadata like-button-view-model button",
      "#top-level-buttons-computed segmented-like-dislike-button-view-model like-button-view-model button",
      "like-button-view-model button"
    ];
    for (const s of likeSel) {
      const el = watchRoot.querySelector(s);
      if (el) {
        const tok = normalizeMetricToken(el.textContent) || normalizeMetricToken(el.getAttribute && el.getAttribute("aria-label"));
        if (tok) { res.likes = tok; break; }
      }
    }

    const cmtSel = [
      "ytd-comments-header-renderer #count .count-text",
      "ytd-comments-entry-point-header-renderer #comment-count",
      "#comments #count yt-formatted-string"
    ];
    for (const s of cmtSel) {
      const el = watchRoot.querySelector(s);
      if (el) {
        const tok = normalizeMetricToken(el.textContent);
        if (tok) { res.comments = tok; break; }
      }
    }
  }

  // 兜底：若页面 <meta itemprop="interactionCount"> 属于当前 videoId 且 DOM 还没拿到 views
  if (!res.views && vidId) {
    const canonical = document.querySelector('link[rel="canonical"]');
    if (canonical && (canonical.getAttribute("href") || "").includes(vidId)) {
      const metaViews = document.querySelector('meta[itemprop="interactionCount"]');
      if (metaViews) {
        const rawCnt = parseInt(metaViews.getAttribute("content") || "", 10);
        if (Number.isFinite(rawCnt) && rawCnt > 0) res.views = formatCompactNumber(rawCnt);
      }
    }
  }
  return res;
}

function extractTikTokMetrics(video) {
  const res = { views: "", likes: "", comments: "", shares: "" };
  const isDetailPage = /\/video\/\d+/.test(location.pathname);
  const scope = findScopedVideoContainer(
    video,
    '[data-e2e="recommend-list-item-container"], [data-e2e="browse-video"], [class*="DivItemContainer"], [class*="DivBrowserModeContainer"]'
  );
  const searchRoots = isDetailPage ? [scope, document] : [scope];

  const pick = (sels) => {
    for (const root of searchRoots) {
      for (const s of sels) {
        const el = root && root.querySelector ? root.querySelector(s) : null;
        if (el) {
          const tok = normalizeMetricToken(el.textContent);
          if (tok) return tok;
        }
      }
    }
    return "";
  };

  res.likes    = pick(['[data-e2e="like-count"]', '[data-e2e="browse-like-count"]']);
  res.comments = pick(['[data-e2e="comment-count"]', '[data-e2e="browse-comment-count"]']);
  res.shares   = pick(['[data-e2e="share-count"]', '[data-e2e="browse-share-count"]']);
  res.views    = pick(['[data-e2e="video-views"]']);

  // 兜底：从 TikTok 页面内嵌 JSON 中按当前 videoId 精准提取平衡对象，避免跨视频串数
  const vidId = extractUniqueVideoIdFromUrl(location.href);
  if (vidId && (!res.views || !res.likes || !res.comments || !res.shares)) {
    const scriptEl = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__") || document.getElementById("SIGI_STATE");
    const rawJson = scriptEl ? (scriptEl.textContent || "") : "";
    if (rawJson && rawJson.includes(vidId)) {
      let idx = rawJson.indexOf(`"id":"${vidId}"`);
      if (idx === -1) idx = rawJson.indexOf(`"${vidId}"`);
      const slice = idx >= 0 ? extractBalancedJsonObjectNear(rawJson, idx) : "";
      const grabNum = (field) => {
        const m = slice.match(new RegExp(`"${field}"\\s*:\\s*(\\d+)`));
        return m ? formatCompactNumber(parseInt(m[1], 10)) : "";
      };
      if (!res.views)    res.views    = grabNum("playCount");
      if (!res.likes)    res.likes    = grabNum("diggCount");
      if (!res.comments) res.comments = grabNum("commentCount");
      if (!res.shares)   res.shares   = grabNum("shareCount");
    }
  }
  return res;
}

function extractFacebookMetrics(video) {
  const res = { views: "", likes: "", comments: "", shares: "" };
  const scope = findScopedVideoContainer(video, '[role="dialog"], [role="article"]');

  const LIKE_RE    = /^(?:like|unlike|赞|讚|取消赞|取消讚|me gusta|j['’]aime|gefällt mir|curtir|suka|mi piace)(?:$|\s|[\d:：,，·])|(\d.*(?:likes?|赞|讚|次心情|reactions?))/i;
  const COMMENT_RE = /^(?:comment|leave a comment|评论|評論|留言|comentar|commenter|kommentieren|komentar)(?:$|\s|[\d:：,，·])|(\d.*(?:comments?|条评论|條評論|則留言|评论|評論|留言|comentarios?|commentaires?))/i;
  const SHARE_RE   = /^(?:share|send|分享|转发|轉發|compartir|partager|teilen|bagikan)(?:$|\s|[\d:：,，·])|(\d.*(?:shares?|次分享|次转发|次轉發|分享|veces compartido|partages?))/i;
  const NUM_SRC    = "(\\d+(?:[.,]\\d+|\\s\\d{3})*(?:\\s*(?:mil|mio|rb|jt|[KkMmBb万萬億亿千])(?![a-zA-Z\\u00C0-\\u024F]))?)";
  const VIEW_TEXT_RE = new RegExp(NUM_SRC + "\\s*(?:次播放|次观看|次觀看|播放|views?|plays?|visualizaciones?|vues?|aufrufe|visualizações|tayangan)", "i");
  const LIKE_TEXT_RE = new RegExp(NUM_SRC + "\\s*(?:次赞|个赞|個讚|次心情|讚|赞|likes?|reactions?|me gusta|j['’]aime)", "i");
  const CMT_TEXT_RE  = new RegExp(NUM_SRC + "\\s*(?:条评论|條評論|則留言|评论|評論|留言|comments?|comentarios?|commentaires?)", "i");
  const SHR_TEXT_RE  = new RegExp(NUM_SRC + "\\s*(?:次分享|次转发|次轉發|分享|shares?|veces compartido|partages?)", "i");

  const isInsideCommentItem = (el) => Boolean(
    el && el.closest && el.closest('[aria-label*="Comment by" i], [aria-label*="的评论"], [aria-label*="的留言"], [aria-label*="Reply by" i]')
  );

  const buttons = scope.querySelectorAll ? scope.querySelectorAll('[aria-label]') : [];
  for (const el of buttons) {
    if (isInsideCommentItem(el)) continue;
    const label = (el.getAttribute("aria-label") || "").trim();
    if (!label) continue;

    if (!res.likes && LIKE_RE.test(label)) {
      res.likes = normalizeMetricToken(label) || readAdjacentCountNearButton(el);
    } else if (!res.comments && COMMENT_RE.test(label)) {
      res.comments = normalizeMetricToken(label) || readAdjacentCountNearButton(el);
    } else if (!res.shares && SHARE_RE.test(label)) {
      res.shares = normalizeMetricToken(label) || readAdjacentCountNearButton(el);
    } else if (!res.views && VIEW_TEXT_RE.test(label)) {
      const vm = label.match(VIEW_TEXT_RE);
      if (vm && vm[1]) res.views = normalizeMetricToken(vm[1]);
    }
  }

  // 文本扫描补全（播放量、Feed/Reels 底部互动行）
  const textNodes = scope.querySelectorAll ? scope.querySelectorAll("span, div, a") : [];
  for (const el of textNodes) {
    if (isInsideCommentItem(el)) continue;
    if (el.children && el.children.length > 2) continue;
    const t = (el.textContent || "").trim();
    if (!t || t.length > 64) continue;
    if (!res.views) {
      const vm = t.match(VIEW_TEXT_RE);
      if (vm && vm[1]) res.views = normalizeMetricToken(vm[1]);
    }
    if (!res.likes) {
      const lm = t.match(LIKE_TEXT_RE);
      if (lm && lm[1]) res.likes = normalizeMetricToken(lm[1]);
    }
    if (!res.comments) {
      const cm = t.match(CMT_TEXT_RE);
      if (cm && cm[1]) res.comments = normalizeMetricToken(cm[1]);
    }
    if (!res.shares) {
      const sm = t.match(SHR_TEXT_RE);
      if (sm && sm[1]) res.shares = normalizeMetricToken(sm[1]);
    }
    if (res.views && res.likes && res.comments && res.shares) break;
  }

  // 强力兜底：扫描 Facebook Relay 内嵌 JSON（按当前 Reel/Video ID 精准匹配 play_count / reaction_count / comment_count / share_count）
  const vidId = extractUniqueVideoIdFromUrl(location.href);
  if (vidId && (!res.views || !res.likes || !res.comments || !res.shares)) {
    const scripts = document.querySelectorAll('script[type="application/json"]');
    for (const sc of scripts) {
      const txt = sc.textContent || "";
      if (!txt || txt.length > 1800000 || !txt.includes(vidId)) continue;
      let searchPos = 0;
      let scanned = 0;
      while (scanned < 6) {
        const idx = txt.indexOf(vidId, searchPos);
        if (idx === -1) break;
        scanned++;
        searchPos = idx + vidId.length;
        const win = txt.slice(Math.max(0, idx - 1500), Math.min(txt.length, idx + 8000));
        if (!/(?:reaction_count|play_count|video_view_count|comment_count|share_count|unified_reactors|total_comment_count)/.test(win)) {
          continue;
        }
        const pickJsonNum = (re) => {
          const m = win.match(re);
          if (!m || !m[1]) return "";
          const n = parseInt(m[1], 10);
          return Number.isFinite(n) && n > 0 ? formatCompactNumber(n) : "";
        };
        if (!res.views) {
          res.views = pickJsonNum(/"(?:play_count|video_view_count|view_count|fb_play_count)"\s*:\s*(\d+)/);
        }
        if (!res.likes) {
          res.likes = pickJsonNum(/"(?:reaction_count|unified_reactors|likers|reactors)"\s*:\s*\{\s*"count"\s*:\s*(\d+)/) ||
            pickJsonNum(/"i18n_reaction_count"\s*:\s*"([^"]{1,16})"/) ||
            pickJsonNum(/"like_count"\s*:\s*(\d+)/);
        }
        if (!res.comments) {
          res.comments = pickJsonNum(/"(?:total_comment_count|comment_count|comments_count)"\s*:\s*(\d+)/) ||
            pickJsonNum(/"comments"\s*:\s*\{\s*"total_count"\s*:\s*(\d+)/);
        }
        if (!res.shares) {
          res.shares = pickJsonNum(/"(?:share_count|reshares_count)"\s*:\s*(\d+)/) ||
            pickJsonNum(/"(?:share_count|reshares)"\s*:\s*\{\s*"count"\s*:\s*(\d+)/);
        }
        if (res.views && res.likes && res.comments && res.shares) break;
      }
      if (res.views && res.likes && res.comments && res.shares) break;
    }
  }

  return res;
}

function extractInstagramMetrics(video) {
  const res = { views: "", likes: "", comments: "", shares: "" };
  const scope = findScopedVideoContainer(video, 'article, [role="dialog"]');

  const LIKE_SVG_RE    = /^(like|unlike|赞|取消赞|讚|取消讚|說讚|取消說讚|me gusta|j['’]aime|gefällt mir|curtir|suka)$/i;
  const COMMENT_SVG_RE = /^(comment|评论|評論|留言|回應|comentar|commenter|kommentieren|komentar)$/i;
  const SHARE_SVG_RE   = /^(share|share post|send|direct|分享|转发|轉發|发送|傳送|compartir|partager|teilen|bagikan)$/i;

  const svgs = scope.querySelectorAll ? scope.querySelectorAll("svg[aria-label]") : [];
  for (const svg of svgs) {
    const label = (svg.getAttribute("aria-label") || "").trim();
    const btn = (svg.closest && svg.closest('button, [role="button"], a')) || svg.parentElement;
    if (!btn) continue;
    if (!res.likes && LIKE_SVG_RE.test(label)) {
      res.likes = readAdjacentCountNearButton(btn);
    } else if (!res.comments && COMMENT_SVG_RE.test(label)) {
      res.comments = readAdjacentCountNearButton(btn);
    } else if (!res.shares && SHARE_SVG_RE.test(label)) {
      res.shares = readAdjacentCountNearButton(btn);
    }
  }

  // 文本扫描补全（支持简/繁体中文、英文及主流多语种）
  const NUM_SRC     = "(\\d+(?:[.,]\\d+|\\s\\d{3})*(?:\\s*(?:mil|mio|rb|jt|[KkMmBb万萬億亿千])(?![a-zA-Z\\u00C0-\\u024F]))?)";
  const LIKE_TXT_RE = new RegExp(NUM_SRC + "\\s*(?:次赞|个赞|個讚|人說讚|說讚|次讚|likes?|me gusta|j['’]aime)", "i");
  const CMT_TXT_RE  = new RegExp("(?:查看全部|view all|ver los|voir les)?\\s*" + NUM_SRC + "\\s*(?:条评论|條評論|則留言|則回應|回應|comments?|comentarios?|commentaires?)", "i");
  const VIEW_TXT_RE = new RegExp(NUM_SRC + "\\s*(?:次播放|次观看|次觀看|views?|plays?)", "i");

  const likedLink = scope.querySelector ? scope.querySelector('a[href*="/liked_by/"] span, a[href*="/liked_by/"]') : null;
  if (!res.likes && likedLink) {
    res.likes = normalizeMetricToken(likedLink.textContent);
  }

  const els = scope.querySelectorAll ? scope.querySelectorAll("span, a, div") : [];
  for (const el of els) {
    if (el.children && el.children.length > 2) continue;
    const t = (el.textContent || "").trim();
    if (!t || t.length > 64) continue;
    if (!res.likes) {
      const lm = t.match(LIKE_TXT_RE);
      if (lm && lm[1]) res.likes = normalizeMetricToken(lm[1]);
    }
    if (!res.comments) {
      const cm = t.match(CMT_TXT_RE);
      if (cm && cm[1]) res.comments = normalizeMetricToken(cm[1]);
    }
    if (!res.views) {
      const vm = t.match(VIEW_TXT_RE);
      if (vm && vm[1]) res.views = normalizeMetricToken(vm[1]);
    }
    if (res.likes && res.comments && res.views) break;
  }

  return res;
}

function extractEngagementMetrics(videoEl) {
  const h = (location.hostname || "").toLowerCase();
  const v = videoEl || findActiveVideo();
  try {
    if (matchesDomainSuffix(h, "youtube.com"))   return extractYouTubeMetrics(v);
    if (matchesDomainSuffix(h, "tiktok.com"))    return extractTikTokMetrics(v);
    if (matchesDomainSuffix(h, "facebook.com"))  return extractFacebookMetrics(v);
    if (matchesDomainSuffix(h, "instagram.com")) return extractInstagramMetrics(v);
  } catch (e) {}
  return { views: "", likes: "", comments: "", shares: "" };
}

// ── 页面标题 ──────────────────────────────────────────────────
function getPageTitle() {
  const sel = [
    "ytd-watch-metadata h1 yt-formatted-string",
    "h1.ytd-watch-metadata",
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

// ── 视频语音缓存键（区分独立视频页与信息流列表页，彻底杜绝列表页多视频缓存撞车）──
function extractUniqueVideoIdFromUrl(url) {
  const patterns = [
    /\/reels?\/([\w-]{5,})/,
    /\/videos\/(\d+)/,
    /\/video\/(\d+)/,
    /\/share\/[rv]\/([\w-]+)/,
    /[?&]v=([\w-]+)/,
    /\/p\/([\w-]+)/,
    /\/pin\/(\d+)/,
    /\/shorts\/([\w-]+)/
  ];
  for (const p of patterns) {
    const m = String(url || "").match(p);
    if (m && m[1]) return m[1];
  }
  return "";
}

function getVideoSpeechKey(videoEl) {
  const url = window.location.href;
  const uid = extractUniqueVideoIdFromUrl(url);
  if (uid) return "stt_" + uid;

  // 若当前处于首页/信息流/Watch 列表页（URL 不含唯一视频 ID），
  // 结合当前视频元素的 src/poster/时长 生成独立指纹，防止刷到不同视频时互相串用缓存
  const v = videoEl || findActiveVideo();
  if (v) {
    const srcPart = (v.currentSrc || v.src || v.poster || "").slice(0, 120);
    const durPart = Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : 0;
    if (srcPart || durPart) {
      let hash = 0;
      const seed = location.hostname + "|" + srcPart + "|" + durPart;
      for (let i = 0; i < seed.length; i++) {
        hash = (hash << 5) - hash + seed.charCodeAt(i);
        hash |= 0;
      }
      return "stt_feed_" + Math.abs(hash);
    }
  }
  return ""; // 无法唯一标识视频时不读写持久缓存，杜绝串台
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
  chrome.runtime.sendMessage({ action: "saveSpeechCache", cacheKey, resultData }, () => {
    if (chrome.runtime.lastError) {
      // 降级兜底：仅写入当前单条缓存，不在内容脚本拉取全量本地存储
      chrome.storage.local.set({ [cacheKey]: resultData });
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

// ── 多平台 0 秒官方字幕直抓引擎（YouTube / TikTok / Facebook / Instagram / HTML5 Track）──
function decodeHtmlEntitiesSimple(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      try { return Number.isFinite(cp) ? String.fromCodePoint(cp) : ""; } catch (e) { return ""; }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = parseInt(n, 10);
      try { return Number.isFinite(cp) ? String.fromCodePoint(cp) : ""; } catch (e) { return ""; }
    });
}

function isChineseLangCode(code) {
  return /^(zh|cmn|yue)/i.test(String(code || "").trim());
}

function parseWebVttOrSrt(raw) {
  const lines = String(raw || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let skipBlock = false;
  let lastNorm = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      skipBlock = false;
      continue;
    }
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(line)) {
      skipBlock = /^(NOTE|STYLE|REGION)\b/i.test(line);
      continue;
    }
    if (skipBlock) continue;
    if (/^(Kind|Language)\s*:/i.test(line)) continue;
    if (/^\d+$/.test(line)) continue;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}/.test(line)) continue;

    const clean = decodeHtmlEntitiesSimple(line.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (norm === lastNorm) continue;
    lastNorm = norm;
    out.push(clean);
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

function parseYouTubeJson3(raw) {
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { return ""; }
  const events = Array.isArray(obj?.events) ? obj.events : [];
  const parts = [];
  let lastNorm = "";
  for (const ev of events) {
    if (!Array.isArray(ev?.segs)) continue;
    const segText = ev.segs.map((s) => (typeof s?.utf8 === "string" ? s.utf8 : "")).join("");
    const clean = segText.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
    if (!clean || /^\[(?:music|applause|laughter|音乐|掌声)\]$/i.test(clean)) continue;
    const norm = clean.toLowerCase();
    if (norm === lastNorm) continue;
    lastNorm = norm;
    parts.push(clean);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function parseYouTubeTimedTextXml(raw) {
  const text = String(raw || "");
  if (!text.includes("<text")) return "";
  const parts = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let m;
  let lastNorm = "";
  while ((m = re.exec(text)) !== null) {
    const clean = decodeHtmlEntitiesSimple(m[1].replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (!clean || /^\[(?:music|applause|laughter|音乐|掌声)\]$/i.test(clean)) continue;
    const norm = clean.toLowerCase();
    if (norm === lastNorm) continue;
    lastNorm = norm;
    parts.push(clean);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function extractBalancedJsonArray(text, marker) {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const arrStart = text.indexOf("[", idx + marker.length - 1);
  if (arrStart === -1) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  const maxEnd = Math.min(text.length, arrStart + 120000);
  for (let i = arrStart; i < maxEnd; i++) {
    const ch = text[i];
    if (inStr) {
      if (escaped) { escaped = false; }
      else if (ch === "\\") { escaped = true; }
      else if (ch === '"') { inStr = false; }
    } else {
      if (ch === '"') inStr = true;
      else if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.slice(arrStart, i + 1)); } catch (e) { return null; }
        }
      }
    }
  }
  return null;
}

function fetchSubtitleTextViaBg(url, requestId) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: "fetchSubtitleTrack", url, requestId }, (res) => {
      if (chrome.runtime.lastError || !res || !res.success) resolve("");
      else resolve(res.text || "");
    });
  });
}

async function fetchWithQuickTimeout(url, options, timeoutMs, externalSignal) {
  const ctrl = new AbortController();
  const onExtAbort = () => { try { ctrl.abort(); } catch (e) {} };
  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort();
    } else {
      externalSignal.addEventListener("abort", onExtAbort, { once: true });
    }
  }
  const tid = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 2600);
  try {
    return await fetch(url, { ...(options || {}), signal: ctrl.signal });
  } finally {
    clearTimeout(tid);
    if (externalSignal) externalSignal.removeEventListener("abort", onExtAbort);
  }
}

function pickBestYouTubeCaptionTrack(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  const valid = tracks.filter((t) => {
    if (!t || typeof t.baseUrl !== "string") return false;
    try {
      const u = new URL(t.baseUrl, location.origin);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        matchesDomainSuffix(u.hostname, "youtube.com") &&
        u.pathname === "/api/timedtext"
      );
    } catch (e) {
      return false;
    }
  });
  if (valid.length === 0) return null;
  // 优先人工上传字幕（非 asr），同级优先非翻译原语言轨
  const manual = valid.filter((t) => t.kind !== "asr");
  const pool = manual.length > 0 ? manual : valid;
  return pool[0];
}

async function tryInstantYouTubeSubtitles(requestId, signal) {
  const m = location.href.match(/(?:[?&]v=|\/shorts\/)([\w-]{6,20})/);
  const videoId = m ? m[1] : "";
  if (!videoId) return null;

  const ytOrigin = location.origin && matchesDomainSuffix(location.hostname, "youtube.com")
    ? location.origin
    : "https://www.youtube.com";
  let tracks = null;
  let innertubeConfirmedNoCaptions = false;

  // 路径 1：同源 Innertube Player 接口（SPA 切视频与 Shorts 均实时精准）
  try {
    const resp = await fetchWithQuickTimeout(`${ytOrigin}/youtubei/v1/player?prettyPrint=false`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        videoId,
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20261101.00.00"
          }
        }
      })
    }, 2600, signal);
    if (resp.ok) {
      const json = await resp.json();
      const ct = json?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(ct) && ct.length > 0) {
        tracks = ct;
      } else if (json?.videoDetails?.videoId === videoId) {
        // Innertube 已确认该视频详情存在但无任何字幕轨，跳过慢速 HTML 二次拉取
        innertubeConfirmedNoCaptions = true;
      }
    }
  } catch (e) {}

  if (signal && signal.aborted) return null;

  // 路径 2：仅当路径 1 异常未拿到有效响应时，回退同源页面 HTML 内嵌 captionTracks
  if (!tracks && !innertubeConfirmedNoCaptions) {
    try {
      const pageUrl = location.pathname.includes("/shorts/")
        ? (`${ytOrigin}/shorts/` + encodeURIComponent(videoId))
        : (`${ytOrigin}/watch?v=` + encodeURIComponent(videoId));
      const htmlResp = await fetchWithQuickTimeout(pageUrl, { credentials: "include" }, 2600, signal);
      if (htmlResp.ok) {
        const html = await htmlResp.text();
        const parsed = extractBalancedJsonArray(html, '"captionTracks":');
        if (Array.isArray(parsed) && parsed.length > 0) tracks = parsed;
      }
    } catch (e) {}
  }

  if (signal && signal.aborted) return null;

  const chosen = pickBestYouTubeCaptionTrack(tracks);
  if (!chosen) return null;

  const baseUrlObj = new URL(chosen.baseUrl, ytOrigin);
  const baseUrl = baseUrlObj.href;
  const json3Obj = new URL(baseUrl);
  json3Obj.searchParams.set("fmt", "json3");
  const json3Url = json3Obj.href;
  let transcript = "";

  try {
    const r = await fetchWithQuickTimeout(json3Url, { credentials: "include" }, 2600, signal);
    if (r.ok) {
      const raw = await r.text();
      transcript = parseYouTubeJson3(raw) || parseYouTubeTimedTextXml(raw);
    }
  } catch (e) {}

  if (signal && signal.aborted) return null;

  if (!transcript) {
    const rawXml = await fetchSubtitleTextViaBg(baseUrl, requestId);
    if (rawXml) transcript = parseYouTubeTimedTextXml(rawXml) || parseYouTubeJson3(rawXml) || parseWebVttOrSrt(rawXml);
  }

  if (!transcript || transcript.length < 15) return null;
  return {
    text: transcript,
    language: chosen.languageCode || chosen.name?.simpleText || "",
    sourceLabel: chosen.kind === "asr" ? "YouTube 自动字幕" : "YouTube 官方字幕"
  };
}

async function tryInstantTikTokSubtitles(video, requestId, signal) {
  const m = location.href.match(/\/video\/(\d+)/);
  const videoId = m ? m[1] : "";
  if (videoId) {
    const scriptEl = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__") || document.getElementById("SIGI_STATE");
    const rawJson = scriptEl ? (scriptEl.textContent || "") : "";
    let idx = rawJson ? rawJson.indexOf(`"id":"${videoId}"`) : -1;
    if (idx === -1 && rawJson) idx = rawJson.indexOf(`"${videoId}"`);
    if (idx >= 0) {
      const slice = extractBalancedJsonObjectNear(rawJson, idx) || rawJson.slice(idx, idx + 25000);
      const subs = extractBalancedJsonArray(slice, '"subtitleInfos":');
      if (Array.isArray(subs) && subs.length > 0) {
        const chosen = subs.find((s) => /vtt|srt/i.test(s?.Format || "") && (s?.Url || s?.UrlList?.[0])) || subs[0];
        const candidateUrls = [];
        if (typeof chosen?.Url === "string" && chosen.Url.startsWith("https://")) candidateUrls.push(chosen.Url);
        if (Array.isArray(chosen?.UrlList)) {
          chosen.UrlList.forEach((u) => {
            if (typeof u === "string" && u.startsWith("https://") && !candidateUrls.includes(u)) candidateUrls.push(u);
          });
        }
        for (const subUrl of candidateUrls) {
          if (signal && signal.aborted) return null;
          const rawSub = await fetchSubtitleTextViaBg(subUrl, requestId);
          const parsed = parseWebVttOrSrt(rawSub);
          if (parsed && parsed.length >= 15) {
            return {
              text: parsed,
              language: chosen.LanguageCodeName || "",
              sourceLabel: "TikTok 官方字幕"
            };
          }
        }
      }
    }
  }
  return await tryInstantHtml5VideoSubtitles(video, requestId, "TikTok 字幕轨", signal);
}

function unescapeJsonUrlStr(raw) {
  return String(raw || "")
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u0025/gi, "%")
    .replace(/\\u003d/gi, "=");
}

async function tryInstantFacebookSubtitles(video, requestId, signal) {
  const html5Res = await tryInstantHtml5VideoSubtitles(video, requestId, "Facebook 字幕轨", signal);
  if (html5Res) return html5Res;

  const videoId = extractUniqueVideoIdFromUrl(location.href);
  if (!videoId) return null;

  const scripts = document.querySelectorAll('script[type="application/json"]');
  for (const sc of scripts) {
    if (signal && signal.aborted) return null;
    const txt = sc.textContent || "";
    if (!txt || txt.length > 1800000 || !txt.includes(videoId)) continue;
    let searchPos = 0;
    let scanned = 0;
    while (scanned < 6) {
      const idx = txt.indexOf(videoId, searchPos);
      if (idx === -1) break;
      scanned++;
      searchPos = idx + videoId.length;
      const win = txt.slice(Math.max(0, idx - 3000), idx + 8000);
      const cm = win.match(/"(?:captions_url|subtitles_uri|caption_url)"\s*:\s*"(https?:[^"]+)"/i);
      if (cm && cm[1]) {
        const subUrl = unescapeJsonUrlStr(cm[1]);
        if (subUrl.startsWith("https://")) {
          const rawSub = await fetchSubtitleTextViaBg(subUrl, requestId);
          const parsed = parseWebVttOrSrt(rawSub);
          if (parsed && parsed.length >= 15) {
            return {
              text: parsed,
              language: "",
              sourceLabel: "Facebook 官方字幕"
            };
          }
        }
      }
    }
  }
  return null;
}

async function tryInstantHtml5VideoSubtitles(video, requestId, label, signal) {
  const v = video || findActiveVideo();
  if (!v) return null;

  // 1. 直接读取浏览器已加载的 <video>.textTracks cues（对 disabled 轨临时切 hidden 激活读取）
  try {
    const tTracks = v.textTracks;
    if (tTracks && tTracks.length > 0) {
      for (let i = 0; i < tTracks.length; i++) {
        if (signal && signal.aborted) return null;
        const tr = tTracks[i];
        if (!tr || (tr.kind !== "subtitles" && tr.kind !== "captions")) continue;
        const origMode = tr.mode;
        if (origMode === "disabled") {
          try { tr.mode = "hidden"; } catch (e) {}
          await new Promise((r) => setTimeout(r, 120));
        }
        const cues = tr.cues;
        if (cues && cues.length >= 2) {
          const texts = [];
          let lastNorm = "";
          for (let j = 0; j < cues.length; j++) {
            const c = decodeHtmlEntitiesSimple(String(cues[j].text || "").replace(/<[^>]+>/g, " "))
              .replace(/\s+/g, " ")
              .trim();
            if (!c) continue;
            const norm = c.toLowerCase();
            if (norm !== lastNorm) {
              lastNorm = norm;
              texts.push(c);
            }
          }
          const joined = texts.join(" ").trim();
          if (origMode === "disabled") {
            try { tr.mode = "disabled"; } catch (e) {}
          }
          if (joined.length >= 15) {
            return {
              text: joined,
              language: tr.language || tr.label || "",
              sourceLabel: label || "网页官方字幕轨"
            };
          }
        } else if (origMode === "disabled") {
          try { tr.mode = "disabled"; } catch (e) {}
        }
      }
    }
  } catch (e) {}

  // 2. 读取 <video> 内的 <track kind="captions|subtitles" src="https://... 或同源 blob:">
  try {
    const trackEls = v.querySelectorAll ? v.querySelectorAll('track[src]') : [];
    for (const el of trackEls) {
      if (signal && signal.aborted) return null;
      const kind = (el.getAttribute("kind") || "subtitles").toLowerCase();
      if (kind !== "subtitles" && kind !== "captions") continue;
      const src = el.src || el.getAttribute("src") || "";
      if (!src) continue;
      let rawSub = "";
      if (src.startsWith("https://")) {
        rawSub = await fetchSubtitleTextViaBg(src, requestId);
      } else if (src.startsWith("blob:" + location.origin + "/")) {
        try {
          const r = await fetchWithQuickTimeout(src, {}, 2000, signal);
          if (r.ok) rawSub = await r.text();
        } catch (e) {}
      }
      const parsed = parseWebVttOrSrt(rawSub);
      if (parsed && parsed.length >= 15) {
        return {
          text: parsed,
          language: el.getAttribute("srclang") || el.getAttribute("label") || "",
          sourceLabel: label || "网页官方字幕轨"
        };
      }
    }
  } catch (e) {}

  return null;
}

async function tryInstantExtractSubtitles(video, requestId, signal) {
  const h = (location.hostname || "").toLowerCase();
  try {
    if (matchesDomainSuffix(h, "youtube.com")) {
      return (await tryInstantYouTubeSubtitles(requestId, signal)) || (await tryInstantHtml5VideoSubtitles(video, requestId, "YouTube 字幕轨", signal));
    }
    if (matchesDomainSuffix(h, "tiktok.com")) {
      return await tryInstantTikTokSubtitles(video, requestId, signal);
    }
    if (matchesDomainSuffix(h, "facebook.com")) {
      return await tryInstantFacebookSubtitles(video, requestId, signal);
    }
    if (matchesDomainSuffix(h, "instagram.com")) {
      return await tryInstantHtml5VideoSubtitles(video, requestId, "Instagram 字幕轨", signal);
    }
    return await tryInstantHtml5VideoSubtitles(video, requestId, "网页字幕轨", signal);
  } catch (e) {
    return null;
  }
}

// ── MV3 防休眠长连接调用（支持实时进度推送 + 断连兜底，绝不 30s 死卡）──
function runAiTaskViaPort(message, onProgress) {
  return new Promise((resolve) => {
    if (!chrome.runtime || typeof chrome.runtime.connect !== "function") {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message || "后台通信失败" });
        } else {
          resolve(res);
        }
      });
      return;
    }

    let settled = false;
    let port = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (port) {
        try { port.disconnect(); } catch (e) {}
      }
      resolve(val);
    };

    try {
      port = chrome.runtime.connect({ name: "fbs_ai_stream" });
    } catch (err) {
      finish({ success: false, error: "无法连接扩展后台，请刷新当前页面后重试" });
      return;
    }

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "progress" && typeof msg.message === "string" && typeof onProgress === "function") {
        onProgress(msg.message);
      } else if (msg.type === "result") {
        finish(msg.data);
      }
    });

    port.onDisconnect.addListener(() => {
      const errTxt = chrome.runtime.lastError ? chrome.runtime.lastError.message : "";
      finish({ success: false, error: errTxt ? ("后台连接中断：" + errTxt) : "后台连接中断，请刷新页面后重试" });
    });

    try {
      port.postMessage(message);
    } catch (err) {
      finish({ success: false, error: "发送任务失败，请刷新页面后重试" });
    }
  });
}

function repairPollutedSpeechData(item) {
  if (!item || typeof item !== "object" || typeof item.text !== "string") return item;
  const raw = item.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!((raw.startsWith("[") || raw.startsWith("{")) && /"transcript"\s*:|"zh_translation"\s*:|"has_speech"\s*:/.test(raw))) {
    return item;
  }
  try {
    let parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const objs = parsed.filter((x) => x && typeof x === "object" && !Array.isArray(x));
      if (objs.length === 1) {
        parsed = objs[0];
      } else if (objs.length > 1) {
        parsed = {
          language: (objs.find((x) => typeof x.language === "string" && x.language.trim()) || {}).language || "",
          transcript: objs.map((x) => (typeof x.transcript === "string" ? x.transcript.trim() : "")).filter(Boolean).join("\n"),
          zh_translation: objs.map((x) => (typeof x.zh_translation === "string" ? x.zh_translation.trim() : "")).filter(Boolean).join("\n")
        };
      }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const t = typeof parsed.transcript === "string" ? parsed.transcript.trim() : "";
      const z = typeof parsed.zh_translation === "string" ? parsed.zh_translation.trim() : "";
      const l = typeof parsed.language === "string" ? parsed.language.trim() : (item.language || "");
      if (t || z) {
        return { ...item, text: t || z, zh: z || "", language: l };
      }
    }
  } catch (e) {}
  return null;
}

// ── 统一获取或提取视频台词（同步单实例锁 + 独立子请求 ID 防断连误杀 + 必释放清理）──
function getOrExtractSpeech(callback, forceRefresh) {
  const activeVideo = findActiveVideo();
  const cacheKey = getVideoSpeechKey(activeVideo);

  // 若同一视频正在提取中且非强制刷新：直接挂接回调，严禁重复录音或重复请求 AI
  if (!forceRefresh && fbsState.speechTask.active && cacheKey && fbsState.speechTask.cacheKey === cacheKey) {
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

  // 同步加锁，彻底杜绝双击在 storage.get 异步间隙并发重入
  const taskToken = ++fbsState.speechTask.token;
  fbsState.speechTask.active = true;
  fbsState.speechTask.cacheKey = cacheKey;
  fbsState.speechTask.listeners = [callback];

  const storageKeys = ["speechDuration", "speechSpeed", "optInstantSubtitles"];
  if (cacheKey) storageKeys.unshift(cacheKey);

  chrome.storage.local.get(storageKeys, async (d) => {
    if (fbsState.speechTask.token !== taskToken) return;
    d = d || {};

    // 1. 已有未过期台词缓存直接复用（并对旧版 JSON 污染缓存自动修复自愈）
    if (!forceRefresh && cacheKey && d[cacheKey]) {
      if (isSpeechCacheValid(d[cacheKey])) {
        const cleaned = repairPollutedSpeechData(d[cacheKey]);
        if (cleaned) {
          if (cleaned !== d[cacheKey]) saveSpeechCacheBounded(cacheKey, cleaned);
          finishSpeechListeners(cleaned, true);
          return;
        }
      }
      chrome.storage.local.remove(cacheKey);
    }

    const useInstantSubtitles = !forceRefresh && (d.optInstantSubtitles !== false);
    const initialVideo = findActiveVideo() || activeVideo;
    const resolvedCacheKey = getVideoSpeechKey(initialVideo) || cacheKey;
    fbsState.speechTask.cacheKey = resolvedCacheKey;

    // 录音 / 0 秒抓字幕共用悬浮控制条（全部用 DOM 创建，避免 innerHTML）
    let recordBar = document.getElementById("fbs-record-bar");
    if (recordBar) recordBar.remove();
    recordBar = document.createElement("div");
    recordBar.id = "fbs-record-bar";

    const dot = document.createElement("div");
    dot.className = "fbs-record-dot";
    const statusText = document.createElement("span");
    statusText.id = "fbs-record-text";
    statusText.textContent = useInstantSubtitles
      ? "⚡ 正在尝试 0 秒直抓官方字幕..."
      : "🎙️ 正在准备提取视频语音...";

    const stopBtn = document.createElement("button");
    stopBtn.className = "fbs-record-btn-stop";
    stopBtn.textContent = "⏹️ 立即识别";
    stopBtn.style.display = "none";

    const restartBtn = document.createElement("button");
    restartBtn.className = "fbs-record-btn-restart";
    restartBtn.textContent = "⏮️ 从头识别";
    restartBtn.style.display = "none";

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
    let settledTask = false;
    let controls = { stop: null, restart: null };
    const subtitleAbortCtrl = new AbortController();
    const activeSubReqIds = new Set();

    const finishTask = (result, fromCache) => {
      if (settledTask) return;
      settledTask = true;
      if (recordBar.parentNode) recordBar.remove();
      finishSpeechListeners(result, fromCache);
    };

    const runTrackedPortTask = async (msgObj, onProgress) => {
      const subId = makeRequestId("stt_sub");
      activeSubReqIds.add(subId);
      try {
        return await runAiTaskViaPort({ ...msgObj, requestId: subId }, onProgress);
      } finally {
        activeSubReqIds.delete(subId);
      }
    };

    cancelBtn.onclick = () => {
      isCancelled = true;
      try { subtitleAbortCtrl.abort(); } catch (e) {}
      activeSubReqIds.forEach((id) => {
        try { chrome.runtime.sendMessage({ action: "cancelRequest", requestId: id }); } catch (e) {}
      });
      activeSubReqIds.clear();
      if (controls.stop) controls.stop(true);
      finishTask(null, false);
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
      // 2. 优先 0 秒直抓官方字幕（YouTube / TikTok / Facebook / Instagram / HTML5 Track），无需等视频播完！
      if (useInstantSubtitles) {
        try {
          const subFetchId = makeRequestId("sub");
          activeSubReqIds.add(subFetchId);
          let instant = null;
          try {
            instant = await tryInstantExtractSubtitles(initialVideo, subFetchId, subtitleAbortCtrl.signal);
          } finally {
            activeSubReqIds.delete(subFetchId);
          }
          if (isCancelled) return;
          if (instant && instant.text) {
            let zh = "";
            let trRouteUsed = "";
            const alreadyZh = isChineseLangCode(instant.language) && /[\u4e00-\u9fff]{6,}/.test(instant.text);
            if (alreadyZh) {
              zh = instant.text;
            } else {
              const trStart = Date.now();
              let trStageMsg = `⚡ 已 0 秒抓到 ${instant.sourceLabel}（${instant.text.length} 字），正在极速翻译...`;
              statusText.textContent = trStageMsg;
              const trTimer = setInterval(() => {
                if (!isCancelled) {
                  const s = Math.floor((Date.now() - trStart) / 1000);
                  statusText.textContent = `${trStageMsg} (${s}s)`;
                }
              }, 1000);
              try {
                const trRes = await runTrackedPortTask({
                  action: "translateText",
                  text: instant.text,
                  preserveParagraphs: true
                }, (msg) => {
                  if (!isCancelled && msg) {
                    trStageMsg = `⚡ ${msg}`;
                    statusText.textContent = trStageMsg;
                  }
                });
                if (isCancelled || (trRes && trRes.cancelled)) return;
                zh = (trRes && trRes.success && trRes.zh) ? trRes.zh : "";
                trRouteUsed = (trRes && trRes.routeUsed) ? trRes.routeUsed : "";
              } finally {
                clearInterval(trTimer);
              }
            }

            const vDur = (initialVideo && Number.isFinite(initialVideo.duration) && initialVideo.duration > 0)
              ? Math.round(initialVideo.duration)
              : 0;
            const resultData = {
              text: instant.text,
              zh,
              language: instant.language || "",
              coveredSec: vDur,
              videoDuration: vDur,
              segmentsCount: 1,
              fromInstantSubtitle: true,
              modelUsed: "⚡ 0秒字幕直抓",
              routeUsed: trRouteUsed ? `${instant.sourceLabel} + ${trRouteUsed}` : instant.sourceLabel,
              cacheKey: resolvedCacheKey,
              url: sanitizeUrlForCache(window.location.href),
              time: Date.now()
            };
            if (resolvedCacheKey) {
              saveSpeechCacheBounded(resolvedCacheKey, resultData);
            }
            finishTask(resultData, false);
            return;
          }
        } catch (e) {}
      }

      if (isCancelled) return;

      // 3. 未检测到公开字幕轨（或用户点「重新提取」强制录音）：校验语音 AI Key 并无缝回退音频录制
      const cfgStatus = await requestConfigStatus();
      if (isCancelled) return;
      if (!cfgStatus || !cfgStatus.hasSpeechKey) {
        showToast("⚠️ 该视频无公开字幕，请先在插件「🔍 OCR/AI」Key 池丢入 Google Gemini / Vertex Key（推荐）或 Groq Key 后录音识别", "#d93025");
        finishTask(null, false);
        return;
      }

      const video = initialVideo || findActiveVideo();
      if (!video) {
        showToast("⚠️ 未找到屏幕中正在播放的视频，请确保视频在画面中央并播放后重试", "#d93025");
        finishTask(null, false);
        return;
      }

      // speechDuration === 0 或未设置 → 完整视频模式（上限 30 分钟防直播无限录）
      const rawDuration = d.speechDuration !== undefined ? parseInt(d.speechDuration, 10) : 0;
      const isFullVideoMode = (isNaN(rawDuration) || rawDuration <= 0);
      const maxSeconds = isFullVideoMode ? 1800 : rawDuration;

      const rawSpeed = parseFloat(d.speechSpeed);
      const preferredSpeed = [1, 1.5, 2, 3].includes(rawSpeed) ? rawSpeed : 2;

      // 短视频（≤ 2 分钟）且当前已播过开头时，自动从 00:00 开始完整录一圈，避免漏开头或循环错位
      if (Number.isFinite(video.duration) && video.duration > 2 && video.duration <= 120 && video.currentTime > 2) {
        try {
          video.currentTime = 0;
          showToast("⏮️ 短视频已自动从 00:00 完整提取台词", "#1877f2");
        } catch (e) {}
      }

      stopBtn.style.display = "";
      restartBtn.style.display = "";
      statusText.textContent = "🎙️ 正在准备提取视频语音...";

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
          if (progress.silenceWarn) {
            statusText.textContent =
              `🔇 未检测到声音！请点视频 🔊 取消静音 (${formatDurationMMSS(progress.coveredSec)} / ${totalLabel})`;
          } else {
            const volIcon = progress.hasAudio ? "🔊" : "🎙️";
            statusText.textContent =
              `${volIcon} 提取语音 ${progress.speed}x (${formatDurationMMSS(progress.coveredSec)} / ${totalLabel}${segTip})`;
          }
        },
        (ctrl) => { controls = ctrl; }
      );

      if (isCancelled) return;
      if (!recResult || !recResult.blobs || recResult.blobs.length === 0) {
        showToast("❌ 未录制到有效音频数据", "#d93025");
        finishTask(null, false);
        return;
      }

      // 静音门禁：若整段录音峰值电平接近 0（完全静音），直接拦截不送 AI，杜绝静音幻觉胡编乱造！
      if (recResult.isSilent) {
        showToast("⚠️ 录到的音频为静音（无声音），已取消识别以防胡编台词！请先点击视频上的 🔊 取消静音后重试", "#d93025");
        finishTask(null, false);
        return;
      }

      stopBtn.style.display = "none";
      restartBtn.style.display = "none";

      // 逐段送入 AI 引擎（Google Gemini 一步识别+翻译 / Groq Whisper）并实时跳秒显示进度
      const textParts = [];
      const zhParts   = [];
      let allSegmentsHaveZh = true;
      let detectedLang = "";
      let routeUsed = "";
      let modelUsed = "";
      let lastSilenceErr = "";
      const totalSegs = recResult.blobs.length;

      let stageStartMs = Date.now();
      let stageLabel = "正在使用 AI 引擎提取台词...";
      const renderStageText = () => {
        const sec = Math.max(0, Math.floor((Date.now() - stageStartMs) / 1000));
        statusText.textContent = sec > 0 ? `🔄 ${stageLabel} (${sec}s)` : `🔄 ${stageLabel}`;
      };
      const stageTimer = setInterval(() => {
        if (!isCancelled) renderStageText();
      }, 1000);

      try {
        for (let i = 0; i < totalSegs; i++) {
          if (isCancelled) return;
          const segPrefix = totalSegs > 1 ? `[${i + 1}/${totalSegs}段] ` : "";
          stageStartMs = Date.now();
          stageLabel = `${segPrefix}正在使用 AI 引擎提取台词...`;
          renderStageText();

          const audioBase64 = await blobToDataUrl(recResult.blobs[i]);
          if (isCancelled) return;

          const sttRes = await runTrackedPortTask({
            action: "transcribeAudio",
            audioBase64,
            mimeType: recResult.blobs[i].type || "audio/webm"
          }, (progressMsg) => {
            if (!isCancelled && progressMsg) {
              stageLabel = segPrefix + progressMsg;
              renderStageText();
            }
          });

          if (isCancelled || (sttRes && sttRes.cancelled)) return;
          if (!sttRes || !sttRes.success) {
            if (sttRes && sttRes.isSilence && totalSegs > 1) {
              lastSilenceErr = sttRes.error || "";
              continue; // 长视频单段为过场音乐时跳过该段，保留其余段落
            }
            showToast("❌ " + (sttRes?.error || "语音识别失败"), "#d93025");
            finishTask(null, false);
            return;
          }
          if (sttRes.text) textParts.push(sttRes.text.trim());
          if (sttRes.zh && sttRes.zh.trim()) {
            zhParts.push(sttRes.zh.trim());
          } else {
            allSegmentsHaveZh = false;
          }
          if (!detectedLang && sttRes.language) detectedLang = sttRes.language;
          if (!routeUsed && sttRes.routeUsed) routeUsed = sttRes.routeUsed;
          if (!modelUsed && sttRes.modelUsed) modelUsed = sttRes.modelUsed;
        }

        const combinedText = textParts.join("\n").trim();
        if (!combinedText) {
          showToast("⚠️ " + (lastSilenceErr || "视频中未识别到清晰人声台词（可能是纯音乐或背景噪音）"), "#d93025");
          finishTask(null, false);
          return;
        }

        // 若 Gemini 一步已返回完整中文翻译，直接使用（省一半时间与额度）；否则走多引擎翻译编排
        let zh = "";
        let trRouteUsed = "";
        if (allSegmentsHaveZh && zhParts.length > 0) {
          zh = zhParts.join("\n").trim();
        } else {
          stageStartMs = Date.now();
          stageLabel = "正在完整翻译为中文（长文本自动分块防截断）...";
          renderStageText();
          const trRes = await runTrackedPortTask({
            action: "translateText",
            text: combinedText,
            preserveParagraphs: true
          }, (progressMsg) => {
            if (!isCancelled && progressMsg) {
              stageLabel = progressMsg;
              renderStageText();
            }
          });

          if (isCancelled || (trRes && trRes.cancelled)) return;
          zh = (trRes && trRes.success && trRes.zh) ? trRes.zh : "";
          trRouteUsed = (trRes && trRes.routeUsed) ? trRes.routeUsed : "";
        }

        const resultData = {
          text: combinedText,
          zh,
          language: detectedLang,
          coveredSec: Math.round(recResult.coveredSec || 0),
          videoDuration: Math.round(recResult.videoDuration || 0),
          segmentsCount: totalSegs,
          routeUsed: routeUsed && trRouteUsed && routeUsed !== trRouteUsed ? `${routeUsed} + ${trRouteUsed}` : (routeUsed || trRouteUsed || ""),
          modelUsed,
          cacheKey: resolvedCacheKey,
          url: sanitizeUrlForCache(window.location.href),
          time: Date.now()
        };

        // 仅当有明确缓存键且未中途切视频串台时写入本地缓存
        if (resolvedCacheKey && !recResult.switchedVideo) {
          saveSpeechCacheBounded(resolvedCacheKey, resultData);
        }
        finishTask(resultData, false);
      } finally {
        clearInterval(stageTimer);
      }
    } catch (err) {
      if (!isCancelled) {
        showToast("❌ 提取音频失败：" + (err && err.message ? err.message : String(err)), "#d93025");
      }
      finishTask(null, false);
    } finally {
      // 终极兜底：任何分支提前 return 或异常退出，绝不残留悬浮条或锁死全局状态
      finishTask(null, false);
    }
  });
}

// ── 高可靠视频音频录制引擎（取消静音保真 / 实时音量监测防幻觉 / 锁视频防串台 / 自动分段）──
async function recordVideoAudioSegments(video, opts, onProgress, registerControls) {
  const maxSeconds      = opts.maxSeconds || 1800;
  const preferredSpeed  = opts.preferredSpeed || 2;

  const origMuted        = video.muted;
  const origPlaybackRate = video.playbackRate;
  const origVolume       = video.volume;

  // 【关键修复】录制前先取消静音并确保视频处于播放状态，再调用 captureStream()，防止暂停态拿到空音轨
  try {
    video.muted = false;
    if (!Number.isFinite(video.volume) || video.volume < 0.2) {
      video.volume = 1;
    }
    if (video.paused) {
      await video.play().catch(() => {});
    }
  } catch (e) {}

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
      const resp = await new Promise((r) => chrome.runtime.sendMessage({ action: "getTabStreamId" }, (res) => {
        void chrome.runtime.lastError;
        r(res);
      }));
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
        }
      }
    } catch (e) {}
  }

  if (!audioStream) {
    try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    try {
      video.muted        = origMuted;
      video.playbackRate = origPlaybackRate;
      video.volume       = origVolume;
    } catch (e) {}
    throw new Error("未能捕获到视频音轨，请确保视频正在播放并已开启声音");
  }

  const effectiveSpeed = isTabCapture ? 1 : preferredSpeed;
  if (!isTabCapture) {
    try {
      if ("preservesPitch" in video) video.preservesPitch = true;
      if ("webkitPreservesPitch" in video) video.webkitPreservesPitch = true;
      video.playbackRate = effectiveSpeed;
    } catch (e) {}
  }

  // 建立实时音频电平监测器（接零增益节点到 destination 保证 Chrome 音频图持续拉流，避免误判静音）
  let meterCtx = null;
  let analyser = null;
  let meterBuf = null;
  try {
    const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
    if (AudioCtxClass) {
      meterCtx = new AudioCtxClass();
      const meterSrc = meterCtx.createMediaStreamSource(audioStream);
      analyser = meterCtx.createAnalyser();
      analyser.fftSize = 512;
      const zeroGain = meterCtx.createGain();
      zeroGain.gain.value = 0;
      meterSrc.connect(analyser);
      analyser.connect(zeroGain);
      zeroGain.connect(meterCtx.destination);
      meterBuf = new Float32Array(analyser.fftSize);
      if (meterCtx.state === "suspended") {
        meterCtx.resume().catch(() => {});
      }
    }
  } catch (e) {
    analyser = null;
  }

  function sampleAudioRms() {
    if (!analyser || !meterBuf || !meterCtx || meterCtx.state !== "running") return -1;
    try {
      analyser.getFloatTimeDomainData(meterBuf);
      let sumSq = 0;
      for (let i = 0; i < meterBuf.length; i++) {
        sumSq += meterBuf[i] * meterBuf[i];
      }
      return Math.sqrt(sumSq / meterBuf.length);
    } catch (e) {
      return -1;
    }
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
    try {
      if (meterCtx && meterCtx.state !== "closed") meterCtx.close();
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
    const SEGMENT_WALL_LIMIT_SEC = 240;

    let recorder = null;
    let currentChunks = [];
    let segmentWallSec = 0;
    let coveredSec = 0;
    let lastMediaTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    let stopped = false;
    let cancelMode = false;
    let rotating = false;
    let restarting = false;
    let switchedVideo = false;
    let timer = null;
    let stopFallbackTimer = null;
    let ignoreLoopUntil = Date.now() + 1500;

    // 锁定当前视频规范身份（比对 videoId 或 origin+pathname，避免 ?t=12 / #hash 变化误判串台）
    const getCanonicalPageKey = () => {
      const uid = extractUniqueVideoIdFromUrl(window.location.href);
      return uid ? ("vid:" + uid) : (location.origin + location.pathname);
    };
    const initialPageKey = getCanonicalPageKey();
    let initialSrc = video.currentSrc || video.src || "";

    // 实时音量统计
    let maxRms = 0;
    let meterSamples = 0;
    let consecutiveSilentTicks = 0;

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
          resolve({ blobs: [], coveredSec: 0, videoDuration: getVideoDuration(), isSilent: false, switchedVideo: false });
          return;
        }
        if (restarting) {
          restarting = false;
          rotating = false;
          currentChunks = [];
          completedBlobs.length = 0;
          coveredSec = 0;
          lastMediaTime = 0;
          maxRms = 0;
          meterSamples = 0;
          consecutiveSilentTicks = 0;
          ignoreLoopUntil = Date.now() + 1500;
          initialSrc = video.currentSrc || video.src || initialSrc;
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
        const isSilent = (meterSamples >= 6 && maxRms < 0.0015);
        resolve({
          blobs: completedBlobs,
          coveredSec,
          videoDuration: getVideoDuration(),
          isSilent,
          switchedVideo
        });
      };
      recorder.start(500);
    }

    function cleanupTracks() {
      video.removeEventListener("ended", onVideoEnded);
      if (timer) { clearInterval(timer); timer = null; }
      if (stopFallbackTimer) { clearTimeout(stopFallbackTimer); stopFallbackTimer = null; }
      try { audioStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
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
      if (recorder && recorder.state !== "inactive") {
        // 延迟至 onstop 刷完尾帧后再恢复原静音/倍速，附 1.5s 兜底超时防死等
        stopFallbackTimer = setTimeout(() => {
          cleanupTracks();
          const isSilent = (meterSamples >= 6 && maxRms < 0.0015);
          resolve({ blobs: cancelMode ? [] : completedBlobs, coveredSec, videoDuration: getVideoDuration(), isSilent, switchedVideo });
        }, 1500);
        try { recorder.stop(); } catch (e) {
          cleanupTracks();
          const isSilent = (meterSamples >= 6 && maxRms < 0.0015);
          resolve({ blobs: cancelMode ? [] : completedBlobs, coveredSec, videoDuration: getVideoDuration(), isSilent, switchedVideo });
        }
      } else {
        cleanupTracks();
        const isSilent = (meterSamples >= 6 && maxRms < 0.0015);
        resolve({ blobs: cancelMode ? [] : completedBlobs, coveredSec, videoDuration: getVideoDuration(), isSilent, switchedVideo });
      }
    };

    const restart = () => {
      if (stopped) return;
      restarting = true;
      rotating = false;
      ignoreLoopUntil = Date.now() + 1500;
      try {
        video.currentTime = 0;
        video.muted = false;
        if (!Number.isFinite(video.volume) || video.volume < 0.2) video.volume = 1;
        if (!isTabCapture) video.playbackRate = effectiveSpeed;
      } catch (e) {}
      video.play().catch(() => {});
      if (recorder && recorder.state !== "inactive") {
        try { recorder.stop(); } catch (e) { restarting = false; }
      } else {
        restarting = false;
        completedBlobs.length = 0;
        coveredSec = 0;
        lastMediaTime = 0;
        maxRms = 0;
        meterSamples = 0;
        consecutiveSilentTicks = 0;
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

      // 1. 严防串台：检测视频身份变更、视频元素移出 DOM 或视频源切换（自动连播下条视频）
      const nowSrc = video.currentSrc || video.src || "";
      if (
        !document.contains(video) ||
        getCanonicalPageKey() !== initialPageKey ||
        (initialSrc && nowSrc && nowSrc !== initialSrc)
      ) {
        switchedVideo = true;
        showToast("⚡ 检测到页面切换了视频，已自动结束当前录制防串台", "#1877f2");
        stop(false);
        return;
      }

      const dur = getVideoDuration();
      const curTime = Number.isFinite(video.currentTime) ? video.currentTime : lastMediaTime;
      const isPlaying = !video.paused && !video.ended && video.readyState >= 2;

      // 2. 检测循环短视频单圈结束（排除刚重头播放/拖动进度条 seeking）
      if (Date.now() >= ignoreLoopUntil && !video.seeking && dur > 2 && lastMediaTime > 2 && curTime < lastMediaTime - 1.5 && curTime < 2.0) {
        stop(false);
        return;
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
            buffering: true,
            hasAudio: maxRms >= 0.0015,
            silenceWarn: false
          });
        }
        return;
      }

      if (recorder && recorder.state === "paused") {
        try { recorder.resume(); } catch (e) {}
      }

      // 防止播放器中途自行恢复静音或重置倍速
      if (video.muted) {
        try { video.muted = false; } catch (e) {}
      }
      if (!isTabCapture && Math.abs(video.playbackRate - effectiveSpeed) > 0.05) {
        try { video.playbackRate = effectiveSpeed; } catch (e) {}
      }

      // 3. 实时采样音频电平
      const rms = sampleAudioRms();
      if (rms >= 0) {
        meterSamples++;
        if (rms > maxRms) maxRms = rms;
        if (rms < 0.0015) consecutiveSilentTicks++;
        else consecutiveSilentTicks = 0;
      }

      const deltaMedia = curTime - lastMediaTime;
      if (deltaMedia > 0 && deltaMedia < 4) {
        coveredSec += deltaMedia;
      } else {
        coveredSec += (TICK_MS / 1000) * effectiveSpeed;
      }
      lastMediaTime = curTime;
      segmentWallSec += (TICK_MS / 1000);

      const silenceWarn = Boolean(video.muted || (consecutiveSilentTicks >= 10 && maxRms < 0.0015));

      if (onProgress) {
        onProgress({
          coveredSec,
          videoDuration: dur,
          speed: effectiveSpeed,
          segmentIndex: completedBlobs.length + 1,
          buffering: false,
          hasAudio: maxRms >= 0.0015,
          silenceWarn
        });
      }

      // 4. 严格封顶：单条视频最多录到 min(maxSeconds, video.duration + 0.5)，绝不再把 30 秒录成 2 分钟
      const effectiveMax = (dur > 2) ? Math.min(maxSeconds, dur + 0.5) : maxSeconds;
      if (coveredSec >= effectiveMax) {
        stop(false);
        return;
      }

      // 5. 超长视频每 4 分钟实录安全切换下一段独立 WebM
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
    english: "🇺🇸 英语", en: "🇺🇸 英语",
    spanish: "🇪🇸 西班牙语", es: "🇪🇸 西班牙语",
    french: "🇫🇷 法语", fr: "🇫🇷 法语",
    german: "🇩🇪 德语", de: "🇩🇪 德语",
    italian: "🇮🇹 意大利语", it: "🇮🇹 意大利语",
    portuguese: "🇧🇷 葡萄牙语", pt: "🇧🇷 葡萄牙语",
    russian: "🇷🇺 俄语", ru: "🇷🇺 俄语",
    japanese: "🇯🇵 日语", ja: "🇯🇵 日语",
    korean: "🇰🇷 韩语", ko: "🇰🇷 韩语",
    chinese: "🇨🇳 中文", zh: "🇨🇳 中文", cmn: "🇨🇳 中文", yue: "🇨🇳 粤语",
    arabic: "🇸🇦 阿拉伯语", ar: "🇸🇦 阿拉伯语",
    hindi: "🇮🇳 印地语", hi: "🇮🇳 印地语",
    dutch: "🇳🇱 荷兰语", nl: "🇳🇱 荷兰语",
    polish: "🇵🇱 波兰语", pl: "🇵🇱 波兰语",
    turkish: "🇹🇷 土耳其语", tr: "🇹🇷 土耳其语",
    vietnamese: "🇻🇳 越南语", vi: "🇻🇳 越南语",
    thai: "🇹🇭 泰语", th: "🇹🇭 泰语",
    indonesian: "🇮🇩 印度尼西亚语", id: "🇮🇩 印度尼西亚语",
    malay: "🇲🇾 马来语", ms: "🇲🇾 马来语",
    ukrainian: "🇺🇦 乌克兰语", uk: "🇺🇦 乌克兰语",
    swedish: "🇸🇪 瑞典语", sv: "🇸🇪 瑞典语",
    danish: "🇩🇰 丹麦语", da: "🇩🇰 丹麦语",
    finnish: "🇫🇮 芬兰语", fi: "🇫🇮 芬兰语",
    norwegian: "🇳🇴 挪威语", no: "🇳🇴 挪威语",
    czech: "🇨🇿 捷克语", cs: "🇨🇿 捷克语",
    slovak: "🇸🇰 斯洛伐克语", sk: "🇸🇰 斯洛伐克语",
    romanian: "🇷🇴 罗马尼亚语", ro: "🇷🇴 罗马尼亚语",
    hungarian: "🇭🇺 匈牙利语", hu: "🇭🇺 匈牙利语",
    greek: "🇬🇷 希腊语", el: "🇬🇷 希腊语",
    hebrew: "🇮🇱 希伯来语", he: "🇮🇱 希伯来语",
    persian: "🇮🇷 波斯语", fa: "🇮🇷 波斯语",
    urdu: "🇵🇰 乌尔都语", ur: "🇵🇰 乌尔都语",
    bengali: "🇧🇩 孟加拉语", bn: "🇧🇩 孟加拉语",
    tamil: "🇮🇳 泰米尔语", ta: "🇮🇳 泰米尔语",
    swahili: "🌍 斯瓦希里语", sw: "🌍 斯瓦希里语",
    malagasy: "🇲🇬 马达加斯加语", mg: "🇲🇬 马达加斯加语",
    amharic: "🇪🇹 阿姆哈拉语", am: "🇪🇹 阿姆哈拉语",
    somali: "🇸🇴 索马里语", so: "🇸🇴 索马里语",
    hausa: "🇳🇬 豪萨语", ha: "🇳🇬 豪萨语",
    yoruba: "🇳🇬 约鲁巴语", yo: "🇳🇬 约鲁巴语",
    khmer: "🇰🇭 高棉语", km: "🇰🇭 高棉语",
    lao: "🇱🇦 老挝语", lo: "🇱🇦 老挝语",
    myanmar: "🇲🇲 缅甸语", my: "🇲🇲 缅甸语",
    nepali: "🇳🇵 尼泊尔语", ne: "🇳🇵 尼泊尔语",
    tagalog: "🇵🇭 菲律宾语", tl: "🇵🇭 菲律宾语", fil: "🇵🇭 菲律宾语",
    catalan: "🇪🇸 加泰罗尼亚语", ca: "🇪🇸 加泰罗尼亚语",
    croatian: "🇭🇷 克罗地亚语", hr: "🇭🇷 克罗地亚语",
    serbian: "🇷🇸 塞尔维亚语", sr: "🇷🇸 塞尔维亚语",
    bulgarian: "🇧🇬 保加利亚语", bg: "🇧🇬 保加利亚语",
    lithuanian: "🇱🇹 立陶宛语", lt: "🇱🇹 立陶宛语",
    latvian: "🇱🇻 拉脱维亚语", lv: "🇱🇻 拉脱维亚语",
    estonian: "🇪🇪 爱沙尼亚语", et: "🇪🇪 爱沙尼亚语",
    slovenian: "🇸🇮 斯洛文尼亚语", sl: "🇸🇮 斯洛文尼亚语",
    afrikaans: "🇿🇦 南非荷兰语", af: "🇿🇦 南非荷兰语"
  };

  const rawLang   = (data.language || "").trim();
  const langCode  = rawLang.toLowerCase();
  const langBase  = langCode.split(/[-_]/)[0];
  const langLabel = LANG_MAP[langCode] || LANG_MAP[langBase] || (rawLang ? `🌐 ${rawLang}` : "");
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

  if (data.modelUsed) {
    const mBadge = document.createElement("span");
    mBadge.className = "fbs-speech-badge";
    mBadge.textContent = `🤖 ${data.modelUsed}`;
    badgesWrap.appendChild(mBadge);
  }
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
    navigator.clipboard.writeText(fullText)
      .then(() => showToast("📋 全部台词与翻译已复制"))
      .catch(() => showToast("⚠️ 复制失败，请手动选中复制", "#d93025"));
  };

  if (data.zh) {
    const copyZhBtn = document.createElement("button");
    copyZhBtn.className = "fbs-btn fbs-btn-sec";
    copyZhBtn.textContent = "📋 仅中文";
    copyZhBtn.onclick = () => {
      navigator.clipboard.writeText(data.zh)
        .then(() => showToast("📋 中文翻译已复制"))
        .catch(() => showToast("⚠️ 复制失败，请手动选中复制", "#d93025"));
    };
    btnBar.appendChild(copyZhBtn);
  }

  const reBtn = document.createElement("button");
  reBtn.className = "fbs-btn fbs-btn-sec";
  reBtn.style.flex = "1";
  reBtn.textContent = data.fromInstantSubtitle ? "🎙️ 改用录音重提" : "🔄 重新提取";
  reBtn.onclick = () => {
    const cacheKey = data.cacheKey || getVideoSpeechKey();
    const rerun = () => {
      modal.remove();
      getOrExtractSpeech((result, fc) => {
        if (!result) return;
        showSpeechModal(result, fc);
      }, true);
    };
    if (cacheKey) chrome.storage.local.remove(cacheKey, rerun);
    else rerun();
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
  if (typeof fbsState.activeLightboxCleanup === "function") {
    fbsState.activeLightboxCleanup();
    fbsState.activeLightboxCleanup = null;
  }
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
    if (fbsState.activeLightboxCleanup === closeLightbox) {
      fbsState.activeLightboxCleanup = null;
    }
    overlay.remove();
  }
  fbsState.activeLightboxCleanup = closeLightbox;

  overlay.addEventListener("click", closeLightbox);
  document.addEventListener("keydown", onKeyDown);
  overlay.appendChild(bigImg);
  overlay.appendChild(tip);
  document.body.appendChild(overlay);
}

// ── 视频截图（采用 clientWidth/clientHeight 规避滚动条裁剪偏移）──
function handleVideoCapture(isContinuous) {
  const video = findActiveVideo();
  if (!video) {
    showToast("⚠️ 未检测到画面中的视频，已切换为自由框选截图", "#d93025");
    handleAreaCapture(isContinuous);
    return;
  }
  const r = video.getBoundingClientRect();
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = document.documentElement.clientHeight || window.innerHeight;
  const x1 = Math.max(0, r.left);
  const y1 = Math.max(0, r.top);
  const x2 = Math.min(vw, r.right);
  const y2 = Math.min(vh, r.bottom);
  const clampedRect = { x: x1, y: y1, width: Math.max(10, x2 - x1), height: Math.max(10, y2 - y1) };
  captureAndShow({
    title: getPageTitle(),
    url: location.href,
    platform: detectPlatform().name,
    metrics: extractEngagementMetrics(video),
    rect: clampedRect,
    vw,
    vh,
    isContinuous: Boolean(isContinuous)
  }, () => handleVideoCapture(true));
}

// ── 框选截图（支持 ESC 取消 + 窗口外松手完成 + 防止页面文本误选）──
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
  const cleanupOverlay = () => {
    window.removeEventListener("mouseup", onMouseUp);
    document.removeEventListener("keydown", onKeyDown);
    if (overlay.parentNode) overlay.remove();
  };
  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      drawing = false;
      cleanupOverlay();
    }
  };
  const onMouseUp = (e) => {
    if (!drawing) return;
    drawing = false;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const ex = Math.max(0, Math.min(vw, e.clientX));
    const ey = Math.max(0, Math.min(vh, e.clientY));
    const rect = {
      x: Math.min(sx, ex),
      y: Math.min(sy, ey),
      width: Math.abs(sx - ex),
      height: Math.abs(sy - ey)
    };
    cleanupOverlay();
    if (rect.width > 10 && rect.height > 10) {
      captureAndShow({
        title: getPageTitle(),
        url: location.href,
        platform: detectPlatform().name,
        metrics: extractEngagementMetrics(),
        rect,
        vw,
        vh,
        isContinuous: Boolean(isContinuous)
      }, () => handleAreaCapture(true));
    }
  };

  overlay.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    drawing = true;
    sx = e.clientX;
    sy = e.clientY;
    box.style.cssText = "display:block;left:" + sx + "px;top:" + sy + "px;width:0;height:0;";
  });
  overlay.addEventListener("mousemove", (e) => {
    if (!drawing) return;
    e.preventDefault();
    box.style.width  = Math.abs(e.clientX - sx) + "px";
    box.style.height = Math.abs(e.clientY - sy) + "px";
    box.style.left   = Math.min(e.clientX, sx) + "px";
    box.style.top    = Math.min(e.clientY, sy) + "px";
  });
  window.addEventListener("mouseup", onMouseUp);
  document.addEventListener("keydown", onKeyDown);
}

// ── 截图裁剪（截屏瞬间隐藏插件浮层防入画 + 遇频控自动重试）──
function captureAndShow(info, captureAgain) {
  const uiIds = ["fbs-float-bar", "fbs-toast", "fbs-modal", "fbs-record-bar"];
  const hiddenBackups = [];
  const hideExtUi = () => {
    hiddenBackups.length = 0;
    uiIds.forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        hiddenBackups.push({ el, vis: el.style.visibility });
        el.style.visibility = "hidden";
      }
    });
  };
  const restoreExtUi = () => {
    hiddenBackups.forEach(({ el, vis }) => {
      try { el.style.visibility = vis; } catch (e) {}
    });
    hiddenBackups.length = 0;
  };

  function attemptCapture(retryLeft) {
    hideExtUi();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      chrome.runtime.sendMessage({ action: "captureTab" }, (res) => {
        restoreExtUi();
        const runtimeErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : "";
        if (!res || !res.success) {
          const errMsg = (res && res.error) || runtimeErr || "未知错误";
          if (retryLeft > 0 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(errMsg)) {
            setTimeout(() => attemptCapture(retryLeft - 1), 600);
            return;
          }
          if (/all_urls|activeTab/i.test(errMsg)) {
            showToast("❌ 截图权限未就绪：请先点一次右上角 📸 图标，或在扩展「详情 → 网站访问权限」设为「在所有网站上」", "#d93025");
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
    }));
  }
  setTimeout(() => attemptCapture(1), 120);
}

// ── Toast（避让顶部录音条 + 双定时器防误删）──────────────────
function showToast(text, color) {
  if (window._fbsToast) { clearTimeout(window._fbsToast); window._fbsToast = null; }
  if (window._fbsToastRemove) { clearTimeout(window._fbsToastRemove); window._fbsToastRemove = null; }
  let t = document.getElementById("fbs-toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "fbs-toast";
    document.body.appendChild(t);
  }
  t.textContent = text;
  const hasRecordBar = Boolean(document.getElementById("fbs-record-bar"));
  t.className = hasRecordBar ? "fbs-toast-show fbs-toast-below-bar" : "fbs-toast-show";
  t.style.backgroundColor = color || "rgba(0,0,0,0.85)";
  window._fbsToast = setTimeout(() => {
    t.className = hasRecordBar ? "fbs-toast-hide fbs-toast-below-bar" : "fbs-toast-hide";
    window._fbsToastRemove = setTimeout(() => {
      if (t.parentNode) t.remove();
      window._fbsToastRemove = null;
    }, 400);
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
    if (fbsState.activeModalCleanup === closeModalAndCleanup) {
      fbsState.activeModalCleanup = null;
    }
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

  // ── 四平台互动数据条（自动识别，支持手动微调与重新抓取）──
  const initialMetrics = (info && info.metrics) ? info.metrics : extractEngagementMetrics();
  const metricsBox = document.createElement("div");
  metricsBox.className = "fbs-metrics-box";

  const metricsHeader = document.createElement("div");
  metricsHeader.className = "fbs-metrics-header";
  const metricsTitle = document.createElement("span");
  metricsTitle.textContent = "📊 互动数据（自动识别，可手动微调）";
  const metricsRefreshBtn = document.createElement("button");
  metricsRefreshBtn.type = "button";
  metricsRefreshBtn.className = "fbs-mini-btn";
  metricsRefreshBtn.textContent = "🔄 重抓";
  metricsHeader.appendChild(metricsTitle);
  metricsHeader.appendChild(metricsRefreshBtn);
  metricsBox.appendChild(metricsHeader);

  const metricsGrid = document.createElement("div");
  metricsGrid.className = "fbs-metrics-grid";

  const metricDefs = [
    { key: "views",    label: "▶️ 播放", placeholder: "-" },
    { key: "likes",    label: "👍 点赞", placeholder: "-" },
    { key: "comments", label: "💬 留言", placeholder: "-" },
    { key: "shares",   label: "↗️ 转发", placeholder: "-" }
  ];
  const metricInputs = {};

  metricDefs.forEach((def) => {
    const item = document.createElement("div");
    item.className = "fbs-metric-item";
    const lbl = document.createElement("label");
    lbl.textContent = def.label;
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "fbs-metric-input";
    inp.placeholder = def.placeholder;
    inp.value = (initialMetrics && initialMetrics[def.key]) ? initialMetrics[def.key] : "";
    metricInputs[def.key] = inp;
    item.appendChild(lbl);
    item.appendChild(inp);
    metricsGrid.appendChild(item);
  });
  metricsBox.appendChild(metricsGrid);

  metricsRefreshBtn.addEventListener("click", () => {
    const fresh = extractEngagementMetrics();
    metricDefs.forEach((def) => {
      if (fresh[def.key]) metricInputs[def.key].value = fresh[def.key];
    });
    const summary = formatMetricsSummary({
      views: metricInputs.views.value,
      likes: metricInputs.likes.value,
      comments: metricInputs.comments.value,
      shares: metricInputs.shares.value
    });
    showToast(summary ? "✅ 已刷新互动数据" : "⚠️ 当前页面暂未检测到可公开读取的互动数字");
  });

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
    navigator.clipboard.writeText(notesText.value)
      .then(() => showToast("📋 内容已复制"))
      .catch(() => showToast("⚠️ 复制失败，请手动选中复制", "#d93025"));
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
  Promise.all([
    new Promise((resolve) => chrome.storage.local.get([
      "optNotes", "categories", "lastSelectedCategory", "catDateMode",
      "ocrUsed", "ocrLimit", "ocrMonth", "ocrAutoCheck",
      "ocrSkipInContinuous", "optMetricsInNotes", "optMetricsRow", "optGeminiOcrFallback"
    ], (d) => resolve(d || {}))),
    requestConfigStatus()
  ]).then(([data, cfgStatus]) => {
    if (modalClosed) return;

    const effectiveMetricsInNotes = (data.optMetricsInNotes !== false) && (data.optNotes !== false);
    const effectiveMetricsRow     = (data.optMetricsRow === true);
    const showMetricsBox          = effectiveMetricsInNotes || effectiveMetricsRow;
    if (showMetricsBox && ["Facebook", "YouTube", "TikTok", "Instagram"].includes(info.platform)) {
      const modeHints = [];
      if (effectiveMetricsInNotes) modeHints.push("备注顶部");
      if (effectiveMetricsRow) modeHints.push("独立行/列");
      metricsTitle.textContent = `📊 互动数据 → ${modeHints.join(" + ")}`;
      bodyWrap.insertBefore(metricsBox, impWrap);
    }

    if (data.optNotes !== false) {
      bodyWrap.appendChild(notesLabel);

      const now = new Date();
      const monthKey = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
      const used  = (data.ocrMonth === monthKey) ? (data.ocrUsed || 0) : 0;
      const limit = data.ocrLimit || 25000;
      const imgFp = computeImageFingerprint(base64);
      const hasGeminiOcrFallback = Boolean(cfgStatus && cfgStatus.hasGeminiKey && data.optGeminiOcrFallback !== false);

      if (used < limit || hasGeminiOcrFallback) {
        if (used >= limit && hasGeminiOcrFallback) {
          ocrLbl.textContent = "🔍 识别图片文字（Gemini 视觉兜底）";
        }
        bodyWrap.appendChild(ocrRow);

        function applyOcrTextSafely(newOcrBlock, prevOcrBlock) {
          const cur = notesText.value;
          if (!cur.trim()) {
            notesText.value = newOcrBlock;
          } else if (prevOcrBlock && cur.endsWith(prevOcrBlock)) {
            notesText.value = cur.slice(0, cur.length - prevOcrBlock.length) + newOcrBlock;
          } else if (cur.trim() === prevOcrBlock) {
            notesText.value = newOcrBlock;
          } else {
            notesText.value = cur.trimEnd() + "\n\n" + newOcrBlock;
          }
          updateCharCount();
        }

        function runOcrFlow() {
          if (modalClosed || !ocrCheck.checked) return;

          // 命中同图缓存：0 请求直接秒填（不覆盖用户已手写的笔记）
          const cached = fbsState.ocrCache.get(imgFp);
          if (cached) {
            const block = cached.zh ? (cached.zh + "\n----------\n" + cached.text) : cached.text;
            if (block) applyOcrTextSafely(block, "");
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
            const rtErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : "";
            if (modalClosed || activeOcrReqId !== reqId) return;
            ocrSpin.style.display = "none";
            ocrCheck.disabled = false;

            if (res && res.cancelled) return;

            if (!rtErr && res && res.success) {
              if (res.empty) {
                rememberOcrCache(imgFp, { empty: true, text: "", zh: "" });
                ocrLbl.textContent = "🔍 未识别到文字";
              } else {
                const rawOcrBlock = res.text;
                applyOcrTextSafely(rawOcrBlock, "");
                ocrLbl.textContent = "🔄 正在翻译中...";
                chrome.runtime.sendMessage({
                  action: "translateText",
                  text: res.text,
                  requestId: reqId
                }, (tr) => {
                  const trErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : "";
                  if (modalClosed || activeOcrReqId !== reqId) return;
                  if (tr && tr.cancelled) return;
                  if (!trErr && tr && tr.success && tr.zh) {
                    applyOcrTextSafely(tr.zh + "\n----------\n" + res.text, rawOcrBlock);
                    rememberOcrCache(imgFp, { text: res.text, zh: tr.zh, ocrRemain: res.ocrRemain });
                    ocrLbl.textContent = res.ocrEngine === "Gemini 视觉识图"
                      ? "✅ Gemini 视觉识图+翻译完成"
                      : ("✅ 识别+翻译完成（本月剩余 " + res.ocrRemain + " 次）");
                  } else {
                    ocrLbl.textContent = res.ocrEngine === "Gemini 视觉识图"
                      ? "✅ Gemini 视觉识图完成（翻译暂不可用）"
                      : ("✅ 识别完成（本月剩余 " + res.ocrRemain + " 次，翻译暂不可用）");
                  }
                });
              }
            } else {
              ocrLbl.textContent = "❌ " + (res?.error || rtErr || "识别失败");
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

        // 自动 OCR：默认关闭（谁需要谁开启或截图时按需勾选），开启后受「连截暂停」+ 600ms 防抖与同图缓存保护
        const skipContOcr = (data.ocrSkipInContinuous !== false);
        const shouldAutoOcr = (data.ocrAutoCheck === true) && !(info.isContinuous && skipContOcr);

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
        } else if (data.ocrAutoCheck === true && info.isContinuous && skipContOcr) {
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
      if (fbsState.speechTask.active && currentSpeechKey && fbsState.speechTask.cacheKey === currentSpeechKey) {
        speechBtn.textContent = "⏳ 台词提取中（点击订阅自动填入）";
        speechBtn.style.background = "#e7f3ff";
        speechBtn.style.borderColor = "#1877f2";
        speechBtn.style.color = "#1877f2";
      } else if (currentSpeechKey) {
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

    const list = (Array.isArray(data.categories) && data.categories.length > 0) ? data.categories : DEFAULT_CATEGORIES.slice();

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
      const trimmed = val.trim().slice(0, 40);
      chrome.storage.local.get(["categories"], (d) => {
        const l = (Array.isArray(d?.categories) && d.categories.length > 0) ? d.categories.slice() : DEFAULT_CATEGORIES.slice();
        if (!l.includes(trimmed)) {
          if (l.length >= 50) {
            showToast("⚠️ 分类数量已达 50 个上限", "#d93025");
            return;
          }
          l.push(trimmed);
        }
        chrome.storage.local.set({ categories: l, lastSelectedCategory: trimmed }, () => {
          if (![...selectCat.options].some((o) => o.value === trimmed)) {
            const o = document.createElement("option");
            o.value = trimmed;
            o.textContent = trimmed;
            selectCat.insertBefore(o, useDateMode ? selectCat.options[1] : selectCat.options[0]);
          }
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

      let videoId = extractUniqueVideoIdFromUrl(info.url);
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

      const currentMetricsText = formatMetricsSummary({
        views:    metricInputs.views ? metricInputs.views.value : "",
        likes:    metricInputs.likes ? metricInputs.likes.value : "",
        comments: metricInputs.comments ? metricInputs.comments.value : "",
        shares:   metricInputs.shares ? metricInputs.shares.value : ""
      });

      cb({
        imgBase64:   base64,
        videoUrl:    info.url,
        videoTitle:  info.title,
        platform:    info.platform || "Web",
        date:        dateStr,
        category:    selectCat.value,
        notes:       (cfg.optNotes !== false) ? notesText.value.trim() : "",
        metricsText: currentMetricsText,
        importance:  selectedImportance,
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
      if (res && (res.status === "success" || res.success)) onSuccess(res);
      else onFail(res?.message || res?.error || "上传失败，请检查配置");
    });
  }

  let isSubmitting = false;

  submitBtn.addEventListener("click", () => {
    if (isSubmitting) return;
    isSubmitting = true;
    stateDiv.style.display = "block";
    stateDiv.style.color   = "#1877f2";
    stateDiv.textContent   = "⏳ 正在上传到谷歌网盘...";
    submitBtn.disabled = true;
    continueBtn.disabled = true;

    buildPayload((payload, err) => {
      if (err) {
        isSubmitting = false;
        stateDiv.style.color = "#d93025";
        stateDiv.textContent = err;
        submitBtn.disabled = false;
        continueBtn.disabled = false;
        return;
      }
      doUpload(
        payload,
        (res) => {
          isSubmitting = false;
          if (res && res.oldGasMetricsWarning) {
            stateDiv.style.color = "#b45309";
            stateDiv.textContent = "⚠️ 截图已上传，但线上 GAS 为旧版未写「互动独立一行」：请更新部署新版 apps_script.gs（管理部署 → 新版本）";
          } else {
            stateDiv.style.color = "#137333";
            stateDiv.textContent = "✅ 上传成功！";
          }
          submitBtn.disabled = false;
          continueBtn.disabled = false;
        },
        (e) => {
          isSubmitting = false;
          stateDiv.style.color = "#d93025";
          stateDiv.textContent = "❌ " + e;
          submitBtn.disabled = false;
          continueBtn.disabled = false;
        }
      );
    });
  });

  continueBtn.addEventListener("click", () => {
    if (isSubmitting) return;
    isSubmitting = true;
    submitBtn.disabled = true;
    continueBtn.disabled = true;
    buildPayload((payload, err) => {
      if (err) {
        isSubmitting = false;
        submitBtn.disabled = false;
        continueBtn.disabled = false;
        showToast(err, "#d93025");
        return;
      }
      closeModalAndCleanup();
      showToast("📤 后台上传中...", "#1877f2");
      doUpload(
        payload,
        (res) => {
          if (res && res.oldGasMetricsWarning) {
            showToast("⚠️ 已上传，但线上 GAS 为旧版未写「互动独立一行」，请更新部署新版 apps_script.gs", "#b45309");
          } else {
            showToast("✅ 上传成功！", "#24b263");
          }
        },
        (e) => showToast("❌ " + e, "#d93025")
      );
      if (captureAgain) captureAgain();
    });
  });
}
