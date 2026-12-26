// ============================================================
//  智能截图助手 Pro v2.4.1 — Background Service Worker
//  核心特性：
//  1. 多 AI 引擎自由切换与自动容灾：Google Gemini（小语种语音直出识别+翻译+视觉 OCR 兜底）、
//     NVIDIA NIM（强力大模型翻译）、Groq（Whisper + Llama）与 Google 免费翻译。
//  2. 全通道 VPN 稳定容灾（直连/自定义 → 自动切 GAS 后端中转），免额外访问令牌。
//  3. 受限文档支持：后台直接读取本地配置的 GCP 服务账号 JSON 随上传发给 GAS。
//  4. 全局串行排队 + 作废任务取消 + 429 自动重试 + 长文本分块翻译防截断/防吞字。
// ============================================================

const DEFAULT_GROQ_BASE           = "https://api.groq.com/openai/v1";
const DEFAULT_GEMINI_BASE         = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_VERTEX_EXPRESS_BASE = "https://aiplatform.googleapis.com/v1/publishers/google/models";
const DEFAULT_NVIDIA_BASE         = "https://integrate.api.nvidia.com/v1";

const GEMINI_FALLBACK_FLASH_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-4-hydrogen",
  "gemini-3.5-flash",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-flash-latest"
];

const VERTEX_EXPRESS_FLASH_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-4-hydrogen",
  "gemini-3.1-flash-lite"
];

const GROQ_TRANSLATE_MODELS = [
  "openai/gpt-oss-20b",
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant"
];

function isGoogleAqKey(rawKey) {
  return /^AQ\.[0-9A-Za-z._=-]{20,}$/.test(String(rawKey || "").trim());
}

function isVertexExpressKey(rawKey) {
  // 兼容旧符号名：注意 2026 年新版 Google AI Studio Key 也以 AQ. 开头，绝不按前缀强行走 Vertex Express！
  return isGoogleAqKey(rawKey);
}

// 每个 AQ. Key 命中的实际端点缓存（"studio" = generativelanguage.googleapis.com，"vertex" = aiplatform.googleapis.com）
// 仅保存脱敏指纹，绝不额外落盘明文 Key；默认所有 Key（含 AQ.）一律优先走 Google AI Studio
const geminiKeyEndpointMem = {};

function getGeminiKeyFingerprint(rawKey) {
  const k = String(rawKey || "").trim();
  if (k.length < 16) return "";
  return `${k.slice(0, 8)}..${k.slice(-6)}:${k.length}`;
}

function getPreferredGeminiEndpoint(rawKey, storedMap) {
  if (!isGoogleAqKey(rawKey)) return "studio";
  const fp = getGeminiKeyFingerprint(rawKey);
  if (!fp) return "studio";
  const memVal = geminiKeyEndpointMem[fp];
  if (memVal === "vertex" || memVal === "studio") return memVal;
  const storedVal = (storedMap && typeof storedMap === "object") ? storedMap[fp] : "";
  if (storedVal === "vertex" || storedVal === "studio") {
    geminiKeyEndpointMem[fp] = storedVal;
    return storedVal;
  }
  return "studio";
}

function rememberGeminiEndpoint(rawKey, endpoint) {
  if (!isGoogleAqKey(rawKey) || (endpoint !== "studio" && endpoint !== "vertex")) return;
  const fp = getGeminiKeyFingerprint(rawKey);
  if (!fp) return;
  const prev = geminiKeyEndpointMem[fp];
  geminiKeyEndpointMem[fp] = endpoint;
  if (prev === endpoint) return;
  try {
    chrome.storage.local.get(["geminiKeyEndpoints"], (d) => {
      if (chrome.runtime.lastError) return;
      const map = (d && d.geminiKeyEndpoints && typeof d.geminiKeyEndpoints === "object" && !Array.isArray(d.geminiKeyEndpoints))
        ? { ...d.geminiKeyEndpoints }
        : {};
      map[fp] = endpoint;
      const keys = Object.keys(map);
      if (keys.length > 40) {
        for (const oldK of keys.slice(0, keys.length - 40)) delete map[oldK];
      }
      safeStorageSet({ geminiKeyEndpoints: map });
    });
  } catch (e) {}
}

function isGoogleEndpointMismatchError(httpStatus, errMessage, rawText) {
  if (httpStatus !== 401 && httpStatus !== 403 && httpStatus !== 400) return false;
  const combined = ((errMessage || "") + " " + (rawText || "")).toLowerCase();
  if (combined.includes("location is not supported") || combined.includes("user location")) return false;
  return (
    combined.includes("has not been used in project") ||
    combined.includes("service_disabled") ||
    combined.includes("is disabled") ||
    combined.includes("api_key_service_blocked") ||
    combined.includes("access_token_type_unsupported") ||
    combined.includes("api keys are not supported") ||
    combined.includes("invalid authentication credentials") ||
    combined.includes("request had invalid authentication") ||
    combined.includes("aiplatform.googleapis.com") ||
    combined.includes("generativelanguage.googleapis.com") ||
    (httpStatus === 401 && combined.includes("unauthenticated")) ||
    (httpStatus === 403 && combined.includes("permission_denied"))
  );
}

function isRetiredGeminiModel(modelId) {
  return /^gemini-(?:1(?:\.\d+)?|2(?:\.\d+)?)(?:-|$)|^gemini-3\.1-flash-lite-preview$/i.test(String(modelId || "").trim());
}

const ALLOWED_SUBTITLE_CDN_DOMAINS = [
  "youtube.com",
  "googlevideo.com",
  "tiktok.com",
  "tiktokcdn.com",
  "tiktokcdn-us.com",
  "tiktokcdn-eu.com",
  "tiktokv.com",
  "ttwstatic.com",
  "byteoversea.com",
  "ibytedtos.com",
  "fbcdn.net",
  "fbsbx.com",
  "facebook.com",
  "cdninstagram.com",
  "instagram.com"
];

const ALLOWED_NVIDIA_MODELS = [
  "meta/llama-4-scout-17b-16e-instruct",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "google/gemma-4-31b-it",
  "mistralai/mistral-large-3-675b-instruct-2512",
  "meta/llama-3.3-70b-instruct"
];
const DEFAULT_NVIDIA_MODEL = "meta/llama-4-scout-17b-16e-instruct";

// ── 通道健康度缓存（15 分钟内记住可用最快通道，避免直连 VPN 超时反复拖慢每次请求）──
const ROUTE_PREFER_TTL_MS = 15 * 60 * 1000;
const routePreferCache = {
  groq:   { prefer: "", updatedAt: 0 },
  gemini: { prefer: "", updatedAt: 0 },
  nvidia: { prefer: "", updatedAt: 0 }
};

function getPreferredRoute(provider) {
  const rec = routePreferCache[provider];
  if (!rec || !rec.prefer) return "";
  if (Date.now() - rec.updatedAt > ROUTE_PREFER_TTL_MS) {
    rec.prefer = "";
    rec.updatedAt = 0;
    return "";
  }
  return rec.prefer;
}

function setPreferredRoute(provider, routeType) {
  if (!routePreferCache[provider]) return;
  routePreferCache[provider] = { prefer: routeType, updatedAt: Date.now() };
}

function safeStorageSet(obj) {
  try {
    chrome.storage.local.set(obj, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {}
}

let lastFastLiteProbeAt = 0;

// ── 智能 AI Key 池自动识别与轮询游标（同平台多 Key 自动接力防限流）──
const keyPoolCursor = { gemini: 0, nvidia: 0, groq: 0, ocr: 0 };

function detectApiKeyType(rawToken) {
  let s = String(rawToken || "").trim();
  if (!s) return null;
  s = s.replace(/^["'`(<\[{（【]+|["'`>\]})）】.,;，；]+$/g, "").trim();
  if (!s) return null;

  if (/^ocr\s*[:=]\s*/i.test(s)) {
    const k = s.replace(/^ocr\s*[:=]\s*/i, "").trim();
    return k.length >= 6 ? { type: "ocr", key: k } : null;
  }
  // 剥离常见复制带上的标签前缀（如 "Gemini: AIza..."、"Vertex: AQ...."、"key=gsk_..."）
  const stripped = s.replace(/^(?:google|gemini|vertex|vertex[_-]?ai|nvidia|nim|groq|api[_-]?key|key)\s*[:=]\s*/i, "").trim();
  const k = stripped || s;

  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(k) || isVertexExpressKey(k)) return { type: "gemini", key: k };
  if (/^nvapi-[0-9A-Za-z_-]{20,}$/.test(k)) return { type: "nvidia", key: k };
  if (/^gsk_[0-9A-Za-z_-]{20,}$/.test(k)) return { type: "groq", key: k };
  if (/^helloworld$/i.test(k) || /^K\d{10,20}$/.test(k) || /^OCRS[0-9A-Za-z]{8,24}$/i.test(k) || /^[0-9a-f]{10,16}$/i.test(k)) {
    return { type: "ocr", key: k };
  }
  return null;
}

function getPooledKeys(cfg) {
  const buckets = { gemini: [], nvidia: [], groq: [], ocr: [] };
  const seen = new Set();
  const pushUnique = (type, key) => {
    const k = typeof key === "string" ? key.trim() : "";
    if (!k || !buckets[type] || seen.has(k)) return;
    seen.add(k);
    buckets[type].push(k);
  };

  if (Array.isArray(cfg?.aiKeyPool)) {
    for (const item of cfg.aiKeyPool) {
      if (typeof item === "string") {
        const d = detectApiKeyType(item);
        if (d) pushUnique(d.type, d.key);
      } else if (item && typeof item === "object" && typeof item.key === "string") {
        const k = item.key.trim();
        const t = ["gemini", "nvidia", "groq", "ocr"].includes(item.type) ? item.type : (detectApiKeyType(k)?.type || "");
        if (t && k) pushUnique(t, k);
      }
    }
  } else {
    // 兼容旧版单 Key 字段（仅在尚未初始化 aiKeyPool 时兜底）
    if (cfg?.geminiKey) pushUnique("gemini", cfg.geminiKey);
    if (cfg?.nvidiaKey) pushUnique("nvidia", cfg.nvidiaKey);
    if (cfg?.groqKey)   pushUnique("groq", cfg.groqKey);
    if (cfg?.visionKey) pushUnique("ocr", cfg.visionKey);
  }
  return buckets;
}

function orderKeysFromCursor(keys, type) {
  if (!Array.isArray(keys) || keys.length <= 1) return keys || [];
  const start = (keyPoolCursor[type] || 0) % keys.length;
  return keys.slice(start).concat(keys.slice(0, start));
}

function markKeyHealthy(keys, type, keyVal) {
  const idx = Array.isArray(keys) ? keys.indexOf(keyVal) : -1;
  if (idx >= 0) keyPoolCursor[type] = idx;
}

const ALLOWED_CONTENT_DOMAINS = [
  "facebook.com",
  "youtube.com",
  "instagram.com",
  "tiktok.com",
  "pinterest.com",
  "pinterest.co.uk",
  "behance.net",
  "dribbble.com",
  "flickr.com"
];

const BUILTIN_GROQ_HOST_PATTERNS = [
  (host) => host === "api.groq.com",
  (host) => host === "gateway.ai.cloudflare.com",
  (host) => host.endsWith(".workers.dev") && host.length > ".workers.dev".length
];

// ── 取消控制与活跃请求追踪 ────────────────────────────────────
const cancelledRequestIds = new Set();
const activeControllers   = new Map(); // requestId -> Set<AbortController>

function markCancelled(requestId) {
  if (!requestId || typeof requestId !== "string") return;
  cancelledRequestIds.add(requestId);
  if (cancelledRequestIds.size > 300) {
    const first = cancelledRequestIds.values().next().value;
    cancelledRequestIds.delete(first);
  }
  const set = activeControllers.get(requestId);
  if (set) {
    set.forEach((ctrl) => {
      try { ctrl.abort(); } catch (e) {}
    });
    activeControllers.delete(requestId);
  }
}

function isCancelled(requestId) {
  return Boolean(requestId && cancelledRequestIds.has(requestId));
}

function registerController(requestId, controller) {
  if (!requestId) return;
  if (!activeControllers.has(requestId)) {
    activeControllers.set(requestId, new Set());
  }
  activeControllers.get(requestId).add(controller);
}

function unregisterController(requestId, controller) {
  if (!requestId) return;
  const set = activeControllers.get(requestId);
  if (set) {
    set.delete(controller);
    if (set.size === 0) activeControllers.delete(requestId);
  }
}

function sleep(ms, requestId) {
  return new Promise((resolve) => {
    if (ms <= 0 || isCancelled(requestId)) { resolve(); return; }
    const step = 150;
    let waited = 0;
    const timer = setInterval(() => {
      waited += step;
      if (waited >= ms || isCancelled(requestId)) {
        clearInterval(timer);
        resolve();
      }
    }, step);
  });
}

async function managedFetch(url, options, requestId, timeoutMs) {
  if (isCancelled(requestId)) {
    const err = new Error("REQUEST_CANCELLED");
    err.isCancelled = true;
    throw err;
  }
  const controller = new AbortController();
  registerController(requestId, controller);
  let timeoutHandle = null;
  let timedOut = false;
  if (timeoutMs && timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch (e) {}
    }, timeoutMs);
  }
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (isCancelled(requestId)) {
      const cancelErr = new Error("REQUEST_CANCELLED");
      cancelErr.isCancelled = true;
      throw cancelErr;
    }
    if (timedOut) {
      const timeoutErr = new Error(`请求超时 (${Math.max(1, Math.round(timeoutMs / 1000))}s)`);
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    unregisterController(requestId, controller);
  }
}

// ── 全局串行队列（防止快速连截并发轰炸 OCR / Groq 触发 429）──────
function createSerialQueue(defaultIntervalMs) {
  const queue = [];
  let running = false;
  let lastRunAt = 0;

  async function pump() {
    if (running) return;
    running = true;
    while (queue.length > 0) {
      const item = queue.shift();
      if (isCancelled(item.requestId)) {
        item.resolve({ success: false, cancelled: true, error: "请求已取消" });
        continue;
      }
      const interval = item.minIntervalMs != null ? item.minIntervalMs : defaultIntervalMs;
      const elapsed = Date.now() - lastRunAt;
      if (lastRunAt > 0 && elapsed < interval) {
        await sleep(interval - elapsed, item.requestId);
      }
      if (isCancelled(item.requestId)) {
        item.resolve({ success: false, cancelled: true, error: "请求已取消" });
        continue;
      }
      lastRunAt = Date.now();
      try {
        const result = await item.fn();
        item.resolve(result);
      } catch (err) {
        item.reject(err);
      }
    }
    running = false;
  }

  return function enqueue(fn, requestId, minIntervalMs) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, requestId, minIntervalMs, resolve, reject });
      pump();
    });
  };
}

const ocrQueue    = createSerialQueue(1100);
const groqQueue   = createSerialQueue(200);
const geminiQueue = createSerialQueue(150);
const nvidiaQueue = createSerialQueue(200);

// ── 存储与权限辅助 ────────────────────────────────────────────
function getStorage(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (d) => {
      if (chrome.runtime.lastError) {
        resolve({});
        return;
      }
      resolve(d || {});
    });
  });
}

function hasOriginPermission(originPattern) {
  return new Promise((resolve) => {
    if (!chrome.permissions || !chrome.permissions.contains) {
      resolve(true);
      return;
    }
    chrome.permissions.contains({ origins: [originPattern] }, (granted) => {
      if (chrome.runtime.lastError) {
        resolve(false);
        return;
      }
      resolve(Boolean(granted));
    });
  });
}

// ── Sender 来源与域名安全校验 ─────────────────────────────────
function matchesDomainSuffix(hostname, domain) {
  const h = (hostname || "").toLowerCase();
  const d = (domain || "").toLowerCase();
  return h === d || h.endsWith("." + d);
}

function isExtensionPageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) return false;
  const extPrefix = chrome.runtime.getURL("");
  return typeof sender.url === "string" && sender.url.startsWith(extPrefix);
}

function isAllowedContentSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!sender.tab || sender.tab.id == null) return false;
  const rawUrl = sender.url || sender.tab.url || "";
  if (!rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (e) {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  return ALLOWED_CONTENT_DOMAINS.some((d) => matchesDomainSuffix(parsed.hostname, d));
}

function isPrivateOrLocalHost(hostname) {
  const raw = (hostname || "").toLowerCase().trim();
  const h = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "::1" ||
    h === "::" ||
    h === "0.0.0.0"
  ) {
    return true;
  }
  // IPv6 私有/链路本地/映射地址
  if (h.includes(":")) {
    if (
      h.startsWith("fe80:") ||
      h.startsWith("fc") ||
      h.startsWith("fd") ||
      h.startsWith("::ffff:")
    ) {
      return true;
    }
    return false;
  }
  // IPv4 地址段校验（拦截 127/8, 10/8, 169.254/16, 192.168/16, 172.16-31/12, 0/8, 100.64/10）
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  // 纯整数/十六进制/八进制 IP 变形防御
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  return false;
}

function validateGasUrl(rawUrl) {
  const trimmed = (typeof rawUrl === "string" ? rawUrl : "").trim();
  if (!trimmed) {
    throw new Error("未配置 GAS 部署链接，请先在「⚙️ 配置」填写 Web App URL");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (e) {
    throw new Error("GAS 部署链接格式无效，须为 https://script.google.com/macros/s/.../exec");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("GAS 部署链接必须使用 https:// 协议");
  }
  if (parsed.username || parsed.password) {
    throw new Error("GAS 部署链接不能包含嵌入凭据");
  }
  if (parsed.hostname.toLowerCase() !== "script.google.com") {
    throw new Error("安全校验拒绝：GAS 链接域名必须严格为 script.google.com");
  }
  const gasPathRegex = /^\/(?:a\/macros\/[A-Za-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]{10,160}\/exec$/;
  if (!gasPathRegex.test(parsed.pathname)) {
    throw new Error("GAS 部署链接路径无效，必须以 /macros/s/.../exec 结尾");
  }
  return parsed.origin + parsed.pathname;
}

// ── Groq 端点规范化与安全校验 ─────────────────────────────────
function validateCustomBaseUrl(rawUrl) {
  const trimmed = (typeof rawUrl === "string" ? rawUrl : "").trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (e) {
    throw new Error("自定义 Groq 接口地址格式无效，请以 https:// 开头");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("为保障 API Key 安全，自定义接口地址必须使用 https:// 协议");
  }
  if (parsed.username || parsed.password) {
    throw new Error("自定义接口地址不能包含嵌入用户名或密码");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("自定义接口地址不应包含查询参数或锚点");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("安全校验拒绝：禁止将自定义中转地址指向本机或内网地址");
  }
  return (parsed.origin + parsed.pathname).replace(/\/+$/, "");
}

function isBuiltinGroqHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return BUILTIN_GROQ_HOST_PATTERNS.some((fn) => fn(h));
}

function normalizeGroqEndpoint(baseUrl, subPath) {
  const cleanSub = subPath.startsWith("/") ? subPath : ("/" + subPath);
  if (!baseUrl) {
    return DEFAULT_GROQ_BASE + cleanSub;
  }
  let clean = baseUrl.trim().replace(/\/+$/, "");
  // 容错：若用户不小心粘贴了完整接口后缀，自动剥离
  clean = clean.replace(/\/(chat\/completions|audio\/transcriptions|audio\/translations|models)$/i, "");
  clean = clean.replace(/\/+$/, "");

  // 兼容标准 /openai/v1、/v1、/compat 以及 Cloudflare AI Gateway 的 /groq 路径
  if (/(\/openai\/v1|\/v1|\/compat|\/groq)$/i.test(clean)) {
    return clean + cleanSub;
  }
  return clean + "/openai/v1" + cleanSub;
}

function buildGroqAuthHeaders(groqKey, customBaseUrl, proxyToken, extraHeaders) {
  const headers = {
    "Authorization": "Bearer " + groqKey,
    ...(extraHeaders || {})
  };
  const tok = (proxyToken || "").trim();
  if (tok && customBaseUrl) {
    let host = "";
    try { host = new URL(customBaseUrl).hostname.toLowerCase(); } catch (e) {}
    // 严格等值匹配，防止 gateway.ai.cloudflare.com.evil.com 子串绕过
    if (host === "gateway.ai.cloudflare.com") {
      headers["cf-aig-authorization"] = /^Bearer\s+/i.test(tok) ? tok : ("Bearer " + tok);
    } else {
      headers["X-Proxy-Token"] = tok;
    }
  }
  return headers;
}

function isVpnOrNetworkBlockError(httpStatus, errMessage, rawText) {
  const combined = ((errMessage || "") + " " + (rawText || "")).toLowerCase();
  if (httpStatus === 401 || httpStatus === 400 || httpStatus === 413 || httpStatus === 422) {
    return false; // 密钥错误或请求体问题不应走容灾切换
  }
  if (
    combined.includes("invalid api key") ||
    combined.includes("invalid_api_key") ||
    combined.includes("api_key_invalid") ||
    combined.includes("api key not valid") ||
    combined.includes("service_disabled") ||
    combined.includes("billing")
  ) {
    return false;
  }
  if (httpStatus === 403 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || (httpStatus >= 520 && httpStatus <= 526)) {
    return true;
  }
  if (
    combined.includes("access denied") ||
    combined.includes("network settings") ||
    combined.includes("cloudflare") ||
    combined.includes("<!doctype") ||
    combined.includes("<html") ||
    combined.includes("failed to fetch") ||
    combined.includes("networkerror") ||
    combined.includes("err_connection") ||
    combined.includes("timeout") ||
    combined.includes("请求超时")
  ) {
    return true;
  }
  return false;
}

function formatFriendlyGroqError(httpStatus, errMessage, rawText, routeLabel) {
  const raw = errMessage || rawText || ("HTTP " + httpStatus);
  const lower = raw.toLowerCase();

  if (httpStatus === 401 || lower.includes("invalid api key") || lower.includes("invalid_api_key")) {
    return "鉴权失败 (401)：请检查 Groq Key 或中转访问令牌是否正确";
  }
  if (httpStatus === 429 || lower.includes("rate limit") || lower.includes("too many requests")) {
    return "Groq 触发频率/配额限制 (429)，请稍等几秒后重试";
  }
  if (httpStatus === 413 || lower.includes("too large") || lower.includes("maximum content size")) {
    return "单段音频或文本体积过大 (413)，请缩短单次时长或启用自动分段";
  }
  if (
    httpStatus === 403 ||
    lower.includes("access denied") ||
    lower.includes("network settings") ||
    lower.includes("<!doctype") ||
    lower.includes("<html")
  ) {
    return `通道【${routeLabel}】被 Groq/Cloudflare 拦截 (403 Access denied)：当前 VPN 节点 IP 被 Groq 封控。请在插件「🔍 OCR/AI」中切换为「GAS 后端中转」或填写 Cloudflare AI Gateway / 自建 Worker 中转地址`;
  }
  return `【${routeLabel}】${raw.substring(0, 260)}`;
}

// ── 单通道执行：直连 / 自定义中转（含 429 快速轮换与超时快切）────────────────
async function executeGroqHttpRoute({ routeType, routeLabel, baseUrl, proxyToken, groqKey, kind, payload, audioBase64, mimeType, model, requestId, fastFail429 }) {
  const subPath = kind === "test"
    ? "/models"
    : (kind === "chat" ? "/chat/completions" : "/audio/transcriptions");
  const url = normalizeGroqEndpoint(routeType === "custom" ? baseUrl : "", subPath);

  if (routeType === "custom") {
    let parsedTarget;
    try {
      parsedTarget = new URL(url);
    } catch (e) {
      return { ok: false, httpStatus: 0, error: "自定义中转地址无效", routeLabel, shouldFailover: false };
    }
    if (!isBuiltinGroqHost(parsedTarget.hostname)) {
      const permPattern = `${parsedTarget.protocol}//${parsedTarget.hostname}/*`;
      const granted = await hasOriginPermission(permPattern);
      if (!granted) {
        return {
          ok: false,
          httpStatus: 0,
          error: `尚未授予自定义域名 ${parsedTarget.origin} 的访问权限，请在插件「🔍 OCR/AI」点击「🔓 授权自定义中转域名」后再试`,
          routeLabel,
          shouldFailover: false
        };
      }
    }
  }

  // 音频 Base64 仅在循环外解码一次并安全捕获异常
  let preparedAudioBlob = null;
  let preparedAudioExt  = "webm";
  if (kind === "transcribe") {
    const base64Data = (audioBase64 || "").split("base64,").pop().trim();
    let byteArray;
    try {
      const binaryStr = atob(base64Data);
      byteArray = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        byteArray[i] = binaryStr.charCodeAt(i);
      }
    } catch (e) {
      return { ok: false, httpStatus: 400, error: "音频 Base64 编码损坏，无法解析", routeLabel, shouldFailover: false };
    }
    if (byteArray.byteLength > 24.5 * 1024 * 1024) {
      return { ok: false, httpStatus: 413, error: "单段音频超过 24.5MB 上限", routeLabel, shouldFailover: false };
    }
    const cleanMime = (mimeType || "audio/webm").split(";")[0].trim().toLowerCase() || "audio/webm";
    if (cleanMime.includes("ogg")) preparedAudioExt = "ogg";
    else if (cleanMime.includes("mp4") || cleanMime.includes("m4a")) preparedAudioExt = "m4a";
    else if (cleanMime.includes("wav")) preparedAudioExt = "wav";
    else if (cleanMime.includes("mpeg") || cleanMime.includes("mp3")) preparedAudioExt = "mp3";
    else if (cleanMime.includes("aac")) preparedAudioExt = "aac";
    else if (cleanMime.includes("flac")) preparedAudioExt = "flac";
    preparedAudioBlob = new Blob([byteArray], { type: cleanMime });
  }

  const maxAttempts = fastFail429 ? 1 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
    }

    let fetchOptions;
    if (kind === "test") {
      fetchOptions = {
        method: "GET",
        headers: buildGroqAuthHeaders(groqKey, routeType === "custom" ? baseUrl : "", proxyToken, { "Accept": "application/json" })
      };
    } else if (kind === "chat") {
      fetchOptions = {
        method: "POST",
        headers: buildGroqAuthHeaders(groqKey, routeType === "custom" ? baseUrl : "", proxyToken, {
          "Content-Type": "application/json",
          "Accept": "application/json"
        }),
        body: JSON.stringify(payload)
      };
    } else {
      const formData = new FormData();
      formData.append("file", preparedAudioBlob, "video_audio." + preparedAudioExt);
      formData.append("model", model || "whisper-large-v3-turbo");
      formData.append("response_format", "verbose_json");
      formData.append("temperature", "0");

      fetchOptions = {
        method: "POST",
        headers: buildGroqAuthHeaders(groqKey, routeType === "custom" ? baseUrl : "", proxyToken, { "Accept": "application/json" }),
        body: formData
      };
    }

    try {
      const timeoutMs = kind === "transcribe" ? 25000 : (kind === "chat" ? 16000 : 7000);
      const resp = await managedFetch(url, fetchOptions, requestId, timeoutMs);
      const rawText = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(rawText); } catch (e) {}

      if (resp.status === 429 && attempt < maxAttempts - 1) {
        const retryAfterSec = parseInt(resp.headers.get("retry-after") || "0", 10);
        const waitMs = retryAfterSec > 0
          ? Math.min(Math.max(retryAfterSec * 1000, 1000), 3500)
          : 1500;
        await sleep(waitMs, requestId);
        continue;
      }

      if (resp.ok && parsed) {
        return { ok: true, httpStatus: resp.status, data: parsed, routeLabel };
      }

      const apiErrMsg = parsed?.error?.message || parsed?.message || "";
      const shouldFailover = isVpnOrNetworkBlockError(resp.status, apiErrMsg, rawText);
      return {
        ok: false,
        httpStatus: resp.status,
        data: parsed,
        rawText: rawText.substring(0, 300),
        error: formatFriendlyGroqError(resp.status, apiErrMsg, rawText, routeLabel),
        routeLabel,
        shouldFailover
      };
    } catch (err) {
      if (err && err.isCancelled) {
        return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
      }
      const errStr = err && err.message ? err.message : String(err);
      return {
        ok: false,
        httpStatus: 0,
        error: `【${routeLabel}】网络请求失败：${errStr}`,
        routeLabel,
        shouldFailover: true
      };
    }
  }
}

// ── 单通道执行：通过用户自部署的 Google Apps Script 中转 ─────────
async function executeGroqGasRoute({ gasUrl, groqKey, kind, payload, audioBase64, mimeType, model, requestId, fastFail429 }) {
  const routeLabel = "GAS 后端中转";
  let validatedGasUrl;
  try {
    validatedGasUrl = validateGasUrl(gasUrl);
  } catch (e) {
    return {
      ok: false,
      httpStatus: 0,
      error: e.message,
      routeLabel,
      shouldFailover: false
    };
  }

  const gasAction = kind === "test"
    ? "groqTest"
    : (kind === "chat" ? "groqChat" : "groqTranscribe");

  const bodyObj = { action: gasAction, groqKey };
  if (kind === "chat") {
    bodyObj.payload = payload;
  } else if (kind === "transcribe") {
    bodyObj.audioBase64 = audioBase64;
    bodyObj.mimeType = mimeType || "audio/webm";
    bodyObj.model = model || "whisper-large-v3-turbo";
  }

  const maxAttempts = fastFail429 ? 1 : 2;
  let gatewayRetried = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
    }
    try {
      const timeoutMs = kind === "transcribe" ? 60000 : (kind === "test" ? 18000 : 32000);
      const resp = await managedFetch(validatedGasUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj)
      }, requestId, timeoutMs);

      const rawText = await resp.text();
      let gasJson = null;
      try { gasJson = JSON.parse(rawText); } catch (e) {}

      if (!gasJson) {
        if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && !gatewayRetried) {
          gatewayRetried = true;
          await sleep(1000, requestId);
          attempt = Math.max(attempt - 1, -1);
          continue;
        }
        if (rawText.includes("<!DOCTYPE") || rawText.includes("<html")) {
          return {
            ok: false,
            httpStatus: resp.status,
            error: "【GAS 后端中转】Google 返回了网页而非 JSON：请确认 GAS 已设为「所有人（含匿名用户）」且链接以 /exec 结尾",
            routeLabel,
            shouldFailover: resp.status >= 500
          };
        }
        return {
          ok: false,
          httpStatus: resp.status,
          error: "【GAS 后端中转】服务端异常返回：" + rawText.substring(0, 150),
          routeLabel,
          shouldFailover: resp.status >= 500
        };
      }

      // 检测用户尚未将 apps_script.gs 更新到新版
      if (
        gasJson.status === "error" &&
        !gasJson.relayVersion &&
        typeof gasJson.message === "string" &&
        (gasJson.message.includes("网盘根文件夹 ID") || gasJson.message.includes("谷歌表格 ID"))
      ) {
        return {
          ok: false,
          httpStatus: 400,
          error: "【GAS 后端中转】检测到您部署的 GAS 仍是旧版，请将新版 apps_script.gs 粘贴到 Google Apps Script 并点击「部署 → 管理部署 → 新版本」更新后再试",
          routeLabel,
          shouldFailover: false
        };
      }

      const upstreamCode = gasJson.httpCode || (gasJson.ok ? 200 : 500);
      if (upstreamCode === 429 && attempt < maxAttempts - 1) {
        await sleep(1500, requestId);
        continue;
      }

      if (gasJson.ok && gasJson.data) {
        return { ok: true, httpStatus: upstreamCode, data: gasJson.data, routeLabel };
      }

      const apiErrMsg = gasJson.data?.error?.message || gasJson.message || gasJson.raw || "";
      return {
        ok: false,
        httpStatus: upstreamCode,
        data: gasJson.data,
        error: formatFriendlyGroqError(upstreamCode, apiErrMsg, gasJson.raw || "", routeLabel),
        routeLabel,
        shouldFailover: false
      };
    } catch (err) {
      if (err && err.isCancelled) {
        return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
      }
      return {
        ok: false,
        httpStatus: 0,
        error: "【GAS 后端中转】连接 GAS 失败：" + (err && err.message ? err.message : String(err)),
        routeLabel,
        shouldFailover: true
      };
    }
  }
}

// ── 统一 Groq 调度器（支持 15 分钟通道健康度缓存 + 自动容灾切换）────
async function callGroqWithFailover(params, allowOverride) {
  const cfg = await getStorage(["groqKey", "groqRouteMode", "groqBaseUrl", "groqProxyToken", "gasUrl"]);
  const useOverride = Boolean(allowOverride);

  const groqKey      = ((useOverride && params.groqKey != null ? params.groqKey : cfg.groqKey) || "").trim();
  const mode         = ((useOverride && params.groqRouteMode ? params.groqRouteMode : cfg.groqRouteMode) || "auto").trim();
  const rawBase      = ((useOverride && params.groqBaseUrl != null ? params.groqBaseUrl : cfg.groqBaseUrl) || "").trim();
  const token        = ((useOverride && params.groqProxyToken != null ? params.groqProxyToken : cfg.groqProxyToken) || "").trim();
  const rawGasUrl    = ((useOverride && params.gasUrl != null ? params.gasUrl : cfg.gasUrl) || "").trim();

  if (!groqKey) {
    return { ok: false, error: "未配置 Groq Key，请在插件「🔍 OCR/AI」标签页填写", attempts: [] };
  }

  let customBaseUrl = "";
  if (rawBase && (mode === "custom" || mode === "auto")) {
    try {
      customBaseUrl = validateCustomBaseUrl(rawBase);
    } catch (e) {
      if (mode === "custom") {
        return { ok: false, error: e.message, attempts: [] };
      }
    }
  }

  let gasUrl = "";
  if (rawGasUrl) {
    try {
      gasUrl = validateGasUrl(rawGasUrl);
    } catch (e) {
      if (mode === "gas") {
        return { ok: false, error: e.message, attempts: [] };
      }
    }
  }

  // 构建候选通道序列（auto 模式下若最近已验证 GAS 更快/直连被墙，15 分钟内直接走 GAS 免等超时）
  const routes = [];
  if (mode === "direct") {
    routes.push({ type: "direct", label: "直连 Groq" });
  } else if (mode === "custom") {
    if (!customBaseUrl) {
      return { ok: false, error: "当前设为「自定义中转」模式，但尚未填写有效的 https:// 接口地址", attempts: [] };
    }
    routes.push({ type: "custom", label: "自定义中转" });
  } else if (mode === "gas") {
    if (!gasUrl) {
      return { ok: false, error: "当前设为「GAS 后端中转」模式，请先在「⚙️ 配置」填写有效的 GAS 部署链接", attempts: [] };
    }
    routes.push({ type: "gas", label: "GAS 后端中转" });
  } else {
    const primary = customBaseUrl
      ? { type: "custom", label: "自定义中转" }
      : { type: "direct", label: "直连 Groq" };
    if (gasUrl && !customBaseUrl && getPreferredRoute("groq") === "gas") {
      routes.push({ type: "gas", label: "GAS 后端中转" });
      routes.push(primary);
    } else {
      routes.push(primary);
      if (gasUrl) routes.push({ type: "gas", label: "GAS 后端中转" });
    }
  }

  const attempts = [];
  let lastRes = null;

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    if (isCancelled(params.requestId)) {
      return { ok: false, cancelled: true, error: "请求已取消", attempts };
    }

    const startMs = Date.now();
    let res;
    if (r.type === "gas") {
      res = await executeGroqGasRoute({
        gasUrl,
        groqKey,
        kind: params.kind,
        payload: params.payload,
        audioBase64: params.audioBase64,
        mimeType: params.mimeType,
        model: params.model,
        requestId: params.requestId,
        fastFail429: params.fastFail429
      });
    } else {
      res = await executeGroqHttpRoute({
        routeType: r.type,
        routeLabel: r.label,
        baseUrl: customBaseUrl,
        proxyToken: token,
        groqKey,
        kind: params.kind,
        payload: params.payload,
        audioBase64: params.audioBase64,
        mimeType: params.mimeType,
        model: params.model,
        requestId: params.requestId,
        fastFail429: params.fastFail429
      });
    }
    const latencyMs = Date.now() - startMs;
    attempts.push({
      route: r.label,
      ok: Boolean(res.ok),
      httpStatus: res.httpStatus || 0,
      latencyMs,
      error: res.ok ? "" : (res.error || "")
    });
    lastRes = { ...res, latencyMs, attempts };

    if (res.ok) {
      if (mode === "auto" && !customBaseUrl) setPreferredRoute("groq", r.type);
      return lastRes;
    }
    if (res.cancelled) return lastRes;
    if (!res.shouldFailover) return lastRes;
  }

  return lastRes || { ok: false, error: "无可用 Groq 通道", attempts };
}

// ============================================================
//  Google Gemini 引擎（语音直出识别+翻译 / 文本翻译 / 视觉 OCR 兜底）
//  支持直连 + GAS 后端自动容灾（自动绕开 VPN 地区限制 / 403）+ 动态探测可用 Flash 模型
// ============================================================

function extractPreferredGeminiFlashModels(modelsData) {
  const list = Array.isArray(modelsData?.models) ? modelsData.models : [];
  const candidates = [];
  for (const m of list) {
    const rawName = typeof m?.name === "string" ? m.name.replace(/^models\//i, "").trim() : "";
    if (!rawName || !/^gemini-/i.test(rawName)) continue;
    if (isRetiredGeminiModel(rawName)) continue;
    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    if (!methods.includes("generateContent")) continue;
    const lower = rawName.toLowerCase();
    const isFastFamily = lower.includes("flash") || /^gemini-4(?:\.\d+)?-(?:hydrogen|neon|carbon)/i.test(lower);
    if (!isFastFamily) continue;
    if (/(embedding|tts|imagen|(?:^|-)image(?:-|$)|image-gen|image-preview|veo|robotics|computer-use|native-audio|live|aqa|bisociat)/i.test(lower)) {
      continue;
    }
    candidates.push(rawName);
  }
  const scoreModel = (id) => {
    const l = id.toLowerCase();
    const vm = l.match(/^gemini-(\d+)(?:\.(\d+))?/);
    let score = vm ? (parseInt(vm[1], 10) * 100 + parseInt(vm[2] || "0", 10) * 10) : 100;
    // 默认优先极速低延迟的 Flash-Lite 与 Gemini 4 Hydrogen，其次标准 Flash / Neon / Carbon
    if (l.includes("lite")) score += 500;
    else if (l.includes("hydrogen")) score += 420;
    else if (l.includes("flash")) score += 300;
    else if (l.includes("neon")) score += 200;
    else if (l.includes("carbon")) score += 150;
    if (l.includes("latest")) score += 5;
    if (l.includes("preview") || l.includes("exp")) score -= 30;
    return score;
  };
  const unique = [...new Set(candidates)];
  unique.sort((a, b) => scoreModel(b) - scoreModel(a));
  return unique;
}

function isGeminiFailoverError(httpStatus, errMessage, rawText) {
  const combined = ((errMessage || "") + " " + (rawText || "")).toLowerCase();
  if (httpStatus === 401 || httpStatus === 404 || httpStatus === 413) return false;
  if (combined.includes("api key not valid") || combined.includes("api_key_invalid")) return false;
  if (combined.includes("location is not supported") || combined.includes("user location")) return true;
  return isVpnOrNetworkBlockError(httpStatus, errMessage, rawText);
}

function isGeminiModelNotFoundError(httpStatus, errMessage) {
  const lower = (errMessage || "").toLowerCase();
  return (
    httpStatus === 404 ||
    lower.includes("not found") ||
    lower.includes("is not supported for generatecontent") ||
    lower.includes("deprecated") ||
    lower.includes("no longer available")
  );
}

function formatFriendlyGeminiError(httpStatus, errMessage, rawText, routeLabel) {
  const raw = errMessage || rawText || ("HTTP " + httpStatus);
  const lower = raw.toLowerCase();
  if (httpStatus === 401 || lower.includes("api key not valid") || lower.includes("api_key_invalid")) {
    return "Gemini Key 无效 (401/400)：请检查「🔍 OCR/AI」中填写的 Google Gemini / Vertex Key (AIza... / AQ....)";
  }
  if (lower.includes("location is not supported") || lower.includes("user location")) {
    return `【${routeLabel}】当前 VPN 节点地区不支持 Gemini 直连，请配置 GAS 链接并保持「自动容灾」或切换「仅 GAS 后端中转」`;
  }
  if (lower.includes("has not been used in project") || lower.includes("service_disabled") || lower.includes("api_key_service_blocked")) {
    const apiHint = lower.includes("aiplatform.googleapis.com")
      ? "Vertex AI / Agent Platform API"
      : (lower.includes("generativelanguage.googleapis.com") ? "Generative Language API" : "目标 Google API");
    return `【${routeLabel}】对应 Google Cloud 项目未启用 ${apiHint}（403 SERVICE_DISABLED）：若为 AI Studio 密钥请确认 Generative Language API 已开启；若为 Vertex Express 密钥请在 GCP 控制台启用 aiplatform.googleapis.com 后等待 1~3 分钟重试`;
  }
  if (httpStatus === 429 || lower.includes("resource_exhausted") || lower.includes("quota") || lower.includes("rate limit")) {
    return "Gemini 触发免费配额/频率限制 (429)，请稍等片刻或切换到 Flash-Lite / 备选引擎";
  }
  if (httpStatus === 404 || lower.includes("not found")) {
    return `【${routeLabel}】所选 Gemini 模型不可用 (404)，请点击「一键测试 Gemini Key」自动探测最新可用模型`;
  }
  return `【${routeLabel}】${raw.substring(0, 260)}`;
}

async function executeGeminiDirectRoute({ geminiKey, kind, model, payload, requestId, fastFail429, endpoint }) {
  const targetEndpoint = (endpoint === "vertex") ? "vertex" : "studio";
  const isVertex   = (targetEndpoint === "vertex");
  const routeLabel = isVertex ? "直连 Vertex Express" : "直连 Gemini";

  // 仅当目标端点明确为 Vertex AI Express 时才走 4 模型并发探测（AI Studio 无论 AIza 还是 AQ. 均支持 GET /models）
  if (isVertex && kind === "test") {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel, endpointUsed: targetEndpoint };
    }
    const probeResults = await Promise.all(VERTEX_EXPRESS_FLASH_MODELS.map(async (probeModel) => {
      const probeUrl = `${DEFAULT_VERTEX_EXPRESS_BASE}/${encodeURIComponent(probeModel)}:generateContent`;
      const probeBody = applyGeminiSpeedConfig({
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { maxOutputTokens: 4 }
      }, probeModel);
      try {
        const resp = await managedFetch(probeUrl, {
          method: "POST",
          headers: {
            "x-goog-api-key": geminiKey,
            "Content-Type": "application/json",
            "Accept": "application/json"
          },
          body: JSON.stringify(probeBody)
        }, requestId, 7500);
        const rawText = await resp.text();
        let parsed = null;
        try { parsed = JSON.parse(rawText); } catch (e) {}

        if (resp.ok && parsed) {
          return { ok: true, model: probeModel, httpStatus: resp.status };
        }
        const apiErrMsg = parsed?.error?.message || parsed?.message || "";
        return {
          ok: false,
          model: probeModel,
          httpStatus: resp.status,
          data: parsed,
          rawErr: apiErrMsg || rawText.substring(0, 300),
          error: formatFriendlyGeminiError(resp.status, apiErrMsg, rawText, routeLabel),
          shouldFailover: isGeminiFailoverError(resp.status, apiErrMsg, rawText)
        };
      } catch (err) {
        if (err && err.isCancelled) {
          return { ok: false, cancelled: true, model: probeModel, httpStatus: 0, error: "请求已取消" };
        }
        return {
          ok: false,
          model: probeModel,
          httpStatus: 0,
          rawErr: err?.message || String(err),
          error: `【${routeLabel}】网络请求失败：${err?.message || String(err)}`,
          shouldFailover: true
        };
      }
    }));

    if (probeResults.some((r) => r.cancelled)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel, endpointUsed: targetEndpoint };
    }
    const okModels = probeResults.filter((r) => r.ok);
    if (okModels.length > 0) {
      return {
        ok: true,
        httpStatus: okModels[0].httpStatus || 200,
        routeLabel,
        endpointUsed: targetEndpoint,
        data: {
          models: okModels.map((r) => ({
            name: "models/" + r.model,
            supportedGenerationMethods: ["generateContent"]
          }))
        }
      };
    }
    const failoverErr = probeResults.find((r) => r.shouldFailover);
    const authErr = probeResults.find((r) => r.httpStatus === 401 || r.httpStatus === 403 || r.httpStatus === 400);
    const chosen = failoverErr || authErr || probeResults[0];
    return {
      ok: false,
      httpStatus: chosen?.httpStatus || 404,
      data: chosen?.data || null,
      rawErr: chosen?.rawErr || "",
      error: chosen?.error || `【${routeLabel}】未探测到可用 Gemini 模型`,
      routeLabel,
      endpointUsed: targetEndpoint,
      shouldFailover: Boolean(failoverErr)
    };
  }

  const cleanModel = (model || "").replace(/^models\//i, "").trim();
  const url = kind === "test"
    ? `${DEFAULT_GEMINI_BASE}/models?pageSize=100`
    : (isVertex
        ? `${DEFAULT_VERTEX_EXPRESS_BASE}/${encodeURIComponent(cleanModel)}:generateContent`
        : `${DEFAULT_GEMINI_BASE}/models/${encodeURIComponent(cleanModel)}:generateContent`);

  const maxAttempts = fastFail429 ? 1 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel, endpointUsed: targetEndpoint };
    }
    try {
      const fetchOpts = kind === "test"
        ? {
            method: "GET",
            headers: { "x-goog-api-key": geminiKey, "Accept": "application/json" }
          }
        : {
            method: "POST",
            headers: {
              "x-goog-api-key": geminiKey,
              "Content-Type": "application/json",
              "Accept": "application/json"
            },
            body: JSON.stringify(payload)
          };
      const timeoutMs = kind === "test" ? 7000 : 22000;
      const resp = await managedFetch(url, fetchOpts, requestId, timeoutMs);
      const rawText = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(rawText); } catch (e) {}

      if (resp.status === 429 && attempt < maxAttempts - 1) {
        await sleep(1200, requestId);
        continue;
      }
      if (resp.ok && parsed) {
        return { ok: true, httpStatus: resp.status, data: parsed, routeLabel, endpointUsed: targetEndpoint };
      }
      const apiErrMsg = parsed?.error?.message || parsed?.message || "";
      return {
        ok: false,
        httpStatus: resp.status,
        data: parsed,
        rawErr: apiErrMsg || rawText.substring(0, 300),
        error: formatFriendlyGeminiError(resp.status, apiErrMsg, rawText, routeLabel),
        routeLabel,
        endpointUsed: targetEndpoint,
        shouldFailover: isGeminiFailoverError(resp.status, apiErrMsg, rawText)
      };
    } catch (err) {
      if (err && err.isCancelled) {
        return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel, endpointUsed: targetEndpoint };
      }
      return {
        ok: false,
        httpStatus: 0,
        rawErr: err?.message || String(err),
        error: `【${routeLabel}】网络请求失败：${err?.message || String(err)}`,
        routeLabel,
        endpointUsed: targetEndpoint,
        shouldFailover: true
      };
    }
  }
}

async function executeGeminiGasRoute({ gasUrl, geminiKey, kind, model, payload, requestId, fastFail429, endpoint }) {
  const targetEndpoint = (endpoint === "vertex") ? "vertex" : "studio";
  const routeLabel = targetEndpoint === "vertex" ? "GAS 后端中转 (Vertex Express)" : "GAS 后端中转 (Gemini)";
  let validatedGasUrl;
  try {
    validatedGasUrl = validateGasUrl(gasUrl);
  } catch (e) {
    return { ok: false, httpStatus: 0, error: e.message, routeLabel, endpointUsed: targetEndpoint, shouldFailover: false };
  }
  const bodyObj = kind === "test"
    ? { action: "geminiTest", geminiKey, endpoint: targetEndpoint }
    : { action: "geminiGenerate", geminiKey, endpoint: targetEndpoint, model: (model || "").replace(/^models\//i, "").trim(), payload };

  const maxAttempts = fastFail429 ? 1 : 2;
  let gatewayRetried = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel, endpointUsed: targetEndpoint };
    }
    try {
      const resp = await managedFetch(validatedGasUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj)
      }, requestId, kind === "test" ? 18000 : 45000);

      const rawText = await resp.text();
      let gasJson = null;
      try { gasJson = JSON.parse(rawText); } catch (e) {}
      if (!gasJson) {
        if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && !gatewayRetried) {
          gatewayRetried = true;
          await sleep(1000, requestId);
          attempt = Math.max(attempt - 1, -1);
          continue;
        }
        return {
          ok: false,
          httpStatus: resp.status,
          error: "【GAS 后端中转】返回了非 JSON 内容，请确认 GAS 已部署为「所有人」且为 v2.4 新版",
          routeLabel,
          endpointUsed: targetEndpoint,
          shouldFailover: resp.status >= 500
        };
      }
      if (gasJson.status === "error" && typeof gasJson.message === "string" &&
          (gasJson.message.includes("不支持的操作类型") || gasJson.message.includes("网盘根文件夹 ID"))) {
        return {
          ok: false,
          httpStatus: 400,
          error: "【GAS 后端中转】检测到您部署的 apps_script.gs 仍是旧版，请粘贴 v2.4 版代码并点击「管理部署 → 新版本」更新后再试",
          routeLabel,
          endpointUsed: targetEndpoint,
          shouldFailover: false
        };
      }
      const upstreamCode = gasJson.httpCode || (gasJson.ok ? 200 : 500);
      const resolvedEp = (gasJson.endpointUsed === "vertex" || gasJson.endpointUsed === "studio") ? gasJson.endpointUsed : targetEndpoint;
      if (upstreamCode === 429 && attempt < maxAttempts - 1) {
        await sleep(1500, requestId);
        continue;
      }
      if (gasJson.ok && gasJson.data) {
        return { ok: true, httpStatus: upstreamCode, data: gasJson.data, routeLabel, endpointUsed: resolvedEp };
      }
      const apiErrMsg = gasJson.data?.error?.message || gasJson.message || gasJson.raw || "";
      return {
        ok: false,
        httpStatus: upstreamCode,
        data: gasJson.data,
        rawErr: apiErrMsg,
        error: formatFriendlyGeminiError(upstreamCode, apiErrMsg, gasJson.raw || "", routeLabel),
        routeLabel,
        endpointUsed: resolvedEp,
        shouldFailover: false
      };
    } catch (err) {
      if (err && err.isCancelled) {
        return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel, endpointUsed: targetEndpoint };
      }
      return {
        ok: false,
        httpStatus: 0,
        error: `【${routeLabel}】连接 GAS 失败：${err?.message || String(err)}`,
        routeLabel,
        endpointUsed: targetEndpoint,
        shouldFailover: true
      };
    }
  }
}

async function callGeminiWithFailover(params, allowOverride) {
  const cfg = await getStorage(["geminiKey", "geminiRouteMode", "gasUrl", "geminiKeyEndpoints"]);
  const useOverride = Boolean(allowOverride);
  const geminiKey = ((useOverride && params.geminiKey != null ? params.geminiKey : cfg.geminiKey) || "").trim();
  const mode      = ((useOverride && params.geminiRouteMode ? params.geminiRouteMode : cfg.geminiRouteMode) || "auto").trim();
  const rawGasUrl = ((useOverride && params.gasUrl != null ? params.gasUrl : cfg.gasUrl) || "").trim();

  if (!geminiKey) {
    return { ok: false, error: "未配置 Google Gemini Key，请在插件「🔍 OCR/AI」填写", attempts: [] };
  }

  let gasUrl = "";
  if (rawGasUrl) {
    try { gasUrl = validateGasUrl(rawGasUrl); } catch (e) {
      if (mode === "gas") return { ok: false, error: e.message, attempts: [] };
    }
  }

  // 所有 Key（含新版 AI Studio AQ. Key）默认一律优先走 Google AI Studio (generativelanguage.googleapis.com)；
  // 仅当 AQ. Key 明确遭遇端点未启用/类型不匹配 (401/403) 时才自动回退探测 Vertex Express，并按指纹记忆命中端点。
  const explicitEp = (params.endpoint === "studio" || params.endpoint === "vertex") ? params.endpoint : "";
  const primaryEp = explicitEp || getPreferredGeminiEndpoint(geminiKey, cfg.geminiKeyEndpoints);
  const endpointsToTry = explicitEp
    ? [explicitEp]
    : (isGoogleAqKey(geminiKey) ? [primaryEp, primaryEp === "studio" ? "vertex" : "studio"] : ["studio"]);

  const runForEndpoint = async (ep, attempts) => {
    const routes = [];
    const directLabel = ep === "vertex" ? "直连 Vertex Express" : "直连 Gemini";
    const gasLabel    = ep === "vertex" ? "GAS 后端中转 (Vertex Express)" : "GAS 后端中转 (Gemini)";
    if (mode === "direct") {
      routes.push({ type: "direct", label: directLabel });
    } else if (mode === "gas") {
      if (!gasUrl) return { ok: false, error: "已选仅 GAS 后端中转，但尚未填写有效的 GAS 部署链接", attempts, endpointUsed: ep };
      routes.push({ type: "gas", label: gasLabel });
    } else {
      const directRoute = { type: "direct", label: directLabel };
      if (gasUrl && getPreferredRoute("gemini") === "gas") {
        routes.push({ type: "gas", label: gasLabel });
        routes.push(directRoute);
      } else {
        routes.push(directRoute);
        if (gasUrl) routes.push({ type: "gas", label: gasLabel });
      }
    }

    let lastRes = null;
    for (const r of routes) {
      if (isCancelled(params.requestId)) {
        return { ok: false, cancelled: true, error: "请求已取消", attempts, endpointUsed: ep };
      }
      const startMs = Date.now();
      const res = r.type === "gas"
        ? await executeGeminiGasRoute({ gasUrl, geminiKey, kind: params.kind, model: params.model, payload: params.payload, requestId: params.requestId, fastFail429: params.fastFail429, endpoint: ep })
        : await executeGeminiDirectRoute({ geminiKey, kind: params.kind, model: params.model, payload: params.payload, requestId: params.requestId, fastFail429: params.fastFail429, endpoint: ep });
      const latencyMs = Date.now() - startMs;
      attempts.push({ route: r.label, ok: Boolean(res.ok), httpStatus: res.httpStatus || 0, latencyMs, error: res.ok ? "" : (res.error || "") });
      lastRes = { ...res, latencyMs, attempts, endpointUsed: res.endpointUsed || ep };
      if (res.ok) {
        if (mode === "auto") setPreferredRoute("gemini", r.type);
        rememberGeminiEndpoint(geminiKey, lastRes.endpointUsed || ep);
        return lastRes;
      }
      if (res.cancelled || !res.shouldFailover) return lastRes;
    }
    return lastRes || { ok: false, error: "无可用 Gemini 通道", attempts, endpointUsed: ep };
  };

  const attempts = [];
  const firstRes = await runForEndpoint(endpointsToTry[0], attempts);
  if (firstRes.ok || firstRes.cancelled || endpointsToTry.length < 2) {
    return firstRes;
  }

  if (isGoogleEndpointMismatchError(firstRes.httpStatus, firstRes.rawErr || firstRes.error, "")) {
    const secondRes = await runForEndpoint(endpointsToTry[1], attempts);
    if (secondRes.ok || secondRes.cancelled) {
      return secondRes;
    }
    // 两个端点均失败时优先保留 AI Studio 主端点错误，避免误导 AI Studio 用户看到 Vertex 报错
    return { ...firstRes, attempts };
  }

  return firstRes;
}

function applyGeminiSpeedConfig(payload, modelId) {
  if (!payload || typeof payload !== "object") return payload;
  const m = String(modelId || "").toLowerCase();
  const baseGc = (payload.generationConfig && typeof payload.generationConfig === "object")
    ? { ...payload.generationConfig }
    : {};
  if (m.includes("lite")) {
    // Gemini 3.5 / 3.1 Flash-Lite 与 gemini-flash-lite-latest 均支持 MINIMAL 极速思考，延迟最低
    baseGc.thinkingConfig = { thinkingLevel: "MINIMAL" };
  } else if (/^gemini-[34](?:\.\d+)?(?:-|$)/.test(m) || m === "gemini-flash-latest") {
    // 标准 Gemini 3.x / 4.x（3.8 / 3.5 / 4-hydrogen / flash-latest 等）统一设 LOW，避免默认思考卡顿
    baseGc.thinkingConfig = { thinkingLevel: "LOW" };
  } else {
    delete baseGc.thinkingConfig;
  }
  return { ...payload, generationConfig: baseGc };
}

function stripGeminiThinkingConfig(payload, errMsg) {
  if (!payload || typeof payload !== "object") return payload;
  const baseGc = (payload.generationConfig && typeof payload.generationConfig === "object")
    ? { ...payload.generationConfig }
    : {};
  delete baseGc.thinkingConfig;
  if (/temperature/i.test(String(errMsg || ""))) {
    delete baseGc.temperature;
  }
  return { ...payload, generationConfig: baseGc };
}

function isThinkingConfigError(httpStatus, errMsg) {
  if (httpStatus !== 400) return false;
  const lower = String(errMsg || "").toLowerCase();
  return lower.includes("thinking") || lower.includes("thinkinglevel") || lower.includes("thinkingbudget") || lower.includes("temperature");
}

async function callGeminiGenerateSmart(payload, requestId, onProgress) {
  const report = typeof onProgress === "function" ? onProgress : () => {};
  const cfg = await getStorage(["aiKeyPool", "geminiKey", "geminiModel", "geminiDetectedModel", "vertexDetectedModel", "geminiLiveModels", "geminiKeyEndpoints"]);
  const rawKeys = getPooledKeys(cfg).gemini;
  if (rawKeys.length === 0) {
    return { ok: false, error: "Key 池中未配置 Google Gemini Key (AIza... / AQ....)" };
  }

  const orderedKeys = orderKeysFromCursor(rawKeys, "gemini");
  let userModel      = (cfg.geminiModel || "auto").trim();
  let geminiDetected = (cfg.geminiDetectedModel || "").trim();
  let vertexDetected = (cfg.vertexDetectedModel || "").trim();
  if (isRetiredGeminiModel(userModel)) {
    userModel = "auto";
    safeStorageSet({ geminiModel: "auto" });
  }
  if (isRetiredGeminiModel(geminiDetected)) {
    geminiDetected = "";
    safeStorageSet({ geminiDetectedModel: "" });
  }
  if (isRetiredGeminiModel(vertexDetected)) {
    vertexDetected = "";
    safeStorageSet({ vertexDetectedModel: "" });
  }
  const liveCachedModels = Array.isArray(cfg.geminiLiveModels)
    ? cfg.geminiLiveModels.filter((m) => typeof m === "string" && m && !isRetiredGeminiModel(m))
    : [];
  let lastRes = null;

  for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
    const activeKey = orderedKeys[kIdx];
    const isVertexKey = getPreferredGeminiEndpoint(activeKey, cfg.geminiKeyEndpoints) === "vertex";
    const tried = new Set();
    const candidates = [];
    let discoveredOnce = false;
    let detected = isVertexKey ? vertexDetected : geminiDetected;

    // 所有 AI Studio Key（含旧版 AIza 与新版 AQ.）在未缓存模型且距上次探测 >10 分钟时主动列出完整在役模型；已确认纯 Vertex Key 直接调候选模型
    const needFastProbe = !isVertexKey && userModel === "auto" && !detected && (Date.now() - lastFastLiteProbeAt > 10 * 60 * 1000);
    if (needFastProbe) {
      discoveredOnce = true;
      lastFastLiteProbeAt = Date.now();
      report("正在快速锁定极速 Gemini 模型...");
      const fastProbe = await callGeminiWithFailover({ kind: "test", geminiKey: activeKey, requestId, fastFail429: true }, true);
      if (fastProbe.cancelled) return fastProbe;
      if (fastProbe.ok && fastProbe.data) {
        const live = extractPreferredGeminiFlashModels(fastProbe.data);
        if (live.length > 0) {
          detected = live[0];
          if (fastProbe.endpointUsed === "vertex") {
            vertexDetected = detected;
            safeStorageSet({ vertexDetectedModel: detected });
          } else {
            geminiDetected = detected;
            safeStorageSet({
              geminiDetectedModel: detected,
              geminiLiveModels: live.slice(0, 12),
              geminiModelsUpdatedAt: Date.now()
            });
          }
          for (const lm of live.slice(0, 3)) candidates.push(lm);
        }
      } else if (fastProbe.httpStatus === 401 || fastProbe.httpStatus === 403) {
        lastRes = fastProbe;
        continue; // Key 无效直接轮换下一个 Key
      }
    }

    const pushModelForKey = (m) => {
      if (!m || m === "auto" || isRetiredGeminiModel(m) || candidates.includes(m)) return;
      // Vertex AI Express Mode 不支持 AI Studio 的 *-latest 别名
      if (isVertexKey && /-latest$/i.test(m)) return;
      candidates.push(m);
    };

    if (userModel && userModel !== "auto") {
      if (!(isVertexKey && /-latest$/i.test(userModel)) && !candidates.includes(userModel)) {
        candidates.unshift(userModel);
      }
    }
    pushModelForKey(detected);
    if (!isVertexKey) {
      for (const lm of liveCachedModels) pushModelForKey(lm);
    }
    const fallbackList = isVertexKey ? VERTEX_EXPRESS_FLASH_MODELS : GEMINI_FALLBACK_FLASH_MODELS;
    for (const m of fallbackList) pushModelForKey(m);

    let shouldRotateKey = false;
    const hasBackupKey = (kIdx < orderedKeys.length - 1);
    const maxModelsPerKey = isVertexKey ? (hasBackupKey ? 2 : 4) : (hasBackupKey ? 2 : 3);

    for (let i = 0; i < candidates.length && tried.size < maxModelsPerKey; i++) {
      const modelId = candidates[i];
      if (!modelId || tried.has(modelId)) continue;
      tried.add(modelId);

      report(`正在调用 Gemini (${modelId})...`);
      const speedPayload = applyGeminiSpeedConfig(payload, modelId);

      let res = await callGeminiWithFailover({
        kind: "generate",
        geminiKey: activeKey,
        model: modelId,
        payload: speedPayload,
        requestId,
        fastFail429: true
      }, true);

      if (res.cancelled) return res;

      // 若个别模型不支持 thinkingConfig / temperature 参数，自动剥离后立即重试该模型一次
      if (!res.ok && isThinkingConfigError(res.httpStatus, res.rawErr || res.error)) {
        res = await callGeminiWithFailover({
          kind: "generate",
          geminiKey: activeKey,
          model: modelId,
          payload: stripGeminiThinkingConfig(payload, res.rawErr || res.error),
          requestId,
          fastFail429: true
        }, true);
        if (res.cancelled) return res;
      }

      if (res.ok) {
        markKeyHealthy(rawKeys, "gemini", activeKey);
        const usedVertex = (res.endpointUsed === "vertex");
        if (modelId !== detected) {
          if (usedVertex) {
            vertexDetected = modelId;
            safeStorageSet({ vertexDetectedModel: modelId });
          } else {
            geminiDetected = modelId;
            safeStorageSet({ geminiDetectedModel: modelId });
          }
        }
        return { ...res, modelUsed: modelId };
      }
      lastRes = { ...res, modelUsed: modelId };

      // 模型名 404/过期：对 AIza Key 探测一次真实可用模型，耗尽后允许轮换至备用 Key
      if (isGeminiModelNotFoundError(res.httpStatus, res.rawErr || res.error)) {
        shouldRotateKey = true;
        if (!isVertexKey && !discoveredOnce) {
          discoveredOnce = true;
          report("模型不可用，正在探测替代 Flash 模型...");
          const probe = await callGeminiWithFailover({ kind: "test", geminiKey: activeKey, requestId, fastFail429: true }, true);
          if (probe.ok && probe.data) {
            const liveModels = extractPreferredGeminiFlashModels(probe.data).slice(0, 3).filter((lm) => !tried.has(lm));
            if (liveModels.length > 0) {
              candidates.splice(i + 1, 0, ...liveModels);
            }
          }
        }
        continue;
      }

      // 某档模型遭遇 429 限流或临时拥堵：顺延尝试下一档或切备用 Key
      if (res.httpStatus === 429 || res.httpStatus === 503 || res.httpStatus === 502 || res.httpStatus === 504 || res.httpStatus === 0) {
        shouldRotateKey = true;
        report(`${modelId} 繁忙/超时，自动切换备用档位...`);
        continue;
      }

      // 鉴权失败/Key 无效：直接切换池内下一个 Gemini Key
      if (res.httpStatus === 401 || res.httpStatus === 400 || res.httpStatus === 403) {
        shouldRotateKey = true;
        break;
      }

      break;
    }

    if (!shouldRotateKey) break;
  }

  return lastRes || { ok: false, error: "Gemini 请求失败" };
}

function extractGeminiResponseText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return "";
  // 严格过滤 Gemini 3.x/4.x 思考模型的 thought 内部推理片段，绝不向用户泄露思维链
  const normalParts = parts.filter((p) => p && typeof p.text === "string" && !p.thought);
  return normalParts.map((p) => p.text).join("\n").trim();
}

function parseGeminiJsonPayload(rawText) {
  const cleaned = (rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    const arrStart = cleaned.indexOf("[");
    const arrEnd   = cleaned.lastIndexOf("]");
    if (arrStart !== -1 && arrEnd > arrStart) {
      try { return JSON.parse(cleaned.slice(arrStart, arrEnd + 1)); } catch (e1) {}
    }
    const objStart = cleaned.indexOf("{");
    const objEnd   = cleaned.lastIndexOf("}");
    if (objStart !== -1 && objEnd > objStart) {
      try { return JSON.parse(cleaned.slice(objStart, objEnd + 1)); } catch (e2) {}
    }
    return null;
  }
}

function unescapeLooseJsonStr(s) {
  if (typeof s !== "string") return "";
  try {
    return JSON.parse('"' + s.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/(?<!\\)"/g, '\\"') + '"');
  } catch (e) {
    return s
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .trim();
  }
}

function normalizeGeminiSpeechJson(parsed, rawText) {
  const pickStr = (obj, keys) => {
    for (const k of keys) {
      if (obj && typeof obj[k] === "string" && obj[k].trim()) return obj[k].trim();
    }
    return "";
  };

  // 1. 若模型偶发把 JSON 对象套在数组 [...] 里（单段或分段数组），统一自动拆包/合并
  if (Array.isArray(parsed)) {
    const items = parsed.filter((x) => x && typeof x === "object" && !Array.isArray(x));
    if (items.length === 0) return null;
    if (items.length === 1) {
      return normalizeGeminiSpeechJson(items[0], rawText);
    }
    const transcripts = [];
    const translations = [];
    let language = "";
    let anySpeech = false;
    let allExplicitNoSpeech = true;
    for (const it of items) {
      const t = pickStr(it, ["transcript", "text", "original", "original_text", "source"]);
      const z = pickStr(it, ["zh_translation", "zh", "translation", "chinese", "cn"]);
      const l = pickStr(it, ["language", "lang"]);
      if (t) transcripts.push(t);
      if (z) translations.push(z);
      if (!language && l) language = l;
      if (it.has_speech !== false) allExplicitNoSpeech = false;
      if (it.has_speech === true || t || z) anySpeech = true;
    }
    return {
      has_speech: anySpeech ? true : !allExplicitNoSpeech,
      language,
      transcript: transcripts.join("\n").trim(),
      zh_translation: translations.join("\n").trim()
    };
  }

  // 2. 标准对象或嵌套包装（{ result: {...} } / { data: {...} }）
  if (parsed && typeof parsed === "object") {
    const inner = (parsed.result && typeof parsed.result === "object")
      ? parsed.result
      : ((parsed.data && typeof parsed.data === "object") ? parsed.data : parsed);
    if (Array.isArray(inner)) return normalizeGeminiSpeechJson(inner, rawText);
    return {
      has_speech: inner.has_speech,
      language: pickStr(inner, ["language", "lang"]),
      transcript: pickStr(inner, ["transcript", "text", "original", "original_text", "source"]),
      zh_translation: pickStr(inner, ["zh_translation", "zh", "translation", "chinese", "cn"])
    };
  }

  // 3. 极端兜底：若 JSON 被截断或含非法转义导致 JSON.parse 失败，正则抢救字段（支持未闭合末尾引号），绝不把原始 JSON 暴露给用户
  if (typeof rawText === "string" && /"transcript"\s*:|"zh_translation"\s*:/.test(rawText)) {
    const trM = rawText.match(/"transcript"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
    const zhM = rawText.match(/"zh_translation"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
    const lgM = rawText.match(/"language"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
    const hsM = rawText.match(/"has_speech"\s*:\s*(true|false)/i);
    const transcript = trM ? unescapeLooseJsonStr(trM[1]) : "";
    const zh = zhM ? unescapeLooseJsonStr(zhM[1]) : "";
    const language = lgM ? unescapeLooseJsonStr(lgM[1]) : "";
    if (transcript || zh || (hsM && hsM[1].toLowerCase() === "false")) {
      return {
        has_speech: hsM ? hsM[1].toLowerCase() !== "false" : true,
        language,
        transcript,
        zh_translation: zh
      };
    }
  }
  return null;
}

async function transcribeAudioWithGemini(audioBase64, mimeType, includeTranslation, requestId, onProgress) {
  const cleanB64 = (audioBase64 || "").split("base64,").pop().trim();
  if (!cleanB64) return { success: false, error: "音频数据为空" };
  const approxBytes = Math.floor(cleanB64.length * 0.75);
  if (approxBytes > 19.5 * 1024 * 1024) {
    return { success: false, error: "单段音频超过 Gemini 20MB 内联上限" };
  }

  const rawMime = (mimeType || "audio/webm").split(";")[0].trim().toLowerCase();
  const allowedMimes = ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/aac", "audio/flac"];
  const safeMime = allowedMimes.includes(rawMime) ? rawMime : "audio/webm";

  const promptText = includeTranslation
    ? [
        "你是精通全球 100+ 语种（包括马达加斯加语 Malagasy、斯瓦希里语、非洲/东南亚/欧洲等所有大小语种）的专业语音听写与翻译专家。",
        "请仔细从头到尾听取这段完整音频并严格遵守以下要求：",
        "1. 准确判断说话人的真实语种（绝不要把马达加斯加语误判为斯瓦希里语，也不要因带背景音乐就漏听人声）。",
        "2. 将音频中全部人声台词按原语种规范拼写完整听写到 transcript 字段，严禁遗漏句子或中途截断。",
        "3. 将全部台词逐句、完整、流畅地翻译为自然简体中文写入 zh_translation 字段，严禁只翻一半或省略句子。",
        "4. 若整段音频完全没有清晰人声（纯静音或纯无人声背景音乐），请设 has_speech 为 false 并将 transcript 和 zh_translation 留空，绝不胡编台词。",
        '5. 仅输出单个合法 JSON 对象（严禁包裹在数组 [] 中，不要 Markdown 代码块），格式严格为：{"has_speech": true, "language": "语种名称", "transcript": "完整原文", "zh_translation": "完整中文翻译"}'
      ].join("\n")
    : [
        "你是精通全球 100+ 语种（包括马达加斯加语 Malagasy 等小语种）的专业语音听写专家。",
        "请仔细从头到尾听取这段完整音频：",
        "1. 准确识别说话人的真实语种并按原语种规范拼写完整听写全部人声到 transcript 字段，严禁漏句。",
        "2. 若整段音频完全没有清晰人声（纯静音或纯音乐），请设 has_speech 为 false 并将 transcript 留空，绝不胡编。",
        '3. 仅输出单个合法 JSON 对象（严禁包裹在数组 [] 中，不要 Markdown 代码块），格式严格为：{"has_speech": true, "language": "语种名称", "transcript": "完整原文"}'
      ].join("\n");

  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: safeMime, data: cleanB64 } },
          { text: promptText }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 8192,
      responseMimeType: "application/json"
    }
  };

  const res = await geminiQueue(() => callGeminiGenerateSmart(payload, requestId, onProgress), requestId);
  if (res.cancelled) return { success: false, cancelled: true, error: "语音转写已取消" };
  if (!res.ok) {
    return { success: false, error: res.error || "Gemini 语音识别失败", attempts: res.attempts || [] };
  }

  const rawText = extractGeminiResponseText(res.data);
  if (!rawText) {
    return { success: false, error: "Gemini 未返回识别内容（可能音频无清晰人声或被安全策略过滤）" };
  }

  const parsed = normalizeGeminiSpeechJson(parseGeminiJsonPayload(rawText), rawText);
  if (parsed && typeof parsed === "object") {
    const transcript = typeof parsed.transcript === "string" ? parsed.transcript.trim() : "";
    const zh         = typeof parsed.zh_translation === "string" ? parsed.zh_translation.trim() : "";
    const language   = typeof parsed.language === "string" ? parsed.language.trim() : "";
    if (parsed.has_speech === false && !transcript) {
      return {
        success: false,
        isSilence: true,
        error: "未检测到清晰人声（音频可能静音或仅含背景音乐）。请确认视频已取消静音 🔊 后重试"
      };
    }
    if (transcript || zh) {
      return {
        success: true,
        text: transcript || zh,
        zh: includeTranslation ? zh : "",
        language,
        routeUsed: res.routeLabel || "Gemini",
        modelUsed: res.modelUsed || "gemini-flash",
        providerUsed: "gemini"
      };
    }
  }

  // 严禁把未解析成功的残缺 JSON 壳原样当台词返回给用户
  const trimmedRaw = rawText.trim();
  if (/^[\[{]/.test(trimmedRaw) && /"(?:transcript|zh_translation|has_speech)"/i.test(trimmedRaw)) {
    return { success: false, error: "Gemini 返回了残缺的 JSON 结构，已拦截避免覆盖台词，请重试" };
  }

  // 兜底：若模型偶发直接返回纯文本而非 JSON
  return {
    success: true,
    text: trimmedRaw,
    zh: "",
    language: "",
    routeUsed: res.routeLabel || "Gemini",
    modelUsed: res.modelUsed || "gemini-flash",
    providerUsed: "gemini"
  };
}

async function translateSingleChunkWithGemini(chunk, requestId, onProgress) {
  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: "你是精通全球大小语种的专业翻译。请将下面全部文本完整、准确、流畅地翻译为自然简体中文，严禁省略或遗漏任何句子。只输出中文翻译结果，不要解释、不要加前缀：\n\n" + chunk
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.15,
      maxOutputTokens: 8192
    }
  };

  const res = await geminiQueue(() => callGeminiGenerateSmart(payload, requestId, onProgress), requestId);
  if (res.cancelled) return { cancelled: true };
  if (res.ok) {
    const zh = extractGeminiResponseText(res.data);
    if (zh) return { ok: true, zh, routeLabel: `${res.routeLabel} · ${res.modelUsed}` };
  }
  return { ok: false, error: res.error || "Gemini 翻译失败" };
}

async function ocrImageWithGemini(imageBase64, requestId, onProgress) {
  const mimeMatch = (imageBase64 || "").match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,/i);
  let safeMime = mimeMatch ? mimeMatch[1].toLowerCase() : "image/jpeg";
  if (safeMime === "image/jpg") safeMime = "image/jpeg";
  const cleanB64  = (imageBase64 || "").split("base64,").pop().trim();
  if (!cleanB64) return { success: false, error: "截图数据为空" };
  const approxBytes = Math.floor(cleanB64.length * 0.75);
  if (approxBytes > 12 * 1024 * 1024) {
    return { success: false, error: "截图体积超过 12MB 识图上限" };
  }

  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: safeMime, data: cleanB64 } },
          {
            text: "请精准提取这张截图中所有清晰可见的字幕、标题和正文文字，按阅读顺序保留自然换行。仅输出提取到的原始文字本身，不要翻译、不要解释、不要加任何前缀或说明；如果图片中没有任何可读文字，请仅输出 [EMPTY]。"
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.05,
      maxOutputTokens: 4096
    }
  };

  const res = await geminiQueue(() => callGeminiGenerateSmart(payload, requestId, onProgress), requestId);
  if (res.cancelled) return { success: false, cancelled: true };
  if (!res.ok) return { success: false, error: res.error || "Gemini 识图失败" };

  const rawText = extractGeminiResponseText(res.data);
  if (!rawText || /^\[?EMPTY\]?$/i.test(rawText.trim())) {
    return {
      success: true,
      text: "",
      empty: true,
      ocrEngine: "Gemini 视觉识图",
      routeUsed: `${res.routeLabel} · ${res.modelUsed}`
    };
  }
  return {
    success: true,
    text: rawText.trim(),
    empty: false,
    ocrEngine: "Gemini 视觉识图",
    routeUsed: `${res.routeLabel} · ${res.modelUsed}`
  };
}

// ============================================================
//  NVIDIA NIM 引擎（OpenAI 兼容大模型翻译，支持直连 + GAS 后端容灾）
// ============================================================

function formatFriendlyNvidiaError(httpStatus, errMessage, rawText, routeLabel) {
  const raw = errMessage || rawText || ("HTTP " + httpStatus);
  const lower = raw.toLowerCase();
  if (httpStatus === 401 || httpStatus === 403 || lower.includes("unauthorized") || lower.includes("invalid api key")) {
    return `【${routeLabel}】NVIDIA Key 鉴权失败 (${httpStatus})：请检查「🔍 OCR/AI」中填写的 nvapi-... Key 是否正确或有效`;
  }
  if (httpStatus === 429 || lower.includes("rate limit") || lower.includes("too many requests")) {
    return "NVIDIA NIM 触发频率/配额限制 (429)，请稍候重试或自动切换备选翻译引擎";
  }
  if (httpStatus === 404) {
    return `【${routeLabel}】所选 NVIDIA 模型暂不可用 (404)，请在下拉列表中换一个模型重试`;
  }
  return `【${routeLabel}】${raw.substring(0, 260)}`;
}

async function executeNvidiaDirectRoute({ nvidiaKey, kind, payload, requestId, fastFail429 }) {
  const routeLabel = "直连 NVIDIA NIM";
  const url = kind === "test"
    ? `${DEFAULT_NVIDIA_BASE}/models`
    : `${DEFAULT_NVIDIA_BASE}/chat/completions`;

  const maxAttempts = fastFail429 ? 1 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
    }
    try {
      const fetchOpts = kind === "test"
        ? {
            method: "GET",
            headers: { "Authorization": "Bearer " + nvidiaKey, "Accept": "application/json" }
          }
        : {
            method: "POST",
            headers: {
              "Authorization": "Bearer " + nvidiaKey,
              "Content-Type": "application/json",
              "Accept": "application/json"
            },
            body: JSON.stringify(payload)
          };
      const resp = await managedFetch(url, fetchOpts, requestId, kind === "test" ? 8000 : 22000);
      const rawText = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(rawText); } catch (e) {}

      if (resp.status === 429 && attempt < maxAttempts - 1) {
        await sleep(1500, requestId);
        continue;
      }
      if (resp.ok && parsed) {
        return { ok: true, httpStatus: resp.status, data: parsed, routeLabel };
      }
      const apiErrMsg = parsed?.error?.message || parsed?.detail || parsed?.message || "";
      return {
        ok: false,
        httpStatus: resp.status,
        data: parsed,
        error: formatFriendlyNvidiaError(resp.status, apiErrMsg, rawText, routeLabel),
        routeLabel,
        shouldFailover: isVpnOrNetworkBlockError(resp.status, apiErrMsg, rawText)
      };
    } catch (err) {
      if (err && err.isCancelled) {
        return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
      }
      return {
        ok: false,
        httpStatus: 0,
        error: `【${routeLabel}】网络请求失败：${err?.message || String(err)}`,
        routeLabel,
        shouldFailover: true
      };
    }
  }
}

async function executeNvidiaGasRoute({ gasUrl, nvidiaKey, kind, payload, requestId, fastFail429 }) {
  const routeLabel = "GAS 后端中转 (NVIDIA)";
  let validatedGasUrl;
  try {
    validatedGasUrl = validateGasUrl(gasUrl);
  } catch (e) {
    return { ok: false, httpStatus: 0, error: e.message, routeLabel, shouldFailover: false };
  }
  const bodyObj = kind === "test"
    ? { action: "nvidiaTest", nvidiaKey }
    : { action: "nvidiaChat", nvidiaKey, payload };

  const maxAttempts = fastFail429 ? 1 : 2;
  let gatewayRetried = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
    }
    try {
      const resp = await managedFetch(validatedGasUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj)
      }, requestId, kind === "test" ? 18000 : 45000);
      const rawText = await resp.text();
      let gasJson = null;
      try { gasJson = JSON.parse(rawText); } catch (e) {}
      if (!gasJson) {
        if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && !gatewayRetried) {
          gatewayRetried = true;
          await sleep(1000, requestId);
          attempt = Math.max(attempt - 1, -1);
          continue;
        }
        return {
          ok: false,
          httpStatus: resp.status,
          error: "【GAS 后端中转】返回异常内容，请确认已更新 v2.4 apps_script.gs",
          routeLabel,
          shouldFailover: resp.status >= 500
        };
      }
      if (gasJson.status === "error" && typeof gasJson.message === "string" &&
          (gasJson.message.includes("不支持的操作类型") || gasJson.message.includes("网盘根文件夹 ID"))) {
        return { ok: false, httpStatus: 400, error: "【GAS 后端中转】检测到您部署的 GAS 仍是旧版，请更新部署 v2.4 版 apps_script.gs 后再试", routeLabel, shouldFailover: false };
      }
      const upstreamCode = gasJson.httpCode || (gasJson.ok ? 200 : 500);
      if (upstreamCode === 429 && attempt < maxAttempts - 1) {
        await sleep(1500, requestId);
        continue;
      }
      if (gasJson.ok && gasJson.data) {
        return { ok: true, httpStatus: upstreamCode, data: gasJson.data, routeLabel };
      }
      const apiErrMsg = gasJson.data?.error?.message || gasJson.data?.detail || gasJson.message || gasJson.raw || "";
      return {
        ok: false,
        httpStatus: upstreamCode,
        data: gasJson.data,
        error: formatFriendlyNvidiaError(upstreamCode, apiErrMsg, gasJson.raw || "", routeLabel),
        routeLabel,
        shouldFailover: false
      };
    } catch (err) {
      if (err && err.isCancelled) {
        return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
      }
      return { ok: false, httpStatus: 0, error: `【${routeLabel}】连接 GAS 失败：${err?.message || String(err)}`, routeLabel, shouldFailover: true };
    }
  }
}

async function callNvidiaWithFailover(params, allowOverride) {
  const cfg = await getStorage(["nvidiaKey", "nvidiaRouteMode", "gasUrl"]);
  const useOverride = Boolean(allowOverride);
  const nvidiaKey = ((useOverride && params.nvidiaKey != null ? params.nvidiaKey : cfg.nvidiaKey) || "").trim();
  const mode      = ((useOverride && params.nvidiaRouteMode ? params.nvidiaRouteMode : cfg.nvidiaRouteMode) || "auto").trim();
  const rawGasUrl = ((useOverride && params.gasUrl != null ? params.gasUrl : cfg.gasUrl) || "").trim();

  if (!nvidiaKey) {
    return { ok: false, error: "未配置 NVIDIA NIM Key，请在插件「🔍 OCR/AI」填写", attempts: [] };
  }
  let gasUrl = "";
  if (rawGasUrl) {
    try { gasUrl = validateGasUrl(rawGasUrl); } catch (e) {
      if (mode === "gas") return { ok: false, error: e.message, attempts: [] };
    }
  }

  const routes = [];
  if (mode === "direct") {
    routes.push({ type: "direct", label: "直连 NVIDIA NIM" });
  } else if (mode === "gas") {
    if (!gasUrl) return { ok: false, error: "已选仅 GAS 后端中转，但尚未填写有效的 GAS 部署链接", attempts: [] };
    routes.push({ type: "gas", label: "GAS 后端中转 (NVIDIA)" });
  } else {
    if (gasUrl && getPreferredRoute("nvidia") === "gas") {
      routes.push({ type: "gas", label: "GAS 后端中转 (NVIDIA)" });
      routes.push({ type: "direct", label: "直连 NVIDIA NIM" });
    } else {
      routes.push({ type: "direct", label: "直连 NVIDIA NIM" });
      if (gasUrl) routes.push({ type: "gas", label: "GAS 后端中转 (NVIDIA)" });
    }
  }

  const attempts = [];
  let lastRes = null;
  for (const r of routes) {
    if (isCancelled(params.requestId)) return { ok: false, cancelled: true, error: "请求已取消", attempts };
    const startMs = Date.now();
    const res = r.type === "gas"
      ? await executeNvidiaGasRoute({ gasUrl, nvidiaKey, kind: params.kind, payload: params.payload, requestId: params.requestId, fastFail429: params.fastFail429 })
      : await executeNvidiaDirectRoute({ nvidiaKey, kind: params.kind, payload: params.payload, requestId: params.requestId, fastFail429: params.fastFail429 });
    const latencyMs = Date.now() - startMs;
    attempts.push({ route: r.label, ok: Boolean(res.ok), httpStatus: res.httpStatus || 0, latencyMs, error: res.ok ? "" : (res.error || "") });
    lastRes = { ...res, latencyMs, attempts };
    if (res.ok) {
      if (mode === "auto") setPreferredRoute("nvidia", r.type);
      return lastRes;
    }
    if (res.cancelled || !res.shouldFailover) return lastRes;
  }
  return lastRes || { ok: false, error: "无可用 NVIDIA 通道", attempts };
}

function stripReasoningThinkTags(text) {
  return (text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

async function translateSingleChunkWithNvidia(chunk, requestId, depth, modelOverride) {
  const cfg = await getStorage(["aiKeyPool", "nvidiaKey", "nvidiaModel"]);
  const rawKeys = getPooledKeys(cfg).nvidia;
  if (rawKeys.length === 0) return { ok: false, error: "未配置 NVIDIA Key" };

  const orderedKeys = orderKeysFromCursor(rawKeys, "nvidia");
  let configuredModel = (cfg.nvidiaModel || DEFAULT_NVIDIA_MODEL).trim();
  if (!ALLOWED_NVIDIA_MODELS.includes(configuredModel)) {
    configuredModel = DEFAULT_NVIDIA_MODEL;
    safeStorageSet({ nvidiaModel: DEFAULT_NVIDIA_MODEL });
  }
  const primaryModel = (modelOverride && ALLOWED_NVIDIA_MODELS.includes(modelOverride)) ? modelOverride : configuredModel;
  const fallbackModels = [
    primaryModel,
    DEFAULT_NVIDIA_MODEL,
    "nvidia/nemotron-3.5-lightning-30b-a3b",
    "meta/llama-3.3-70b-instruct"
  ].filter((m, idx, arr) => arr.indexOf(m) === idx);

  let lastErr = "NVIDIA 翻译失败";
  let lastStatus = 0;

  for (let mIdx = 0; mIdx < fallbackModels.length; mIdx++) {
    const model = fallbackModels[mIdx];
    const hasNextModel = mIdx < fallbackModels.length - 1;
    let shouldTryNextModel = false;

    for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
      const activeKey = orderedKeys[kIdx];
      const hasBackupKey = kIdx < orderedKeys.length - 1;
      const res = await nvidiaQueue(() => callNvidiaWithFailover({
        kind: "chat",
        nvidiaKey: activeKey,
        requestId,
        fastFail429: hasBackupKey || hasNextModel,
        payload: {
          model,
          messages: [
            {
              role: "system",
              content: "你是精通全球大小语种的专业翻译。将用户发送的全部文字完整、流畅地翻译为自然简体中文，严禁省略或遗漏任何句子。只输出中文翻译结果，不要解释、不要前缀。"
            },
            { role: "user", content: chunk }
          ],
          temperature: 0.2,
          max_tokens: 4096
        }
      }, true), requestId);

      if (res.cancelled) return { cancelled: true };
      if (res.ok) {
        markKeyHealthy(rawKeys, "nvidia", activeKey);
        const choice = res.data?.choices?.[0];
        const content = stripReasoningThinkTags(choice?.message?.content || "");
        const finishReason = choice?.finish_reason;
        if (finishReason === "length" && chunk.length > 400 && depth < 2) {
          const mid = Math.floor(chunk.length / 2);
          let splitAt = chunk.indexOf("\n", mid);
          if (splitAt === -1 || splitAt > mid + 250) splitAt = chunk.indexOf(" ", mid);
          if (splitAt === -1 || splitAt > mid + 250) splitAt = mid;
          const r1 = await translateSingleChunkWithNvidia(chunk.slice(0, splitAt).trim(), requestId, depth + 1, model);
          if (r1.cancelled) return r1;
          const r2 = await translateSingleChunkWithNvidia(chunk.slice(splitAt).trim(), requestId, depth + 1, model);
          if (r2.cancelled) return r2;
          if (r1.ok && r2.ok) {
            return { ok: true, zh: (r1.zh + "\n" + r2.zh).trim(), routeLabel: r2.routeLabel || r1.routeLabel };
          }
        }
        if (content) return { ok: true, zh: content, routeLabel: `${res.routeLabel} · ${model}` };
      }
      lastErr = res.error || lastErr;
      lastStatus = res.httpStatus || 0;
      if (res.httpStatus === 404 || res.httpStatus === 410) {
        shouldTryNextModel = true;
        break;
      }
      if (res.httpStatus === 429) {
        shouldTryNextModel = true;
        continue;
      }
      if (res.httpStatus === 401 || res.httpStatus === 403) {
        continue;
      }
      break;
    }

    if (!shouldTryNextModel || lastStatus === 401 || lastStatus === 403) break;
  }
  return { ok: false, error: lastErr, httpStatus: lastStatus };
}

// 防小模型严重吞字检测（例如 415 字原文被 8B 模型吞成 21 字）
function isSuspiciouslyTruncatedTranslation(sourceText, translatedText) {
  const src = (sourceText || "").replace(/\s+/g, " ").trim();
  const zh  = (translatedText || "").replace(/\s+/g, "").trim();
  if (!zh) return true;
  if (src.length >= 100 && zh.length < Math.max(18, Math.floor(src.length * 0.11))) {
    return true;
  }
  return false;
}

// ── 长文本语义分块（防 Groq max_tokens 截断和单块过长）─────────
function cleanOcrLineBreaks(rawText) {
  return (rawText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n\n")
    .map((para) => para.replace(/\n/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
}

function splitTextSmart(text, maxLen) {
  if (!text || text.length <= maxLen) return text ? [text] : [];

  const paragraphs = text.split("\n\n");
  const chunks = [];
  let current = "";

  const pushPiece = (piece) => {
    if (!piece) return;
    if (!current) {
      current = piece;
    } else if (current.length + 2 + piece.length <= maxLen) {
      current += "\n\n" + piece;
    } else {
      chunks.push(current);
      current = piece;
    }
  };

  for (const para of paragraphs) {
    if (para.length <= maxLen) {
      pushPiece(para);
      continue;
    }
    const sentences = para.split(/(?<=[。！？.!?])\s+/).filter(Boolean);
    let sentBuf = "";
    for (const s of sentences) {
      if (s.length > maxLen) {
        if (sentBuf) { pushPiece(sentBuf); sentBuf = ""; }
        let rest = s;
        while (rest.length > maxLen) {
          let cut = rest.lastIndexOf(" ", maxLen);
          if (cut < Math.floor(maxLen * 0.5)) cut = maxLen;
          pushPiece(rest.slice(0, cut).trim());
          rest = rest.slice(cut).trim();
        }
        if (rest) sentBuf = rest;
      } else if (!sentBuf) {
        sentBuf = s;
      } else if (sentBuf.length + 1 + s.length <= maxLen) {
        sentBuf += " " + s;
      } else {
        pushPiece(sentBuf);
        sentBuf = s;
      }
    }
    if (sentBuf) pushPiece(sentBuf);
  }
  if (current) chunks.push(current);
  return chunks;
}

// ── Google Translate 降级接口（改用 POST 表单体，避免识别文本暴露于 URL 查询串）──
async function googleTranslateText(text, requestId) {
  const chunks = splitTextSmart(text, 900);
  const translated = [];
  let succeededCount = 0;
  const endpoint = "https://translate.googleapis.com/translate_a/single";
  for (const chunk of chunks) {
    if (isCancelled(requestId)) return { success: false, cancelled: true };
    try {
      const formBody = new URLSearchParams({
        client: "gtx",
        sl: "auto",
        tl: "zh-CN",
        dt: "t",
        q: chunk
      }).toString();
      const resp = await managedFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"
        },
        body: formBody
      }, requestId, 16000);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const data = await resp.json();
      const part = Array.isArray(data?.[0]) ? data[0].map((item) => item?.[0] || "").join("") : "";
      if (part) {
        succeededCount++;
        translated.push(part);
      } else {
        translated.push(chunk);
      }
    } catch (err) {
      if (err && err.isCancelled) return { success: false, cancelled: true };
      translated.push(chunk); // 单块失败保留原文，绝不丢段
    }
  }
  const zh = translated.join("\n\n").trim();
  if (succeededCount === 0) {
    return { success: false, error: "Google 免费翻译服务暂不可用，请检查网络或配置 AI 翻译 Key" };
  }
  return zh ? { success: true, zh, routeUsed: "Google 免费翻译" } : { success: false };
}

// ── Groq AI 单块翻译（支持多 Key 池快切 + gpt-oss-20b → llama-3.3-70b → llama-3.1-8b 自动降级）──
async function groqTranslateSingleChunk(chunk, requestId, depth, modelOverride) {
  const cfg = await getStorage(["aiKeyPool", "groqKey"]);
  const rawKeys = getPooledKeys(cfg).groq;
  if (rawKeys.length === 0) return { ok: false, error: "未配置 Groq Key" };

  const orderedKeys = orderKeysFromCursor(rawKeys, "groq");
  const startIdx = modelOverride ? Math.max(0, GROQ_TRANSLATE_MODELS.indexOf(modelOverride)) : 0;
  const candidateModels = modelOverride && !GROQ_TRANSLATE_MODELS.includes(modelOverride)
    ? [modelOverride, ...GROQ_TRANSLATE_MODELS]
    : GROQ_TRANSLATE_MODELS.slice(startIdx);

  let lastErr = "Groq 翻译失败";
  let lastStatus = 0;

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const targetModel = candidateModels[mIdx];
    const hasNextModel = mIdx < candidateModels.length - 1;
    let shouldStepDownModel = false;

    for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
      const activeKey = orderedKeys[kIdx];
      const hasBackupKey = kIdx < orderedKeys.length - 1;
      const res = await groqQueue(() => callGroqWithFailover({
        kind: "chat",
        groqKey: activeKey,
        requestId,
        fastFail429: hasBackupKey || hasNextModel,
        payload: {
          model: targetModel,
          messages: [
            {
              role: "system",
              content: "你是精通全球大小语种的专业翻译。将用户发送的全部文字完整、流畅地翻译为自然简体中文，严禁遗漏或省略任何句子。只输出中文翻译结果，不要解释、不要前缀。"
            },
            { role: "user", content: chunk }
          ],
          temperature: 0.2,
          max_tokens: 4096
        }
      }, true), requestId);

      if (res.cancelled) return { cancelled: true };

      if (res.ok) {
        markKeyHealthy(rawKeys, "groq", activeKey);
        const choice = res.data?.choices?.[0];
        const content = stripReasoningThinkTags(choice?.message?.content || "");
        const finishReason = choice?.finish_reason;

        if (finishReason === "length" && chunk.length > 400 && depth < 2) {
          const mid = Math.floor(chunk.length / 2);
          let splitAt = chunk.indexOf("\n", mid);
          if (splitAt === -1 || splitAt > mid + 250) splitAt = chunk.indexOf(" ", mid);
          if (splitAt === -1 || splitAt > mid + 250) splitAt = mid;
          const firstHalf = chunk.slice(0, splitAt).trim();
          const secondHalf = chunk.slice(splitAt).trim();
          const r1 = await groqTranslateSingleChunk(firstHalf, requestId, depth + 1, targetModel);
          if (r1.cancelled) return r1;
          const r2 = await groqTranslateSingleChunk(secondHalf, requestId, depth + 1, targetModel);
          if (r2.cancelled) return r2;
          if (r1.ok && r2.ok) {
            return { ok: true, zh: (r1.zh + "\n" + r2.zh).trim(), routeLabel: r2.routeLabel || r1.routeLabel };
          }
        }

        if (content) {
          return { ok: true, zh: content, routeLabel: `${res.routeLabel} · ${targetModel}` };
        }
      }
      lastErr = res.error || lastErr;
      lastStatus = res.httpStatus || 0;
      if (res.httpStatus === 404 || res.httpStatus === 400) {
        shouldStepDownModel = true;
        break;
      }
      if (res.httpStatus === 429 || res.httpStatus === 503) {
        shouldStepDownModel = true;
        continue; // 切池内下一个 Groq Key
      }
      if (res.httpStatus === 401 || res.httpStatus === 403) {
        continue;
      }
      break;
    }

    if (!shouldStepDownModel || lastStatus === 401 || lastStatus === 0) break;
  }

  return { ok: false, error: lastErr, httpStatus: lastStatus };
}

// ── 完整多引擎翻译编排（智能 Key 池：死引擎熔断 + 实时进度 + 2路并发提速）──
async function handleTranslateText(request, onProgress) {
  const report = typeof onProgress === "function" ? onProgress : () => {};
  const rawText = (typeof request.text === "string" ? request.text : "").trim();
  const requestId = typeof request.requestId === "string" ? request.requestId : "";
  if (!rawText) return { success: false };

  const cfg = await getStorage(["translateProvider", "aiKeyPool", "geminiKey", "nvidiaKey", "groqKey"]);
  const pools     = getPooledKeys(cfg);
  const pref      = (cfg.translateProvider || "auto").trim();
  const hasGemini = pools.gemini.length > 0;
  const hasNvidia = pools.nvidia.length > 0;
  const hasGroq   = pools.groq.length > 0;
  const text      = request.preserveParagraphs ? rawText : cleanOcrLineBreaks(rawText);

  if (pref === "google") {
    report("正在调用 Google 免费翻译...");
    return await googleTranslateText(text, requestId);
  }

  // 根据用户偏好构建可用引擎降级序列（末尾始终兜底 Google 免费翻译）
  const providers = [];
  const pushIf = (name, cond) => { if (cond && !providers.includes(name)) providers.push(name); };

  if (pref === "gemini") {
    pushIf("gemini", hasGemini);
    pushIf("nvidia", hasNvidia);
    pushIf("groq", hasGroq);
  } else if (pref === "nvidia") {
    pushIf("nvidia", hasNvidia);
    pushIf("gemini", hasGemini);
    pushIf("groq", hasGroq);
  } else if (pref === "groq") {
    pushIf("groq", hasGroq);
    pushIf("gemini", hasGemini);
    pushIf("nvidia", hasNvidia);
  } else {
    pushIf("gemini", hasGemini);
    pushIf("nvidia", hasNvidia);
    pushIf("groq", hasGroq);
  }

  if (providers.length === 0) {
    report("正在调用 Google 免费翻译...");
    return await googleTranslateText(text, requestId);
  }

  const chunks = splitTextSmart(text, 1600);
  const translatedParts = new Array(chunks.length);
  const deadProviders = new Set();
  let routeUsed = "";
  let usedGoogleFallback = false;
  let anySucceeded = false;

  const translateOneChunk = async (chunk, idx) => {
    if (isCancelled(requestId)) return { cancelled: true };
    if (chunks.length > 1) {
      report(`正在翻译第 ${idx + 1}/${chunks.length} 段...`);
    }

    let chunkTranslated = "";
    for (const provider of providers) {
      if (deadProviders.has(provider)) continue;
      let pRes;
      if (provider === "gemini")      pRes = await translateSingleChunkWithGemini(chunk, requestId, report);
      else if (provider === "nvidia") pRes = await translateSingleChunkWithNvidia(chunk, requestId, 0);
      else                            pRes = await groqTranslateSingleChunk(chunk, requestId, 0);

      if (pRes && pRes.cancelled) return { cancelled: true };
      if (pRes && pRes.ok && pRes.zh && !isSuspiciouslyTruncatedTranslation(chunk, pRes.zh)) {
        chunkTranslated = pRes.zh;
        if (!routeUsed && pRes.routeLabel) routeUsed = pRes.routeLabel;
        break;
      }
      if (!pRes || !pRes.ok) {
        deadProviders.add(provider);
      }
    }

    if (chunkTranslated) {
      anySucceeded = true;
      translatedParts[idx] = chunkTranslated;
      return { ok: true };
    }
    const fb = await googleTranslateText(chunk, requestId);
    if (fb.cancelled) return { cancelled: true };
    if (fb.success && fb.zh) {
      anySucceeded = true;
      usedGoogleFallback = true;
      translatedParts[idx] = fb.zh;
    } else {
      translatedParts[idx] = chunk;
    }
    return { ok: true };
  };

  // 先执行第 1 块预热通道缓存并剔除失效引擎，后续分块 2 路并发加速
  const firstRes = await translateOneChunk(chunks[0], 0);
  if (firstRes.cancelled) return { success: false, cancelled: true };

  for (let i = 1; i < chunks.length; i += 2) {
    if (isCancelled(requestId)) return { success: false, cancelled: true };
    const batch = [translateOneChunk(chunks[i], i)];
    if (i + 1 < chunks.length) batch.push(translateOneChunk(chunks[i + 1], i + 1));
    const batchRes = await Promise.all(batch);
    if (batchRes.some((r) => r && r.cancelled)) return { success: false, cancelled: true };
  }

  const zh = translatedParts.filter(Boolean).join("\n\n").trim();
  if (!zh || !anySucceeded) return { success: false, error: "所有翻译引擎均不可用，请检查网络或 AI Key" };

  return {
    success: true,
    zh,
    routeUsed: routeUsed || (usedGoogleFallback ? "Google 免费翻译（降级）" : "AI 翻译"),
    chunksCount: chunks.length,
    usedFallback: usedGoogleFallback
  };
}

// ── OCR 文字识别（默认 OCR.Space 主流程，不可用时自动用 Google Gemini 池视觉兜底）──
async function handleRecognizeText(request) {
  const imageBase64 = typeof request.imageBase64 === "string" ? request.imageBase64 : "";
  const requestId   = typeof request.requestId === "string" ? request.requestId : "";
  if (!imageBase64) {
    return { success: false, error: "截图数据为空" };
  }

  const cfg = await getStorage([
    "aiKeyPool", "visionKey", "geminiKey", "optGeminiOcrFallback",
    "ocrUsed", "ocrMonth", "ocrLimit"
  ]);
  const pools = getPooledKeys(cfg);
  const ocrKeys = pools.ocr.length > 0 ? orderKeysFromCursor(pools.ocr, "ocr") : ["helloworld"];
  const canGeminiFallback = (cfg.optGeminiOcrFallback !== false) && pools.gemini.length > 0;
  const minInterval = (ocrKeys[0] === "helloworld") ? 1800 : 1200;

  // 若 OCR.Space 本月额度已用尽但池内有 Gemini 兜底，直接切 Gemini 视觉识图
  const base64Full = imageBase64.startsWith("data:")
    ? imageBase64
    : ("data:image/jpeg;base64," + imageBase64);
  const nowCheck = new Date();
  const curMonthKey = nowCheck.getFullYear() + "-" + String(nowCheck.getMonth() + 1).padStart(2, "0");
  const curUsed = (cfg.ocrMonth === curMonthKey) ? (cfg.ocrUsed || 0) : 0;
  const curLimit = Math.max(1, Number(cfg.ocrLimit) || 25000);
  let geminiAlreadyTried = false;
  if (curUsed >= curLimit && canGeminiFallback) {
    geminiAlreadyTried = true;
    const gRes = await ocrImageWithGemini(base64Full, requestId);
    if (gRes.cancelled || gRes.success) return gRes;
  }

  const ocrSpaceRes = await ocrQueue(async () => {
    if (isCancelled(requestId)) {
      return { success: false, cancelled: true, error: "已取消旧截图识别" };
    }

    async function doOCRWithRetry(activeKey, engine) {
      const maxAttempts = 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (isCancelled(requestId)) {
          const cancelErr = new Error("REQUEST_CANCELLED");
          cancelErr.isCancelled = true;
          throw cancelErr;
        }
        const fd = new FormData();
        fd.append("base64Image",       base64Full);
        fd.append("apikey",            activeKey);
        fd.append("language",          engine === 2 ? "auto" : "eng");
        fd.append("isOverlayRequired", "false");
        fd.append("detectOrientation", "true");
        fd.append("scale",             "true");
        fd.append("OCREngine",         String(engine));

        const r = await managedFetch("https://api.ocr.space/parse/image", {
          method: "POST",
          headers: { "apikey": activeKey },
          body: fd
        }, requestId, 25000);

        if (r.status === 429) {
          if (attempt < maxAttempts - 1) {
            await sleep(1800, requestId);
            continue;
          }
          const e = new Error("429: 请求过于频繁");
          e.status = 429;
          throw e;
        }
        if (r.status === 403 || r.status === 401) {
          const e = new Error("OCR Key 无效 (" + r.status + ")");
          e.status = r.status;
          throw e;
        }
        const rawText = await r.text();
        try {
          return JSON.parse(rawText);
        } catch (e) {
          throw new Error("OCR 返回非 JSON 内容 (HTTP " + r.status + ")");
        }
      }
    }

    let lastOcrErr = "OCR 识别失败";
    for (const activeKey of ocrKeys) {
      try {
        const preferred = (activeKey === "helloworld") ? 1 : 2;
        let data = await doOCRWithRetry(activeKey, preferred);

        const isEmpty = !data.ParsedResults || data.ParsedResults.length === 0 ||
          data.ParsedResults.every((r) => !(r.ParsedText || "").trim());

        if (preferred === 2 && (data.IsErroredOnProcessing || isEmpty) && !isCancelled(requestId)) {
          await sleep(500, requestId);
          data = await doOCRWithRetry(activeKey, 1);
        }

        if (isCancelled(requestId)) {
          return { success: false, cancelled: true };
        }

        if (data.IsErroredOnProcessing) {
          const errMsg = (Array.isArray(data.ErrorMessage) ? data.ErrorMessage[0] : data.ErrorMessage) || "识别失败";
          lastOcrErr = "OCR 错误：" + errMsg;
          continue; // 尝试池内下一个 OCR Key，全部失败后在队列外切 Gemini 视觉兜底
        }

        if (pools.ocr.length > 0) markKeyHealthy(pools.ocr, "ocr", activeKey);

        const results = data.ParsedResults;
        const text = Array.isArray(results)
          ? results.map((r) => (r.ParsedText || "").trim()).filter(Boolean).join("\n").trim()
          : "";

        if (!text) {
          return { success: true, text: "", empty: true, _needGeminiEmptyCheck: true };
        }

        const now = new Date();
        const monthKey = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
        const d = await getStorage(["ocrUsed", "ocrMonth", "ocrLimit"]);
        let used = (d.ocrMonth === monthKey) ? (d.ocrUsed || 0) : 0;
        const limit = Math.max(1, Number(d.ocrLimit) || 25000);
        used++;
        await new Promise((resolve) => chrome.storage.local.set({ ocrUsed: used, ocrMonth: monthKey }, () => { void chrome.runtime.lastError; resolve(); }));

        return {
          success: true,
          text,
          ocrEngine: "OCR.Space",
          ocrUsed: used,
          ocrLimit: limit,
          ocrRemain: Math.max(limit - used, 0)
        };
      } catch (err) {
        if (err && err.isCancelled) {
          return { success: false, cancelled: true };
        }
        const errMsg = err && err.message ? err.message : String(err);
        lastOcrErr = errMsg.includes("429")
          ? "OCR.Space 频繁受限(429)"
          : ("OCR.Space 异常：" + errMsg);
      }
    }

    return { success: false, error: lastOcrErr, _needGeminiFallback: true };
  }, requestId, minInterval);

  if (ocrSpaceRes.cancelled) return ocrSpaceRes;
  if (ocrSpaceRes._needGeminiEmptyCheck) {
    if (canGeminiFallback && !geminiAlreadyTried && !isCancelled(requestId)) {
      const gRes = await ocrImageWithGemini(base64Full, requestId);
      if (gRes.cancelled) return gRes;
      if (gRes.success && !gRes.empty && gRes.text) return gRes;
    }
    return { success: true, text: "", empty: true };
  }
  if (ocrSpaceRes._needGeminiFallback) {
    if (canGeminiFallback && !geminiAlreadyTried && !isCancelled(requestId)) {
      const gRes = await ocrImageWithGemini(base64Full, requestId);
      if (gRes.cancelled || gRes.success) return gRes;
      return { success: false, error: ocrSpaceRes.error + "（Google 视觉兜底亦失败：" + (gRes.error || "未知错误") + "）" };
    }
    return { success: false, error: ocrSpaceRes.error };
  }
  return ocrSpaceRes;
}

// ── Whisper verbose_json 静音幻觉段过滤（防止纯背景音/静音胡编台词）──
const WHISPER_SILENCE_BOILERPLATE_RE = /^(thank you( very much)?( for watching)?|thanks( for watching)?|subtitles? by .*|amara\.org.*|please subscribe.*|like and subscribe.*|you\.?|bye\.?|♪+|\[music\]|\(music\))[\s.!。！]*$/i;

function extractCleanWhisperText(data) {
  if (!data || typeof data !== "object") {
    return { text: "", allFilteredAsSilence: false };
  }
  const rawFull = typeof data.text === "string" ? data.text.trim() : "";
  const segs = Array.isArray(data.segments) ? data.segments : null;
  if (!segs || segs.length === 0) {
    return { text: rawFull, allFilteredAsSilence: false };
  }

  const kept = [];
  let prevNorm = "";
  let repeatCount = 0;

  for (const seg of segs) {
    const t = typeof seg?.text === "string" ? seg.text.trim() : "";
    if (!t) continue;

    const noSpeech = typeof seg.no_speech_prob === "number" ? seg.no_speech_prob : 0;
    const avgLogprob = typeof seg.avg_logprob === "number" ? seg.avg_logprob : 0;
    const compRatio = typeof seg.compression_ratio === "number" ? seg.compression_ratio : 1;

    // 1. 高置信静音段直接剔除
    if (noSpeech >= 0.80) continue;
    // 2. 中高静音概率 + 极低语言置信度（典型乱编幻觉）
    if (noSpeech >= 0.62 && avgLogprob <= -1.05) continue;
    // 3. 经典静音模板幻觉词（如 "Thank you for watching."）
    if (noSpeech >= 0.45 && WHISPER_SILENCE_BOILERPLATE_RE.test(t)) continue;
    // 4. 异常高压缩比复读幻觉（纯音乐下 Whisper 反复重复同一句）
    if (compRatio >= 2.8 && avgLogprob <= -0.9) continue;

    // 5. 抑制连续完全重复的短句复读（连续 3 次及以上忽略多余复读）
    const norm = t.toLowerCase().replace(/\s+/g, " ");
    if (norm === prevNorm) {
      repeatCount++;
      if (repeatCount >= 2) continue;
    } else {
      prevNorm = norm;
      repeatCount = 0;
    }

    kept.push(t);
  }

  if (kept.length === 0 && rawFull) {
    return { text: "", allFilteredAsSilence: true };
  }
  return { text: kept.join(" ").trim(), allFilteredAsSilence: false };
}

// ── 多引擎语音转写（支持智能 Key 池：优先 Google Gemini 小语种直出 → 备选 Groq Whisper 多 Key 轮询）──
async function transcribeAudioWithGroq(audioBase64, mimeType, chosenModel, requestId) {
  const cfg = await getStorage(["aiKeyPool", "groqKey"]);
  const rawKeys = getPooledKeys(cfg).groq;
  if (rawKeys.length === 0) return { success: false, error: "Key 池中未配置 Groq Key" };

  const orderedKeys = orderKeysFromCursor(rawKeys, "groq");
  let lastRes = null;

  for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
    const activeKey = orderedKeys[kIdx];
    const hasBackupKey = kIdx < orderedKeys.length - 1;
    const res = await groqQueue(() => callGroqWithFailover({
      kind: "transcribe",
      groqKey: activeKey,
      audioBase64,
      mimeType: mimeType || "audio/webm",
      model: chosenModel,
      requestId,
      fastFail429: hasBackupKey
    }, true), requestId);

    if (res.cancelled) {
      return { success: false, cancelled: true, error: "语音转写已取消" };
    }
    if (res.ok && res.data && typeof res.data.text === "string") {
      markKeyHealthy(rawKeys, "groq", activeKey);
      const cleaned = extractCleanWhisperText(res.data);
      if (cleaned.allFilteredAsSilence) {
        return {
          success: false,
          isSilence: true,
          error: "未检测到清晰人声（音频可能静音或仅含背景音乐，已过滤 Whisper 静音幻觉）。请确认视频已取消静音 🔊 后重试"
        };
      }
      return {
        success: true,
        text: cleaned.text,
        zh: "",
        language: res.data.language || "",
        duration: res.data.duration || 0,
        routeUsed: res.routeLabel || "",
        modelUsed: chosenModel,
        providerUsed: "groq"
      };
    }
    lastRes = res;
    if (res.httpStatus === 429 || res.httpStatus === 401 || res.httpStatus === 403) {
      continue; // 自动轮询池内下一个 Groq Key
    }
    break;
  }

  return {
    success: false,
    error: "Groq Whisper 识别失败：" + (lastRes?.error || "未返回有效文本"),
    attempts: lastRes?.attempts || []
  };
}

async function handleTranscribeAudio(request, onProgress) {
  const report = typeof onProgress === "function" ? onProgress : () => {};
  if (!request.audioBase64 || typeof request.audioBase64 !== "string") {
    return { success: false, error: "音频数据为空" };
  }
  const requestId = typeof request.requestId === "string" ? request.requestId : "";
  const cfg = await getStorage([
    "speechProvider", "translateProvider", "speechModel", "aiKeyPool", "geminiKey", "groqKey"
  ]);
  const pools      = getPooledKeys(cfg);
  const pref       = (cfg.speechProvider || "auto").trim();
  const trPref     = (cfg.translateProvider || "auto").trim();
  const hasGemini  = pools.gemini.length > 0;
  const hasGroq    = pools.groq.length > 0;
  const allowedModels = ["whisper-large-v3-turbo", "whisper-large-v3"];
  const chosenGroqModel = allowedModels.includes(cfg.speechModel) ? cfg.speechModel : "whisper-large-v3-turbo";
  const mimeType   = typeof request.mimeType === "string" ? request.mimeType : "audio/webm";

  // 仅当翻译策略为 auto 或 gemini 时，让 Gemini 一步输出原文 + 中文翻译（省一半时间与额度）
  const geminiOneShotTranslate = (trPref === "auto" || trPref === "gemini");

  const providers = [];
  if (pref === "gemini") {
    if (!hasGemini) return { success: false, error: "已锁定仅用 Google Gemini，请往 Key 池丢入 Google Gemini / Vertex Key (AIza... / AQ....)" };
    providers.push("gemini");
  } else if (pref === "groq") {
    if (!hasGroq) return { success: false, error: "已锁定仅用 Groq Whisper，请往 Key 池丢入 Groq Key (gsk_...)" };
    providers.push("groq");
  } else {
    if (hasGemini) providers.push("gemini");
    if (hasGroq)   providers.push("groq");
  }

  if (providers.length === 0) {
    return { success: false, error: "请先在插件「🔍 OCR/AI」的 Key 池中丢入 Google Gemini Key（推荐）或 Groq Key" };
  }

  let lastRes = null;
  for (let pIdx = 0; pIdx < providers.length; pIdx++) {
    const p = providers[pIdx];
    if (p === "groq") {
      report(pIdx > 0 ? "Gemini 暂不可用，自动切换 Groq Whisper..." : `正在调用 Groq (${chosenGroqModel})...`);
    }
    const res = p === "gemini"
      ? await transcribeAudioWithGemini(request.audioBase64, mimeType, geminiOneShotTranslate, requestId, report)
      : await transcribeAudioWithGroq(request.audioBase64, mimeType, chosenGroqModel, requestId);

    if (res.cancelled || res.success || res.isSilence) {
      return res;
    }
    lastRes = res;
  }

  return lastRes || { success: false, error: "语音识别失败，请检查 Key 池配置" };
}

// ── 一键体检整个 Key 池（支持 Gemini / NVIDIA / Groq / OCR.Space）──
async function testSingleOcrKey(ocrKey) {
  const startMs = Date.now();
  try {
    const fd = new FormData();
    fd.append("base64Image", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC");
    fd.append("apikey", ocrKey);
    fd.append("language", "eng");
    fd.append("OCREngine", "1");
    const r = await managedFetch("https://api.ocr.space/parse/image", {
      method: "POST",
      headers: { "apikey": ocrKey },
      body: fd
    }, "", 20000);
    const latencyMs = Date.now() - startMs;
    const txt = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(txt); } catch (e) {}
    if (r.status === 403 || r.status === 401 || /invalid/i.test(txt)) {
      return { ok: false, latencyMs, detail: "Key 无效 (" + r.status + ")" };
    }
    if (r.status === 429) {
      return { ok: false, latencyMs, detail: "限流 429（稍后再试）" };
    }
    if (r.ok && parsed && !parsed.IsErroredOnProcessing) {
      return { ok: true, latencyMs, detail: "OCR.Space 可用" };
    }
    const msg = (Array.isArray(parsed?.ErrorMessage) ? parsed.ErrorMessage[0] : parsed?.ErrorMessage) || ("HTTP " + r.status);
    return { ok: false, latencyMs, detail: String(msg).slice(0, 80) };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - startMs, detail: err?.message || "网络异常" };
  }
}

async function handleTestKeyPool(request) {
  const cfg = await getStorage(["aiKeyPool", "geminiKey", "nvidiaKey", "groqKey", "visionKey", "gasUrl"]);
  const gasUrl = request.gasUrl != null ? request.gasUrl : cfg.gasUrl;
  const rawItems = Array.isArray(request.pool) ? request.pool : [];
  const validItems = rawItems
    .map((item) => ({ type: item?.type, key: typeof item?.key === "string" ? item.key.trim() : "" }))
    .filter((item) => item.type && item.key);

  const results = new Array(validItems.length);
  let nextIdx = 0;
  const concurrency = Math.min(5, Math.max(1, validItems.length));

  const testOne = async (item) => {
    const { type, key } = item;
    if (type === "gemini") {
      const res = await callGeminiWithFailover({ kind: "test", geminiKey: key, gasUrl, fastFail429: true }, true);
      const flashModels = res.ok && res.data ? extractPreferredGeminiFlashModels(res.data) : [];
      const rec = flashModels[0] || "";
      return {
        type, key, ok: Boolean(res.ok), latencyMs: res.latencyMs || 0,
        detail: res.ok
          ? `${res.routeLabel}${rec ? " · " + rec : ""}`
          : (res.error || "连接失败"),
        recommendedModel: rec,
        models: flashModels,
        isVertex: res.endpointUsed === "vertex"
      };
    }
    if (type === "nvidia") {
      const res = await callNvidiaWithFailover({ kind: "test", nvidiaKey: key, gasUrl, fastFail429: true }, true);
      return {
        type, key, ok: Boolean(res.ok), latencyMs: res.latencyMs || 0,
        detail: res.ok ? `${res.routeLabel} · 通畅` : (res.error || "连接失败")
      };
    }
    if (type === "groq") {
      const res = await callGroqWithFailover({ kind: "test", groqKey: key, gasUrl, fastFail429: true }, true);
      return {
        type, key, ok: Boolean(res.ok), latencyMs: res.latencyMs || 0,
        detail: res.ok ? `${res.routeLabel} · 通畅` : (res.error || "连接失败")
      };
    }
    if (type === "ocr") {
      const res = await testSingleOcrKey(key);
      return {
        type, key, ok: Boolean(res.ok), latencyMs: res.latencyMs || 0,
        detail: res.detail || (res.ok ? "可用" : "失败")
      };
    }
    return { type, key, ok: false, latencyMs: 0, detail: "未知 Key 类型" };
  };

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextIdx < validItems.length) {
      const idx = nextIdx++;
      results[idx] = await testOne(validItems[idx]);
    }
  }));

  // 合并所有成功的 Gemini 模型列表，优先保留 AIza 完整列表避免被 AQ. 短列表覆盖
  let bestGeminiModels = [];
  let bestGeminiRec = "";
  let bestVertexRec = "";
  for (const r of results) {
    if (!r || r.type !== "gemini" || !r.ok) continue;
    const ms = Array.isArray(r.models) ? r.models : [];
    if (r.isVertex && r.recommendedModel && !bestVertexRec) {
      bestVertexRec = r.recommendedModel;
    }
    if (!r.isVertex && ms.length > bestGeminiModels.length) {
      bestGeminiModels = ms;
      bestGeminiRec = r.recommendedModel || ms[0] || "";
    }
  }
  if (bestGeminiModels.length === 0) {
    for (const r of results) {
      if (r && r.type === "gemini" && r.ok && Array.isArray(r.models) && r.models.length > bestGeminiModels.length) {
        bestGeminiModels = r.models;
        bestGeminiRec = r.recommendedModel || r.models[0] || "";
      }
    }
  }

  const storagePatch = {};
  if (bestGeminiModels.length > 0) {
    storagePatch.geminiLiveModels = bestGeminiModels.slice(0, 12);
    storagePatch.geminiModelsUpdatedAt = Date.now();
  }
  if (bestGeminiRec) storagePatch.geminiDetectedModel = bestGeminiRec;
  if (bestVertexRec) storagePatch.vertexDetectedModel = bestVertexRec;
  if (Object.keys(storagePatch).length > 0) safeStorageSet(storagePatch);

  return {
    success: true,
    results,
    recommendedGeminiModel: bestGeminiRec || bestVertexRec || "",
    geminiModels: bestGeminiModels.slice(0, 12)
  };
}

// ============================================================
//  自动更新系统：1) AI 模型列表自动同步  2) 插件 GitHub 版本自动检查
// ============================================================

const AUTO_SYNC_ALARM_NAME = "fbs_auto_sync";
const DEFAULT_UPDATE_REPO  = "Jovan-Fu/chrome-extension-2.1";
const MODEL_SYNC_TTL_MS    = 12 * 3600 * 1000;
const UPDATE_CHECK_TTL_MS  = 12 * 3600 * 1000;

function normalizeGithubRepo(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/^https?:\/\/(?:www\.)?github\.com\//i, "");
  s = s.replace(/\.git(?:\/.*)?$/i, "");
  s = s.replace(/\/(?:releases|tags|tree|blob|issues)(?:\/.*)?$/i, "");
  s = s.replace(/^\/+|\/+$/g, "");
  const parts = s.split("/").filter(Boolean);
  if (parts.length < 2) return "";
  const repo = `${parts[0]}/${parts[1]}`;
  return /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) ? repo : "";
}

function compareSemver(a, b) {
  const parse = (v) => String(v || "")
    .trim()
    .replace(/^[vV]/, "")
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function resolveConfiguredUpdateRepo(storedVal) {
  if (storedVal === "") return "";
  if (typeof storedVal === "string" && storedVal.trim()) {
    return normalizeGithubRepo(storedVal);
  }
  return DEFAULT_UPDATE_REPO;
}

function isSafeGithubUrl(rawUrl, expectedRepo) {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    const normRepo = expectedRepo ? normalizeGithubRepo(expectedRepo).toLowerCase() : "";
    if (h === "github.com" || h === "codeload.github.com") {
      return normRepo ? p.startsWith(`/${normRepo}/`) : true;
    }
    if (h === "api.github.com") {
      return normRepo ? p.startsWith(`/repos/${normRepo}/`) : true;
    }
    return h === "objects.githubusercontent.com" || h === "release-assets.githubusercontent.com";
  } catch (e) {
    return false;
  }
}

function setExtensionUpdateBadge(hasUpdate) {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    if (hasUpdate) {
      chrome.action.setBadgeText({ text: "NEW" });
      if (chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: "#137333" });
      }
    } else {
      chrome.action.setBadgeText({ text: "" });
    }
  } catch (e) {}
}

async function refreshGeminiLiveModels(force, requestId) {
  const cfg = await getStorage(["aiKeyPool", "geminiKey", "geminiLiveModels", "geminiModelsUpdatedAt", "geminiDetectedModel", "geminiKeyEndpoints"]);
  const now = Date.now();
  const cachedModels = Array.isArray(cfg.geminiLiveModels)
    ? cfg.geminiLiveModels.filter((m) => typeof m === "string" && m && !isRetiredGeminiModel(m))
    : [];
  if (!force && cachedModels.length > 0 && cfg.geminiModelsUpdatedAt && (now - cfg.geminiModelsUpdatedAt) < MODEL_SYNC_TTL_MS) {
    return {
      success: true,
      fromCache: true,
      models: cachedModels,
      recommendedModel: cachedModels[0] || "",
      updatedAt: cfg.geminiModelsUpdatedAt
    };
  }

  const rawKeys = getPooledKeys(cfg).gemini;
  if (rawKeys.length === 0) {
    return { success: false, noKey: true, error: "Key 池尚未添加 Google Gemini Key，暂无法在线同步最新模型", models: cachedModels };
  }

  // 同步在线模型列表时优先使用 AI Studio 端点 Key（含 AIza 与新版 AI Studio AQ.），已确认纯 Vertex Key 靠后
  const orderedKeys = orderKeysFromCursor(rawKeys, "gemini").sort((a, b) => {
    const av = getPreferredGeminiEndpoint(a, cfg.geminiKeyEndpoints) === "vertex" ? 1 : 0;
    const bv = getPreferredGeminiEndpoint(b, cfg.geminiKeyEndpoints) === "vertex" ? 1 : 0;
    return av - bv;
  });
  let lastErr = "同步模型列表失败";
  for (const activeKey of orderedKeys) {
    const res = await callGeminiWithFailover({ kind: "test", geminiKey: activeKey, requestId, fastFail429: true }, true);
    if (res.cancelled) return { success: false, cancelled: true, error: "已取消" };
    if (res.ok && res.data) {
      const liveModels = extractPreferredGeminiFlashModels(res.data).slice(0, 12);
      if (liveModels.length > 0) {
        const ts = Date.now();
        const patch = res.endpointUsed === "vertex"
          ? { geminiLiveModels: liveModels, vertexDetectedModel: liveModels[0], geminiModelsUpdatedAt: ts }
          : { geminiLiveModels: liveModels, geminiDetectedModel: liveModels[0], geminiModelsUpdatedAt: ts };
        await new Promise((r) => chrome.storage.local.set(patch, () => { void chrome.runtime.lastError; r(); }));
        return {
          success: true,
          fromCache: false,
          models: liveModels,
          recommendedModel: liveModels[0],
          routeUsed: res.routeLabel || "",
          updatedAt: ts
        };
      }
    }
    lastErr = res.error || lastErr;
  }
  return { success: false, error: lastErr, models: cachedModels };
}

async function handleCheckExtensionUpdate(opts) {
  const force = Boolean(opts && opts.force);
  const cfg = await getStorage(["updateRepo", "optAutoCheckUpdate", "updateStatus", "dismissedUpdateVersion"]);
  const rawRepo = (opts && opts.repo !== undefined) ? opts.repo : cfg.updateRepo;
  const repo = resolveConfiguredUpdateRepo(rawRepo);
  const currentVersion = (chrome.runtime && chrome.runtime.getManifest)
    ? (chrome.runtime.getManifest().version || "2.4.1")
    : "2.4.1";

  if (!repo) {
    setExtensionUpdateBadge(false);
    return {
      success: true,
      configured: false,
      currentVersion,
      hasUpdate: false,
      message: "未配置 GitHub 仓库（已关闭自动版本检查）"
    };
  }

  const now = Date.now();
  const prev = cfg.updateStatus;
  if (!force && prev && prev.repo === repo && prev.checkedAt && (now - prev.checkedAt) < UPDATE_CHECK_TTL_MS) {
    const stillHasUpdate = Boolean(prev.latestVersion && compareSemver(prev.latestVersion, currentVersion) > 0);
    const dismissed = Boolean(stillHasUpdate && cfg.dismissedUpdateVersion === prev.latestVersion);
    setExtensionUpdateBadge(stillHasUpdate && !dismissed);
    return {
      success: true,
      configured: true,
      fromCache: true,
      ...prev,
      currentVersion,
      hasUpdate: stillHasUpdate,
      dismissed
    };
  }

  try {
    let latestVersion = "";
    let releaseUrl    = `https://github.com/${repo}/releases`;
    let downloadUrl   = "";
    let notes         = "";
    let publishedAt   = "";

    const relResp = await managedFetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      method: "GET",
      headers: { "Accept": "application/vnd.github+json" }
    }, "", 10000);

    if (relResp.ok) {
      const rel = await relResp.json();
      latestVersion = String(rel?.tag_name || rel?.name || "").trim();
      if (isSafeGithubUrl(rel?.html_url, repo)) releaseUrl = rel.html_url;
      notes = String(rel?.body || "").replace(/\r\n/g, "\n").trim().slice(0, 420);
      publishedAt = String(rel?.published_at || "");
      const assets = Array.isArray(rel?.assets) ? rel.assets : [];
      const pkgAsset = assets.find((a) => /\.(?:7z|zip)$/i.test(String(a?.name || "")) && isSafeGithubUrl(a?.browser_download_url, repo));
      if (pkgAsset) {
        downloadUrl = pkgAsset.browser_download_url;
      } else if (isSafeGithubUrl(rel?.zipball_url, repo)) {
        downloadUrl = rel.zipball_url;
      } else {
        downloadUrl = releaseUrl;
      }
    } else if (relResp.status === 404) {
      const tagResp = await managedFetch(`https://api.github.com/repos/${repo}/tags?per_page=10`, {
        method: "GET",
        headers: { "Accept": "application/vnd.github+json" }
      }, "", 10000);
      if (tagResp.ok) {
        const tags = await tagResp.json();
        if (Array.isArray(tags) && tags.length > 0) {
          const bestTag = tags
            .filter((t) => t && typeof t.name === "string" && t.name.trim())
            .sort((a, b) => compareSemver(b.name, a.name))[0];
          if (bestTag) {
            latestVersion = String(bestTag.name).trim();
            releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(latestVersion)}`;
            downloadUrl = isSafeGithubUrl(bestTag.zipball_url, repo) ? bestTag.zipball_url : releaseUrl;
          }
        }
      } else {
        return { success: false, configured: true, currentVersion, error: `无法访问仓库 ${repo}（请确认仓库公开且拼写正确，HTTP ${tagResp.status}）` };
      }
    } else {
      return { success: false, configured: true, currentVersion, error: `GitHub 检查更新失败 (HTTP ${relResp.status})` };
    }

    const cleanLatest = latestVersion.replace(/^[vV]/, "");
    const hasUpdate = Boolean(cleanLatest && compareSemver(cleanLatest, currentVersion) > 0);
    const dismissed = Boolean(hasUpdate && cfg.dismissedUpdateVersion === cleanLatest);
    const statusObj = {
      repo,
      currentVersion,
      latestVersion: cleanLatest || currentVersion,
      hasUpdate,
      releaseUrl,
      downloadUrl: downloadUrl || releaseUrl,
      notes,
      publishedAt,
      checkedAt: Date.now()
    };
    await new Promise((r) => chrome.storage.local.set({ updateStatus: statusObj }, r));
    setExtensionUpdateBadge(hasUpdate && !dismissed);
    return { success: true, configured: true, fromCache: false, dismissed, ...statusObj };
  } catch (err) {
    return {
      success: false,
      configured: true,
      currentVersion,
      error: "连接 GitHub 检查更新失败：" + (err?.message || String(err))
    };
  }
}

async function runPeriodicAutoSync() {
  const cfg = await getStorage(["optAutoCheckUpdate", "updateRepo", "aiKeyPool", "geminiKey"]);
  if (cfg.optAutoCheckUpdate === false) {
    setExtensionUpdateBadge(false);
    return;
  }
  if (getPooledKeys(cfg).gemini.length > 0) {
    await refreshGeminiLiveModels(false).catch(() => {});
  }
  if (resolveConfiguredUpdateRepo(cfg.updateRepo)) {
    await handleCheckExtensionUpdate({ force: false }).catch(() => {});
  } else {
    setExtensionUpdateBadge(false);
  }
}

function ensureAutoSyncAlarm() {
  try {
    if (chrome.alarms && chrome.alarms.get && chrome.alarms.create) {
      chrome.alarms.get(AUTO_SYNC_ALARM_NAME, (existing) => {
        void chrome.runtime.lastError;
        if (!existing) {
          chrome.alarms.create(AUTO_SYNC_ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 720 });
        }
      });
    } else if (chrome.alarms && chrome.alarms.create) {
      chrome.alarms.create(AUTO_SYNC_ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 720 });
    }
  } catch (e) {}
}

if (chrome.runtime && chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    ensureAutoSyncAlarm();
    runPeriodicAutoSync().catch(() => {});
  });
}
if (chrome.runtime && chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureAutoSyncAlarm();
    runPeriodicAutoSync().catch(() => {});
  });
}
if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === AUTO_SYNC_ALARM_NAME) {
      runPeriodicAutoSync().catch(() => {});
    }
  });
}

// ── 0 秒官方字幕安全拉取代理（严格域名/路径白名单 + 同平台 Cookie 隔离 + 手动校验重定向防 SSRF）──
function validateSubtitleFetchUrl(rawUrl, sender) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch (e) {
    return { ok: false, error: "字幕地址格式无效" };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return { ok: false, error: "字幕地址协议不安全" };
  }
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host) || !ALLOWED_SUBTITLE_CDN_DOMAINS.some((d) => matchesDomainSuffix(host, d))) {
    return { ok: false, error: "字幕域名不在白名单内" };
  }
  const pathLower = parsed.pathname.toLowerCase();
  if (pathLower === "/redirect" || pathLower === "/l.php" || pathLower.startsWith("/link/")) {
    return { ok: false, error: "拒绝请求开放重定向路径" };
  }

  let includeCredentials = false;
  if (matchesDomainSuffix(host, "youtube.com")) {
    if (parsed.pathname !== "/api/timedtext") {
      return { ok: false, error: "YouTube 字幕拉取仅允许 /api/timedtext 路径" };
    }
    let senderHost = "";
    try {
      const sUrl = (sender && (sender.url || (sender.tab && sender.tab.url))) || "";
      if (sUrl) senderHost = new URL(sUrl).hostname.toLowerCase();
    } catch (e) {}
    if (!matchesDomainSuffix(senderHost, "youtube.com")) {
      return { ok: false, error: "仅允许 YouTube 标签页请求 YouTube 字幕轨" };
    }
    includeCredentials = true;
  }

  return { ok: true, href: parsed.href, includeCredentials };
}

async function handleFetchSubtitleTrack(request, sender) {
  const rawUrl = typeof request.url === "string" ? request.url.trim() : "";
  if (!rawUrl) return { success: false, error: "字幕地址为空" };

  const reqId = typeof request.requestId === "string" ? request.requestId : "";
  const check = validateSubtitleFetchUrl(rawUrl, sender);
  if (!check.ok) return { success: false, error: check.error };

  try {
    // MV3 Service Worker 中 redirect:"manual" 会返回 opaqueredirect(status 0)，改用 follow 并在读取正文前二次校验最终落地 URL
    const resp = await managedFetch(check.href, {
      method: "GET",
      redirect: "follow",
      credentials: check.includeCredentials ? "include" : "omit",
      headers: { "Accept": "text/vtt, text/plain, application/json, application/xml, */*" }
    }, reqId, 5500);

    const finalUrl = (resp && resp.url) ? resp.url : check.href;
    const finalCheck = validateSubtitleFetchUrl(finalUrl, sender);
    if (!finalCheck.ok) {
      try { if (resp.body && resp.body.cancel) resp.body.cancel(); } catch (e) {}
      return { success: false, error: "字幕重定向落地域名未通过白名单校验" };
    }

    if (!resp.ok) {
      return { success: false, error: "字幕响应异常 (HTTP " + resp.status + ")" };
    }

    const ct = String(resp.headers?.get("content-type") || "").toLowerCase();
    if (/^(?:video\/|audio\/|image\/|application\/octet-stream)/i.test(ct)) {
      try { if (resp.body && resp.body.cancel) resp.body.cancel(); } catch (e) {}
      return { success: false, error: "字幕接口返回了非文本媒体类型" };
    }
    const cl = parseInt(resp.headers?.get("content-length") || "0", 10);
    if (Number.isFinite(cl) && cl > 2 * 1024 * 1024) {
      try { if (resp.body && resp.body.cancel) resp.body.cancel(); } catch (e) {}
      return { success: false, error: "字幕体积超过 2MB 上限" };
    }

    const text = await resp.text();
    if (!text || text.length > 2 * 1024 * 1024) {
      return { success: false, error: "字幕内容为空或超限" };
    }
    return { success: true, text };
  } catch (err) {
    return { success: false, error: err?.message || "拉取字幕失败" };
  }
}

// ── 上传至 Google Apps Script（后台直接读取配置与可选 GCP 服务账号 JSON）──
async function handleUploadToGAS(request, sender) {
  const cfg = await getStorage([
    "gasUrl", "sheetId", "folderId", "sheetName",
    "optDownload", "optFolder", "optNotes", "optUrl",
    "optMetricsInNotes", "optMetricsRow", "layoutMode", "serviceAccount"
  ]);

  let validatedGasUrl;
  try {
    validatedGasUrl = validateGasUrl(cfg.gasUrl);
  } catch (e) {
    return { status: "error", message: e.message };
  }

  if (!cfg.sheetId || !cfg.folderId) {
    return { status: "error", message: "请在插件弹窗「⚙️ 配置」标签填写表格和网盘 ID" };
  }

  const p = (request && request.payload && typeof request.payload === "object") ? request.payload : {};
  const imgBase64 = typeof p.imgBase64 === "string" ? p.imgBase64 : "";
  if (!imgBase64) {
    return { status: "error", message: "截图图片数据为空" };
  }

  const rawVideoUrl = typeof p.videoUrl === "string" ? p.videoUrl : (sender?.tab?.url || "");
  let safeVideoUrl = "";
  try {
    const parsedVid = new URL(rawVideoUrl);
    if (parsedVid.protocol === "https:" || parsedVid.protocol === "http:") {
      safeVideoUrl = parsedVid.href;
    }
  } catch (e) {}

  const importanceVal     = ["normal", "important", "mustsee"].includes(p.importance) ? p.importance : "normal";
  const layoutModeVal     = cfg.layoutMode === "vertical" ? "vertical" : "horizontal";
  const optMetricsInNotes = (cfg.optMetricsInNotes !== false);
  const optMetricsRow     = (cfg.optMetricsRow === true);
  const metricsText       = typeof p.metricsText === "string" ? p.metricsText.trim().slice(0, 300) : "";

  let finalNotes = (cfg.optNotes !== false && typeof p.notes === "string") ? p.notes.trim().slice(0, 39600) : "";
  if (cfg.optNotes !== false && optMetricsInNotes && metricsText) {
    if (!finalNotes) {
      finalNotes = metricsText;
    } else if (!finalNotes.startsWith(metricsText)) {
      finalNotes = metricsText + "\n" + finalNotes;
    }
  }

  const cleanPayload = {
    action:         "upload",
    imgBase64,
    videoUrl:       safeVideoUrl,
    videoTitle:     typeof p.videoTitle === "string" ? p.videoTitle.slice(0, 200) : "未命名",
    platform:       typeof p.platform === "string" ? p.platform.slice(0, 40) : "Web",
    date:           typeof p.date === "string" ? p.date.slice(0, 20) : "",
    category:       typeof p.category === "string" ? p.category.slice(0, 100) : "默认",
    notes:          finalNotes,
    metricsText,
    optMetricsRow,
    importance:     importanceVal,
    sheetId:        String(cfg.sheetId).trim(),
    folderId:       String(cfg.folderId).trim(),
    sheetName:      (typeof cfg.sheetName === "string") ? cfg.sheetName.trim().slice(0, 100) : "",
    folderName:     typeof p.folderName === "string" ? p.folderName.slice(0, 120) : "截图",
    optDownload:    cfg.optDownload !== false,
    optFolder:      cfg.optFolder   !== false,
    optNotes:       cfg.optNotes    !== false,
    optUrl:         cfg.optUrl      !== false,
    layoutMode:     layoutModeVal,
    serviceAccount: cfg.serviceAccount || null
  };

  try {
    const response = await managedFetch(validatedGasUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cleanPayload)
    }, "", 60000);
    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.status === "success" && optMetricsRow && parsed.supportsMetricsRow !== true) {
        parsed.oldGasMetricsWarning = true;
      }
      return parsed;
    } catch (e) {
      if (text.includes("<!DOCTYPE") || text.includes("<html")) {
        return {
          status: "error",
          message: "Google 拦截了请求（返回网页）：请检查 1. GAS 部署权限是否设为「所有人（Anyone）」；2. 链接末尾是否为 /exec；3. GAS 是否需要重新授权"
        };
      }
      return { status: "error", message: "服务端异常返回：" + text.substring(0, 120) };
    }
  } catch (err) {
    return { status: "error", message: "网络请求异常：" + (err && err.message ? err.message : String(err)) };
  }
}

// ── 统一消息监听器（严格校验 sender 来源与权限边界）───────────────
chrome.runtime.onMessage.addListener(function(request, sender, sendResponse) {
  if (!request || typeof request.action !== "string") return false;
  if (!sender || sender.id !== chrome.runtime.id) return false;

  const fromPopup   = isExtensionPageSender(sender);
  const fromContent = isAllowedContentSender(sender);
  if (!fromPopup && !fromContent) {
    sendResponse({ success: false, status: "error", error: "未授权的消息来源", message: "未授权的消息来源" });
    return false;
  }

  // ── 仅返回布尔配置状态（绝不向内容脚本泄露任何真实密钥）──
  if (request.action === "getConfigStatus") {
    getStorage(["gasUrl", "sheetId", "folderId", "aiKeyPool", "groqKey", "geminiKey", "nvidiaKey", "visionKey", "optGeminiOcrFallback"])
      .then((cfg) => {
        let validGasUrl = false;
        try {
          if (cfg.gasUrl) { validateGasUrl(cfg.gasUrl); validGasUrl = true; }
        } catch (e) {}
        const pools        = getPooledKeys(cfg);
        const hasGroqKey   = pools.groq.length > 0;
        const hasGeminiKey = pools.gemini.length > 0;
        const hasNvidiaKey = pools.nvidia.length > 0;
        sendResponse({
          success: true,
          hasGasUrl: validGasUrl,
          hasSheetConfig: Boolean((cfg.sheetId || "").trim() && (cfg.folderId || "").trim()),
          hasGroqKey,
          hasGeminiKey,
          hasNvidiaKey,
          hasSpeechKey: hasGeminiKey || hasGroqKey,
          optGeminiOcrFallback: cfg.optGeminiOcrFallback !== false,
          hasVisionKey: pools.ocr.length > 0
        });
      })
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  // ── 取消作废请求 ──
  if (request.action === "cancelRequest") {
    markCancelled(request.requestId);
    sendResponse({ success: true });
    return false;
  }

  // ── 台词缓存有界写入与清理（收口至后台执行，避免内容脚本拉取全量本地存储）──
  if (request.action === "saveSpeechCache") {
    if (!fromContent) {
      sendResponse({ success: false, error: "未授权的缓存写入来源" });
      return false;
    }
    const cacheKey = typeof request.cacheKey === "string" ? request.cacheKey.trim() : "";
    const entry = (request.resultData && typeof request.resultData === "object" && !Array.isArray(request.resultData))
      ? request.resultData
      : null;
    if (!/^stt_[a-zA-Z0-9._:-]{1,180}$/.test(cacheKey) || !entry || typeof entry.text !== "string") {
      sendResponse({ success: false, error: "台词缓存参数无效" });
      return false;
    }
    const cleanEntry = {
      text: entry.text.slice(0, 60000),
      zh: typeof entry.zh === "string" ? entry.zh.slice(0, 60000) : "",
      language: typeof entry.language === "string" ? entry.language.slice(0, 60) : "",
      coveredSec: Number.isFinite(entry.coveredSec) ? Math.max(0, Math.round(entry.coveredSec)) : 0,
      videoDuration: Number.isFinite(entry.videoDuration) ? Math.max(0, Math.round(entry.videoDuration)) : 0,
      segmentsCount: Number.isFinite(entry.segmentsCount) ? Math.max(0, Math.round(entry.segmentsCount)) : 0,
      fromInstantSubtitle: Boolean(entry.fromInstantSubtitle),
      routeUsed: typeof entry.routeUsed === "string" ? entry.routeUsed.slice(0, 100) : "",
      modelUsed: typeof entry.modelUsed === "string" ? entry.modelUsed.slice(0, 100) : "",
      cacheKey,
      url: typeof entry.url === "string" ? entry.url.slice(0, 500) : "",
      time: (typeof entry.time === "number" && entry.time > 0) ? entry.time : Date.now()
    };
    const MAX_STT_ENTRIES = 30;
    const MAX_STT_BYTES   = 3.5 * 1024 * 1024;
    const STT_TTL_MS      = 7 * 24 * 60 * 60 * 1000;
    chrome.storage.local.get(null, (all) => {
      if (chrome.runtime.lastError) {
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
        return;
      }
      const now = Date.now();
      const toRemove = [];
      const validEntries = [];
      let totalSize = JSON.stringify(cleanEntry).length;
      Object.keys(all || {}).forEach((k) => {
        if (!k.startsWith("stt_") || k === cacheKey) return;
        const item = all[k];
        const ts = (item && typeof item.time === "number") ? item.time : 0;
        if (!ts || (now - ts) >= STT_TTL_MS) {
          toRemove.push(k);
        } else {
          const size = (typeof item.text === "string" ? item.text.length : 0) + (typeof item.zh === "string" ? item.zh.length : 0) + 512;
          totalSize += size;
          validEntries.push({ key: k, time: ts, size });
        }
      });
      validEntries.sort((a, b) => a.time - b.time);
      while (validEntries.length >= MAX_STT_ENTRIES || (totalSize > MAX_STT_BYTES && validEntries.length > 0)) {
        const oldest = validEntries.shift();
        toRemove.push(oldest.key);
        totalSize -= oldest.size;
      }
      const doSave = () => chrome.storage.local.set({ [cacheKey]: cleanEntry }, () => {
        if (chrome.runtime.lastError) {
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ success: true });
        }
      });
      if (toRemove.length > 0) {
        chrome.storage.local.remove(toRemove, () => {
          void chrome.runtime.lastError;
          doSave();
        });
      } else {
        doSave();
      }
    });
    return true;
  }

  // ── 截图（仅限白名单内容脚本标签页，且锁定当前窗口）──
  if (request.action === "captureTab") {
    if (!fromContent) {
      sendResponse({ success: false, error: "仅允许在受支持站点标签页执行截图" });
      return false;
    }
    try {
      const winId = (sender.tab && typeof sender.tab.windowId === "number") ? sender.tab.windowId : null;
      chrome.tabs.captureVisibleTab(winId, { format: "png" }, function(dataUrl) {
        if (chrome.runtime.lastError) {
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
          return;
        }
        if (!dataUrl) {
          sendResponse({ success: false, error: "截图数据为空" });
          return;
        }
        sendResponse({ success: true, dataUrl: dataUrl });
      });
    } catch (err) {
      sendResponse({ success: false, error: "捕获异常：" + err.toString() });
    }
    return true;
  }

  // ── 上传到 Google Apps Script（仅限白名单内容脚本；凭据与目标 URL 均由后台读取）──
  if (request.action === "uploadToGAS") {
    if (!fromContent) {
      sendResponse({ status: "error", message: "未授权的上传调用来源" });
      return false;
    }
    handleUploadToGAS(request, sender)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ status: "error", message: "上传异常：" + (err && err.message ? err.message : String(err)) }));
    return true;
  }

  // ── 翻译（仅限白名单内容脚本；凭据由后台读取）──
  if (request.action === "translateText") {
    if (!fromContent) {
      sendResponse({ success: false, error: "未授权的翻译调用来源" });
      return false;
    }
    handleTranslateText(request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }

  // ── OCR 文字识别（仅限白名单内容脚本；凭据由后台读取）──
  if (request.action === "recognizeText") {
    if (!fromContent) {
      sendResponse({ success: false, error: "未授权的 OCR 调用来源" });
      return false;
    }
    handleRecognizeText(request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }

  // ── 0 秒官方字幕轨安全拉取（仅限白名单内容脚本）──
  if (request.action === "fetchSubtitleTrack") {
    if (!fromContent) {
      sendResponse({ success: false, error: "未授权的字幕拉取来源" });
      return false;
    }
    handleFetchSubtitleTrack(request, sender)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
    return true;
  }

  // ── 语音识别（仅限白名单内容脚本；凭据由后台读取）──
  if (request.action === "transcribeAudio") {
    if (!fromContent) {
      sendResponse({ success: false, error: "未授权的语音识别调用来源" });
      return false;
    }
    handleTranscribeAudio(request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }

  // ── 一键体检整个 Key 池（仅限扩展设置弹窗）──
  if (request.action === "testKeyPool") {
    if (!fromPopup) {
      sendResponse({ success: false, error: "仅允许在扩展设置面板中执行 Key 池体检", results: [] });
      return false;
    }
    handleTestKeyPool(request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err?.message || String(err), results: [] }));
    return true;
  }

  // ── 在线同步最新在役 Gemini 模型列表（仅限扩展设置弹窗）──
  if (request.action === "syncGeminiModels") {
    if (!fromPopup) {
      sendResponse({ success: false, error: "仅允许在扩展设置面板中同步模型列表" });
      return false;
    }
    refreshGeminiLiveModels(request.force !== false)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
    return true;
  }

  // ── 检查插件 GitHub 最新版本（仅限扩展设置弹窗）──
  if (request.action === "checkExtensionUpdate") {
    if (!fromPopup) {
      sendResponse({ success: false, error: "仅允许在扩展设置面板中检查更新" });
      return false;
    }
    handleCheckExtensionUpdate({ force: Boolean(request.force), repo: request.repo })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
    return true;
  }

  // ── 忽略当前提醒的新版本并清除角标（仅限扩展设置弹窗）──
  if (request.action === "dismissUpdateVersion") {
    if (!fromPopup) {
      sendResponse({ success: false });
      return false;
    }
    const ver = typeof request.version === "string" ? request.version.trim().slice(0, 32) : "";
    chrome.storage.local.set({ dismissedUpdateVersion: ver }, () => {
      setExtensionUpdateBadge(false);
      sendResponse({ success: true });
    });
    return true;
  }

  // ── 一键测试 Google Gemini Key 并自动探测最新可用 Flash 模型（仅限扩展设置弹窗）──
  if (request.action === "testGeminiConnection") {
    if (!fromPopup) {
      sendResponse({ success: false, error: "仅允许在扩展设置面板中执行通道诊断", attempts: [] });
      return false;
    }
    callGeminiWithFailover({
      kind: "test",
      geminiKey: request.geminiKey,
      geminiRouteMode: request.geminiRouteMode,
      gasUrl: request.gasUrl
    }, true)
      .then((res) => {
        const flashModels = res.ok && res.data ? extractPreferredGeminiFlashModels(res.data) : [];
        const recommendedModel = flashModels[0] || "";
        if (recommendedModel) {
          const patch = res.endpointUsed === "vertex"
            ? { vertexDetectedModel: recommendedModel }
            : {
                geminiDetectedModel: recommendedModel,
                geminiLiveModels: flashModels.slice(0, 12),
                geminiModelsUpdatedAt: Date.now()
              };
          safeStorageSet(patch);
        }
        sendResponse({
          success: Boolean(res.ok),
          routeUsed: res.routeLabel || "",
          latencyMs: res.latencyMs || 0,
          models: flashModels,
          recommendedModel,
          modelCount: Array.isArray(res.data?.models) ? res.data.models.length : 0,
          attempts: res.attempts || [],
          error: res.ok ? "" : (res.error || "Gemini 测试失败")
        });
      })
      .catch((err) => {
        sendResponse({ success: false, error: err && err.message ? err.message : String(err), attempts: [] });
      });
    return true;
  }

  // ── 一键测试 NVIDIA NIM Key（仅限扩展设置弹窗）──
  if (request.action === "testNvidiaConnection") {
    if (!fromPopup) {
      sendResponse({ success: false, error: "仅允许在扩展设置面板中执行通道诊断", attempts: [] });
      return false;
    }
    callNvidiaWithFailover({
      kind: "test",
      nvidiaKey: request.nvidiaKey,
      nvidiaRouteMode: request.nvidiaRouteMode,
      gasUrl: request.gasUrl
    }, true)
      .then((res) => {
        sendResponse({
          success: Boolean(res.ok),
          routeUsed: res.routeLabel || "",
          latencyMs: res.latencyMs || 0,
          modelCount: Array.isArray(res.data?.data) ? res.data.data.length : 0,
          attempts: res.attempts || [],
          error: res.ok ? "" : (res.error || "NVIDIA 测试失败")
        });
      })
      .catch((err) => {
        sendResponse({ success: false, error: err && err.message ? err.message : String(err), attempts: [] });
      });
    return true;
  }

  // ── 一键测试 Groq 网络与通道诊断（特权操作：仅限扩展设置弹窗页面调用）──
  if (request.action === "testGroqConnection") {
    if (!fromPopup) {
      sendResponse({ success: false, error: "仅允许在扩展设置面板中执行通道诊断", attempts: [] });
      return false;
    }
    callGroqWithFailover({
      kind: "test",
      groqKey: request.groqKey,
      groqRouteMode: request.groqRouteMode,
      groqBaseUrl: request.groqBaseUrl,
      groqProxyToken: request.groqProxyToken,
      gasUrl: request.gasUrl
    }, true)
      .then((res) => {
        sendResponse({
          success: Boolean(res.ok),
          routeUsed: res.routeLabel || "",
          latencyMs: res.latencyMs || 0,
          modelCount: Array.isArray(res.data?.data) ? res.data.data.length : 0,
          attempts: res.attempts || [],
          error: res.ok ? "" : (res.error || "测试失败")
        });
      })
      .catch((err) => {
        sendResponse({ success: false, error: err && err.message ? err.message : String(err), attempts: [] });
      });
    return true;
  }

  // ── 获取当前标签页音频流 ID（仅限白名单内容脚本标签页）──
  if (request.action === "getTabStreamId") {
    if (!fromContent) {
      sendResponse({ success: false, error: "仅允许在受支持站点标签页执行音频捕获" });
      return false;
    }
    if (chrome.tabCapture && chrome.tabCapture.getMediaStreamId) {
      chrome.tabCapture.getMediaStreamId({ targetTabId: sender.tab.id, consumerTabId: sender.tab.id }, (streamId) => {
        if (chrome.runtime.lastError) {
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ success: true, streamId });
        }
      });
    } else {
      sendResponse({ success: false, error: "环境不支持 tabCapture" });
    }
    return true;
  }

  return false;
});

// ── MV3 防休眠长连接通道（语音识别 / 翻译实时推进度 + 每 12 秒保活永不 30s 断连）──
if (chrome.runtime && chrome.runtime.onConnect) {
  chrome.runtime.onConnect.addListener(function(port) {
    if (!port || port.name !== "fbs_ai_stream") return;
    if (!isAllowedContentSender(port.sender)) {
      try { port.disconnect(); } catch (e) {}
      return;
    }

    let disconnected = false;
    let settled      = false;
    let activeReqId  = "";
    let keepaliveTimer = null;

    const clearKeepalive = () => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };

    const safePost = (msg) => {
      if (disconnected) return;
      try { port.postMessage(msg); } catch (e) { disconnected = true; clearKeepalive(); }
    };

    port.onDisconnect.addListener(() => {
      disconnected = true;
      clearKeepalive();
      // 仅当任务尚未正常返回结果时，断开连接才视作用户主动中止
      if (!settled && activeReqId) markCancelled(activeReqId);
    });

    port.onMessage.addListener((req) => {
      if (!req || typeof req.action !== "string") return;
      settled = false;
      activeReqId = typeof req.requestId === "string" ? req.requestId : "";

      clearKeepalive();
      keepaliveTimer = setInterval(() => {
        safePost({ type: "ping" });
      }, 12000);

      const onProgress = (message) => {
        if (message) safePost({ type: "progress", message });
      };

      let runner;
      if (req.action === "transcribeAudio") {
        runner = handleTranscribeAudio(req, onProgress);
      } else if (req.action === "translateText") {
        runner = handleTranslateText(req, onProgress);
      } else {
        settled = true;
        activeReqId = "";
        clearKeepalive();
        safePost({ type: "result", data: { success: false, error: "不支持的长连接操作" } });
        return;
      }

      runner
        .then((res) => {
          settled = true;
          activeReqId = "";
          clearKeepalive();
          safePost({ type: "result", data: res });
        })
        .catch((err) => {
          settled = true;
          activeReqId = "";
          clearKeepalive();
          safePost({ type: "result", data: { success: false, error: err?.message || String(err) } });
        });
    });
  });
}
