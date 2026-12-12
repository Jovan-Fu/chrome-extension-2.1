// ============================================================
//  智能截图助手 Pro v2.3 — Popup 设置面板逻辑
// ============================================================

const ALLOWED_ROUTE_MODES  = ["auto", "gas", "custom", "direct"];
const ALLOWED_LAYOUT_MODES = ["horizontal", "vertical"];
const ALLOWED_DURATIONS    = [0, 30, 60, 120, 300, 600, 900];
const ALLOWED_SPEEDS       = [1, 1.5, 2];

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

document.addEventListener("DOMContentLoaded", () => {
  const gasInput          = document.getElementById("gas-url");
  const sheetInput        = document.getElementById("sheet-id");
  const sheetNameInput    = document.getElementById("sheet-name");
  const folderInput       = document.getElementById("folder-id");
  const optDownload       = document.getElementById("opt-download");
  const optFolder         = document.getElementById("opt-folder");
  const optNotes          = document.getElementById("opt-notes");
  const optUrl            = document.getElementById("opt-url");
  const optOcrAuto        = document.getElementById("opt-ocr-auto");
  const optOcrSkipCont    = document.getElementById("opt-ocr-skip-cont");
  const optCatDate        = document.getElementById("opt-cat-date");
  const durationSelect    = document.getElementById("opt-speech-duration");
  const speedSelect       = document.getElementById("opt-speech-speed");
  const sttCacheInfo      = document.getElementById("stt-cache-info");
  const clearSttCacheBtn  = document.getElementById("clear-stt-cache-btn");
  const catContainer      = document.getElementById("cat-container");
  const catCsv            = document.getElementById("cat-csv");
  const newCatInput       = document.getElementById("new-cat-input");
  const addCatBtn         = document.getElementById("add-cat-btn");
  const copyCatsBtn       = document.getElementById("copy-cats-btn");
  const exportBtn         = document.getElementById("export-btn");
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

  const EXPORTABLE_KEYS = [
    "gasUrl", "sheetId", "sheetName", "folderId", "categories",
    "layoutMode", "optDownload", "optFolder", "optNotes", "optUrl",
    "ocrAutoCheck", "ocrSkipInContinuous", "catDateMode",
    "speechDuration", "speechSpeed", "groqRouteMode", "groqBaseUrl"
  ];

  function showStatus(text, color = "#137333") {
    statusMsg.textContent = text;
    statusMsg.style.color = color;
    setTimeout(() => { if (statusMsg.textContent === text) statusMsg.textContent = ""; }, 2600);
  }

  function renderServiceAccount(sa) {
    if (sa && (sa.client_email || sa.client_id)) {
      saEmptyView.style.display = "none";
      saActiveView.style.display = "block";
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

  function handleSaveSAJson(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText.trim());
    } catch (e) {
      showStatus("❌ JSON 格式无效，请检查", "#d93025");
      return;
    }
    if (!parsed || typeof parsed !== "object" || !parsed.client_email || !parsed.private_key) {
      showStatus("❌ 缺少 client_email 或 private_key，请使用正确的 GCP 服务账号 JSON", "#d93025");
      return;
    }
    chrome.storage.local.set({ serviceAccount: parsed }, () => {
      renderServiceAccount(parsed);
      showStatus("✅ 服务账号已绑定，请复制邮箱并在受限表格/网盘添加为编辑器");
    });
  }

  if (saFileInput) {
    saFileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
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

  // Tab 切换
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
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
      sttCacheInfo.textContent = `🧹 本地台词缓存：${count} 条（最多 50 条 / 7 天过期）`;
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
  chrome.storage.local.get([...EXPORTABLE_KEYS, "serviceAccount"], (data) => {
    if (data.gasUrl)    gasInput.value       = data.gasUrl;
    if (data.sheetId)   sheetInput.value     = data.sheetId;
    if (data.sheetName) sheetNameInput.value = data.sheetName;
    if (data.folderId)  folderInput.value    = data.folderId;

    optDownload.checked    = data.optDownload !== false;
    optFolder.checked      = data.optFolder   !== false;
    optNotes.checked       = data.optNotes    !== false;
    optUrl.checked         = data.optUrl      !== false;
    optOcrAuto.checked     = data.ocrAutoCheck !== false;
    optOcrSkipCont.checked = data.ocrSkipInContinuous !== false;
    optCatDate.checked     = data.catDateMode !== false;

    if (durationSelect) {
      const savedDur = data.speechDuration !== undefined ? String(data.speechDuration) : "0";
      durationSelect.value = [...durationSelect.options].some((o) => o.value === savedDur) ? savedDur : "0";
    }
    if (speedSelect) {
      const savedSpd = data.speechSpeed !== undefined ? String(data.speechSpeed) : "1.5";
      speedSelect.value = [...speedSelect.options].some((o) => o.value === savedSpd) ? savedSpd : "1.5";
    }

    setLayout(data.layoutMode || "horizontal", false);
    renderCategories(data.categories || ["默认", "灵感素材", "竞品分析", "视频剪辑"]);
    renderServiceAccount(data.serviceAccount);
    refreshSpeechCacheStats();
  });

  // 实时保存（含 URL 校验）
  gasInput.addEventListener("input", (e) => {
    const check = validateGasUrlStrict(e.target.value);
    if (!check.ok) {
      showStatus("⚠️ " + check.error, "#d93025");
      return;
    }
    chrome.storage.local.set({ gasUrl: check.value }, () => showStatus("⚡ GAS 链接已保存"));
  });

  sheetInput.addEventListener("input",     (e) => chrome.storage.local.set({ sheetId: e.target.value.trim() }, () => showStatus("⚡ 已保存")));
  sheetNameInput.addEventListener("input", (e) => chrome.storage.local.set({ sheetName: e.target.value.trim().slice(0, 100) }, () => showStatus("⚡ 已保存")));
  folderInput.addEventListener("input",    (e) => chrome.storage.local.set({ folderId: e.target.value.trim() }, () => showStatus("⚡ 已保存")));
  optDownload.addEventListener("change",   (e) => chrome.storage.local.set({ optDownload: e.target.checked }, () => showStatus("⚡ 已保存")));
  optFolder.addEventListener("change",     (e) => chrome.storage.local.set({ optFolder: e.target.checked }, () => showStatus("⚡ 已保存")));
  optNotes.addEventListener("change",      (e) => chrome.storage.local.set({ optNotes: e.target.checked }, () => showStatus("⚡ 已保存")));
  optUrl.addEventListener("change",        (e) => chrome.storage.local.set({ optUrl: e.target.checked }, () => showStatus("⚡ 已保存")));
  optOcrAuto.addEventListener("change",    (e) => chrome.storage.local.set({ ocrAutoCheck: e.target.checked }, () => showStatus("⚡ 已保存")));
  optOcrSkipCont.addEventListener("change",(e) => chrome.storage.local.set({ ocrSkipInContinuous: e.target.checked }, () => showStatus("⚡ 已保存")));
  optCatDate.addEventListener("change",    (e) => chrome.storage.local.set({ catDateMode: e.target.checked }, () => showStatus("⚡ 已保存")));

  if (durationSelect) {
    durationSelect.addEventListener("change", (e) => {
      const val = parseInt(e.target.value, 10);
      const safe = ALLOWED_DURATIONS.includes(val) ? val : 0;
      chrome.storage.local.set({ speechDuration: safe }, () => showStatus("⚡ 语音时长已保存"));
    });
  }
  if (speedSelect) {
    speedSelect.addEventListener("change", (e) => {
      const val = parseFloat(e.target.value);
      const safe = ALLOWED_SPEEDS.includes(val) ? val : 1.5;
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
      const list = Array.isArray(data.categories) ? data.categories.slice() : ["默认", "灵感素材", "竞品分析", "视频剪辑"];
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
      const list = Array.isArray(data.categories) ? data.categories.slice() : [];
      list.splice(index, 1);
      chrome.storage.local.set({ categories: list }, () => {
        renderCategories(list);
        showStatus("🗑️ 已删除", "#d93025");
      });
    });
  }

  // 导出配置（排除个人 API Key；GCP 服务账号 JSON 按勾选框决定是否同步）
  exportBtn.addEventListener("click", () => {
    chrome.storage.local.get([...EXPORTABLE_KEYS, "serviceAccount"], (data) => {
      const config = {
        _note:               "智能截图助手 Pro v2.3 配置 — " + new Date().toLocaleString("zh-CN"),
        gasUrl:              data.gasUrl      || "",
        sheetId:             data.sheetId     || "",
        sheetName:           data.sheetName   || "",
        folderId:            data.folderId    || "",
        categories:          data.categories  || ["默认", "灵感素材", "竞品分析", "视频剪辑"],
        layoutMode:          ALLOWED_LAYOUT_MODES.includes(data.layoutMode) ? data.layoutMode : "horizontal",
        optDownload:         data.optDownload !== false,
        optFolder:           data.optFolder   !== false,
        optNotes:            data.optNotes    !== false,
        optUrl:              data.optUrl      !== false,
        ocrAutoCheck:        data.ocrAutoCheck !== false,
        ocrSkipInContinuous: data.ocrSkipInContinuous !== false,
        catDateMode:         data.catDateMode !== false,
        speechDuration:      ALLOWED_DURATIONS.includes(data.speechDuration) ? data.speechDuration : 0,
        speechSpeed:         ALLOWED_SPEEDS.includes(data.speechSpeed) ? data.speechSpeed : 1.5,
        groqRouteMode:       ALLOWED_ROUTE_MODES.includes(data.groqRouteMode) ? data.groqRouteMode : "auto",
        groqBaseUrl:         data.groqBaseUrl || ""
      };
      if (exportIncludeSa && exportIncludeSa.checked && data.serviceAccount) {
        config.serviceAccount = data.serviceAccount;
      }
      exportArea.value = JSON.stringify(config, null, 2);
      showStatus(config.serviceAccount ? "✅ 配置已生成（含 GCP 服务账号 JSON）" : "✅ 配置已生成（不含个人 API Key）");
    });
  });

  copyConfigBtn.addEventListener("click", () => {
    if (!exportArea.value) {
      exportBtn.click();
      setTimeout(doCopy, 250);
    } else {
      doCopy();
    }
    function doCopy() {
      copyTextSafe(exportArea.value).then(() => {
        showStatus("✅ 已复制到剪贴板！");
        copyConfigBtn.textContent = "✓ 已复制";
        setTimeout(() => { copyConfigBtn.textContent = "⚡ 复制配置"; }, 1500);
      }).catch(() => showStatus("❌ 复制失败，请手动复制", "#d93025"));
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

    if (typeof config.groqBaseUrl === "string") {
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
    if (typeof config.ocrAutoCheck === "boolean")        toSave.ocrAutoCheck        = config.ocrAutoCheck;
    if (typeof config.ocrSkipInContinuous === "boolean") toSave.ocrSkipInContinuous = config.ocrSkipInContinuous;
    if (typeof config.catDateMode === "boolean")         toSave.catDateMode         = config.catDateMode;
    if (typeof config.speechDuration === "number" && ALLOWED_DURATIONS.includes(config.speechDuration)) {
      toSave.speechDuration = config.speechDuration;
    }
    if (typeof config.speechSpeed === "number" && ALLOWED_SPEEDS.includes(config.speechSpeed)) {
      toSave.speechSpeed = config.speechSpeed;
    }
    if (typeof config.groqRouteMode === "string" && ALLOWED_ROUTE_MODES.includes(config.groqRouteMode)) {
      toSave.groqRouteMode = config.groqRouteMode;
    }

    // 支持导入团队同步的 GCP 服务账号 JSON（用于受限文档读写）
    if (
      config.serviceAccount &&
      typeof config.serviceAccount === "object" &&
      typeof config.serviceAccount.client_email === "string" &&
      typeof config.serviceAccount.private_key === "string"
    ) {
      toSave.serviceAccount = config.serviceAccount;
    }

    // 忽略个人 API Key 与代理令牌
    const ignoredSensitive = ["groqKey", "visionKey", "groqProxyToken"]
      .filter((k) => config[k] !== undefined);
    if (ignoredSensitive.length > 0) {
      warnings.push("已跳过个人 API Key");
    }

    chrome.storage.local.set(toSave, () => {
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
      if (typeof toSave.ocrAutoCheck === "boolean")        optOcrAuto.checked     = toSave.ocrAutoCheck;
      if (typeof toSave.ocrSkipInContinuous === "boolean") optOcrSkipCont.checked = toSave.ocrSkipInContinuous;
      if (typeof toSave.catDateMode === "boolean")         optCatDate.checked     = toSave.catDateMode;
      if (typeof toSave.speechDuration === "number" && durationSelect) durationSelect.value = String(toSave.speechDuration);
      if (typeof toSave.speechSpeed === "number" && speedSelect) speedSelect.value = String(toSave.speechSpeed);
      if (toSave.groqRouteMode) {
        const modeEl = document.getElementById("groq-route-mode");
        if (modeEl) modeEl.value = toSave.groqRouteMode;
      }
      if (toSave.groqBaseUrl !== undefined) {
        const baseEl = document.getElementById("groq-base-url");
        if (baseEl) {
          baseEl.value = toSave.groqBaseUrl;
          baseEl.dispatchEvent(new Event("change"));
        }
      }
      if (toSave.serviceAccount !== undefined) renderServiceAccount(toSave.serviceAccount);
      importArea.value = "";
      const suffix = warnings.length ? `（${warnings.join("，")}）` : "";
      showStatus("✅ 配置导入成功！请刷新目标网页生效" + suffix);
    });
  });
});

// ── OCR、Groq 中转路由、动态权限授权与诊断测试 ──────────────────
(function initOCRAndGroq() {
  const visionKeyInput     = document.getElementById("vision-key");
  const eyeBtn             = document.getElementById("eye-btn");
  const groqKeyInput       = document.getElementById("groq-key");
  const groqEyeBtn         = document.getElementById("groq-eye-btn");
  const groqRouteSelect    = document.getElementById("groq-route-mode");
  const groqBaseUrlInput   = document.getElementById("groq-base-url");
  const customPermRow      = document.getElementById("custom-origin-perm-row");
  const grantCustomPermBtn = document.getElementById("grant-custom-origin-btn");
  const groqTokenInput     = document.getElementById("groq-proxy-token");
  const groqTokenEyeBtn    = document.getElementById("groq-token-eye-btn");
  const ocrLimitInput      = document.getElementById("ocr-limit");
  const ocrBar             = document.getElementById("ocr-bar");
  const ocrUsedText        = document.getElementById("ocr-used-text");
  const ocrRemainText      = document.getElementById("ocr-remain-text");
  const ocrMonthText       = document.getElementById("ocr-month-text");
  const ocrResetBtn        = document.getElementById("ocr-reset-btn");
  const testGroqBtn        = document.getElementById("test-groq-btn");
  const testGroqResult     = document.getElementById("test-groq-result");
  const statusMsg          = document.getElementById("status-msg");

  function showStatus(text, color = "#137333") {
    statusMsg.textContent = text;
    statusMsg.style.color = color;
    setTimeout(() => { if (statusMsg.textContent === text) statusMsg.textContent = ""; }, 2400);
  }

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
    if (!check.ok || !check.origin || isBuiltinGroqHost(check.hostname)) {
      customPermRow.style.display = "none";
      return;
    }
    const pattern = check.origin + "/*";
    if (!chrome.permissions || !chrome.permissions.contains) {
      customPermRow.style.display = "none";
      return;
    }
    chrome.permissions.contains({ origins: [pattern] }, (granted) => {
      if (granted) {
        customPermRow.style.display = "none";
      } else {
        customPermRow.style.display = "block";
        grantCustomPermBtn.textContent = `🔓 授权自定义域名访问：${check.origin}`;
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

  function loadOcrAndGroqData() {
    chrome.storage.local.get([
      "visionKey", "groqKey", "groqRouteMode", "groqBaseUrl", "groqProxyToken",
      "ocrLimit", "ocrUsed", "ocrMonth"
    ], (data) => {
      if (data.visionKey)      visionKeyInput.value   = data.visionKey;
      if (data.groqKey)        groqKeyInput.value     = data.groqKey;
      if (data.groqRouteMode && ALLOWED_ROUTE_MODES.includes(data.groqRouteMode)) {
        groqRouteSelect.value = data.groqRouteMode;
      }
      if (data.groqBaseUrl)    groqBaseUrlInput.value = data.groqBaseUrl;
      if (data.groqProxyToken) groqTokenInput.value   = data.groqProxyToken;
      ocrLimitInput.value = data.ocrLimit || 25000;

      updateCustomFieldsVisibility();

      const monthKey = currentMonthKey();
      let used = data.ocrUsed || 0;
      if (data.ocrMonth && data.ocrMonth !== monthKey) {
        used = 0;
        chrome.storage.local.set({ ocrUsed: 0, ocrMonth: monthKey });
      } else if (!data.ocrMonth) {
        chrome.storage.local.set({ ocrMonth: monthKey });
      }

      renderOcrStats(used, data.ocrLimit || 25000, monthKey);
    });
  }

  loadOcrAndGroqData();

  bindEyeToggle(visionKeyInput, eyeBtn);
  bindEyeToggle(groqKeyInput, groqEyeBtn);
  bindEyeToggle(groqTokenInput, groqTokenEyeBtn);

  visionKeyInput.addEventListener("input", (e) => {
    chrome.storage.local.set({ visionKey: e.target.value.trim() }, () => showStatus("⚡ OCR Key 已保存"));
  });

  groqKeyInput.addEventListener("input", (e) => {
    chrome.storage.local.set({ groqKey: e.target.value.trim() }, () => showStatus("⚡ Groq Key 已保存"));
  });

  groqRouteSelect.addEventListener("change", (e) => {
    const val = ALLOWED_ROUTE_MODES.includes(e.target.value) ? e.target.value : "auto";
    updateCustomFieldsVisibility();
    chrome.storage.local.set({ groqRouteMode: val }, () => showStatus("⚡ 通道模式已保存"));
  });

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

  groqBaseUrlInput.addEventListener("input", handleCustomBaseUrlSave);
  groqBaseUrlInput.addEventListener("change", handleCustomBaseUrlSave);

  if (grantCustomPermBtn) {
    grantCustomPermBtn.addEventListener("click", () => {
      const check = validateCustomBaseUrlStrict(groqBaseUrlInput.value);
      if (!check.ok || !check.origin) {
        showStatus("⚠️ " + (check.error || "请先填写有效的 https:// 自定义中转地址"), "#d93025");
        return;
      }
      chrome.permissions.request({ origins: [check.origin + "/*"] }, (granted) => {
        if (granted) {
          showStatus("✅ 已授权访问 " + check.origin);
        } else {
          showStatus("⚠️ 您取消了域名授权，将无法请求该自定义中转", "#d93025");
        }
        refreshCustomOriginPermissionUI();
      });
    });
  }

  groqTokenInput.addEventListener("input", (e) => {
    chrome.storage.local.set({ groqProxyToken: e.target.value.trim() }, () => showStatus("⚡ 中转令牌已保存"));
  });

  // 统一走 background.js 路由引擎执行一键通道诊断（支持按需申请自定义域名权限）
  if (testGroqBtn) {
    testGroqBtn.addEventListener("click", async () => {
      const key = (groqKeyInput.value || "").trim();
      if (!key) {
        testGroqResult.style.display = "block";
        testGroqResult.style.background = "#ffebe6";
        testGroqResult.style.color = "#d93025";
        testGroqResult.textContent = "⚠️ 请先在上方输入框填入 Groq Key (gsk_...)";
        return;
      }

      const mode = groqRouteSelect.value;
      const customCheck = validateCustomBaseUrlStrict(groqBaseUrlInput.value);
      if (!customCheck.ok && (mode === "custom" || (mode === "auto" && groqBaseUrlInput.value.trim()))) {
        testGroqResult.style.display = "block";
        testGroqResult.style.background = "#ffebe6";
        testGroqResult.style.color = "#d93025";
        testGroqResult.textContent = "❌ " + customCheck.error;
        return;
      }

      // 若填写了非内置域名，在用户点击手势下按需申请精确单域名权限
      if ((mode === "custom" || mode === "auto") && customCheck.origin && !isBuiltinGroqHost(customCheck.hostname)) {
        const pattern = customCheck.origin + "/*";
        const alreadyGranted = await new Promise((resolve) =>
          chrome.permissions.contains({ origins: [pattern] }, (g) => resolve(Boolean(g)))
        );
        if (!alreadyGranted) {
          const granted = await new Promise((resolve) =>
            chrome.permissions.request({ origins: [pattern] }, (g) => resolve(Boolean(g)))
          );
          refreshCustomOriginPermissionUI();
          if (!granted) {
            testGroqResult.style.display = "block";
            testGroqResult.style.background = "#ffebe6";
            testGroqResult.style.color = "#d93025";
            testGroqResult.textContent = "❌ 未授予自定义域名 " + customCheck.origin + " 的访问权限，无法测试";
            return;
          }
        }
      }

      testGroqBtn.disabled = true;
      testGroqBtn.textContent = "⏳ 正在逐通道测试连接...";
      testGroqResult.style.display = "none";

      const gasUrlEl = document.getElementById("gas-url");
      chrome.runtime.sendMessage({
        action: "testGroqConnection",
        groqKey: key,
        groqRouteMode: mode,
        groqBaseUrl: customCheck.value || "",
        groqProxyToken: (groqTokenInput.value || "").trim(),
        gasUrl: gasUrlEl ? gasUrlEl.value.trim() : undefined
      }, (res) => {
        testGroqBtn.disabled = false;
        testGroqBtn.textContent = "⚡ 一键测试 Groq 通道与 Key";
        testGroqResult.style.display = "block";

        if (chrome.runtime.lastError || !res) {
          testGroqResult.style.background = "#ffebe6";
          testGroqResult.style.color = "#d93025";
          testGroqResult.textContent = "❌ 后台服务未响应：" + (chrome.runtime.lastError?.message || "请尝试在扩展管理页刷新插件");
          return;
        }

        const attemptLines = Array.isArray(res.attempts)
          ? res.attempts.map((a) =>
              `${a.ok ? "✅" : "❌"} ${a.route} (${a.latencyMs}ms)` + (a.ok ? " — 通畅" : ` — ${a.error}`)
            )
          : [];

        if (res.success) {
          testGroqResult.style.background = "#e6f4ea";
          testGroqResult.style.color = "#137333";
          const header = `✅ 测试成功！当前命中【${res.routeUsed}】（耗时 ${res.latencyMs}ms，可用模型 ${res.modelCount} 个）`;
          testGroqResult.textContent = attemptLines.length > 1
            ? header + "\n\n通道诊断明细：\n" + attemptLines.join("\n")
            : header;
        } else {
          testGroqResult.style.background = "#ffebe6";
          testGroqResult.style.color = "#d93025";
          const header = "❌ 测试失败：" + (res.error || "未知错误");
          testGroqResult.textContent = attemptLines.length > 0
            ? header + "\n\n通道诊断明细：\n" + attemptLines.join("\n")
            : header;
        }
      });
    });
  }

  ocrLimitInput.addEventListener("input", (e) => {
    const val = parseInt(e.target.value, 10) || 25000;
    chrome.storage.local.set({ ocrLimit: val }, () => {
      chrome.storage.local.get(["ocrUsed"], (d) => {
        renderOcrStats(d.ocrUsed || 0, val, currentMonthKey());
      });
    });
  });

  ocrResetBtn.addEventListener("click", () => {
    if (!confirm("确认重置本月使用计数为 0？")) return;
    const monthKey = currentMonthKey();
    chrome.storage.local.set({ ocrUsed: 0, ocrMonth: monthKey }, () => {
      renderOcrStats(0, parseInt(ocrLimitInput.value, 10) || 25000, monthKey);
      showStatus("✅ 计数已重置");
    });
  });
})();
