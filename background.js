// ============================================================
//  智能截图助手 Pro v2.3 — Background Service Worker
//  核心特性：
//  1. Groq VPN 稳定容灾路由（直连/自定义 → 自动切 GAS 后端中转），免额外访问令牌。
//  2. 受限文档支持：后台直接读取本地配置的 GCP 服务账号 JSON 随上传发给 GAS。
//  3. 全局串行排队 + 作废任务取消 + 429 自动重试 + 长文本分块翻译防截断。
//  4. 最小权限与来源校验，OCR 留空自动兼容免费公共 Key，填专属 Key 更稳更快。
// ============================================================

const DEFAULT_GROQ_BASE = "https://api.groq.com/openai/v1";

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
  if (timeoutMs && timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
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

const ocrQueue  = createSerialQueue(1200);
const groqQueue = createSerialQueue(400);

// ── 存储与权限辅助 ────────────────────────────────────────────
function getStorage(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (d) => resolve(d || {}));
  });
}

function hasOriginPermission(originPattern) {
  return new Promise((resolve) => {
    if (!chrome.permissions || !chrome.permissions.contains) {
      resolve(true);
      return;
    }
    chrome.permissions.contains({ origins: [originPattern] }, (granted) => {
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

  if (/(\/openai\/v1|\/v1|\/compat)$/i.test(clean)) {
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
  if (httpStatus === 403 || httpStatus === 502 || httpStatus === 503 || (httpStatus >= 520 && httpStatus <= 526)) {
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
    combined.includes("timeout")
  ) {
    return true;
  }
  return false;
}

function formatFriendlyGroqError(httpStatus, errMessage, rawText, routeLabel) {
  const raw = errMessage || rawText || ("HTTP " + httpStatus);
  const lower = raw.toLowerCase();

  if (httpStatus === 401 || lower.includes("invalid api key") || lower.includes("invalid_api_key")) {
    return "鉴权失败 (401)：请检查 Groq Key、中转访问令牌或 GAS 访问令牌是否正确";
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

// ── 单通道执行：直连 / 自定义中转（含 429 自动重试）────────────────
async function executeGroqHttpRoute({ routeType, routeLabel, baseUrl, proxyToken, groqKey, kind, payload, audioBase64, mimeType, model, requestId }) {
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
      const granted = await hasOriginPermission(parsedTarget.origin + "/*");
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

  const maxAttempts = 3; // 首次 + 最多 2 次 429 退避重试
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
      const base64Data = (audioBase64 || "").split("base64,").pop();
      const binaryStr = atob(base64Data);
      const byteArray = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        byteArray[i] = binaryStr.charCodeAt(i);
      }
      if (byteArray.byteLength > 24.5 * 1024 * 1024) {
        return { ok: false, httpStatus: 413, error: "单段音频超过 24.5MB 上限", routeLabel, shouldFailover: false };
      }
      const cleanMime = (mimeType || "audio/webm").split(";")[0].trim() || "audio/webm";
      let ext = "webm";
      if (cleanMime.includes("ogg")) ext = "ogg";
      else if (cleanMime.includes("mp4") || cleanMime.includes("m4a")) ext = "m4a";
      else if (cleanMime.includes("wav")) ext = "wav";

      const audioBlob = new Blob([byteArray], { type: cleanMime });
      const formData = new FormData();
      formData.append("file", audioBlob, "video_audio." + ext);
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
      const timeoutMs = kind === "transcribe" ? 120000 : (kind === "chat" ? 60000 : 20000);
      const resp = await managedFetch(url, fetchOptions, requestId, timeoutMs);
      const rawText = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(rawText); } catch (e) {}

      if (resp.status === 429 && attempt < maxAttempts - 1) {
        const retryAfterSec = parseInt(resp.headers.get("retry-after") || "0", 10);
        const waitMs = retryAfterSec > 0
          ? Math.min(Math.max(retryAfterSec * 1000, 1500), 10000)
          : (2000 * (attempt + 1));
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
async function executeGroqGasRoute({ gasUrl, groqKey, kind, payload, audioBase64, mimeType, model, requestId }) {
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

  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled(requestId)) {
      return { ok: false, cancelled: true, httpStatus: 0, error: "请求已取消", routeLabel };
    }
    try {
      const timeoutMs = kind === "transcribe" ? 150000 : 60000;
      const resp = await managedFetch(validatedGasUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj)
      }, requestId, timeoutMs);

      const rawText = await resp.text();
      let gasJson = null;
      try { gasJson = JSON.parse(rawText); } catch (e) {}

      if (!gasJson) {
        if (rawText.includes("<!DOCTYPE") || rawText.includes("<html")) {
          return {
            ok: false,
            httpStatus: resp.status,
            error: "【GAS 后端中转】Google 返回了网页而非 JSON：请确认 GAS 已设为「所有人（含匿名用户）」且链接以 /exec 结尾",
            routeLabel,
            shouldFailover: false
          };
        }
        return {
          ok: false,
          httpStatus: resp.status,
          error: "【GAS 后端中转】服务端异常返回：" + rawText.substring(0, 150),
          routeLabel,
          shouldFailover: false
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
        await sleep(2000 * (attempt + 1), requestId);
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
        shouldFailover: false
      };
    }
  }
}

// ── 统一 Groq 调度器（支持自动容灾切换；仅特权弹窗可覆写测试参数）────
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

  // 构建候选通道序列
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
    // auto 自动模式：优先自定义地址（若已填）或直连；遇 VPN 403/网络拦截自动回退 GAS 中转
    if (customBaseUrl) {
      routes.push({ type: "custom", label: "自定义中转" });
    } else {
      routes.push({ type: "direct", label: "直连 Groq" });
    }
    if (gasUrl) {
      routes.push({ type: "gas", label: "GAS 后端中转" });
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
        requestId: params.requestId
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
        requestId: params.requestId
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

    if (res.ok || res.cancelled) {
      return lastRes;
    }
    // 仅在网络/VPN拦截等可容灾错误时继续尝试下一个通道
    if (!res.shouldFailover) {
      return lastRes;
    }
  }

  return lastRes || { ok: false, error: "无可用 Groq 通道", attempts };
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
      }, requestId, 20000);
      const data = await resp.json();
      const part = Array.isArray(data?.[0]) ? data[0].map((item) => item?.[0] || "").join("") : "";
      translated.push(part || chunk);
    } catch (err) {
      if (err && err.isCancelled) return { success: false, cancelled: true };
      translated.push(chunk); // 单块失败保留原文，绝不丢段
    }
  }
  const zh = translated.join("\n\n").trim();
  return zh ? { success: true, zh, routeUsed: "Google 免费翻译" } : { success: false };
}

// ── Groq AI 单块翻译（含 finish_reason 截断自动拆分补齐）──────────
async function groqTranslateSingleChunk(chunk, requestId, depth) {
  const res = await groqQueue(() => callGroqWithFailover({
    kind: "chat",
    requestId,
    payload: {
      model: "llama-3.1-8b-instant",
      messages: [
        {
          role: "system",
          content: "你是专业翻译。将用户发送的文字完整、流畅地翻译为自然中文，禁止遗漏或省略任何句子。只输出中文翻译结果，不要解释、不要前缀。"
        },
        { role: "user", content: chunk }
      ],
      temperature: 0.2,
      max_tokens: 4096
    }
  }, false), requestId);

  if (res.cancelled) return { cancelled: true };

  if (res.ok) {
    const choice = res.data?.choices?.[0];
    const content = choice?.message?.content?.trim();
    const finishReason = choice?.finish_reason;

    if (finishReason === "length" && chunk.length > 400 && depth < 2) {
      const mid = Math.floor(chunk.length / 2);
      let splitAt = chunk.indexOf("\n", mid);
      if (splitAt === -1 || splitAt > mid + 250) splitAt = chunk.indexOf(" ", mid);
      if (splitAt === -1 || splitAt > mid + 250) splitAt = mid;
      const firstHalf = chunk.slice(0, splitAt).trim();
      const secondHalf = chunk.slice(splitAt).trim();
      const r1 = await groqTranslateSingleChunk(firstHalf, requestId, depth + 1);
      if (r1.cancelled) return r1;
      const r2 = await groqTranslateSingleChunk(secondHalf, requestId, depth + 1);
      if (r2.cancelled) return r2;
      if (r1.ok && r2.ok) {
        return { ok: true, zh: (r1.zh + "\n" + r2.zh).trim(), routeLabel: r2.routeLabel || r1.routeLabel };
      }
    }

    if (content) {
      return { ok: true, zh: content, routeLabel: res.routeLabel };
    }
  }

  return { ok: false, error: res.error || "Groq 翻译失败" };
}

// ── 完整翻译编排（长文本自动分块 + 自动降级 Google 翻译）──────────
async function handleTranslateText(request) {
  const rawText = (typeof request.text === "string" ? request.text : "").trim();
  const requestId = typeof request.requestId === "string" ? request.requestId : "";
  if (!rawText) return { success: false };

  const cfg = await getStorage(["groqKey"]);
  const groqKey = (cfg.groqKey || "").trim();
  const text = request.preserveParagraphs ? rawText : cleanOcrLineBreaks(rawText);

  if (!groqKey) {
    return await googleTranslateText(text, requestId);
  }

  const chunks = splitTextSmart(text, 1200);
  const translatedParts = [];
  let routeUsed = "";
  let usedGoogleFallback = false;

  for (const chunk of chunks) {
    if (isCancelled(requestId)) return { success: false, cancelled: true };

    const gRes = await groqTranslateSingleChunk(chunk, requestId, 0);
    if (gRes.cancelled) return { success: false, cancelled: true };

    if (gRes.ok && gRes.zh) {
      translatedParts.push(gRes.zh);
      if (!routeUsed && gRes.routeLabel) routeUsed = gRes.routeLabel;
    } else {
      const fb = await googleTranslateText(chunk, requestId);
      if (fb.cancelled) return { success: false, cancelled: true };
      if (fb.success && fb.zh) {
        translatedParts.push(fb.zh);
        usedGoogleFallback = true;
      } else {
        translatedParts.push(chunk);
      }
    }
  }

  const zh = translatedParts.join("\n\n").trim();
  if (!zh) return { success: false };

  return {
    success: true,
    zh,
    routeUsed: routeUsed || (usedGoogleFallback ? "Google 免费翻译（降级）" : "Groq"),
    chunksCount: chunks.length,
    usedFallback: usedGoogleFallback
  };
}

// ── OCR.Space 请求（有专属 Key 优先 Engine 2，留空自动使用公共测试 Key helloworld）──
async function handleRecognizeText(request) {
  const imageBase64 = typeof request.imageBase64 === "string" ? request.imageBase64 : "";
  const requestId   = typeof request.requestId === "string" ? request.requestId : "";
  if (!imageBase64) {
    return { success: false, error: "截图数据为空" };
  }

  const cfg = await getStorage(["visionKey"]);
  const key = (cfg.visionKey && cfg.visionKey.trim()) ? cfg.visionKey.trim() : "helloworld";
  const minInterval = (key === "helloworld") ? 1800 : 1200;

  return await ocrQueue(async () => {
    if (isCancelled(requestId)) {
      return { success: false, cancelled: true, error: "已取消旧截图识别" };
    }

    const base64Full = imageBase64.startsWith("data:")
      ? imageBase64
      : ("data:image/jpeg;base64," + imageBase64);

    async function doOCRWithRetry(engine) {
      const maxAttempts = 3;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (isCancelled(requestId)) {
          const cancelErr = new Error("REQUEST_CANCELLED");
          cancelErr.isCancelled = true;
          throw cancelErr;
        }
        const fd = new FormData();
        fd.append("base64Image",       base64Full);
        fd.append("apikey",            key);
        fd.append("language",          "eng");
        fd.append("isOverlayRequired", "false");
        fd.append("detectOrientation", "true");
        fd.append("scale",             "true");
        fd.append("OCREngine",         String(engine));

        const r = await managedFetch("https://api.ocr.space/parse/image", {
          method: "POST",
          headers: { "apikey": key },
          body: fd
        }, requestId, 30000);

        if (r.status === 429) {
          if (attempt < maxAttempts - 1) {
            await sleep(2200 * (attempt + 1), requestId);
            continue;
          }
          throw new Error("429: 请求过于频繁");
        }
        const rawText = await r.text();
        try {
          return JSON.parse(rawText);
        } catch (e) {
          throw new Error("OCR 返回非 JSON 内容 (HTTP " + r.status + ")");
        }
      }
    }

    try {
      const preferred = (key === "helloworld") ? 1 : 2;
      let data = await doOCRWithRetry(preferred);

      const isEmpty = !data.ParsedResults || data.ParsedResults.length === 0 ||
        data.ParsedResults.every((r) => !(r.ParsedText || "").trim());

      if (preferred === 2 && (data.IsErroredOnProcessing || isEmpty) && !isCancelled(requestId)) {
        await sleep(600, requestId);
        data = await doOCRWithRetry(1);
      }

      if (isCancelled(requestId)) {
        return { success: false, cancelled: true };
      }

      if (data.IsErroredOnProcessing) {
        const errMsg = (Array.isArray(data.ErrorMessage) ? data.ErrorMessage[0] : data.ErrorMessage) || "识别失败";
        return { success: false, error: "OCR 错误：" + errMsg };
      }

      const results = data.ParsedResults;
      if (!results || results.length === 0) {
        return { success: true, text: "", empty: true };
      }

      const text = results
        .map((r) => (r.ParsedText || "").trim())
        .filter(Boolean)
        .join("\n")
        .trim();

      if (!text) {
        return { success: true, text: "", empty: true };
      }

      const now = new Date();
      const monthKey = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
      const d = await getStorage(["ocrUsed", "ocrMonth", "ocrLimit"]);
      let used = (d.ocrMonth === monthKey) ? (d.ocrUsed || 0) : 0;
      const limit = d.ocrLimit || 25000;
      used++;
      await new Promise((resolve) => chrome.storage.local.set({ ocrUsed: used, ocrMonth: monthKey }, resolve));

      return {
        success: true,
        text,
        ocrUsed: used,
        ocrLimit: limit,
        ocrRemain: Math.max(limit - used, 0)
      };
    } catch (err) {
      if (err && err.isCancelled) {
        return { success: false, cancelled: true };
      }
      const errMsg = err && err.message ? err.message : String(err);
      if (errMsg.includes("429")) {
        return {
          success: false,
          error: "OCR 过于频繁(429)：已自动重试仍受限，请稍等几秒或在「🔍 OCR/AI」填入免费专属 Key"
        };
      }
      return { success: false, error: "OCR 网络错误：" + errMsg };
    }
  }, requestId, minInterval);
}

// ── 语音转写（支持自动容灾路由与分段连续调用，凭据仅从后台存储读取）──
async function handleTranscribeAudio(request) {
  if (!request.audioBase64 || typeof request.audioBase64 !== "string") {
    return { success: false, error: "音频数据为空" };
  }
  const requestId = typeof request.requestId === "string" ? request.requestId : "";

  const res = await groqQueue(() => callGroqWithFailover({
    kind: "transcribe",
    audioBase64: request.audioBase64,
    mimeType: typeof request.mimeType === "string" ? request.mimeType : "audio/webm",
    model: "whisper-large-v3-turbo",
    requestId
  }, false), requestId);

  if (res.cancelled) {
    return { success: false, cancelled: true, error: "语音转写已取消" };
  }
  if (res.ok && res.data && typeof res.data.text === "string") {
    return {
      success: true,
      text: res.data.text.trim(),
      language: res.data.language || "",
      duration: res.data.duration || 0,
      routeUsed: res.routeLabel || ""
    };
  }
  return {
    success: false,
    error: "Whisper 识别失败：" + (res.error || "未返回有效文本"),
    attempts: res.attempts || []
  };
}

// ── 上传至 Google Apps Script（后台直接读取配置与可选 GCP 服务账号 JSON）──
async function handleUploadToGAS(request, sender) {
  const cfg = await getStorage([
    "gasUrl", "sheetId", "folderId", "sheetName",
    "optDownload", "optFolder", "optNotes", "optUrl", "layoutMode", "serviceAccount"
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

  const importanceVal = ["normal", "important", "mustsee"].includes(p.importance) ? p.importance : "normal";
  const layoutModeVal = cfg.layoutMode === "vertical" ? "vertical" : "horizontal";

  const cleanPayload = {
    action:         "upload",
    imgBase64,
    videoUrl:       safeVideoUrl,
    videoTitle:     typeof p.videoTitle === "string" ? p.videoTitle.slice(0, 200) : "未命名",
    platform:       typeof p.platform === "string" ? p.platform.slice(0, 40) : "Web",
    date:           typeof p.date === "string" ? p.date.slice(0, 20) : "",
    category:       typeof p.category === "string" ? p.category.slice(0, 100) : "默认",
    notes:          (cfg.optNotes !== false && typeof p.notes === "string") ? p.notes.slice(0, 40000) : "",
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
      return JSON.parse(text);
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
    getStorage(["gasUrl", "sheetId", "folderId", "groqKey", "visionKey"])
      .then((cfg) => {
        let validGasUrl = false;
        try {
          if (cfg.gasUrl) { validateGasUrl(cfg.gasUrl); validGasUrl = true; }
        } catch (e) {}
        sendResponse({
          success: true,
          hasGasUrl: validGasUrl,
          hasSheetConfig: Boolean((cfg.sheetId || "").trim() && (cfg.folderId || "").trim()),
          hasGroqKey: Boolean((cfg.groqKey || "").trim()),
          hasVisionKey: Boolean((cfg.visionKey || "").trim())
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
      chrome.tabCapture.getMediaStreamId({ targetTabId: sender.tab.id }, (streamId) => {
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
