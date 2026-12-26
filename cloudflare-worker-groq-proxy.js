/**
 * 智能截图助手 Pro v2.4.1 — Cloudflare Workers Groq 安全反向代理模板
 *
 * 用途：在全局 VPN（如 NordVPN 等无网址分流的桌面 VPN）环境下，
 *       将 Groq API 请求安全转发至 https://api.groq.com，避免共享 VPN IP 触发 403 Access denied。
 *
 * 部署步骤（完全免费，每天 10 万次请求）：
 * 1. 登录 Cloudflare 控制台（https://dash.cloudflare.com）→ 左侧「Workers 和 Pages」→「创建 Worker」
 * 2. 清空默认代码，将本文件全部内容粘贴进去，点击「部署」
 * 3. （可选）如需加一层访问口令，可在 Worker 设置 →「变量和机密」新增 Secret：PROXY_TOKEN；
 *      不配置时默认开箱即用（仍严格限制仅允许转发 Groq API 白名单路径）
 * 4. 复制部署后的 Worker 网址（如 https://groq-proxy.你的子域.workers.dev），
 *    填入插件「🔍 OCR/AI」→「自定义 Groq 接口地址」即可使用。
 */

const ALLOWED_ROUTES = new Map([
  ["/openai/v1/models", "GET"],
  ["/openai/v1/chat/completions", "POST"],
  ["/openai/v1/audio/transcriptions", "POST"],
  ["/openai/v1/audio/translations", "POST"]
]);

const MAX_BODY_BYTES = 26 * 1024 * 1024;

const ALLOWED_RESPONSE_HEADERS = [
  "content-type",
  "retry-after",
  "x-request-id",
  "x-ratelimit-limit-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens"
];

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const configured = (env && typeof env.ALLOWED_ORIGIN === "string") ? env.ALLOWED_ORIGIN.trim() : "";
  if (!origin || !configured) return {};

  const allowedList = configured.split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowedList.includes(origin)) return {};

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, X-Proxy-Token",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

async function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a || ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b || "")))
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const corsHeaders = buildCorsHeaders(request, env);

    // 预检请求仅对明确白名单内的 Origin 放行
    if (request.method === "OPTIONS") {
      if (Object.keys(corsHeaders).length === 0) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 可选访问令牌校验（仅当在 Worker 环境变量配置了 PROXY_TOKEN 时启用，不配则开箱即用）
    const expectedToken = (env && typeof env.PROXY_TOKEN === "string") ? env.PROXY_TOKEN.trim() : "";
    if (expectedToken) {
      const providedToken = (request.headers.get("X-Proxy-Token") || "").trim();
      const tokenOk = providedToken ? await constantTimeEqual(providedToken, expectedToken) : false;
      if (!tokenOk) {
        return jsonError(401, "Proxy token invalid or missing (X-Proxy-Token)", corsHeaders);
      }
    }

    const incomingUrl = new URL(request.url);
    const rawPath = incomingUrl.pathname.replace(/\/+$/, "");
    const normalizedPath = rawPath.startsWith("/v1/") ? ("/openai" + rawPath) : rawPath;

    // 健康检查页（需先通过 PROXY_TOKEN 鉴权）
    if (request.method === "GET" && (normalizedPath === "" || normalizedPath === "/health")) {
      return new Response(
        JSON.stringify({ ok: true, service: "groq-worker-proxy", version: "2.4.1" }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } }
      );
    }

    // 精确校验路径与 HTTP Method 白名单，拒绝任何越权路径或查询参数透传
    const expectedMethod = ALLOWED_ROUTES.get(normalizedPath);
    if (!expectedMethod) {
      return jsonError(403, "Path not allowed by Groq proxy", corsHeaders);
    }
    if (request.method !== expectedMethod) {
      return jsonError(405, "HTTP method not allowed for this path", corsHeaders);
    }

    const auth = request.headers.get("Authorization");
    if (!auth) {
      return jsonError(401, "Missing Authorization header", corsHeaders);
    }
    const contentLen = parseInt(request.headers.get("Content-Length") || "0", 10);
    if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
      return jsonError(413, "Request payload exceeds 26MB limit", corsHeaders);
    }

    const targetUrl = "https://api.groq.com" + normalizedPath;

    const forwardHeaders = new Headers();
    forwardHeaders.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
    forwardHeaders.set("Authorization", auth);

    const contentType = request.headers.get("Content-Type");
    if (contentType) forwardHeaders.set("Content-Type", contentType);

    const accept = request.headers.get("Accept");
    if (accept) forwardHeaders.set("Accept", accept);

    try {
      const fetchInit = {
        method: expectedMethod,
        headers: forwardHeaders,
        body: expectedMethod === "GET" ? undefined : request.body,
        redirect: "manual"
      };
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        fetchInit.signal = AbortSignal.timeout(45000);
      }
      const upstreamResp = await fetch(targetUrl, fetchInit);

      // 拒绝上游重定向，防止 Authorization 异常转发或代理跳转链，并释放响应流
      if (upstreamResp.status >= 300 && upstreamResp.status < 400) {
        try { upstreamResp.body && upstreamResp.body.cancel(); } catch (e) {}
        return jsonError(502, "Unexpected upstream redirect rejected", corsHeaders);
      }

      const respHeaders = new Headers();
      ALLOWED_RESPONSE_HEADERS.forEach((h) => {
        const val = upstreamResp.headers.get(h);
        if (val) respHeaders.set(h, val);
      });
      Object.entries(corsHeaders).forEach(([k, v]) => respHeaders.set(k, v));

      return new Response(upstreamResp.body, {
        status: upstreamResp.status,
        statusText: upstreamResp.statusText,
        headers: respHeaders
      });
    } catch (err) {
      const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
      return jsonError(isTimeout ? 504 : 502, isTimeout ? "Upstream Groq request timed out" : "Upstream Groq fetch failed", corsHeaders);
    }
  }
};

function jsonError(status, message, extraHeaders) {
  return new Response(
    JSON.stringify({ error: { message } }),
    {
      status,
      headers: {
        ...(extraHeaders || {}),
        "Content-Type": "application/json; charset=utf-8"
      }
    }
  );
}
