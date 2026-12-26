// ============================================================
//  智能截图助手 Pro v2.4.1 — Popup 设置面板逻辑
// ============================================================

const ALLOWED_ROUTE_MODES         = ["auto", "gas", "custom", "direct"];
const ALLOWED_SIMPLE_ROUTE_MODES  = ["auto", "gas", "direct"];
const ALLOWED_SPEECH_PROVIDERS    = ["auto", "gemini", "groq"];
const ALLOWED_TRANSLATE_PROVIDERS = ["auto", "gemini", "nvidia", "groq", "google"];
const ALLOWED_NVIDIA_MODELS       = [
  "meta/llama-4-scout-17b-16e-instruct",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "google/gemma-4-31b-it",
  "mistralai/mistral-large-3-675b-instruct-2512",
  "meta/llama-3.3-70b-instruct"
];
const DEFAULT_NVIDIA_MODEL        = "meta/llama-4-scout-17b-16e-instruct";
const ALLOWED_LAYOUT_MODES        = ["horizontal", "vertical"];
const ALLOWED_DURATIONS           = [0, 30, 60, 120, 300, 600, 900];
const ALLOWED_SPEEDS              = [1, 1.5, 2, 3];
const ALLOWED_SPEECH_MODELS       = ["whisper-large-v3-turbo", "whisper-large-v3"];
const DEFAULT_SPEECH_MODEL        = "whisper-large-v3-turbo";
const DEFAULT_CATEGORIES          = ["默认", "灵感素材", "竞品分析", "视频剪辑"];
const DEFAULT_UPDATE_REPO         = "Jovan-Fu/chrome-extension-2.1";
const MAX_KEY_POOL_SIZE           = 50;

function isRetiredGeminiModel(modelId) {
  return /^gemini-(?:1(?:\.\d+)?|2(?:\.\d+)?)(?:-|$)|^gemini-3\.1-flash-lite-preview$/i.test(String(modelId || "").trim());
}

function isValidGeminiModelId(modelId) {
  const s = String(modelId || "").trim();
  return s === "auto" || /^gemini-[0-9A-Za-z._-]{2,72}$/.test(s);
}

let _sharedStatusTimer = null;
function showStatusGlobal(text, color = "#137333") {
  const el = document.getElementById("status-msg");
  if (!el) return;
  if (_sharedStatusTimer) clearTimeout(_sharedStatusTimer);
  el.textContent = text;
  el.style.color = color;
  _sharedStatusTimer = setTimeout(() => {
    if (el.textContent === text) el.textContent = "";
    _sharedStatusTimer = null;
  }, 3000);
}

function debounceFn(fn, waitMs) {
  let t = null;
  return function(...args) {
    if (t) clearTimeout(t);
    t = setTimeout(() => { t = null; fn.apply(this, args); }, waitMs);
  };
}

function copyTextSafe(text) {
  if (!navigator.clipboard || !navigator.clipboard.writeText) {
    return Promise.reject(new Error("当前环境不支持剪贴板 API"));
  }
  return navigator.clipboard.writeText(text);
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
  if (h.includes(":")) {
    return h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:");
  }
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
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  return false;
}

function validateGasUrlStrict(rawUrl) {
  const trimmed = (typeof rawUrl === "string" ? rawUrl : "").trim();
  if (!trimmed) return { ok: true, value: "" };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (e) {
    return { ok: false, error: "GAS 链接格式无效，须以 https://script.google.com/macros/s/ 开头" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "GAS 链接必须使用 https://" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "GAS 链接不能包含嵌入凭据" };
  }
  if (parsed.hostname.toLowerCase() !== "script.google.com") {
    return { ok: false, error: "GAS 链接域名必须严格为 script.google.com" };
  }
  const gasPathRegex = /^\/(?:a\/macros\/[A-Za-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]{10,160}\/exec$/;
  if (!gasPathRegex.test(parsed.pathname)) {
    return { ok: false, error: "GAS 链接必须以 /macros/s/.../exec 结尾" };
  }
  return { ok: true, value: parsed.origin + parsed.pathname };
}

function validateCustomBaseUrlStrict(rawUrl) {
  const trimmed = (typeof rawUrl === "string" ? rawUrl : "").trim();
  if (!trimmed) return { ok: true, value: "", origin: "" };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (e) {
    return { ok: false, error: "自定义 Groq 地址格式无效，请以 https:// 开头" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "自定义中转地址必须使用 https://" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "自定义中转地址不能包含嵌入凭据" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "自定义中转地址不能包含查询参数或锚点" };
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    return { ok: false, error: "安全限制：禁止填写本机或内网地址" };
  }
  return {
    ok: true,
    value: (parsed.origin + parsed.pathname).replace(/\/+$/, ""),
    origin: parsed.origin,
    permPattern: `${parsed.protocol}//${parsed.hostname}/*`,
    hostname: parsed.hostname.toLowerCase()
  };
}

function isBuiltinGroqHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return (
    h === "api.groq.com" ||
    h === "gateway.ai.cloudflare.com" ||
    (h.endsWith(".workers.dev") && h.length > ".workers.dev".length)
  );
}

function bindEyeToggle(inputEl, btnEl) {
  if (!inputEl || !btnEl) return;
  btnEl.addEventListener("click", () => {
    const isHidden = inputEl.type === "password";
    inputEl.type = isHidden ? "text" : "password";
    btnEl.textContent = isHidden ? "🙈" : "👁️";
  });
}

function detectApiKeyType(rawToken) {
  let s = String(rawToken || "").trim();
  if (!s) return null;
  s = s.replace(/^["'`(<\[{（【]+|["'`>\]})）】.,;，；]+$/g, "").trim();
  if (!s) return null;

  if (/^ocr\s*[:=]\s*/i.test(s)) {
    const k = s.replace(/^ocr\s*[:=]\s*/i, "").trim();
    return k.length >= 6 ? { type: "ocr", key: k } : null;
  }
  const stripped = s.replace(/^(?:google|gemini|vertex|vertex[_-]?ai|nvidia|nim|groq|api[_-]?key|key)\s*[:=]\s*/i, "").trim();
  const k = stripped || s;

  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(k) || /^AQ\.[0-9A-Za-z._=-]{20,}$/.test(k)) return { type: "gemini", key: k };
  if (/^nvapi-[0-9A-Za-z_-]{20,}$/.test(k)) return { type: "nvidia", key: k };
  if (/^gsk_[0-9A-Za-z_-]{20,}$/.test(k)) return { type: "groq", key: k };
  if (/^helloworld$/i.test(k) || /^K\d{10,20}$/.test(k) || /^OCRS[0-9A-Za-z]{8,24}$/i.test(k) || /^[0-9a-f]{10,16}$/i.test(k)) {
    return { type: "ocr", key: k };
  }
  return null;
}

function parseBatchKeysFromText(rawText) {
  // 预先合并带空格的标签前缀（如 "ocr: mykey123" / "Vertex: AQ...."），避免空格拆断
  const normalized = String(rawText || "").replace(
    /\b(ocr|google|gemini|vertex|vertex[_-]?ai|nvidia|nim|groq|api[_-]?key|key)\s*([:=])\s+/gi,
    "$1$2"
  );
  const tokens = normalized.split(/[\r\n,;，；\s]+/).filter(Boolean);
  const valid = [];
  const unknown = [];
  const seen = new Set();
  for (const tok of tokens) {
    const d = detectApiKeyType(tok);
    if (d) {
      if (!seen.has(d.key)) {
        seen.add(d.key);
        valid.push(d);
      }
    } else if (tok.length >= 6 && !/^(?:google|gemini|vertex|vertex[_-]?ai|nvidia|nim|groq|ocr|key|api|https?:)/i.test(tok)) {
      unknown.push(tok);
    }
  }
  return { valid, unknown };
}

function maskApiKey(k) {
  const s = String(k || "");
  if (s.length <= 12) return s;
  return s.slice(0, 6) + "…" + s.slice(-4);
}

function buildKeyPoolStoragePatch(pool) {
  const clean = (Array.isArray(pool) ? pool : [])
    .filter((x) => x && ["gemini", "nvidia", "groq", "ocr"].includes(x.type) && typeof x.key === "string" && x.key.trim())
    .map((x) => ({
      type: x.type,
      key: x.key.trim(),
      status: x.status || "idle",
      note: x.note || ""
    }));
  const firstOf = (t) => {
    const found = clean.find((x) => x.type === t);
    return found ? found.key : "";
  };
  return {
    aiKeyPool: clean,
    geminiKey: firstOf("gemini"),
    nvidiaKey: firstOf("nvidia"),
    groqKey:   firstOf("groq"),
    visionKey: firstOf("ocr")
  };
}

document.addEventListener("DOMContentLoaded", () => {
  const gasInput          = document.getElementById("gas-url");
  const sheetInput        = document.getElementById("sheet-id");
  const sheetNameInput    = document.getElementById("sheet-name");
  const folderInput       = document.getElementById("folder-id");
  const optDownload       = document.getElementById("opt-download");
  const optFolder         = document.getElementById("opt-folder");
  const optNotes          = document.getElementById("opt-notes");
  const optUrl            = document.getElementById("opt-url");
  const optMetricsNotes   = document.getElementById("opt-metrics-notes");
  const optMetricsRow     = document.getElementById("opt-metrics-row");
  const optOcrAuto        = document.getElementById("opt-ocr-auto");
  const optOcrSkipCont    = document.getElementById("opt-ocr-skip-cont");
  const optCatDate        = document.getElementById("opt-cat-date");
  const optInstantSubs    = document.getElementById("opt-instant-subtitles");
  const durationSelect    = document.getElementById("opt-speech-duration");
  const modelSelect       = document.getElementById("opt-speech-model");
  const speedSelect       = document.getElementById("opt-speech-speed");
  const sttCacheInfo      = document.getElementById("stt-cache-info");
  const clearSttCacheBtn  = document.getElementById("clear-stt-cache-btn");
  const catContainer      = document.getElementById("cat-container");
  const catCsv            = document.getElementById("cat-csv");
  const newCatInput       = document.getElementById("new-cat-input");
  const addCatBtn         = document.getElementById("add-cat-btn");
  const copyCatsBtn       = document.getElementById("copy-cats-btn");
  const exportBtn         = document.getElementById("export-btn");
  const exportIncludeKeys = document.getElementById("export-include-keys");
  const exportIncludeSa   = document.getElementById("export-include-sa");
  const copyConfigBtn     = document.getElementById("copy-config-btn");
  const exportArea        = document.getElementById("export-area");
  const importArea        = document.getElementById("import-area");
  const importBtn         = document.getElementById("import-btn");
  const clearImportBtn    = document.getElementById("clear-import-btn");
  const statusMsg         = document.getElementById("status-msg");

  // GCP 服务账号 JSON 控件
  const saStatusBadge     = document.getElementById("sa-status-badge");
  const saEmptyView       = document.getElementById("sa-empty-view");
  const saActiveView      = document.getElementById("sa-active-view");
  const saFileInput       = document.getElementById("sa-file-input");
  const saPasteToggleBtn  = document.getElementById("sa-paste-toggle-btn");
  const saPasteContainer  = document.getElementById("sa-paste-container");
  const saPasteArea       = document.getElementById("sa-paste-area");
  const saSavePasteBtn    = document.getElementById("sa-save-paste-btn");
  const saCancelPasteBtn  = document.getElementById("sa-cancel-paste-btn");
  const saRemoveBtn       = document.getElementById("sa-remove-btn");
  const saEmailText       = document.getElementById("sa-email-text");
  const saCopyEmailBtn    = document.getElementById("sa-copy-email-btn");

  // 自动更新（插件版本 + 模型库）控件
  const updateBanner        = document.getElementById("update-banner");
  const updateBannerTitle   = document.getElementById("update-banner-title");
  const updateBannerNotes   = document.getElementById("update-banner-notes");
  const updateDownloadBtn   = document.getElementById("update-download-btn");
  const updateDismissBtn    = document.getElementById("update-dismiss-btn");
  const updateStatusBadge   = document.getElementById("update-status-badge");
  const optAutoUpdate       = document.getElementById("opt-auto-update");
  const updateRepoInput     = document.getElementById("update-repo");
  const updateCheckInfo     = document.getElementById("update-check-info");
  const checkUpdateBtn      = document.getElementById("check-update-btn");

  const EXPORTABLE_KEYS = [
    "gasUrl", "sheetId", "sheetName", "folderId", "categories",
    "layoutMode", "optDownload", "optFolder", "optNotes", "optUrl",
    "optMetricsInNotes", "optMetricsRow",
    "ocrAutoCheck", "ocrSkipInContinuous", "catDateMode", "optInstantSubtitles",
    "optAutoCheckUpdate", "updateRepo",
    "speechDuration", "speechModel", "speechSpeed",
    "speechProvider", "translateProvider",
    "geminiModel", "geminiRouteMode", "optGeminiOcrFallback",
    "nvidiaModel", "nvidiaRouteMode",
    "groqRouteMode", "groqBaseUrl"
  ];

  function normalizeGithubRepoPopup(raw) {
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

  function resolveConfiguredUpdateRepoPopup(storedVal) {
    if (storedVal === "") return "";
    if (typeof storedVal === "string" && storedVal.trim()) {
      return normalizeGithubRepoPopup(storedVal);
    }
    return DEFAULT_UPDATE_REPO;
  }

  function isSafeGithubDownloadUrlPopup(rawUrl, expectedRepo) {
    try {
      const u = new URL(String(rawUrl || ""));
      if (u.protocol !== "https:" || u.username || u.password) return false;
      const h = u.hostname.toLowerCase();
      const p = u.pathname.toLowerCase();
      const normRepo = expectedRepo ? normalizeGithubRepoPopup(expectedRepo).toLowerCase() : "";
      if (h === "github.com" || h === "codeload.github.com") {
        return normRepo ? p.startsWith(`/${normRepo}/`) : false;
      }
      if (h === "api.github.com") {
        return normRepo ? p.startsWith(`/repos/${normRepo}/`) : false;
      }
      return h === "objects.githubusercontent.com" || h === "release-assets.githubusercontent.com";
    } catch (e) {
      return false;
    }
  }

  let latestUpdateMeta = null;

  function formatRelativeTime(ts) {
    if (!ts) return "";
    const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    if (diffMin < 1) return "刚刚";
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} 小时前`;
    return `${Math.floor(diffHr / 24)} 天前`;
  }

  function renderUpdateStatusUI(status, dismissedVersion) {
    const curVer = (chrome.runtime && chrome.runtime.getManifest) ? (chrome.runtime.getManifest().version || "2.4.1") : "2.4.1";
    latestUpdateMeta = status || null;
    if (!status || !status.configured) {
      if (updateBanner) updateBanner.style.display = "none";
      if (updateStatusBadge) {
        updateStatusBadge.textContent = "v" + curVer;
        updateStatusBadge.style.background = "#e4e6eb";
        updateStatusBadge.style.color = "#65676b";
      }
      if (updateCheckInfo) updateCheckInfo.textContent = "填好 GitHub 仓库后可自动检查新版";
      return;
    }

    const isDismissed = Boolean(status.dismissed || (dismissedVersion && dismissedVersion === status.latestVersion));
    if (status.hasUpdate) {
      if (updateStatusBadge) {
        updateStatusBadge.textContent = `有新版 v${status.latestVersion}`;
        updateStatusBadge.style.background = "#e6f4ea";
        updateStatusBadge.style.color = "#137333";
      }
      if (updateCheckInfo) {
        updateCheckInfo.textContent = `🎉 发现新版 v${status.latestVersion}（当前 v${curVer}，${formatRelativeTime(status.checkedAt) || "刚刚"}检查）`;
      }
      if (updateBanner && !isDismissed) {
        if (updateBannerTitle) updateBannerTitle.textContent = `🎉 发现新版本 v${status.latestVersion}（当前 v${curVer}）`;
        if (updateBannerNotes) {
          updateBannerNotes.textContent = status.notes || "点击下方按钮前往 GitHub 下载最新压缩包覆盖更新（浏览器内所有 Key 与配置均自动保留）。";
        }
        updateBanner.style.display = "block";
      } else if (updateBanner) {
        updateBanner.style.display = "none";
      }
    } else {
      if (updateBanner) updateBanner.style.display = "none";
      if (updateStatusBadge) {
        updateStatusBadge.textContent = `v${curVer} 最新`;
        updateStatusBadge.style.background = "#e7f0ff";
        updateStatusBadge.style.color = "#1877f2";
      }
      if (updateCheckInfo) {
        updateCheckInfo.textContent = `✅ 当前已是最新版 v${curVer}（${formatRelativeTime(status.checkedAt) || "刚刚"}检查）`;
      }
    }
  }

  function showStatus(text, color = "#137333") {
    showStatusGlobal(text, color);
  }

  function renderServiceAccount(sa) {
    if (sa && (sa.client_email || sa.client_id)) {
      saEmptyView.style.display = "none";
      saActiveView.style.display = "block";
      if (saPasteContainer) saPasteContainer.style.display = "none";
      if (saPasteArea) saPasteArea.value = "";
      saEmailText.textContent = sa.client_email || sa.client_id;
      saStatusBadge.textContent = "已配置";
      saStatusBadge.style.background = "#e6f4ea";
      saStatusBadge.style.color = "#137333";
    } else {
      saEmptyView.style.display = "block";
      saActiveView.style.display = "none";
      if (saPasteContainer) saPasteContainer.style.display = "none";
      if (saPasteArea) saPasteArea.value = "";
      saStatusBadge.textContent = "未配置";
      saStatusBadge.style.background = "#e4e6eb";
      saStatusBadge.style.color = "#65676b";
    }
  }

  function isValidServiceAccountObj(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    if (obj.type !== "service_account") return false;
    const email = typeof obj.client_email === "string" ? obj.client_email.trim() : "";
    const pkey  = typeof obj.private_key === "string" ? obj.private_key : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
    if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(pkey) || !/-----END (?:RSA )?PRIVATE KEY-----/.test(pkey)) return false;
    return true;
  }

  function handleSaveSAJson(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText.trim());
    } catch (e) {
      showStatus("❌ JSON 格式无效，请检查", "#d93025");
      return;
    }
    if (!isValidServiceAccountObj(parsed)) {
      showStatus("❌ 无效的 GCP 服务账号 JSON：需包含 type=service_account、合法 client_email 与 PEM 格式 private_key", "#d93025");
      return;
    }
    chrome.storage.local.set({ serviceAccount: parsed }, () => {
      if (saPasteArea) saPasteArea.value = "";
      if (saPasteContainer) saPasteContainer.style.display = "none";
      renderServiceAccount(parsed);
      showStatus("✅ 服务账号已绑定，请复制邮箱并在受限表格/网盘添加为编辑器");
    });
  }

  if (saFileInput) {
    saFileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      if (file.size > 256 * 1024) {
        showStatus("❌ 文件体积过大（>256KB），请选择正确的 GCP 服务账号 JSON 文件", "#d93025");
        saFileInput.value = "";
        return;
      }
      const reader = new FileReader();
      reader.onload = (evt) => {
        handleSaveSAJson(evt.target.result);
        saFileInput.value = "";
      };
      reader.readAsText(file);
    });
  }

  if (saPasteToggleBtn) {
    saPasteToggleBtn.addEventListener("click", () => {
      const isShow = saPasteContainer.style.display !== "none";
      saPasteContainer.style.display = isShow ? "none" : "block";
      if (!isShow) saPasteArea.focus();
    });
  }

  if (saCancelPasteBtn) {
    saCancelPasteBtn.addEventListener("click", () => {
      saPasteContainer.style.display = "none";
      saPasteArea.value = "";
    });
  }

  if (saSavePasteBtn) {
    saSavePasteBtn.addEventListener("click", () => {
      const text = saPasteArea.value.trim();
      if (!text) { showStatus("⚠️ 请先粘贴 JSON 内容", "#d93025"); return; }
      handleSaveSAJson(text);
    });
  }

  if (saRemoveBtn) {
    saRemoveBtn.addEventListener("click", () => {
      if (!confirm("确定移除此 GCP 服务账号凭据吗？")) return;
      chrome.storage.local.remove("serviceAccount", () => {
        renderServiceAccount(null);
        showStatus("🗑️ 服务账号凭据已移除");
      });
    });
  }

  if (saCopyEmailBtn) {
    saCopyEmailBtn.addEventListener("click", () => {
      const email = saEmailText.textContent.trim();
      if (!email) return;
      copyTextSafe(email).then(() => {
        showStatus("📋 邮箱已复制到剪贴板，请到受限表格/网盘添加为编辑器！");
        saCopyEmailBtn.textContent = "✓ 已复制邮箱";
        setTimeout(() => { saCopyEmailBtn.textContent = "📋 复制服务账号邮箱"; }, 1500);
      }).catch(() => showStatus("❌ 复制失败，请手动复制", "#d93025"));
    });
  }

  // 导出快照状态（防止取消勾选敏感项后仍误复制旧的明文快照）
  let lastExportFlags = null;
  function invalidateExportSnapshot() {
    if (exportArea) exportArea.value = "";
    lastExportFlags = null;
  }
  if (exportIncludeKeys) exportIncludeKeys.addEventListener("change", invalidateExportSnapshot);
  if (exportIncludeSa)   exportIncludeSa.addEventListener("change", invalidateExportSnapshot);

  // Tab 切换（离开导出页时清空可能含明文 Key 的导出预览框）
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.tab !== "export") invalidateExportSnapshot();
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      const panel = document.getElementById("tab-" + btn.dataset.tab);
      if (panel) panel.classList.add("active");
    });
  });

  // 排列方向
  function setLayout(mode, save) {
    const safeMode = ALLOWED_LAYOUT_MODES.includes(mode) ? mode : "horizontal";
    document.getElementById("layout-horizontal").classList.toggle("active", safeMode === "horizontal");
    document.getElementById("layout-vertical").classList.toggle("active", safeMode === "vertical");
    if (save !== false) {
      chrome.storage.local.set({ layoutMode: safeMode }, () =>
        showStatus("⚡ 已切换为" + (safeMode === "horizontal" ? "横排" : "竖排") + "模式"));
    }
  }
  document.querySelectorAll(".layout-btn").forEach((btn) => {
    btn.addEventListener("click", () => setLayout(btn.dataset.layout));
  });

  // 统计本地台词缓存条数
  function refreshSpeechCacheStats() {
    if (!sttCacheInfo) return;
    chrome.storage.local.get(null, (all) => {
      const count = Object.keys(all || {}).filter((k) => k.startsWith("stt_")).length;
      sttCacheInfo.textContent = `🧹 本地台词缓存：${count} 条（最多 30 条 / 7 天过期）`;
    });
  }

  if (clearSttCacheBtn) {
    clearSttCacheBtn.addEventListener("click", () => {
      chrome.storage.local.get(null, (all) => {
        const keys = Object.keys(all || {}).filter((k) => k.startsWith("stt_"));
        if (keys.length === 0) {
          showStatus("当前无本地台词缓存");
          return;
        }
        if (!confirm(`确认清空本地 ${keys.length} 条视频台词缓存吗？`)) return;
        chrome.storage.local.remove(keys, () => {
          refreshSpeechCacheStats();
          showStatus(`🗑️ 已清空 ${keys.length} 条台词缓存`);
        });
      });
    });
  }

  // 初始化基础与选项配置
  chrome.storage.local.get([...EXPORTABLE_KEYS, "serviceAccount", "updateStatus", "dismissedUpdateVersion"], (data) => {
    if (data.gasUrl)    gasInput.value       = data.gasUrl;
    if (data.sheetId)   sheetInput.value     = data.sheetId;
    if (data.sheetName) sheetNameInput.value = data.sheetName;
    if (data.folderId)  folderInput.value    = data.folderId;

    if (optAutoUpdate) optAutoUpdate.checked = data.optAutoCheckUpdate !== false;
    const effectiveRepo = resolveConfiguredUpdateRepoPopup(data.updateRepo);
    if (updateRepoInput) updateRepoInput.value = effectiveRepo;
    if (effectiveRepo && data.updateStatus && data.updateStatus.repo === effectiveRepo) {
      renderUpdateStatusUI({ configured: true, ...data.updateStatus }, data.dismissedUpdateVersion);
    } else {
      renderUpdateStatusUI(null, "");
      if (updateCheckInfo) {
        updateCheckInfo.textContent = effectiveRepo
          ? `默认监测 ${effectiveRepo} 最新版本`
          : "已清空更新仓库（当前不自动检查插件版本）";
      }
    }
    if (effectiveRepo && data.optAutoCheckUpdate !== false) {
      chrome.runtime.sendMessage({ action: "checkExtensionUpdate", force: false, repo: effectiveRepo }, (res) => {
        if (!chrome.runtime.lastError && res && res.success) {
          renderUpdateStatusUI(res, res.dismissed ? res.latestVersion : "");
        }
      });
    }

    optDownload.checked    = data.optDownload !== false;
    optFolder.checked      = data.optFolder   !== false;
    optNotes.checked       = data.optNotes    !== false;
    optUrl.checked         = data.optUrl      !== false;
    if (optMetricsNotes)   optMetricsNotes.checked = data.optMetricsInNotes !== false;
    if (optMetricsRow)     optMetricsRow.checked   = data.optMetricsRow === true;
    optOcrAuto.checked     = data.ocrAutoCheck === true;
    optOcrSkipCont.checked = data.ocrSkipInContinuous !== false;
    optCatDate.checked     = data.catDateMode !== false;
    if (optInstantSubs)    optInstantSubs.checked = data.optInstantSubtitles !== false;

    if (durationSelect) {
      const savedDur = data.speechDuration !== undefined ? String(data.speechDuration) : "0";
      durationSelect.value = [...durationSelect.options].some((o) => o.value === savedDur) ? savedDur : "0";
    }
    if (modelSelect) {
      const savedModel = ALLOWED_SPEECH_MODELS.includes(data.speechModel) ? data.speechModel : DEFAULT_SPEECH_MODEL;
      modelSelect.value = savedModel;
    }
    if (speedSelect) {
      const savedSpd = data.speechSpeed !== undefined ? String(data.speechSpeed) : "2";
      speedSelect.value = [...speedSelect.options].some((o) => o.value === savedSpd) ? savedSpd : "2";
    }

    setLayout(data.layoutMode || "horizontal", false);
    renderCategories((Array.isArray(data.categories) && data.categories.length > 0) ? data.categories : DEFAULT_CATEGORIES.slice());
    renderServiceAccount(data.serviceAccount);
    refreshSpeechCacheStats();
  });

  // 实时保存（含防抖与 URL 校验）
  const saveGasUrlDebounced = debounceFn((val) => {
    const check = validateGasUrlStrict(val);
    if (!check.ok) {
      showStatus("⚠️ " + check.error, "#d93025");
      return;
    }
    chrome.storage.local.set({ gasUrl: check.value }, () => showStatus("⚡ GAS 链接已保存"));
  }, 260);
  gasInput.addEventListener("input", (e) => saveGasUrlDebounced(e.target.value));

  const saveSheetIdDebounced   = debounceFn((v) => chrome.storage.local.set({ sheetId: v.trim() }, () => showStatus("⚡ 已保存")), 240);
  const saveSheetNameDebounced = debounceFn((v) => chrome.storage.local.set({ sheetName: v.trim().slice(0, 100) }, () => showStatus("⚡ 已保存")), 240);
  const saveFolderIdDebounced  = debounceFn((v) => chrome.storage.local.set({ folderId: v.trim() }, () => showStatus("⚡ 已保存")), 240);
  sheetInput.addEventListener("input",     (e) => saveSheetIdDebounced(e.target.value));
  sheetNameInput.addEventListener("input", (e) => saveSheetNameDebounced(e.target.value));
  folderInput.addEventListener("input",    (e) => saveFolderIdDebounced(e.target.value));
  if (optAutoUpdate) {
    optAutoUpdate.addEventListener("change", (e) => {
      const enabled = e.target.checked;
      chrome.storage.local.set({ optAutoCheckUpdate: enabled }, () => {
        if (!enabled) {
          if (updateBanner) updateBanner.style.display = "none";
          chrome.runtime.sendMessage({ action: "dismissUpdateVersion", version: latestUpdateMeta?.latestVersion || "" });
        }
        showStatus("⚡ 自动更新设置已保存");
      });
    });
  }
  if (updateRepoInput) {
    updateRepoInput.addEventListener("change", (e) => {
      const raw = e.target.value.trim();
      if (!raw) {
        chrome.storage.local.set({ updateRepo: "" }, () => {
          renderUpdateStatusUI(null, "");
          if (updateCheckInfo) updateCheckInfo.textContent = "已清空更新仓库（当前不自动检查插件版本）";
          chrome.runtime.sendMessage({ action: "checkExtensionUpdate", force: false, repo: "" });
          showStatus("⚡ 已清空更新仓库，已停止自动检查插件版本");
        });
        return;
      }
      const normalized = normalizeGithubRepoPopup(raw);
      if (!normalized) {
        showStatus("⚠️ 仓库格式无效，请输入 用户名/仓库名 或 GitHub 仓库链接", "#d93025");
        return;
      }
      updateRepoInput.value = normalized;
      chrome.storage.local.set({ updateRepo: normalized }, () => {
        renderUpdateStatusUI(null, "");
        if (updateCheckInfo) updateCheckInfo.textContent = `已切换监测仓库 ${normalized}，点「立即检查」获取最新版本`;
        chrome.runtime.sendMessage({ action: "dismissUpdateVersion", version: "" });
        showStatus("⚡ 更新仓库已保存：" + normalized);
      });
    });
  }
  if (checkUpdateBtn) {
    checkUpdateBtn.addEventListener("click", () => {
      const raw = updateRepoInput ? updateRepoInput.value.trim() : "";
      if (!raw) {
        showStatus("⚠️ 请先填写 GitHub 仓库（如 " + DEFAULT_UPDATE_REPO + "）", "#d93025");
        return;
      }
      const normalized = normalizeGithubRepoPopup(raw);
      if (!normalized) {
        showStatus("⚠️ 仓库格式无效，请输入 用户名/仓库名 或 GitHub 仓库链接", "#d93025");
        return;
      }
      if (updateRepoInput) updateRepoInput.value = normalized;
      chrome.storage.local.set({ updateRepo: normalized });
      checkUpdateBtn.disabled = true;
      checkUpdateBtn.textContent = "检查中...";
      chrome.runtime.sendMessage({ action: "checkExtensionUpdate", force: true, repo: normalized }, (res) => {
        checkUpdateBtn.disabled = false;
        checkUpdateBtn.textContent = "🔄 立即检查";
        if (chrome.runtime.lastError || !res || !res.success) {
          const msg = chrome.runtime.lastError?.message || res?.error || "检查更新失败";
          if (updateCheckInfo) updateCheckInfo.textContent = "❌ " + msg;
          showStatus("❌ " + msg, "#d93025");
          return;
        }
        renderUpdateStatusUI({ ...res, dismissed: false }, "");
        showStatus(res.hasUpdate ? `🎉 发现新版本 v${res.latestVersion}！` : `✅ 当前已是最新版 v${res.currentVersion}`);
      });
    });
  }
  if (updateDownloadBtn) {
    updateDownloadBtn.addEventListener("click", () => {
      const targetUrl = (latestUpdateMeta && (latestUpdateMeta.downloadUrl || latestUpdateMeta.releaseUrl)) || "";
      const targetRepo = (latestUpdateMeta && latestUpdateMeta.repo) || "";
      if (isSafeGithubDownloadUrlPopup(targetUrl, targetRepo)) {
        chrome.tabs.create({ url: targetUrl });
      } else {
        showStatus("⚠️ 下载链接未通过目标仓库安全校验，已拦截打开", "#d93025");
      }
    });
  }
  if (updateDismissBtn) {
    updateDismissBtn.addEventListener("click", () => {
      const ver = latestUpdateMeta?.latestVersion || "";
      if (updateBanner) updateBanner.style.display = "none";
      chrome.runtime.sendMessage({ action: "dismissUpdateVersion", version: ver }, () => {
        showStatus("已忽略本次提醒，下次发布更新版本时再提示");
      });
    });
  }
  optDownload.addEventListener("change",   (e) => chrome.storage.local.set({ optDownload: e.target.checked }, () => showStatus("⚡ 已保存")));
  optFolder.addEventListener("change",     (e) => chrome.storage.local.set({ optFolder: e.target.checked }, () => showStatus("⚡ 已保存")));
  optNotes.addEventListener("change",      (e) => chrome.storage.local.set({ optNotes: e.target.checked }, () => showStatus("⚡ 已保存")));
  optUrl.addEventListener("change",        (e) => chrome.storage.local.set({ optUrl: e.target.checked }, () => showStatus("⚡ 已保存")));
  if (optMetricsNotes) optMetricsNotes.addEventListener("change", (e) => chrome.storage.local.set({ optMetricsInNotes: e.target.checked }, () => showStatus("⚡ 已保存")));
  if (optMetricsRow)   optMetricsRow.addEventListener("change",   (e) => chrome.storage.local.set({ optMetricsRow: e.target.checked }, () => showStatus("⚡ 已保存")));
  optOcrAuto.addEventListener("change",    (e) => chrome.storage.local.set({ ocrAutoCheck: e.target.checked }, () => showStatus("⚡ 已保存")));
  optOcrSkipCont.addEventListener("change",(e) => chrome.storage.local.set({ ocrSkipInContinuous: e.target.checked }, () => showStatus("⚡ 已保存")));
  optCatDate.addEventListener("change",    (e) => chrome.storage.local.set({ catDateMode: e.target.checked }, () => showStatus("⚡ 已保存")));
  if (optInstantSubs) optInstantSubs.addEventListener("change", (e) => chrome.storage.local.set({ optInstantSubtitles: e.target.checked }, () => showStatus("⚡ 已保存")));

  if (durationSelect) {
    durationSelect.addEventListener("change", (e) => {
      const val = parseInt(e.target.value, 10);
      const safe = ALLOWED_DURATIONS.includes(val) ? val : 0;
      chrome.storage.local.set({ speechDuration: safe }, () => showStatus("⚡ 语音时长已保存"));
    });
  }
  if (modelSelect) {
    modelSelect.addEventListener("change", (e) => {
      const safe = ALLOWED_SPEECH_MODELS.includes(e.target.value) ? e.target.value : DEFAULT_SPEECH_MODEL;
      chrome.storage.local.set({ speechModel: safe }, () => showStatus("⚡ 识别模型已保存"));
    });
  }
  if (speedSelect) {
    speedSelect.addEventListener("change", (e) => {
      const val = parseFloat(e.target.value);
      const safe = ALLOWED_SPEEDS.includes(val) ? val : 2;
      chrome.storage.local.set({ speechSpeed: safe }, () => showStatus("⚡ 提取倍速已保存"));
    });
  }

  // 分类管理
  function renderCategories(list) {
    catContainer.replaceChildren();
    list.forEach((cat, i) => {
      const tag = document.createElement("div");
      tag.className = "cat-tag";
      tag.textContent = cat;
      const del = document.createElement("span");
      del.className = "cat-del";
      del.textContent = "×";
      del.addEventListener("click", () => removeCategory(i));
      tag.appendChild(del);
      catContainer.appendChild(tag);
    });
    catCsv.value = list.join(", ");
  }

  copyCatsBtn.addEventListener("click", () => {
    copyTextSafe(catCsv.value).then(() => {
      showStatus("✅ 分类列表已复制");
      copyCatsBtn.textContent = "✓ 已复制";
      setTimeout(() => { copyCatsBtn.textContent = "复制"; }, 1500);
    }).catch(() => showStatus("❌ 复制失败，请手动复制", "#d93025"));
  });

  addCatBtn.addEventListener("click", addCategory);
  newCatInput.addEventListener("keydown", (e) => { if (e.key === "Enter") addCategory(); });

  function addCategory() {
    const val = newCatInput.value.trim().slice(0, 60);
    if (!val) return;
    chrome.storage.local.get(["categories"], (data) => {
      const list = (Array.isArray(data.categories) && data.categories.length > 0) ? data.categories.slice() : DEFAULT_CATEGORIES.slice();
      if (list.length >= 50) {
        showStatus("⚠️ 分类数量已达 50 个上限", "#d93025");
        return;
      }
      if (!list.includes(val)) {
        list.push(val);
        chrome.storage.local.set({ categories: list }, () => {
          renderCategories(list);
          newCatInput.value = "";
          showStatus("✅ 已添加：" + val);
        });
      } else {
        showStatus("⚠️ 该分类已存在", "#d93025");
      }
    });
  }

  function removeCategory(index) {
    chrome.storage.local.get(["categories"], (data) => {
      const list = (Array.isArray(data.categories) && data.categories.length > 0) ? data.categories.slice() : DEFAULT_CATEGORIES.slice();
      if (index < 0 || index >= list.length) return;
      list.splice(index, 1);
      chrome.storage.local.set({ categories: list }, () => {
        renderCategories(list);
        showStatus("🗑️ 已删除", "#d93025");
      });
    });
  }

  // 导出配置（默认不含个人 Key；勾选敏感项时二次确认防误发）
  function generateExportConfig(onDone) {
    const wantKeys = Boolean(exportIncludeKeys && exportIncludeKeys.checked);
    const wantSa   = Boolean(exportIncludeSa && exportIncludeSa.checked);
    if (wantKeys || wantSa) {
      const sensItems = [];
      if (wantKeys) sensItems.push("明文 AI Key 池");
      if (wantSa)   sensItems.push("GCP 服务账号私钥");
      const confirmed = confirm(
        `⚠️ 安全提示：即将导出包含「${sensItems.join("、")}」的明文配置。\n\n请仅用于个人跨设备迁移或内部受控同步，切勿发至公开群聊或代码仓库。\n\n确定继续生成导出吗？`
      );
      if (!confirmed) {
        showStatus("已取消导出敏感凭据", "#65676b");
        return;
      }
    }

    chrome.storage.local.get([
      ...EXPORTABLE_KEYS, "serviceAccount",
      "aiKeyPool", "geminiKey", "nvidiaKey", "groqKey", "visionKey"
    ], (data) => {
      const config = {
        _note:               "智能截图助手 Pro v2.4.1 配置 — " + new Date().toLocaleString("zh-CN"),
        gasUrl:              data.gasUrl      || "",
        sheetId:             data.sheetId     || "",
        sheetName:           data.sheetName   || "",
        folderId:            data.folderId    || "",
        categories:          (Array.isArray(data.categories) && data.categories.length > 0) ? data.categories : DEFAULT_CATEGORIES.slice(),
        layoutMode:          ALLOWED_LAYOUT_MODES.includes(data.layoutMode) ? data.layoutMode : "horizontal",
        optDownload:         data.optDownload !== false,
        optFolder:           data.optFolder   !== false,
        optNotes:            data.optNotes    !== false,
        optUrl:              data.optUrl      !== false,
        optMetricsInNotes:   data.optMetricsInNotes !== false,
        optMetricsRow:       data.optMetricsRow === true,
        ocrAutoCheck:        data.ocrAutoCheck === true,
        ocrSkipInContinuous: data.ocrSkipInContinuous !== false,
        catDateMode:         data.catDateMode !== false,
        optInstantSubtitles: data.optInstantSubtitles !== false,
        optAutoCheckUpdate:  data.optAutoCheckUpdate !== false,
        updateRepo:          resolveConfiguredUpdateRepoPopup(data.updateRepo),
        speechDuration:      ALLOWED_DURATIONS.includes(data.speechDuration) ? data.speechDuration : 0,
        speechModel:         ALLOWED_SPEECH_MODELS.includes(data.speechModel) ? data.speechModel : DEFAULT_SPEECH_MODEL,
        speechSpeed:         ALLOWED_SPEEDS.includes(data.speechSpeed) ? data.speechSpeed : 2,
        speechProvider:      ALLOWED_SPEECH_PROVIDERS.includes(data.speechProvider) ? data.speechProvider : "auto",
        translateProvider:   ALLOWED_TRANSLATE_PROVIDERS.includes(data.translateProvider) ? data.translateProvider : "auto",
        geminiModel:         (isValidGeminiModelId(data.geminiModel) && !isRetiredGeminiModel(data.geminiModel)) ? data.geminiModel : "auto",
        geminiRouteMode:     ALLOWED_SIMPLE_ROUTE_MODES.includes(data.geminiRouteMode) ? data.geminiRouteMode : "auto",
        optGeminiOcrFallback: data.optGeminiOcrFallback !== false,
        nvidiaModel:         ALLOWED_NVIDIA_MODELS.includes(data.nvidiaModel) ? data.nvidiaModel : DEFAULT_NVIDIA_MODEL,
        nvidiaRouteMode:     ALLOWED_SIMPLE_ROUTE_MODES.includes(data.nvidiaRouteMode) ? data.nvidiaRouteMode : "auto",
        groqRouteMode:       ALLOWED_ROUTE_MODES.includes(data.groqRouteMode) ? data.groqRouteMode : "auto",
        groqBaseUrl:         data.groqBaseUrl || ""
      };
      const extras = [];
      if (wantKeys) {
        let poolList = Array.isArray(data.aiKeyPool)
          ? data.aiKeyPool.map((x) => ({ type: x.type, key: x.key })).filter((x) => x.type && x.key)
          : [];
        if (poolList.length === 0) {
          [["gemini", data.geminiKey], ["nvidia", data.nvidiaKey], ["groq", data.groqKey], ["ocr", data.visionKey]]
            .forEach(([t, k]) => { if (k && String(k).trim()) poolList.push({ type: t, key: String(k).trim() }); });
        }
        if (poolList.length > 0) {
          config.aiKeyPool = poolList;
          extras.push(`含 ${poolList.length} 个 AI Key`);
        }
      }
      if (wantSa && data.serviceAccount) {
        config.serviceAccount = data.serviceAccount;
        extras.push("含 GCP 服务账号");
      }
      exportArea.value = JSON.stringify(config, null, 2);
      lastExportFlags = { wantKeys, wantSa };
      showStatus(extras.length ? `✅ 配置已生成（${extras.join("、")}）` : "✅ 配置已生成（不含个人 API Key）");
      if (typeof onDone === "function") onDone();
    });
  }

  exportBtn.addEventListener("click", () => {
    generateExportConfig();
  });

  copyConfigBtn.addEventListener("click", () => {
    const curWantKeys = Boolean(exportIncludeKeys && exportIncludeKeys.checked);
    const curWantSa   = Boolean(exportIncludeSa && exportIncludeSa.checked);
    function doCopy() {
      if (!exportArea.value) return;
      copyTextSafe(exportArea.value).then(() => {
        showStatus("✅ 已复制到剪贴板！");
        copyConfigBtn.textContent = "✓ 已复制";
        setTimeout(() => { copyConfigBtn.textContent = "⚡ 复制配置"; }, 1500);
      }).catch(() => showStatus("❌ 复制失败，请手动复制", "#d93025"));
    }
    const snapshotFresh = Boolean(
      exportArea.value &&
      lastExportFlags &&
      lastExportFlags.wantKeys === curWantKeys &&
      lastExportFlags.wantSa === curWantSa
    );
    if (!snapshotFresh) {
      generateExportConfig(doCopy);
    } else {
      doCopy();
    }
  });

  // 导入配置（严格白名单与 URL 域名/协议校验，拒绝凭据字段）
  clearImportBtn.addEventListener("click", () => { importArea.value = ""; });

  importBtn.addEventListener("click", () => {
    const raw = importArea.value.trim();
    if (!raw) { showStatus("⚠️ 请先粘贴配置 JSON", "#d93025"); return; }
    let config;
    try { config = JSON.parse(raw); }
    catch (e) { showStatus("❌ JSON 格式错误，请检查", "#d93025"); return; }

    if (!config || typeof config !== "object" || Array.isArray(config)) {
      showStatus("❌ 配置格式错误：根节点必须为 JSON 对象", "#d93025");
      return;
    }

    const toSave = {};
    const warnings = [];

    if (typeof config.gasUrl === "string" && config.gasUrl.trim()) {
      const checkGas = validateGasUrlStrict(config.gasUrl);
      if (!checkGas.ok) {
        showStatus("❌ 导入已拒绝：" + checkGas.error, "#d93025");
        return;
      }
      toSave.gasUrl = checkGas.value;
    }

    if (typeof config.groqBaseUrl === "string" && config.groqBaseUrl.trim()) {
      const checkBase = validateCustomBaseUrlStrict(config.groqBaseUrl);
      if (!checkBase.ok) {
        showStatus("❌ 导入已拒绝：" + checkBase.error, "#d93025");
        return;
      }
      toSave.groqBaseUrl = checkBase.value;
    }

    if (typeof config.sheetId === "string" && config.sheetId.trim()) {
      toSave.sheetId = config.sheetId.trim().slice(0, 300);
    }
    if (typeof config.sheetName === "string") {
      toSave.sheetName = config.sheetName.trim().slice(0, 100);
    }
    if (typeof config.folderId === "string" && config.folderId.trim()) {
      toSave.folderId = config.folderId.trim().slice(0, 300);
    }
    if (Array.isArray(config.categories)) {
      const cleanCats = [...new Set(
        config.categories
          .filter((c) => typeof c === "string")
          .map((c) => c.trim().slice(0, 60))
          .filter(Boolean)
      )].slice(0, 50);
      if (cleanCats.length > 0) toSave.categories = cleanCats;
    }
    if (typeof config.layoutMode === "string" && ALLOWED_LAYOUT_MODES.includes(config.layoutMode)) {
      toSave.layoutMode = config.layoutMode;
    }
    if (typeof config.optDownload === "boolean")         toSave.optDownload         = config.optDownload;
    if (typeof config.optFolder === "boolean")           toSave.optFolder           = config.optFolder;
    if (typeof config.optNotes === "boolean")            toSave.optNotes            = config.optNotes;
    if (typeof config.optUrl === "boolean")              toSave.optUrl              = config.optUrl;
    if (typeof config.optMetricsInNotes === "boolean")   toSave.optMetricsInNotes   = config.optMetricsInNotes;
    if (typeof config.optMetricsRow === "boolean")       toSave.optMetricsRow       = config.optMetricsRow;
    if (typeof config.ocrAutoCheck === "boolean")        toSave.ocrAutoCheck        = config.ocrAutoCheck;
    if (typeof config.ocrSkipInContinuous === "boolean") toSave.ocrSkipInContinuous = config.ocrSkipInContinuous;
    if (typeof config.catDateMode === "boolean")         toSave.catDateMode         = config.catDateMode;
    if (typeof config.optInstantSubtitles === "boolean") toSave.optInstantSubtitles = config.optInstantSubtitles;
    if (typeof config.optAutoCheckUpdate === "boolean")  toSave.optAutoCheckUpdate  = config.optAutoCheckUpdate;
    let pendingImportRepo = null;
    if (typeof config.updateRepo === "string") {
      const trimmedRepo = config.updateRepo.trim();
      const normRepo = normalizeGithubRepoPopup(trimmedRepo);
      if (normRepo) {
        pendingImportRepo = normRepo;
      } else if (trimmedRepo === "") {
        pendingImportRepo = "";
      } else {
        warnings.push("已跳过格式无效的更新仓库");
      }
    }
    if (typeof config.speechDuration === "number" && ALLOWED_DURATIONS.includes(config.speechDuration)) {
      toSave.speechDuration = config.speechDuration;
    }
    if (typeof config.speechModel === "string" && ALLOWED_SPEECH_MODELS.includes(config.speechModel)) {
      toSave.speechModel = config.speechModel;
    }
    if (typeof config.speechSpeed === "number" && ALLOWED_SPEEDS.includes(config.speechSpeed)) {
      toSave.speechSpeed = config.speechSpeed;
    }
    if (typeof config.speechProvider === "string" && ALLOWED_SPEECH_PROVIDERS.includes(config.speechProvider)) {
      toSave.speechProvider = config.speechProvider;
    }
    if (typeof config.translateProvider === "string" && ALLOWED_TRANSLATE_PROVIDERS.includes(config.translateProvider)) {
      toSave.translateProvider = config.translateProvider;
    }
    if (typeof config.geminiModel === "string" && isValidGeminiModelId(config.geminiModel)) {
      if (isRetiredGeminiModel(config.geminiModel)) {
        toSave.geminiModel = "auto";
        warnings.push("已下架旧代 Gemini 模型已自动升级为极速自动挡");
      } else {
        toSave.geminiModel = config.geminiModel.trim();
      }
    }
    if (typeof config.geminiRouteMode === "string" && ALLOWED_SIMPLE_ROUTE_MODES.includes(config.geminiRouteMode)) {
      toSave.geminiRouteMode = config.geminiRouteMode;
    }
    if (typeof config.optGeminiOcrFallback === "boolean") {
      toSave.optGeminiOcrFallback = config.optGeminiOcrFallback;
    }
    if (typeof config.nvidiaModel === "string" && config.nvidiaModel.trim()) {
      if (ALLOWED_NVIDIA_MODELS.includes(config.nvidiaModel.trim())) {
        toSave.nvidiaModel = config.nvidiaModel.trim();
      } else {
        toSave.nvidiaModel = DEFAULT_NVIDIA_MODEL;
        warnings.push("旧版 NVIDIA 模型已升级为 Llama 4 Scout");
      }
    }
    if (typeof config.nvidiaRouteMode === "string" && ALLOWED_SIMPLE_ROUTE_MODES.includes(config.nvidiaRouteMode)) {
      toSave.nvidiaRouteMode = config.nvidiaRouteMode;
    }
    if (typeof config.groqRouteMode === "string" && ALLOWED_ROUTE_MODES.includes(config.groqRouteMode)) {
      toSave.groqRouteMode = config.groqRouteMode;
    }

    // 支持导入团队同步的 GCP 服务账号 JSON（严格校验格式，覆盖已有账号前二次确认）
    let pendingServiceAccount = null;
    if (config.serviceAccount !== undefined) {
      if (isValidServiceAccountObj(config.serviceAccount)) {
        pendingServiceAccount = config.serviceAccount;
      } else {
        warnings.push("已跳过格式无效的 GCP 服务账号");
      }
    }

    // 校验导入配置中的 AI Key 池（先严格校验格式，写入前与本地已有 Key 安全合并而非静默清空）
    const importedPool = [];
    if (Array.isArray(config.aiKeyPool)) {
      const seenKeys = new Set();
      let skippedInvalid = 0;
      for (const entry of config.aiKeyPool.slice(0, 50)) {
        const rawKey = typeof entry === "string" ? entry : (entry && typeof entry.key === "string" ? entry.key : "");
        const trimmedRaw = rawKey.trim();
        const detected = detectApiKeyType(trimmedRaw);
        let type = "";
        let finalKey = "";
        if (detected) {
          type = detected.type;
          finalKey = detected.key;
        } else if (
          entry &&
          typeof entry === "object" &&
          entry.type === "ocr" &&
          /^\S{6,128}$/.test(trimmedRaw)
        ) {
          type = "ocr";
          finalKey = trimmedRaw;
        } else if (trimmedRaw) {
          skippedInvalid++;
        }
        if (type && finalKey && !seenKeys.has(finalKey)) {
          seenKeys.add(finalKey);
          importedPool.push({ type, key: finalKey, status: "idle", note: "已导入" });
        }
      }
      if (skippedInvalid > 0) {
        warnings.push(`已跳过 ${skippedInvalid} 条格式无效的 Key`);
      }
    }

    // 忽略旧版零散凭据字段与代理令牌
    const ignoredSensitive = ["geminiKey", "nvidiaKey", "groqKey", "visionKey", "groqProxyToken"]
      .filter((k) => config[k] !== undefined);
    if (ignoredSensitive.length > 0) {
      warnings.push("已跳过旧版零散 Key 字段");
    }

    const commitImport = () => chrome.storage.local.set(toSave, () => {
      if (toSave.gasUrl)    gasInput.value       = toSave.gasUrl;
      if (toSave.sheetId)   sheetInput.value     = toSave.sheetId;
      if (toSave.sheetName !== undefined) sheetNameInput.value = toSave.sheetName;
      if (toSave.folderId)  folderInput.value    = toSave.folderId;
      if (toSave.categories) renderCategories(toSave.categories);
      if (toSave.layoutMode) setLayout(toSave.layoutMode, false);
      if (typeof toSave.optDownload === "boolean")         optDownload.checked    = toSave.optDownload;
      if (typeof toSave.optFolder === "boolean")           optFolder.checked      = toSave.optFolder;
      if (typeof toSave.optNotes === "boolean")            optNotes.checked       = toSave.optNotes;
      if (typeof toSave.optUrl === "boolean")              optUrl.checked         = toSave.optUrl;
      if (typeof toSave.optMetricsInNotes === "boolean" && optMetricsNotes) optMetricsNotes.checked = toSave.optMetricsInNotes;
      if (typeof toSave.optMetricsRow === "boolean" && optMetricsRow)       optMetricsRow.checked   = toSave.optMetricsRow;
      if (typeof toSave.ocrAutoCheck === "boolean")        optOcrAuto.checked     = toSave.ocrAutoCheck;
      if (typeof toSave.ocrSkipInContinuous === "boolean") optOcrSkipCont.checked = toSave.ocrSkipInContinuous;
      if (typeof toSave.catDateMode === "boolean")         optCatDate.checked     = toSave.catDateMode;
      if (typeof toSave.optInstantSubtitles === "boolean" && optInstantSubs) optInstantSubs.checked = toSave.optInstantSubtitles;
      if (typeof toSave.optAutoCheckUpdate === "boolean" && optAutoUpdate)   optAutoUpdate.checked  = toSave.optAutoCheckUpdate;
      if (toSave.updateRepo !== undefined && updateRepoInput)                updateRepoInput.value  = toSave.updateRepo;
      if (typeof toSave.speechDuration === "number" && durationSelect) durationSelect.value = String(toSave.speechDuration);
      if (toSave.speechModel && modelSelect) modelSelect.value = toSave.speechModel;
      if (typeof toSave.speechSpeed === "number" && speedSelect) speedSelect.value = String(toSave.speechSpeed);
      if (toSave.speechProvider) {
        const el = document.getElementById("ai-speech-provider");
        if (el) el.value = toSave.speechProvider;
      }
      if (toSave.translateProvider) {
        const el = document.getElementById("ai-translate-provider");
        if (el) el.value = toSave.translateProvider;
      }
      if (toSave.geminiModel) {
        const el = document.getElementById("gemini-model");
        if (el) {
          if (![...el.options].some((o) => o.value === toSave.geminiModel)) {
            const opt = document.createElement("option");
            opt.value = toSave.geminiModel;
            opt.textContent = toSave.geminiModel;
            el.appendChild(opt);
          }
          el.value = toSave.geminiModel;
        }
      }
      if (toSave.geminiRouteMode) {
        const el = document.getElementById("gemini-route-mode");
        if (el) el.value = toSave.geminiRouteMode;
      }
      if (typeof toSave.optGeminiOcrFallback === "boolean") {
        const el = document.getElementById("opt-gemini-ocr-fallback");
        if (el) el.checked = toSave.optGeminiOcrFallback;
      }
      if (toSave.nvidiaModel) {
        const el = document.getElementById("nvidia-model");
        if (el) el.value = toSave.nvidiaModel;
      }
      if (toSave.nvidiaRouteMode) {
        const el = document.getElementById("nvidia-route-mode");
        if (el) el.value = toSave.nvidiaRouteMode;
      }
      if (toSave.groqRouteMode) {
        const modeEl = document.getElementById("groq-route-mode");
        if (modeEl) modeEl.value = toSave.groqRouteMode;
      }
      if (toSave.groqBaseUrl !== undefined) {
        const baseEl = document.getElementById("groq-base-url");
        if (baseEl) baseEl.value = toSave.groqBaseUrl;
      }
      window.dispatchEvent(new CustomEvent("fbs-groq-ui-sync"));
      if (toSave.updateRepo !== undefined) {
        renderUpdateStatusUI(null, "");
        if (updateCheckInfo) {
          updateCheckInfo.textContent = toSave.updateRepo
            ? `已导入监测仓库 ${toSave.updateRepo}，点「立即检查」获取最新版本`
            : "已清空更新仓库（当前不自动检查插件版本）";
        }
        chrome.runtime.sendMessage({ action: "dismissUpdateVersion", version: "" });
      }
      if (toSave.serviceAccount !== undefined) renderServiceAccount(toSave.serviceAccount);
      if (Array.isArray(toSave.aiKeyPool)) {
        window.dispatchEvent(new CustomEvent("fbs-keypool-updated", { detail: toSave.aiKeyPool }));
      }
      importArea.value = "";
      const suffix = warnings.length ? `（${warnings.join("，")}）` : "";
      showStatus("✅ 配置导入成功！请刷新目标网页生效" + suffix);
    });

    if (Object.keys(toSave).length === 0 && importedPool.length === 0 && pendingImportRepo === null && !pendingServiceAccount) {
      showStatus("⚠️ 未在 JSON 中检测到任何有效配置字段，请检查粘贴内容", "#d93025");
      return;
    }

    if (importedPool.length > 0 || pendingImportRepo !== null || pendingServiceAccount) {
      chrome.storage.local.get(["aiKeyPool", "updateRepo", "serviceAccount"], (cur) => {
        if (pendingServiceAccount) {
          const curSa = cur.serviceAccount;
          if (curSa && curSa.client_email && curSa.client_email !== pendingServiceAccount.client_email) {
            const okSa = confirm(
              `⚠️ 本地已绑定 GCP 服务账号：\n  ${curSa.client_email}\n\n导入配置包含新的服务账号：\n  ${pendingServiceAccount.client_email}\n\n是否覆盖替换本地服务账号？`
            );
            if (okSa) {
              toSave.serviceAccount = pendingServiceAccount;
            } else {
              warnings.push("已保留本地原有 GCP 服务账号");
            }
          } else {
            toSave.serviceAccount = pendingServiceAccount;
          }
        }
        if (pendingImportRepo !== null) {
          const curEffectiveRepo = resolveConfiguredUpdateRepoPopup(cur.updateRepo);
          const normPendingLower = pendingImportRepo.toLowerCase();
          if (
            pendingImportRepo === "" ||
            normPendingLower === curEffectiveRepo.toLowerCase() ||
            normPendingLower === DEFAULT_UPDATE_REPO.toLowerCase()
          ) {
            toSave.updateRepo = pendingImportRepo;
          } else {
            const okRepo = confirm(
              `⚠️ 安全确认：导入的配置试图将「插件自动更新仓库」更改为第三方仓库：\n\n  ${pendingImportRepo}\n\n请仅在确认该 GitHub 仓库完全可信时点「确定」，否则点「取消」保留原更新仓库（${curEffectiveRepo || "未配置"}）。`
            );
            if (okRepo) {
              toSave.updateRepo = pendingImportRepo;
            } else {
              warnings.push("已拦截第三方更新仓库变更");
            }
          }
        }
        if (importedPool.length > 0) {
          const existingPool = Array.isArray(cur.aiKeyPool) ? cur.aiKeyPool : [];
          if (existingPool.length > 0) {
            const okMerge = confirm(
              `导入的配置包含 ${importedPool.length} 个 AI Key，你本地已有 ${existingPool.length} 个 Key。\n\n点「确定」：合并保留本地原有 Key 并追加新 Key（推荐）\n点「取消」：跳过导入 Key，仅导入其余基础配置`
            );
            if (okMerge) {
              const seen = new Set(existingPool.map((x) => x && x.key).filter(Boolean));
              const merged = existingPool.slice();
              let added = 0;
              for (const item of importedPool) {
                if (!seen.has(item.key) && merged.length < MAX_KEY_POOL_SIZE) {
                  seen.add(item.key);
                  merged.push(item);
                  added++;
                }
              }
              Object.assign(toSave, buildKeyPoolStoragePatch(merged));
              warnings.push(added > 0 ? `已合并新增 ${added} 个 AI Key` : "导入 Key 均已存在，保留本地池");
            } else {
              warnings.push("已跳过导入 AI Key 池");
            }
          } else {
            Object.assign(toSave, buildKeyPoolStoragePatch(importedPool));
            warnings.push(`已导入 ${importedPool.length} 个 AI Key`);
          }
        }
        commitImport();
      });
    } else {
      commitImport();
    }
  });
});

// ── 极简智能 AI Key 池 + 折叠高级设置 + 一键体检 ──────────────────
(function initSmartKeyPoolAndAdvanced() {
  const keyPoolInput         = document.getElementById("key-pool-input");
  const addPoolKeysBtn       = document.getElementById("add-pool-keys-btn");
  const testPoolBtn          = document.getElementById("test-pool-btn");
  const clearPoolBtn         = document.getElementById("clear-pool-btn");
  const poolSummaryText      = document.getElementById("pool-summary-text");
  const keyPoolList          = document.getElementById("key-pool-list");

  const speechProviderSel    = document.getElementById("ai-speech-provider");
  const translateProviderSel = document.getElementById("ai-translate-provider");
  const geminiModelSelect    = document.getElementById("gemini-model");
  const syncGeminiModelsBtn  = document.getElementById("sync-gemini-models-btn");
  const geminiModelsSyncTip  = document.getElementById("gemini-models-sync-tip");
  const geminiRouteSelect    = document.getElementById("gemini-route-mode");
  const optGeminiOcrFallback = document.getElementById("opt-gemini-ocr-fallback");
  const nvidiaModelSelect    = document.getElementById("nvidia-model");
  const nvidiaRouteSelect    = document.getElementById("nvidia-route-mode");
  const groqRouteSelect      = document.getElementById("groq-route-mode");
  const groqBaseUrlInput     = document.getElementById("groq-base-url");
  const customPermRow        = document.getElementById("custom-origin-perm-row");
  const grantCustomPermBtn   = document.getElementById("grant-custom-origin-btn");
  const groqTokenInput       = document.getElementById("groq-proxy-token");
  const groqTokenEyeBtn      = document.getElementById("groq-token-eye-btn");
  const ocrLimitInput        = document.getElementById("ocr-limit");
  const ocrBar               = document.getElementById("ocr-bar");
  const ocrUsedText          = document.getElementById("ocr-used-text");
  const ocrRemainText        = document.getElementById("ocr-remain-text");
  const ocrMonthText         = document.getElementById("ocr-month-text");
  const ocrResetBtn          = document.getElementById("ocr-reset-btn");
  const statusMsg            = document.getElementById("status-msg");

  let currentPool = [];

  const TYPE_META = {
    gemini: { label: "🟢 Gemini", cls: "gemini" },
    nvidia: { label: "💚 NVIDIA", cls: "nvidia" },
    groq:   { label: "⚡ Groq",   cls: "groq" },
    ocr:    { label: "📷 OCR",    cls: "ocr" }
  };

  function showStatus(text, color = "#137333") {
    showStatusGlobal(text, color);
  }

  function ensureGeminiModelOption(modelId, labelSuffix) {
    if (!geminiModelSelect || !modelId || modelId === "auto" || isRetiredGeminiModel(modelId)) return;
    if (![...geminiModelSelect.options].some((o) => o.value === modelId)) {
      const opt = document.createElement("option");
      opt.value = modelId;
      opt.textContent = labelSuffix ? `${modelId}（${labelSuffix}）` : modelId;
      geminiModelSelect.insertBefore(opt, geminiModelSelect.options[1] || null);
    }
  }

  function renderKeyPool(pool) {
    currentPool = Array.isArray(pool) ? pool : [];
    const counts = { gemini: 0, nvidia: 0, groq: 0, ocr: 0 };
    currentPool.forEach((item) => { if (counts[item.type] !== undefined) counts[item.type]++; });

    if (poolSummaryText) {
      const parts = [];
      if (counts.gemini) parts.push(`Gemini×${counts.gemini}`);
      if (counts.nvidia) parts.push(`NVIDIA×${counts.nvidia}`);
      if (counts.groq)   parts.push(`Groq×${counts.groq}`);
      if (counts.ocr)    parts.push(`OCR×${counts.ocr}`);
      poolSummaryText.textContent = currentPool.length > 0
        ? `当前池内：${currentPool.length} 个（${parts.join(" · ")}）`
        : "当前池内：0 个 Key";
    }

    if (!keyPoolList) return;
    keyPoolList.replaceChildren();

    if (currentPool.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pool-empty";
      empty.textContent = "池子还是空的 — 丢入任意 Google Gemini Key (AIza... / AQ....) 即可开箱解锁小语种语音识别、AI 翻译与 OCR 视觉兜底";
      keyPoolList.appendChild(empty);
      return;
    }

    currentPool.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "pool-item";

      const left = document.createElement("div");
      left.className = "pool-item-left";

      const meta = TYPE_META[item.type] || { label: item.type, cls: "groq" };
      const badge = document.createElement("span");
      badge.className = `pool-badge ${meta.cls}`;
      badge.textContent = meta.label;

      const info = document.createElement("div");
      info.className = "pool-key-info";

      const mask = document.createElement("div");
      mask.className = "pool-key-mask";
      mask.textContent = maskApiKey(item.key);

      const note = document.createElement("div");
      note.className = "pool-key-note" + (item.status === "ok" ? " ok" : (item.status === "err" ? " err" : ""));
      note.textContent = item.note || "已就绪（自动轮询与容错生效中）";
      note.title = note.textContent;

      info.appendChild(mask);
      info.appendChild(note);
      left.appendChild(badge);
      left.appendChild(info);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "pool-del";
      delBtn.title = "移除此 Key";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => {
        const next = currentPool.slice();
        next.splice(idx, 1);
        const patch = buildKeyPoolStoragePatch(next);
        chrome.storage.local.set(patch, () => {
          renderKeyPool(patch.aiKeyPool);
          showStatus("🗑️ 已从 Key 池移除");
        });
      });

      row.appendChild(left);
      row.appendChild(delBtn);
      keyPoolList.appendChild(row);
    });
  }

  function handleAddKeysFromInput() {
    const raw = (keyPoolInput ? keyPoolInput.value : "").trim();
    if (!raw) {
      showStatus("⚠️ 请先粘贴 1 个或多个 Key", "#d93025");
      return;
    }
    const { valid, unknown } = parseBatchKeysFromText(raw);
    if (valid.length === 0) {
      showStatus("❌ 未识别到有效 Key（支持 AIza… / AQ.… / nvapi-… / gsk_… / K8… 或 ocr:Key）", "#d93025");
      return;
    }

    const existingSet = new Set(currentPool.map((x) => x.key));
    const merged = currentPool.slice();
    let addedCount = 0;
    let droppedForCap = 0;
    const addedByType = { gemini: 0, nvidia: 0, groq: 0, ocr: 0 };

    for (const item of valid) {
      if (!existingSet.has(item.key)) {
        if (merged.length >= MAX_KEY_POOL_SIZE) {
          droppedForCap++;
          continue;
        }
        existingSet.add(item.key);
        merged.push({ type: item.type, key: item.key, status: "idle", note: "已识别加入" });
        addedCount++;
        addedByType[item.type]++;
      }
    }

    if (addedCount === 0) {
      showStatus(
        droppedForCap > 0
          ? `⚠️ Key 池已达 ${MAX_KEY_POOL_SIZE} 个上限，请先移除无用 Key`
          : "ℹ️ 这些 Key 已经在池子里了，未重复添加",
        droppedForCap > 0 ? "#d93025" : "#1877f2"
      );
      if (droppedForCap === 0) keyPoolInput.value = "";
      return;
    }

    const patch = buildKeyPoolStoragePatch(merged);
    chrome.storage.local.set(patch, () => {
      renderKeyPool(patch.aiKeyPool);
      keyPoolInput.value = "";
      const summary = Object.entries(addedByType)
        .filter(([, n]) => n > 0)
        .map(([t, n]) => `${t.toUpperCase()}×${n}`)
        .join("、");
      const warnParts = [];
      if (unknown.length) warnParts.push(`跳过 ${unknown.length} 段未识别文本`);
      if (droppedForCap)  warnParts.push(`超出 ${MAX_KEY_POOL_SIZE} 上限忽略 ${droppedForCap} 个`);
      const warnSuffix = warnParts.length ? `（${warnParts.join("，")}）` : "";
      showStatus(`✅ 已自动识别并加入 ${addedCount} 个 Key：${summary}${warnSuffix}`);
    });
  }

  if (addPoolKeysBtn) addPoolKeysBtn.addEventListener("click", handleAddKeysFromInput);
  if (keyPoolInput) {
    keyPoolInput.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") handleAddKeysFromInput();
    });
  }

  if (clearPoolBtn) {
    clearPoolBtn.addEventListener("click", () => {
      if (currentPool.length === 0) { showStatus("当前 Key 池已为空"); return; }
      if (!confirm(`确认清空池内全部 ${currentPool.length} 个 Key 吗？`)) return;
      const patch = buildKeyPoolStoragePatch([]);
      chrome.storage.local.set(patch, () => {
        renderKeyPool([]);
        showStatus("🗑️ Key 池已清空");
      });
    });
  }

  if (testPoolBtn) {
    const setPoolActionsDisabled = (disabled) => {
      testPoolBtn.disabled = disabled;
      if (addPoolKeysBtn) addPoolKeysBtn.disabled = disabled;
      if (clearPoolBtn)   clearPoolBtn.disabled   = disabled;
      if (keyPoolList) {
        keyPoolList.querySelectorAll(".pool-del").forEach((b) => { b.disabled = disabled; });
      }
    };

    testPoolBtn.addEventListener("click", () => {
      if (currentPool.length === 0) {
        showStatus("⚠️ 池子还是空的，请先粘入 Key 再体检", "#d93025");
        return;
      }
      setPoolActionsDisabled(true);
      testPoolBtn.textContent = "⏳ 并发体检中...";

      const gasUrlEl = document.getElementById("gas-url");
      chrome.runtime.sendMessage({
        action: "testKeyPool",
        pool: currentPool.map((x) => ({ type: x.type, key: x.key })),
        gasUrl: gasUrlEl ? gasUrlEl.value.trim() : undefined
      }, (res) => {
        setPoolActionsDisabled(false);
        testPoolBtn.textContent = "⚡ 一键体检";

        if (chrome.runtime.lastError || !res || !Array.isArray(res.results)) {
          showStatus("❌ 体检失败：" + (chrome.runtime.lastError?.message || res?.error || "后台未响应"), "#d93025");
          return;
        }

        const resultMap = new Map(res.results.map((r) => [r.key, r]));
        let okCnt = 0;
        let richestModels = Array.isArray(res.geminiModels) ? res.geminiModels : [];
        const updated = currentPool.map((item) => {
          const r = resultMap.get(item.key);
          if (!r) return item;
          if (r.ok) okCnt++;
          if (Array.isArray(r.models) && r.models.length > richestModels.length) {
            richestModels = r.models;
          }
          return {
            ...item,
            status: r.ok ? "ok" : "err",
            note: r.ok
              ? `✅ ${r.latencyMs}ms · ${r.detail}`
              : `❌ ${r.detail}`
          };
        });

        if (richestModels.length > 0) {
          applyLiveGeminiModelsUI(richestModels, Date.now());
        }

        const patch = buildKeyPoolStoragePatch(updated);
        chrome.storage.local.set(patch, () => {
          renderKeyPool(patch.aiKeyPool);
          showStatus(
            okCnt === updated.length
              ? `✅ 体检完成：全部 ${okCnt} 个 Key 通畅可用！`
              : `⚠️ 体检完成：${okCnt}/${updated.length} 个可用（红色项请检查 Key 或 GAS 部署）`,
            okCnt === updated.length ? "#137333" : "#d93025"
          );
        });
      });
    });
  }

  window.addEventListener("fbs-keypool-updated", (e) => {
    if (Array.isArray(e.detail)) renderKeyPool(e.detail);
  });
  window.addEventListener("fbs-groq-ui-sync", () => {
    updateCustomFieldsVisibility();
  });

  function renderOcrStats(used, limit, monthKey) {
    const pct    = Math.min((used / Math.max(limit, 1)) * 100, 100);
    const remain = Math.max(limit - used, 0);
    ocrBar.style.width        = pct + "%";
    ocrBar.className          = "ocr-bar-fill" + (pct >= 90 ? " danger" : pct >= 70 ? " warn" : "");
    ocrUsedText.textContent   = "已用 " + used + " 次";
    ocrRemainText.textContent = "剩余 " + remain + " 次";
    ocrMonthText.textContent  = "统计周期：" + monthKey + "（每月自动重置）";
  }

  function currentMonthKey() {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
  }

  function refreshCustomOriginPermissionUI() {
    if (!customPermRow || !grantCustomPermBtn) return;
    const check = validateCustomBaseUrlStrict(groqBaseUrlInput.value);
    if (!check.ok || !check.permPattern || isBuiltinGroqHost(check.hostname)) {
      customPermRow.style.display = "none";
      return;
    }
    const pattern = check.permPattern;
    if (!chrome.permissions || !chrome.permissions.contains) {
      customPermRow.style.display = "none";
      return;
    }
    chrome.permissions.contains({ origins: [pattern] }, (granted) => {
      if (chrome.runtime.lastError || !granted) {
        customPermRow.style.display = "block";
        grantCustomPermBtn.textContent = `🔓 授权自定义域名访问：${check.origin}`;
      } else {
        customPermRow.style.display = "none";
      }
    });
  }

  function updateCustomFieldsVisibility() {
    const mode = groqRouteSelect ? groqRouteSelect.value : "auto";
    const showCustom = (mode === "auto" || mode === "custom");
    const urlGroup = document.getElementById("groq-custom-url-group");
    const tokGroup = document.getElementById("groq-proxy-token-group");
    if (urlGroup) urlGroup.style.display = showCustom ? "block" : "none";
    if (tokGroup) tokGroup.style.display = showCustom ? "block" : "none";
    if (showCustom) refreshCustomOriginPermissionUI();
  }

  function formatModelSyncTime(ts) {
    if (!ts) return "";
    const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    if (diffMin < 1) return "刚刚";
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} 小时前`;
    return `${Math.floor(diffHr / 24)} 天前`;
  }

  function applyLiveGeminiModelsUI(models, updatedAt) {
    const cleanModels = Array.isArray(models)
      ? models.filter((m) => typeof m === "string" && m.trim() && !isRetiredGeminiModel(m)).slice(0, 12)
      : [];
    if (geminiModelSelect && cleanModels.length > 0) {
      const prevVal = geminiModelSelect.value;
      // 按推荐评分从高到低依次插入到 auto 之后（确保顺序与推荐排名完全一致）
      for (let i = cleanModels.length - 1; i >= 0; i--) {
        const m = cleanModels[i];
        const existingOpt = [...geminiModelSelect.options].find((o) => o.value === m);
        if (existingOpt) {
          geminiModelSelect.insertBefore(existingOpt, geminiModelSelect.options[1] || null);
        } else {
          const tag = String(m).toLowerCase().includes("lite") ? "自动同步 · MINIMAL" : "自动同步 · LOW";
          ensureGeminiModelOption(m, tag);
        }
      }
      if (prevVal && [...geminiModelSelect.options].some((o) => o.value === prevVal)) {
        geminiModelSelect.value = prevVal;
      }
    }
    if (geminiModelsSyncTip) {
      if (updatedAt && cleanModels.length > 0) {
        geminiModelsSyncTip.textContent = `📡 模型库上次自动同步：${formatModelSyncTime(updatedAt)}（共 ${cleanModels.length} 个在役模型，自动屏蔽下架旧代）`;
      } else {
        geminiModelsSyncTip.textContent = "每 12 小时自动从 Google 同步最新在役模型，自动屏蔽已下架旧代（1.x / 2.x）。";
      }
    }
  }

  function loadPoolAndAdvancedData() {
    chrome.storage.local.get([
      "aiKeyPool", "geminiKey", "nvidiaKey", "groqKey", "visionKey",
      "speechProvider", "translateProvider",
      "geminiModel", "geminiDetectedModel", "geminiLiveModels", "geminiModelsUpdatedAt", "optAutoCheckUpdate",
      "geminiRouteMode", "optGeminiOcrFallback",
      "nvidiaModel", "nvidiaRouteMode",
      "groqRouteMode", "groqBaseUrl", "groqProxyToken",
      "ocrLimit", "ocrUsed", "ocrMonth"
    ], (data) => {
      // 自动无感迁移旧版单 Key 字段到智能 Key 池
      let activePool = [];
      if (Array.isArray(data.aiKeyPool)) {
        activePool = data.aiKeyPool;
        renderKeyPool(data.aiKeyPool);
      } else {
        const migrated = [];
        const seen = new Set();
        [["gemini", data.geminiKey], ["nvidia", data.nvidiaKey], ["groq", data.groqKey], ["ocr", data.visionKey]]
          .forEach(([t, k]) => {
            const clean = typeof k === "string" ? k.trim() : "";
            if (clean && !seen.has(clean)) {
              seen.add(clean);
              migrated.push({ type: t, key: clean, status: "idle", note: "已从旧版自动迁移" });
            }
          });
        activePool = migrated;
        if (migrated.length > 0) {
          const patch = buildKeyPoolStoragePatch(migrated);
          chrome.storage.local.set(patch, () => renderKeyPool(patch.aiKeyPool));
        } else {
          renderKeyPool([]);
        }
      }

      if (speechProviderSel && ALLOWED_SPEECH_PROVIDERS.includes(data.speechProvider)) {
        speechProviderSel.value = data.speechProvider;
      }
      if (translateProviderSel && ALLOWED_TRANSLATE_PROVIDERS.includes(data.translateProvider)) {
        translateProviderSel.value = data.translateProvider;
      }
      applyLiveGeminiModelsUI(data.geminiLiveModels, data.geminiModelsUpdatedAt);
      if (data.geminiDetectedModel) {
        if (isRetiredGeminiModel(data.geminiDetectedModel)) {
          chrome.storage.local.set({ geminiDetectedModel: "" });
        } else {
          ensureGeminiModelOption(data.geminiDetectedModel, "已探测可用");
        }
      }
      if (geminiModelSelect && data.geminiModel) {
        if (isRetiredGeminiModel(data.geminiModel)) {
          chrome.storage.local.set({ geminiModel: "auto" });
          geminiModelSelect.value = "auto";
        } else {
          ensureGeminiModelOption(data.geminiModel);
          geminiModelSelect.value = data.geminiModel;
        }
      }
      // 超过 12 小时自动静默同步 Google 最新在役模型列表（免手动改代码）
      const hasGeminiKey = activePool.some((x) => x && x.type === "gemini") || Boolean(data.geminiKey);
      if (data.optAutoCheckUpdate !== false && hasGeminiKey) {
        chrome.runtime.sendMessage({ action: "syncGeminiModels", force: false }, (res) => {
          if (!chrome.runtime.lastError && res && res.success && Array.isArray(res.models) && res.models.length > 0) {
            applyLiveGeminiModelsUI(res.models, res.updatedAt || Date.now());
          }
        });
      }
      if (geminiRouteSelect && ALLOWED_SIMPLE_ROUTE_MODES.includes(data.geminiRouteMode)) {
        geminiRouteSelect.value = data.geminiRouteMode;
      }
      if (optGeminiOcrFallback) optGeminiOcrFallback.checked = data.optGeminiOcrFallback !== false;

      if (nvidiaModelSelect) {
        if (ALLOWED_NVIDIA_MODELS.includes(data.nvidiaModel)) {
          nvidiaModelSelect.value = data.nvidiaModel;
        } else {
          nvidiaModelSelect.value = DEFAULT_NVIDIA_MODEL;
          if (data.nvidiaModel) chrome.storage.local.set({ nvidiaModel: DEFAULT_NVIDIA_MODEL });
        }
      }
      if (nvidiaRouteSelect && ALLOWED_SIMPLE_ROUTE_MODES.includes(data.nvidiaRouteMode)) {
        nvidiaRouteSelect.value = data.nvidiaRouteMode;
      }
      if (groqRouteSelect && ALLOWED_ROUTE_MODES.includes(data.groqRouteMode)) {
        groqRouteSelect.value = data.groqRouteMode;
      }
      if (groqBaseUrlInput && data.groqBaseUrl) groqBaseUrlInput.value = data.groqBaseUrl;
      if (groqTokenInput && data.groqProxyToken) groqTokenInput.value = data.groqProxyToken;
      const safeOcrLimit = Math.min(999999, Math.max(1, parseInt(data.ocrLimit, 10) || 25000));
      ocrLimitInput.value = safeOcrLimit;

      updateCustomFieldsVisibility();

      const monthKey = currentMonthKey();
      let used = data.ocrUsed || 0;
      if (data.ocrMonth && data.ocrMonth !== monthKey) {
        used = 0;
        chrome.storage.local.set({ ocrUsed: 0, ocrMonth: monthKey });
      } else if (!data.ocrMonth) {
        chrome.storage.local.set({ ocrMonth: monthKey });
      }
      renderOcrStats(used, safeOcrLimit, monthKey);
    });
  }

  loadPoolAndAdvancedData();
  bindEyeToggle(groqTokenInput, groqTokenEyeBtn);

  if (speechProviderSel) {
    speechProviderSel.addEventListener("change", (e) => {
      const val = ALLOWED_SPEECH_PROVIDERS.includes(e.target.value) ? e.target.value : "auto";
      chrome.storage.local.set({ speechProvider: val }, () => showStatus("⚡ 语音策略已保存"));
    });
  }
  if (translateProviderSel) {
    translateProviderSel.addEventListener("change", (e) => {
      const val = ALLOWED_TRANSLATE_PROVIDERS.includes(e.target.value) ? e.target.value : "auto";
      chrome.storage.local.set({ translateProvider: val }, () => showStatus("⚡ 翻译策略已保存"));
    });
  }
  if (geminiModelSelect) {
    geminiModelSelect.addEventListener("change", (e) => {
      chrome.storage.local.set({ geminiModel: e.target.value || "auto" }, () => showStatus("⚡ Gemini 模型已保存"));
    });
  }
  if (syncGeminiModelsBtn) {
    syncGeminiModelsBtn.addEventListener("click", () => {
      syncGeminiModelsBtn.disabled = true;
      syncGeminiModelsBtn.textContent = "同步中...";
      chrome.runtime.sendMessage({ action: "syncGeminiModels", force: true }, (res) => {
        syncGeminiModelsBtn.disabled = false;
        syncGeminiModelsBtn.textContent = "🔄 同步最新模型";
        if (chrome.runtime.lastError || !res || !res.success) {
          showStatus("❌ " + (chrome.runtime.lastError?.message || res?.error || "同步模型失败"), "#d93025");
          return;
        }
        applyLiveGeminiModelsUI(res.models, res.updatedAt || Date.now());
        showStatus(`✅ 已同步 ${res.models.length} 个在役 Gemini 模型（首选 ${res.recommendedModel}）`);
      });
    });
  }
  if (geminiRouteSelect) {
    geminiRouteSelect.addEventListener("change", (e) => {
      const val = ALLOWED_SIMPLE_ROUTE_MODES.includes(e.target.value) ? e.target.value : "auto";
      chrome.storage.local.set({ geminiRouteMode: val }, () => showStatus("⚡ Gemini 通道已保存"));
    });
  }
  if (optGeminiOcrFallback) {
    optGeminiOcrFallback.addEventListener("change", (e) => {
      chrome.storage.local.set({ optGeminiOcrFallback: e.target.checked }, () => showStatus("⚡ 已保存"));
    });
  }
  if (nvidiaModelSelect) {
    nvidiaModelSelect.addEventListener("change", (e) => {
      const val = ALLOWED_NVIDIA_MODELS.includes(e.target.value) ? e.target.value : DEFAULT_NVIDIA_MODEL;
      chrome.storage.local.set({ nvidiaModel: val }, () => showStatus("⚡ NVIDIA 模型已保存"));
    });
  }
  if (nvidiaRouteSelect) {
    nvidiaRouteSelect.addEventListener("change", (e) => {
      const val = ALLOWED_SIMPLE_ROUTE_MODES.includes(e.target.value) ? e.target.value : "auto";
      chrome.storage.local.set({ nvidiaRouteMode: val }, () => showStatus("⚡ NVIDIA 通道已保存"));
    });
  }
  if (groqRouteSelect) {
    groqRouteSelect.addEventListener("change", (e) => {
      const val = ALLOWED_ROUTE_MODES.includes(e.target.value) ? e.target.value : "auto";
      updateCustomFieldsVisibility();
      chrome.storage.local.set({ groqRouteMode: val }, () => showStatus("⚡ Groq 通道已保存"));
    });
  }

  function handleCustomBaseUrlSave() {
    const check = validateCustomBaseUrlStrict(groqBaseUrlInput.value);
    if (!check.ok) {
      showStatus("⚠️ " + check.error, "#d93025");
      refreshCustomOriginPermissionUI();
      return;
    }
    chrome.storage.local.set({ groqBaseUrl: check.value }, () => {
      showStatus("⚡ 中转地址已安全保存");
      refreshCustomOriginPermissionUI();
    });
  }

  const handleCustomBaseUrlSaveDebounced = debounceFn(handleCustomBaseUrlSave, 280);
  if (groqBaseUrlInput) {
    groqBaseUrlInput.addEventListener("input", handleCustomBaseUrlSaveDebounced);
    groqBaseUrlInput.addEventListener("change", handleCustomBaseUrlSave);
  }
  if (grantCustomPermBtn) {
    grantCustomPermBtn.addEventListener("click", () => {
      const check = validateCustomBaseUrlStrict(groqBaseUrlInput.value);
      if (!check.ok || !check.permPattern) {
        showStatus("⚠️ " + (check.error || "请先填写有效的 https:// 自定义中转地址"), "#d93025");
        return;
      }
      chrome.permissions.request({ origins: [check.permPattern] }, (granted) => {
        if (chrome.runtime.lastError) {
          showStatus("⚠️ 权限请求失败：" + chrome.runtime.lastError.message, "#d93025");
        } else {
          showStatus(granted ? ("✅ 已授权访问 " + check.origin) : "⚠️ 已取消域名授权", granted ? "#137333" : "#d93025");
        }
        refreshCustomOriginPermissionUI();
      });
    });
  }
  if (groqTokenInput) {
    const saveGroqTokDebounced = debounceFn((v) => {
      chrome.storage.local.set({ groqProxyToken: v.trim() }, () => showStatus("⚡ 中转令牌已保存"));
    }, 260);
    groqTokenInput.addEventListener("input", (e) => saveGroqTokDebounced(e.target.value));
  }

  const saveOcrLimitDebounced = debounceFn((raw) => {
    const parsed = parseInt(raw, 10);
    const val = Number.isFinite(parsed) ? Math.min(999999, Math.max(1, parsed)) : 25000;
    chrome.storage.local.set({ ocrLimit: val }, () => {
      chrome.storage.local.get(["ocrUsed"], (d) => {
        renderOcrStats(d.ocrUsed || 0, val, currentMonthKey());
      });
    });
  }, 260);
  if (ocrLimitInput) {
    ocrLimitInput.addEventListener("input", (e) => saveOcrLimitDebounced(e.target.value));
  }

  if (ocrResetBtn) {
    ocrResetBtn.addEventListener("click", () => {
      if (!confirm("确认重置本月使用计数为 0？")) return;
      const monthKey = currentMonthKey();
      const curLim = Math.min(999999, Math.max(1, parseInt(ocrLimitInput ? ocrLimitInput.value : "25000", 10) || 25000));
      chrome.storage.local.set({ ocrUsed: 0, ocrMonth: monthKey }, () => {
        renderOcrStats(0, curLim, monthKey);
        showStatus("✅ 计数已重置");
      });
    });
  }
})();
