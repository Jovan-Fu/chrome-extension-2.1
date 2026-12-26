// ============================================================
//  智能截图助手 Pro v2.4.1 — Google Apps Script
//
//  部署方式：Extensions → Apps Script → 粘贴代码 → 部署为 Web 应用
//  执行身份：以我自己身份执行
//  访问权限：所有人（含匿名用户）
//
//  核心特性：
//  1. 开箱即用：无需配置额外访问令牌；网盘截图默认凭链接可见，表格直接显示高清缩略图。
//  2. 支持受限文档：配合插件「⚙️ 配置」导入对应权限的 GCP 服务账号 JSON，自动打通受限表格/网盘读写。
//  3. 内置三引擎后端中转（Google Gemini / NVIDIA NIM / Groq），解决全局 VPN 403 与地区限制。
//  4. 实时扫描表格真实可见日期/分类 + 互动独立行/列 + 三档重要度底色高亮（一般不串色）。
// ============================================================

var GROQ_RELAY_UA_ = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

var MAX_POST_BODY_CHARS_     = 35 * 1024 * 1024;
var MAX_IMAGE_DECODED_BYTES_ = 10 * 1024 * 1024;
var MAX_AUDIO_DECODED_BYTES_ = Math.floor(24.5 * 1024 * 1024);

var ALLOWED_GROQ_CHAT_MODELS_ = {
  "llama-3.1-8b-instant": true,
  "llama-3.3-70b-versatile": true,
  "openai/gpt-oss-20b": true,
  "openai/gpt-oss-120b": true
};

var ALLOWED_GROQ_WHISPER_MODELS_ = {
  "whisper-large-v3-turbo": true,
  "whisper-large-v3": true
};

var ALLOWED_NVIDIA_MODELS_ = {
  "meta/llama-4-scout-17b-16e-instruct": true,
  "nvidia/nemotron-3.5-lightning-30b-a3b": true,
  "nvidia/nemotron-3-ultra-550b-a55b": true,
  "google/gemma-4-31b-it": true,
  "mistralai/mistral-large-3-675b-instruct-2512": true,
  "meta/llama-3.3-70b-instruct": true,
  "google/gemma-3-27b-it": true,
  "mistralai/mistral-large-2-instruct": true
};

var ALLOWED_GEMINI_INLINE_MIMES_ = {
  "audio/webm": true,
  "audio/ogg": true,
  "audio/mp4": true,
  "audio/mpeg": true,
  "audio/wav": true,
  "audio/aac": true,
  "audio/flac": true,
  "image/jpeg": true,
  "image/png": true,
  "image/webp": true
};

var MAX_GEMINI_INLINE_B64_CHARS_ = 28 * 1024 * 1024;
var MAX_GEMINI_TEXT_CHARS_       = 60000;

var ALLOWED_AUDIO_MIMES_ = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav"
};

function doPost(e) {
  try {
    if (!e || !e.postData || typeof e.postData.contents !== "string" || !e.postData.contents) {
      return jsonOutput_({ status: "error", ok: false, httpCode: 400, message: "请求体为空" });
    }
    if (e.postData.contents.length > MAX_POST_BODY_CHARS_) {
      return jsonOutput_({ status: "error", ok: false, httpCode: 413, message: "请求体超过体积上限" });
    }

    var data;
    try {
      data = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonOutput_({ status: "error", ok: false, httpCode: 400, message: "请求 JSON 格式无效" });
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return jsonOutput_({ status: "error", ok: false, httpCode: 400, message: "请求数据结构无效" });
    }

    var action = (data.action && typeof data.action === "string") ? data.action.trim() : "upload";

    // ── 三引擎 AI 后端中转路由（解决桌面 VPN 403 封控与地区限制）──────
    if (action === "groqTest") {
      return handleGroqTestRelay_(data);
    }
    if (action === "groqChat") {
      return handleGroqChatRelay_(data);
    }
    if (action === "groqTranscribe") {
      return handleGroqTranscribeRelay_(data);
    }
    if (action === "geminiTest") {
      return handleGeminiTestRelay_(data);
    }
    if (action === "geminiGenerate") {
      return handleGeminiGenerateRelay_(data);
    }
    if (action === "nvidiaTest") {
      return handleNvidiaTestRelay_(data);
    }
    if (action === "nvidiaChat") {
      return handleNvidiaChatRelay_(data);
    }
    if (action !== "upload") {
      return jsonOutput_({ status: "error", ok: false, httpCode: 400, message: "不支持的操作类型" });
    }

    // ── 默认：截图上传至 Drive 并同步写入 Google Sheets ───────────
    var sheetId        = extractId(data.sheetId);
    var parentFolderId = extractId(data.folderId);
    if (!parentFolderId) return jsonOutput_({ status: "error", message: "网盘根文件夹 ID 无效或为空" });
    if (!sheetId)        return jsonOutput_({ status: "error", message: "谷歌表格 ID 无效或为空" });

    // 可选目标白名单校验（在脚本属性配置 ALLOWED_SHEET_IDS / ALLOWED_FOLDER_IDS 时强制生效）
    if (!isIdAllowedByProperty_("ALLOWED_SHEET_IDS", sheetId)) {
      return jsonOutput_({ status: "error", httpCode: 403, message: "该表格 ID 不在服务端允许白名单内" });
    }
    if (!isIdAllowedByProperty_("ALLOWED_FOLDER_IDS", parentFolderId)) {
      return jsonOutput_({ status: "error", httpCode: 403, message: "该网盘文件夹 ID 不在服务端允许白名单内" });
    }

    // 图片数据校验与解码
    var base64Data = (typeof data.imgBase64 === "string") ? data.imgBase64 : "";
    if (base64Data.indexOf("base64,") !== -1) {
      base64Data = base64Data.split("base64,").pop();
    }
    if (!base64Data) return jsonOutput_({ status: "error", message: "截图图片数据为空" });

    var decodedImg;
    try {
      decodedImg = Utilities.base64Decode(base64Data);
    } catch (b64Err) {
      return jsonOutput_({ status: "error", httpCode: 400, message: "截图图片 Base64 数据无效" });
    }
    if (!decodedImg || decodedImg.length === 0) {
      return jsonOutput_({ status: "error", message: "截图图片解码为空" });
    }
    if (decodedImg.length > MAX_IMAGE_DECODED_BYTES_) {
      return jsonOutput_({ status: "error", httpCode: 413, message: "单张截图体积超过 10MB 上限" });
    }

    var videoUrl   = sanitizeHttpUrl_(data.videoUrl);
    var platform   = sanitizeNameSegment_(data.platform || "Web", 30) || "Web";
    var dateStr    = sanitizeDateStr_(data.date);
    var rawCat     = (data.category != null && String(data.category).trim() !== "") ? String(data.category).trim().slice(0, 100) : "默认";
    var category   = sanitizePlainCellText_(rawCat);
    var notes      = (data.notes != null) ? sanitizePlainCellText_(String(data.notes).slice(0, 40000)) : "";
    var folderName = sanitizeFolderName_(data.folderName || "截图");
    var sheetName  = (data.sheetName != null) ? String(data.sheetName).trim().slice(0, 100) : "";
    var importance = normalizeImportance_(data.importance);

    // 字段开关
    var optDownload   = (data.optDownload !== false);
    var optFolder     = (data.optFolder   !== false);
    var optNotes      = (data.optNotes    !== false);
    var optUrl        = (data.optUrl      !== false);
    var optMetricsRow = (data.optMetricsRow === true);
    var metricsText   = (data.metricsText != null) ? sanitizePlainCellText_(String(data.metricsText).trim().slice(0, 300)) : "";

    // 排列模式
    var layoutMode  = (data.layoutMode === "vertical") ? "vertical" : "horizontal";

    // ── GCP 服务账号（受限表格/网盘专用）：优先读取插件传入的 JSON，兼容脚本属性兜底 ──
    var sa = parseValidServiceAccount_(data.serviceAccount) || getConfiguredServiceAccount_();
    var saToken = null;
    if (sa && sa.client_email && sa.private_key) {
      try {
        saToken = getServiceAccountAccessToken_(sa);
        var deployerEmail = "";
        try { deployerEmail = Session.getEffectiveUser().getEmail(); } catch (errUser) {}
        if (deployerEmail) {
          grantDrivePermissionOnce_(parentFolderId, deployerEmail, saToken, "writer");
          grantDrivePermissionOnce_(sheetId, deployerEmail, saToken, "writer");
        }
      } catch (saErr) {
        console.warn("服务账号授权记录: " + saErr.message);
      }
    }

    // 1. 处理网盘文件夹与上传图片
    var fileId = "";
    var videoFolderId = "";
    var timestamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "HH-mm-ss");
    var fileName  = platform + "_截图_" + timestamp + ".jpg";
    var folderResourceKey = extractResourceKey_(data.folderId);
    var activeDeployerEmail = "";
    try { activeDeployerEmail = Session.getEffectiveUser().getEmail() || ""; } catch (errEmail) {}

    var rootFolder = null;
    var driveAppErrMsg = "";
    try {
      if (folderResourceKey && typeof DriveApp.getFolderByIdAndResourceKey === "function") {
        rootFolder = DriveApp.getFolderByIdAndResourceKey(parentFolderId, folderResourceKey);
      } else {
        rootFolder = DriveApp.getFolderById(parentFolderId);
      }
    } catch (err) {
      driveAppErrMsg = (err && err.message) ? err.message : String(err);
      console.warn("DriveApp 打开文件夹异常: " + driveAppErrMsg);
    }

    // 若 DriveApp 打开失败且未配置服务账号，尝试用 GAS 自身 OAuth Token 走 Drive API v3（支持共享云端硬盘与 resourceKey）
    var restToken = saToken;
    var restCheckErr = "";
    if (!rootFolder && !restToken) {
      try {
        var scriptToken = ScriptApp.getOAuthToken();
        if (scriptToken) {
          var probe = probeDriveFolderWithToken_(parentFolderId, scriptToken, folderResourceKey);
          if (probe.ok) {
            if (probe.mimeType && probe.mimeType !== "application/vnd.google-apps.folder") {
              return jsonOutput_({
                status: "error",
                message: "网盘链接填错了：提取到的 ID(" + parentFolderId + ") 实际是一个文件/表格而非文件夹，请粘贴 Google Drive 文件夹链接"
              });
            }
            restToken = scriptToken;
          } else {
            restCheckErr = probe.error || "";
          }
        }
      } catch (probeErr) {
        restCheckErr = (probeErr && probeErr.message) ? probeErr.message : String(probeErr);
      }
    }

    if (!rootFolder && !restToken) {
      var detail = driveAppErrMsg || restCheckErr || "未知错误";
      console.error(
        "无法打开目标网盘文件夹 (ID: " + parentFolderId + ", deployer: " + (activeDeployerEmail || "unknown") + "): " + detail
      );
      return jsonOutput_({
        status: "error",
        message: "无法打开目标网盘文件夹，请确认网盘链接正确且已将 GAS 部署账号（或导入的 GCP 服务账号）添加为「共享 → 编辑器」"
      });
    }

    if (rootFolder) {
      // 原生 DriveApp 路径
      var dateFolders = rootFolder.getFoldersByName(dateStr);
      var dateFolder  = dateFolders.hasNext() ? dateFolders.next() : rootFolder.createFolder(dateStr);

      var videoFolders = dateFolder.getFoldersByName(folderName);
      var videoFolder  = videoFolders.hasNext() ? videoFolders.next() : dateFolder.createFolder(folderName);
      videoFolderId    = videoFolder.getId();

      var file = videoFolder.createFile(Utilities.newBlob(decodedImg, "image/jpeg", fileName));
      fileId   = file.getId();

      // 网盘截图默认凭链接可见，确保 Google Sheets 表格内可直接显示 =IMAGE 缩略图
      try {
        file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      } catch (errShare) {
        if (saToken) grantDrivePermission_(fileId, "", saToken, "reader");
        console.warn("分享权限设置提示: " + errShare.message);
      }
    } else {
      // REST API v3 路径（GCP 服务账号受限模式 或 GAS OAuth 共享云端硬盘兜底）
      var dateFolderId = getOrCreateFolderWithToken_(parentFolderId, dateStr, restToken);
      videoFolderId    = getOrCreateFolderWithToken_(dateFolderId, folderName, restToken);
      fileId           = uploadFileWithToken_(videoFolderId, decodedImg, fileName, restToken);
    }

    var safeFileId       = extractId(fileId);
    var safeVideoFldId   = extractId(videoFolderId);
    var imageUrlForSheet = "https://drive.google.com/thumbnail?id=" + safeFileId + "&sz=w400";
    var downloadUrl      = "https://drive.google.com/uc?export=download&id=" + safeFileId;
    var folderUrl        = "https://drive.google.com/drive/folders/" + safeVideoFldId;

    // 2. 打开表格，定位 Sheet（带并发锁；加锁失败拒绝并发写防表格错位）
    var lock = LockService.getScriptLock();
    var hasLock = false;
    try {
      hasLock = lock.tryLock(30000);
    } catch (errLock) {}
    if (!hasLock) {
      return jsonOutput_({
        status: "error",
        httpCode: 503,
        message: "当前同时上传人数较多，表格写入繁忙，请稍候 3 秒后重试"
      });
    }

    try {
      var ss;
      try {
        ss = SpreadsheetApp.openById(sheetId);
      } catch (err) {
        var ssErr = (err && err.message) ? err.message : String(err);
        console.error(
          "无法打开谷歌表格 (ID: " + sheetId + ", deployer: " + (activeDeployerEmail || "unknown") +
          ", sa: " + (sa && sa.client_email ? sa.client_email : "none") + "): " + ssErr
        );
        return jsonOutput_({
          status: "error",
          message: "无法打开目标谷歌表格，请确认表格链接正确且已将 GAS 部署账号（或导入的 GCP 服务账号）添加为「共享 → 编辑器」"
        });
      }

      var sheet = null;
      if (sheetName !== "") {
        sheet = ss.getSheetByName(sheetName);
        if (!sheet) {
          try {
            sheet = ss.insertSheet(sheetName);
          } catch (errCreate) {
            console.error("无法创建工作表: " + errCreate.message);
            return jsonOutput_({
              status: "error",
              message: "找不到且无法创建指定工作表，请检查工作表名称与编辑权限"
            });
          }
        }
      } else {
        sheet = ss.getSheets().shift();
      }

      // 3. 路由写入
      if (layoutMode === "vertical") {
        writeVertical(sheet, category, dateStr, videoUrl, imageUrlForSheet,
                      downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance, optMetricsRow, metricsText);
      } else {
        writeHorizontal(sheet, category, dateStr, videoUrl, imageUrlForSheet,
                        downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance, optMetricsRow, metricsText);
      }
    } finally {
      if (hasLock) {
        try { lock.releaseLock(); } catch (errRel) {}
      }
    }

    return jsonOutput_({
      status: "success",
      message: "上传成功",
      version: "2.4.1",
      scriptVersion: "2.4.1",
      supportsMetricsRow: true,
      metricsRowWritten: optMetricsRow
    });

  } catch (error) {
    console.error("doPost 未捕获异常: " + (error && error.stack ? error.stack : String(error)));
    return jsonOutput_({ status: "error", message: "服务端处理失败，请检查 GAS 执行日志与配置" });
  }
}

// ============================================================
//  服务账号与可选白名单读取辅助函数
// ============================================================

function isIdAllowedByProperty_(propName, targetId) {
  var raw = PropertiesService.getScriptProperties().getProperty(propName);
  if (!raw || !String(raw).trim()) return true;
  var list = String(raw).split(",");
  for (var i = 0; i < list.length; i++) {
    var allowed = extractId(list[i]);
    if (allowed && allowed === targetId) return true;
  }
  return false;
}

function parseValidServiceAccount_(sa) {
  if (!sa) return null;
  var obj = sa;
  if (typeof sa === "string") {
    try { obj = JSON.parse(sa.trim()); } catch (e) { return null; }
  }
  if (
    obj &&
    typeof obj === "object" &&
    typeof obj.client_email === "string" &&
    typeof obj.private_key === "string" &&
    obj.client_email.trim() &&
    obj.private_key.indexOf("BEGIN") !== -1
  ) {
    return obj;
  }
  return null;
}

function getConfiguredServiceAccount_() {
  var raw = PropertiesService.getScriptProperties().getProperty("GCP_SERVICE_ACCOUNT_JSON");
  if (!raw || !String(raw).trim()) return null;
  return parseValidServiceAccount_(raw);
}

// ============================================================
//  Groq 后端中转处理（运行于 Google 服务器，绕过本地 VPN 出口风控）
// ============================================================

function handleGroqTestRelay_(data) {
  var groqKey = (data && typeof data.groqKey === "string") ? data.groqKey.trim() : "";
  if (!groqKey) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "缺少 groqKey" });
  }
  var resp = UrlFetchApp.fetch("https://api.groq.com/openai/v1/models", {
    method: "get",
    headers: {
      "Authorization": "Bearer " + groqKey,
      "User-Agent": GROQ_RELAY_UA_,
      "Accept": "application/json"
    },
    muteHttpExceptions: true
  });
  return buildGroqRelayResponse_(resp);
}

function handleGroqChatRelay_(data) {
  var groqKey = (data && typeof data.groqKey === "string") ? data.groqKey.trim() : "";
  if (!groqKey) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "缺少 groqKey" });
  }

  var rawPayload = (data && data.payload && typeof data.payload === "object") ? data.payload : {};
  var model = (typeof rawPayload.model === "string") ? rawPayload.model.trim() : "llama-3.1-8b-instant";
  if (!ALLOWED_GROQ_CHAT_MODELS_[model]) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "不允许的 Groq 对话模型" });
  }

  if (!Array.isArray(rawPayload.messages) || rawPayload.messages.length === 0 || rawPayload.messages.length > 20) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "对话消息列表无效" });
  }

  var cleanMessages = [];
  var totalChars = 0;
  for (var i = 0; i < rawPayload.messages.length; i++) {
    var msg = rawPayload.messages[i];
    if (!msg || typeof msg !== "object") continue;
    var role = String(msg.role || "");
    if (role !== "system" && role !== "user" && role !== "assistant") {
      return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "消息角色无效" });
    }
    var content = typeof msg.content === "string" ? msg.content : "";
    totalChars += content.length;
    if (totalChars > 40000) {
      return jsonOutput_({ status: "error", httpCode: 413, ok: false, message: "单次翻译文本超出上限" });
    }
    cleanMessages.push({ role: role, content: content });
  }
  if (cleanMessages.length === 0) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "对话消息为空" });
  }

  var temp = Number(rawPayload.temperature);
  if (isNaN(temp) || temp < 0 || temp > 1) temp = 0.2;

  var maxTokens = parseInt(rawPayload.max_tokens, 10);
  if (isNaN(maxTokens) || maxTokens < 1) maxTokens = 2048;
  if (maxTokens > 4096) maxTokens = 4096;

  var cleanPayload = {
    model: model,
    messages: cleanMessages,
    temperature: temp,
    max_tokens: maxTokens
  };

  var resp = UrlFetchApp.fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "post",
    contentType: "application/json",
    headers: {
      "Authorization": "Bearer " + groqKey,
      "User-Agent": GROQ_RELAY_UA_,
      "Accept": "application/json"
    },
    payload: JSON.stringify(cleanPayload),
    muteHttpExceptions: true
  });
  return buildGroqRelayResponse_(resp);
}

function handleGroqTranscribeRelay_(data) {
  var groqKey = (data && typeof data.groqKey === "string") ? data.groqKey.trim() : "";
  if (!groqKey) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "缺少 groqKey" });
  }
  var audioBase64 = (data && typeof data.audioBase64 === "string") ? data.audioBase64 : "";
  if (audioBase64.indexOf("base64,") !== -1) {
    audioBase64 = audioBase64.split("base64,").pop();
  }
  if (!audioBase64) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "音频数据为空" });
  }

  var rawMime = (data.mimeType && typeof data.mimeType === "string") ? data.mimeType.split(";")[0].trim().toLowerCase() : "audio/webm";
  var mimeType = ALLOWED_AUDIO_MIMES_[rawMime] ? rawMime : "audio/webm";
  var ext = ALLOWED_AUDIO_MIMES_[mimeType];

  var model = (data.model && typeof data.model === "string") ? data.model.trim() : "whisper-large-v3";
  if (!ALLOWED_GROQ_WHISPER_MODELS_[model]) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "不允许的 Whisper 模型" });
  }

  var audioBytes;
  try {
    audioBytes = Utilities.base64Decode(audioBase64);
  } catch (abErr) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "音频 Base64 数据无效" });
  }
  if (!audioBytes || audioBytes.length === 0) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "音频解码为空" });
  }
  if (audioBytes.length > MAX_AUDIO_DECODED_BYTES_) {
    return jsonOutput_({ status: "error", httpCode: 413, ok: false, message: "单段音频超过 24.5MB 上限" });
  }

  var audioBlob = Utilities.newBlob(audioBytes, mimeType, "video_audio." + ext);

  var resp = UrlFetchApp.fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "post",
    headers: {
      "Authorization": "Bearer " + groqKey,
      "User-Agent": GROQ_RELAY_UA_,
      "Accept": "application/json"
    },
    payload: {
      file: audioBlob,
      model: model,
      response_format: "verbose_json",
      temperature: "0"
    },
    muteHttpExceptions: true
  });
  return buildGroqRelayResponse_(resp);
}

// ============================================================
//  Google Gemini & NVIDIA NIM 后端中转（解决 VPN 封控与地区限制）
// ============================================================

var VERTEX_EXPRESS_BASE_ = "https://aiplatform.googleapis.com/v1/publishers/google/models";
var VERTEX_EXPRESS_PROBE_MODELS_ = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-4-hydrogen",
  "gemini-3.1-flash-lite"
];

function isGoogleAqKey_(key) {
  return /^AQ\.[0-9A-Za-z._=-]{20,}$/.test(String(key || "").trim());
}

function isVertexExpressKey_(key) {
  return isGoogleAqKey_(key);
}

function isGoogleEndpointMismatchResp_(httpCode, rawText) {
  if (httpCode !== 401 && httpCode !== 403 && httpCode !== 400) return false;
  var lower = String(rawText || "").toLowerCase();
  if (lower.indexOf("location is not supported") !== -1 || lower.indexOf("user location") !== -1) return false;
  return (
    lower.indexOf("has not been used in project") !== -1 ||
    lower.indexOf("service_disabled") !== -1 ||
    lower.indexOf("is disabled") !== -1 ||
    lower.indexOf("api_key_service_blocked") !== -1 ||
    lower.indexOf("access_token_type_unsupported") !== -1 ||
    lower.indexOf("api keys are not supported") !== -1 ||
    lower.indexOf("invalid authentication credentials") !== -1 ||
    lower.indexOf("request had invalid authentication") !== -1 ||
    lower.indexOf("aiplatform.googleapis.com") !== -1 ||
    lower.indexOf("generativelanguage.googleapis.com") !== -1 ||
    (httpCode === 401 && lower.indexOf("unauthenticated") !== -1) ||
    (httpCode === 403 && lower.indexOf("permission_denied") !== -1)
  );
}

function probeVertexExpressModelsRelay_(geminiKey) {
  var reqs = [];
  for (var idx = 0; idx < VERTEX_EXPRESS_PROBE_MODELS_.length; idx++) {
    var m = VERTEX_EXPRESS_PROBE_MODELS_[idx];
    var tc = m.indexOf("lite") !== -1 ? { thinkingLevel: "MINIMAL" } : { thinkingLevel: "LOW" };
    reqs.push({
      url: VERTEX_EXPRESS_BASE_ + "/" + encodeURIComponent(m) + ":generateContent",
      method: "post",
      contentType: "application/json",
      headers: {
        "x-goog-api-key": geminiKey,
        "Accept": "application/json"
      },
      payload: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { maxOutputTokens: 4, thinkingConfig: tc }
      }),
      muteHttpExceptions: true
    });
  }

  var resps = [];
  if (typeof UrlFetchApp.fetchAll === "function") {
    try {
      resps = UrlFetchApp.fetchAll(reqs);
    } catch (eAll) {
      resps = [];
    }
  }
  if (resps.length === 0) {
    for (var i = 0; i < reqs.length; i++) {
      try {
        var singleResp = UrlFetchApp.fetch(reqs[i].url, reqs[i]);
        resps.push(singleResp);
        var sc = singleResp.getResponseCode();
        if (sc >= 200 && sc < 300) break;
        if (sc === 401 || sc === 403) break;
      } catch (eSingle) {
        resps.push(null);
      }
    }
  }

  var okModels = [];
  var lastResp = null;
  for (var j = 0; j < resps.length; j++) {
    var r = resps[j];
    if (!r) continue;
    lastResp = r;
    var code = r.getResponseCode();
    if (code >= 200 && code < 300) {
      okModels.push({
        name: "models/" + VERTEX_EXPRESS_PROBE_MODELS_[j],
        supportedGenerationMethods: ["generateContent"]
      });
    }
  }
  return { okModels: okModels, lastResp: lastResp };
}

function buildGeminiRelayResponse_(resp, endpointUsed) {
  var httpCode = resp.getResponseCode();
  var text = resp.getContentText() || "";
  var parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {}
  var ok = (httpCode >= 200 && httpCode < 300);
  return jsonOutput_({
    status: ok ? "success" : "error",
    ok: ok,
    httpCode: httpCode,
    relayVersion: "2.4.1",
    endpointUsed: endpointUsed || "studio",
    data: parsed,
    raw: parsed ? "" : text.substring(0, 300)
  });
}

function handleGeminiTestRelay_(data) {
  var geminiKey = (data && typeof data.geminiKey === "string") ? data.geminiKey.trim() : "";
  if (!geminiKey) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "缺少 geminiKey" });
  }
  var reqEp = (data && (data.endpoint === "studio" || data.endpoint === "vertex")) ? data.endpoint : "";

  if (reqEp === "vertex") {
    var vp = probeVertexExpressModelsRelay_(geminiKey);
    if (vp.okModels.length > 0) {
      return jsonOutput_({ status: "success", relayVersion: "2.4.1", endpointUsed: "vertex", httpCode: 200, ok: true, data: { models: vp.okModels } });
    }
    return vp.lastResp
      ? buildGeminiRelayResponse_(vp.lastResp, "vertex")
      : jsonOutput_({ status: "error", relayVersion: "2.4.1", endpointUsed: "vertex", httpCode: 404, ok: false, message: "未探测到可用 Vertex Express 模型" });
  }

  // 所有 Key（含新版 Google AI Studio AQ. Key）默认一律优先探测 generativelanguage.googleapis.com
  var resp = UrlFetchApp.fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100", {
    method: "get",
    headers: {
      "x-goog-api-key": geminiKey,
      "Accept": "application/json"
    },
    muteHttpExceptions: true
  });
  var code = resp.getResponseCode();
  if (code >= 200 && code < 300) {
    return buildGeminiRelayResponse_(resp, "studio");
  }
  if (!reqEp && isGoogleAqKey_(geminiKey) && isGoogleEndpointMismatchResp_(code, resp.getContentText() || "")) {
    var fallbackProbe = probeVertexExpressModelsRelay_(geminiKey);
    if (fallbackProbe.okModels.length > 0) {
      return jsonOutput_({ status: "success", relayVersion: "2.4.1", endpointUsed: "vertex", httpCode: 200, ok: true, data: { models: fallbackProbe.okModels } });
    }
  }
  return buildGeminiRelayResponse_(resp, "studio");
}

function handleGeminiGenerateRelay_(data) {
  var geminiKey = (data && typeof data.geminiKey === "string") ? data.geminiKey.trim() : "";
  if (!geminiKey) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "缺少 geminiKey" });
  }
  var rawModel = (data && typeof data.model === "string") ? data.model.trim() : "";
  rawModel = rawModel.replace(/^models\//i, "");
  if (!/^gemini-[a-zA-Z0-9._-]{1,73}$/i.test(rawModel) || rawModel.indexOf("..") !== -1) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "不支持的 Gemini 模型名称" });
  }
  var payload = (data && data.payload && typeof data.payload === "object" && !Array.isArray(data.payload))
    ? data.payload
    : null;
  if (!payload || !Array.isArray(payload.contents) || payload.contents.length === 0 || payload.contents.length > 4) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "Gemini 请求内容无效" });
  }

  // 严格按白名单重构 Gemini 请求体（禁止透传 tools / codeExecution 等任意字段）
  var cleanContents = [];
  var totalTextChars = 0;
  var totalInlineChars = 0;
  for (var i = 0; i < payload.contents.length; i++) {
    var turn = payload.contents[i];
    if (!turn || typeof turn !== "object" || !Array.isArray(turn.parts) || turn.parts.length === 0 || turn.parts.length > 8) {
      return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "Gemini 消息片段结构无效" });
    }
    var role = (turn.role === "model") ? "model" : "user";
    var cleanParts = [];
    for (var j = 0; j < turn.parts.length; j++) {
      var part = turn.parts[j];
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string") {
        totalTextChars += part.text.length;
        if (totalTextChars > MAX_GEMINI_TEXT_CHARS_) {
          return jsonOutput_({ status: "error", httpCode: 413, ok: false, message: "Gemini 文本内容超过长度上限" });
        }
        cleanParts.push({ text: part.text });
      } else if (part.inlineData && typeof part.inlineData === "object") {
        var mime = String(part.inlineData.mimeType || "").trim().toLowerCase();
        var b64  = typeof part.inlineData.data === "string" ? part.inlineData.data.trim() : "";
        if (!ALLOWED_GEMINI_INLINE_MIMES_[mime] || !b64) {
          return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "Gemini 内联媒体类型不受支持" });
        }
        totalInlineChars += b64.length;
        if (totalInlineChars > MAX_GEMINI_INLINE_B64_CHARS_) {
          return jsonOutput_({ status: "error", httpCode: 413, ok: false, message: "Gemini 媒体体积超过上限" });
        }
        cleanParts.push({ inlineData: { mimeType: mime, data: b64 } });
      }
    }
    if (cleanParts.length === 0) {
      return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "Gemini 消息片段为空" });
    }
    cleanContents.push({ role: role, parts: cleanParts });
  }

  var cleanPayload = { contents: cleanContents };
  if (payload.generationConfig && typeof payload.generationConfig === "object" && !Array.isArray(payload.generationConfig)) {
    var gc = payload.generationConfig;
    var cleanGc = {};
    if (gc.temperature !== undefined) {
      var gTemp = Number(gc.temperature);
      if (!isNaN(gTemp) && gTemp >= 0 && gTemp <= 2) cleanGc.temperature = gTemp;
    }
    if (gc.maxOutputTokens !== undefined) {
      var gMax = parseInt(gc.maxOutputTokens, 10);
      if (!isNaN(gMax) && gMax >= 1) cleanGc.maxOutputTokens = Math.min(gMax, 8192);
    }
    if (gc.responseMimeType === "application/json" || gc.responseMimeType === "text/plain") {
      cleanGc.responseMimeType = gc.responseMimeType;
    }
    if (gc.thinkingConfig && typeof gc.thinkingConfig === "object" && !Array.isArray(gc.thinkingConfig)) {
      var cleanTc = {};
      if (typeof gc.thinkingConfig.thinkingLevel === "string") {
        var lvl = gc.thinkingConfig.thinkingLevel.trim().toUpperCase();
        if (lvl === "MINIMAL" || lvl === "LOW" || lvl === "MEDIUM" || lvl === "HIGH" || lvl === "XHIGH") {
          cleanTc.thinkingLevel = lvl;
        }
      }
      if (gc.thinkingConfig.thinkingBudget !== undefined) {
        var gBudget = parseInt(gc.thinkingConfig.thinkingBudget, 10);
        if (!isNaN(gBudget) && gBudget >= 0 && gBudget <= 24576) {
          cleanTc.thinkingBudget = gBudget;
        }
      }
      if (Object.keys(cleanTc).length > 0) {
        cleanGc.thinkingConfig = cleanTc;
      }
    }
    if (Object.keys(cleanGc).length > 0) {
      cleanPayload.generationConfig = cleanGc;
    }
  }

  var reqEp = (data && (data.endpoint === "studio" || data.endpoint === "vertex")) ? data.endpoint : "";
  var studioUrl = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(rawModel) + ":generateContent";
  var vertexUrl = VERTEX_EXPRESS_BASE_ + "/" + encodeURIComponent(rawModel) + ":generateContent";
  var fetchOpts = {
    method: "post",
    contentType: "application/json",
    headers: {
      "x-goog-api-key": geminiKey,
      "Accept": "application/json"
    },
    payload: JSON.stringify(cleanPayload),
    muteHttpExceptions: true
  };

  if (reqEp === "vertex") {
    var vResp = UrlFetchApp.fetch(vertexUrl, fetchOpts);
    return buildGeminiRelayResponse_(vResp, "vertex");
  }

  var sResp = UrlFetchApp.fetch(studioUrl, fetchOpts);
  var sCode = sResp.getResponseCode();
  if (sCode >= 200 && sCode < 300) {
    return buildGeminiRelayResponse_(sResp, "studio");
  }
  if (!reqEp && isGoogleAqKey_(geminiKey) && isGoogleEndpointMismatchResp_(sCode, sResp.getContentText() || "")) {
    var altResp = UrlFetchApp.fetch(vertexUrl, fetchOpts);
    if (altResp.getResponseCode() >= 200 && altResp.getResponseCode() < 300) {
      return buildGeminiRelayResponse_(altResp, "vertex");
    }
  }
  return buildGeminiRelayResponse_(sResp, "studio");
}

function handleNvidiaTestRelay_(data) {
  var nvidiaKey = (data && typeof data.nvidiaKey === "string") ? data.nvidiaKey.trim() : "";
  if (!nvidiaKey) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "缺少 nvidiaKey" });
  }
  var resp = UrlFetchApp.fetch("https://integrate.api.nvidia.com/v1/models", {
    method: "get",
    headers: {
      "Authorization": "Bearer " + nvidiaKey,
      "Accept": "application/json"
    },
    muteHttpExceptions: true
  });
  return buildGroqRelayResponse_(resp);
}

function handleNvidiaChatRelay_(data) {
  var nvidiaKey = (data && typeof data.nvidiaKey === "string") ? data.nvidiaKey.trim() : "";
  if (!nvidiaKey) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "缺少 nvidiaKey" });
  }
  var rawPayload = (data && data.payload && typeof data.payload === "object") ? data.payload : {};
  var model = (typeof rawPayload.model === "string") ? rawPayload.model.trim() : "meta/llama-4-scout-17b-16e-instruct";
  if (!ALLOWED_NVIDIA_MODELS_[model]) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "不支持的 NVIDIA 模型名称" });
  }
  if (!Array.isArray(rawPayload.messages) || rawPayload.messages.length === 0 || rawPayload.messages.length > 20) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "对话消息列表无效" });
  }
  var cleanMessages = [];
  var totalChars = 0;
  for (var i = 0; i < rawPayload.messages.length; i++) {
    var msg = rawPayload.messages[i];
    if (!msg || typeof msg !== "object") continue;
    var role = String(msg.role || "");
    if (role !== "system" && role !== "user" && role !== "assistant") {
      return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "消息角色无效" });
    }
    var content = typeof msg.content === "string" ? msg.content : "";
    totalChars += content.length;
    if (totalChars > 40000) {
      return jsonOutput_({ status: "error", httpCode: 413, ok: false, message: "单次翻译文本超出上限" });
    }
    cleanMessages.push({ role: role, content: content });
  }
  if (cleanMessages.length === 0) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "对话消息为空" });
  }

  var temp = Number(rawPayload.temperature);
  if (isNaN(temp) || temp < 0 || temp > 1) temp = 0.2;
  var maxTokens = parseInt(rawPayload.max_tokens, 10);
  if (isNaN(maxTokens) || maxTokens < 1) maxTokens = 2048;
  if (maxTokens > 4096) maxTokens = 4096;

  var cleanPayload = {
    model: model,
    messages: cleanMessages,
    temperature: temp,
    max_tokens: maxTokens
  };

  var resp = UrlFetchApp.fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
    method: "post",
    contentType: "application/json",
    headers: {
      "Authorization": "Bearer " + nvidiaKey,
      "Accept": "application/json"
    },
    payload: JSON.stringify(cleanPayload),
    muteHttpExceptions: true
  });
  return buildGroqRelayResponse_(resp);
}

function buildGroqRelayResponse_(resp) {
  var httpCode = resp.getResponseCode();
  var text = resp.getContentText() || "";
  var parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {}
  var ok = (httpCode >= 200 && httpCode < 300);
  return jsonOutput_({
    status: ok ? "success" : "error",
    ok: ok,
    httpCode: httpCode,
    relayVersion: "2.4.1",
    data: parsed,
    raw: parsed ? "" : text.substring(0, 300)
  });
}

function jsonOutput_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================
//  输入清洗、防注入与重要度样式辅助函数
// ============================================================

function sanitizeDateStr_(val) {
  var s = String(val == null ? "" : val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
}

function sanitizeNameSegment_(val, maxLen) {
  return String(val == null ? "" : val).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "").slice(0, maxLen || 40);
}

function sanitizeFolderName_(val) {
  var clean = String(val == null ? "" : val)
    .replace(/[\r\n\t\x00-\x1f\\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return clean || "截图";
}

function sanitizeHttpUrl_(val) {
  var s = String(val == null ? "" : val).trim();
  if (!s) return "";
  if (/[\r\n\t\x00-\x1f]/.test(s)) return "";
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(s)) return "";
  return s.slice(0, 2048);
}

// 防 Google Sheets / CSV 导出到 Excel 的公式注入
function sanitizePlainCellText_(val) {
  var s = String(val == null ? "" : val);
  if (/^[=+\-@\t\r]/.test(s)) {
    return " " + s;
  }
  return s;
}

// Google Drive API 查询字符串严格转义（必须先转义反斜杠 \，再转义单引号 '）
function escapeDriveQueryStr_(val) {
  return String(val == null ? "" : val)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'");
}

function normalizeCategoryKey_(val) {
  var s = String(val == null ? "" : val).trim();
  if (!s) return "";
  var m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) {
    var y = m[1];
    var mo = ("0" + m[2]).slice(-2);
    var d = ("0" + m[3]).slice(-2);
    return y + "-" + mo + "-" + d;
  }
  return s;
}

function normalizeImportance_(val) {
  var s = String(val || "normal").toLowerCase().trim();
  if (s === "mustsee" || s === "must_see" || s === "必看") return "mustsee";
  if (s === "important" || s === "重要") return "important";
  return "normal";
}

function escapeFormulaStr_(val) {
  return String(val == null ? "" : val)
    .replace(/[\r\n\t\x00-\x1f]/g, "")
    .replace(/"/g, '""');
}

function scanHorizontalCategoryMap_(sheet) {
  var realMap = {};
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return realMap;
  var colA = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
  for (var i = 0; i < colA.length; i++) {
    var norm = normalizeCategoryKey_(colA[i][0]);
    if (norm && realMap[norm] === undefined) {
      realMap[norm] = i + 2;
    }
  }
  return realMap;
}

function applyCardStyle_(cardRange, dateCell, dateStr, importance) {
  cardRange
    .setBackground(null)
    .setBorder(false, false, false, false, false, false)
    .setFontColor("#000000")
    .setFontWeight("normal")
    .setFontSize(10)
    .setWrap(false)
    .setNumberFormat("General");

  if (importance === "important") {
    cardRange
      .setBackground("#fff8d6")
      .setBorder(true, true, true, true, false, false, "#f59e0b", SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
    dateCell
      .setNumberFormat("@")
      .setValue("⭐ " + dateStr)
      .setBackground("#ffe082")
      .setFontColor("#78350f")
      .setFontWeight("bold");
  } else if (importance === "mustsee") {
    cardRange
      .setBackground("#ffebee")
      .setBorder(true, true, true, true, false, false, "#e53935", SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
    dateCell
      .setNumberFormat("@")
      .setValue("🔥 " + dateStr)
      .setBackground("#ffab91")
      .setFontColor("#7f1d1d")
      .setFontWeight("bold");
  } else {
    dateCell
      .setNumberFormat("@")
      .setValue(dateStr)
      .setBackground(null)
      .setFontColor("#000000")
      .setFontWeight("bold");
  }
}

function writePreviewCell_(cell, safeVideoUrl, safeImgUrl) {
  if (safeVideoUrl) {
    cell.setFormula('=HYPERLINK("' + safeVideoUrl + '",IMAGE("' + safeImgUrl + '"))');
  } else {
    cell.setFormula('=IMAGE("' + safeImgUrl + '")');
  }
}

function applyHorizontalRowHeights_(sheet, startRow, useMetricsRow, optDownload, optFolder, optNotes, optUrl, includeSpacer) {
  var rowOffset = 0;
  sheet.setRowHeight(startRow + rowOffset, 26);  rowOffset++;
  sheet.setRowHeight(startRow + rowOffset, 160); rowOffset++;
  if (useMetricsRow) { sheet.setRowHeight(startRow + rowOffset, 38); rowOffset++; }
  if (optDownload)   { sheet.setRowHeight(startRow + rowOffset, 25); rowOffset++; }
  if (optFolder)     { sheet.setRowHeight(startRow + rowOffset, 25); rowOffset++; }
  if (optNotes)      { sheet.setRowHeight(startRow + rowOffset, 80); rowOffset++; }
  if (optUrl)        { sheet.setRowHeight(startRow + rowOffset, 25); rowOffset++; }
  if (includeSpacer) { sheet.setRowHeight(startRow + rowOffset, 16); }
}

// ── 横排写入（支持中途开关互动独立行无损扩容/防残留）────────────────
function writeHorizontal(sheet, category, dateStr, videoUrl, imageUrlForSheet,
                         downloadUrl, folderUrl, notes,
                         optDownload, optFolder, optNotes, optUrl, importance, optMetricsRow, metricsText) {

  var useMetricsRow = (optMetricsRow === true);
  var TRACK_ROWS = 2 + (useMetricsRow ? 1 : 0) + (optDownload ? 1 : 0) + (optFolder ? 1 : 0) + (optNotes ? 1 : 0) + (optUrl ? 1 : 0);
  var normCategory = normalizeCategoryKey_(category);

  var realMap = scanHorizontalCategoryMap_(sheet);
  var INDEX_CELL = sheet.getRange(1, 1);
  var R;

  if (realMap[normCategory] !== undefined) {
    R = realMap[normCategory];

    // 探测该分类当前实际占用的行跨度（到下一个分类之前，留出 1 行空白分隔行）
    var nextCatRow = -1;
    Object.keys(realMap).forEach(function(k) {
      var kr = realMap[k];
      if (kr > R && (nextCatRow === -1 || kr < nextCatRow)) {
        nextCatRow = kr;
      }
    });
    var existingSpan;
    if (nextCatRow !== -1) {
      existingSpan = Math.max(1, nextCatRow - R - 1);
    } else {
      var lastSheetRow = Math.max(sheet.getLastRow(), R + TRACK_ROWS - 1);
      existingSpan = Math.max(1, lastSheetRow - R + 1);
    }

    // 若新开关组合使卡片行数增加（如中途开启「互动独立一行」），先安全插行扩容，绝不覆盖下方分类
    if (TRACK_ROWS > existingSpan) {
      var extraRows = TRACK_ROWS - existingSpan;
      if (nextCatRow !== -1) {
        sheet.insertRowsAfter(R + existingSpan - 1, extraRows);
        var clrCols = Math.max(sheet.getLastColumn(), 4);
        sheet.getRange(R + existingSpan, 1, extraRows, clrCols)
          .setBackground(null)
          .setBorder(false, false, false, false, false, false)
          .setFontColor("#000000")
          .setFontWeight("normal")
          .setFontSize(10);
        Object.keys(realMap).forEach(function(cat) {
          if (realMap[cat] > R) realMap[cat] = realMap[cat] + extraRows;
        });
      }
      existingSpan = TRACK_ROWS;
    }

    // 按完整槽位高度整体右移（即使关掉开关缩行也不会在 D 列残留上一张图的链接）
    var shiftRows = Math.max(existingSpan, TRACK_ROWS);
    sheet.getRange(R, 4, shiftRows, 1).insertCells(SpreadsheetApp.Dimension.COLUMNS);
    if (shiftRows > TRACK_ROWS) {
      sheet.getRange(R + TRACK_ROWS, 4, shiftRows - TRACK_ROWS, 1)
        .clearContent()
        .setBackground(null)
        .setBorder(false, false, false, false, false, false);
    }
    applyHorizontalRowHeights_(sheet, R, useMetricsRow, optDownload, optFolder, optNotes, optUrl, nextCatRow !== -1);
  } else {
    var catHeight = TRACK_ROWS + 1;
    var hasExistingData = (sheet.getLastRow() >= 2);

    if (hasExistingData) {
      sheet.insertRows(2, catHeight);
      var clearCols = Math.max(sheet.getLastColumn(), 4);
      sheet.getRange(2, 1, catHeight, clearCols)
        .setBackground(null)
        .setBorder(false, false, false, false, false, false)
        .setFontColor("#000000")
        .setFontWeight("normal")
        .setFontSize(10);

      Object.keys(realMap).forEach(function(cat) {
        realMap[cat] = realMap[cat] + catHeight;
      });
    }
    R = 2;

    sheet.getRange(R, 1)
      .setNumberFormat("@")
      .setValue(String(category))
      .setFontSize(10)
      .setFontWeight("bold")
      .setFontColor("#000000")
      .setBackground(null);

    applyHorizontalRowHeights_(sheet, R, useMetricsRow, optDownload, optFolder, optNotes, optUrl, true);
    realMap[normCategory] = R;
  }

  try { sheet.setColumnWidth(4, 240); } catch (eW) {}
  saveIndex(INDEX_CELL, realMap);

  writeCard(sheet, R, 4, TRACK_ROWS, dateStr, videoUrl, imageUrlForSheet,
            downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance, useMetricsRow, metricsText || "");
}

// ── 竖排写入（支持中途开关扩容/防残留 + 保持历史缩略图 160px 行高）──
function writeVertical(sheet, category, dateStr, videoUrl, imageUrlForSheet,
                       downloadUrl, folderUrl, notes,
                       optDownload, optFolder, optNotes, optUrl, importance, optMetricsRow, metricsText) {

  var useMetricsRow = (optMetricsRow === true);
  var TRACK_COLS = 2 + (useMetricsRow ? 1 : 0) + (optDownload ? 1 : 0) + (optFolder ? 1 : 0) + (optNotes ? 1 : 0) + (optUrl ? 1 : 0);
  var normCategory = normalizeCategoryKey_(category);

  var lastCol  = Math.max(sheet.getLastColumn(), 1);
  var row1vals = sheet.getRange(1, 1, 1, lastCol).getDisplayValues()[0];
  var catCols = [];
  var foundIdx = -1;
  for (var i = 0; i < row1vals.length; i++) {
    var normV = normalizeCategoryKey_(row1vals[i]);
    if (normV) {
      catCols.push(i + 1);
      if (normV === normCategory && foundIdx === -1) {
        foundIdx = catCols.length - 1;
      }
    }
  }

  var C;
  if (foundIdx !== -1) {
    C = catCols[foundIdx];
    var nextCatCol = (foundIdx + 1 < catCols.length) ? catCols[foundIdx + 1] : -1;
    var existingSpan = nextCatCol !== -1 ? Math.max(1, nextCatCol - C - 1) : Math.max(TRACK_COLS, lastCol - C + 1);

    if (nextCatCol !== -1 && TRACK_COLS > existingSpan) {
      var extraCols = TRACK_COLS - existingSpan;
      sheet.insertColumnsAfter(C + existingSpan - 1, extraCols);
      existingSpan = TRACK_COLS;
    }

    var shiftCols = Math.max(existingSpan, TRACK_COLS);
    sheet.getRange(2, C, 1, shiftCols).insertCells(SpreadsheetApp.Dimension.ROWS);
    if (shiftCols > TRACK_COLS) {
      sheet.getRange(2, C + TRACK_COLS, 1, shiftCols - TRACK_COLS)
        .clearContent()
        .setBackground(null)
        .setBorder(false, false, false, false, false, false);
    }
  } else {
    if (catCols.length > 0) {
      var prevStart = catCols[catCols.length - 1];
      C = Math.max(lastCol + 2, prevStart + TRACK_COLS + 1);
    } else {
      C = 1;
    }
    sheet.getRange(1, C)
      .setNumberFormat("@")
      .setValue(String(category))
      .setFontSize(10)
      .setFontWeight("bold");
  }

  var colOffset = 0;
  sheet.setColumnWidth(C + colOffset, 105); colOffset++;
  sheet.setColumnWidth(C + colOffset, 160); colOffset++;
  if (useMetricsRow) { sheet.setColumnWidth(C + colOffset, 190); colOffset++; }
  if (optDownload)   { sheet.setColumnWidth(C + colOffset, 110); colOffset++; }
  if (optFolder)     { sheet.setColumnWidth(C + colOffset, 110); colOffset++; }
  if (optNotes)      { sheet.setColumnWidth(C + colOffset, 240); colOffset++; }
  if (optUrl)        { sheet.setColumnWidth(C + colOffset, 110); colOffset++; }

  // 保持竖排所有历史图片行（第 2 行起）均为 160px，彻底修复插入下移后旧缩略图被压扁成 21px
  var totalDataRows = Math.max(1, sheet.getLastRow() - 1);
  if (typeof sheet.setRowHeights === "function") {
    sheet.setRowHeights(2, totalDataRows, 160);
  } else {
    for (var rr = 2; rr < 2 + totalDataRows; rr++) sheet.setRowHeight(rr, 160);
  }

  writeRow(sheet, 2, C, TRACK_COLS, dateStr, videoUrl, imageUrlForSheet,
           downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance, useMetricsRow, metricsText || "");
}

// ── 横排：写一列多行 ──────────────────────────────────────────
function writeCard(sheet, startRow, col, trackRows, dateStr, videoUrl, imageUrlForSheet,
                   downloadUrl, folderUrl, notes,
                   optDownload, optFolder, optNotes, optUrl, importance, optMetricsRow, metricsText) {
  var cardRange = sheet.getRange(startRow, col, trackRows, 1);
  var dateCell  = sheet.getRange(startRow, col);
  applyCardStyle_(cardRange, dateCell, dateStr, importance);

  var safeVideoUrl = escapeFormulaStr_(videoUrl);
  var safeImgUrl   = escapeFormulaStr_(imageUrlForSheet);
  var safeDlUrl    = escapeFormulaStr_(downloadUrl);
  var safeFldUrl   = escapeFormulaStr_(folderUrl);

  var row = startRow + 1;
  writePreviewCell_(sheet.getRange(row, col), safeVideoUrl, safeImgUrl); row++;
  if (optMetricsRow) {
    sheet.getRange(row, col)
      .setNumberFormat("@")
      .setValue(metricsText || "（未识别到互动数据）")
      .setWrap(true)
      .setVerticalAlignment("middle");
    row++;
  }
  if (optDownload) { sheet.getRange(row, col).setFormula('=HYPERLINK("' + safeDlUrl + '","📥 下载图片")'); row++; }
  if (optFolder)   { sheet.getRange(row, col).setFormula('=HYPERLINK("' + safeFldUrl + '","📂 打开位置")'); row++; }
  if (optNotes)    {
    sheet.getRange(row, col)
      .setNumberFormat("@")
      .setValue(notes)
      .setWrap(true)
      .setVerticalAlignment("top");
    row++;
  }
  if (optUrl) {
    if (safeVideoUrl) {
      sheet.getRange(row, col).setFormula('=HYPERLINK("' + safeVideoUrl + '","🔗 来源链接")');
    } else {
      sheet.getRange(row, col).setNumberFormat("@").setValue("（无有效来源链接）");
    }
  }
}

// ── 竖排：写一行多列 ──────────────────────────────────────────
function writeRow(sheet, row, startCol, trackCols, dateStr, videoUrl, imageUrlForSheet,
                  downloadUrl, folderUrl, notes,
                  optDownload, optFolder, optNotes, optUrl, importance, optMetricsRow, metricsText) {
  var cardRange = sheet.getRange(row, startCol, 1, trackCols);
  var dateCell  = sheet.getRange(row, startCol);
  applyCardStyle_(cardRange, dateCell, dateStr, importance);

  var safeVideoUrl = escapeFormulaStr_(videoUrl);
  var safeImgUrl   = escapeFormulaStr_(imageUrlForSheet);
  var safeDlUrl    = escapeFormulaStr_(downloadUrl);
  var safeFldUrl   = escapeFormulaStr_(folderUrl);

  var col = startCol + 1;
  writePreviewCell_(sheet.getRange(row, col), safeVideoUrl, safeImgUrl); col++;
  if (optMetricsRow) {
    sheet.getRange(row, col)
      .setNumberFormat("@")
      .setValue(metricsText || "（未识别到互动数据）")
      .setWrap(true)
      .setVerticalAlignment("middle");
    col++;
  }
  if (optDownload) { sheet.getRange(row, col).setFormula('=HYPERLINK("' + safeDlUrl + '","📥 下载图片")'); col++; }
  if (optFolder)   { sheet.getRange(row, col).setFormula('=HYPERLINK("' + safeFldUrl + '","📂 打开位置")'); col++; }
  if (optNotes)    {
    sheet.getRange(row, col)
      .setNumberFormat("@")
      .setValue(notes)
      .setWrap(true)
      .setVerticalAlignment("top");
    col++;
  }
  if (optUrl) {
    if (safeVideoUrl) {
      sheet.getRange(row, col).setFormula('=HYPERLINK("' + safeVideoUrl + '","🔗 来源链接")');
    } else {
      sheet.getRange(row, col).setNumberFormat("@").setValue("（无有效来源链接）");
    }
  }
}

function saveIndex(cell, indexMap) {
  var lines = [];
  Object.keys(indexMap).forEach(function(key) { lines.push(key + "|" + indexMap[key]); });
  cell.setNumberFormat("@").setValue(lines.join("\n")).setFontColor("#ffffff").setFontSize(7);
}

// ── 严格 Google Drive / Sheets ID 与 resourcekey 提取 ─────────
function extractId(input) {
  if (!input || typeof input !== "string") return "";
  var trimmed = input.trim();
  var candidate = "";
  if (trimmed.indexOf("http") === 0) {
    // 1. 优先精准匹配常见 Google Drive / Sheets 链接格式
    var directPatterns = [
      /\/folders\/([a-zA-Z0-9_-]{10,120})/,
      /\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,120})/,
      /\/file\/d\/([a-zA-Z0-9_-]{10,120})/,
      /\/d\/([a-zA-Z0-9_-]{10,120})/,
      /[?&]id=([a-zA-Z0-9_-]{10,120})/
    ];
    for (var p = 0; p < directPatterns.length; p++) {
      var m = trimmed.match(directPatterns[p]);
      if (m && m[1]) {
        candidate = m[1];
        break;
      }
    }
    // 2. 兜底扫描路径段
    if (!candidate) {
      var parts = trimmed.split("/");
      for (var i = 0; i < parts.length; i++) {
        var clean = parts[i].split("?").shift().split("#").shift();
        if (/^[a-zA-Z0-9_-]{15,120}$/.test(clean)) {
          candidate = clean;
        }
      }
    }
  } else {
    candidate = trimmed.split("?").shift().split("#").shift();
  }
  return /^[a-zA-Z0-9_-]{10,120}$/.test(candidate) ? candidate : "";
}

function extractResourceKey_(input) {
  if (!input || typeof input !== "string") return "";
  var m = input.match(/[?&]resourcekey=([a-zA-Z0-9_-]+)/i);
  return (m && m[1]) ? m[1] : "";
}

function probeDriveFolderWithToken_(folderId, token, resourceKey) {
  var safeId = extractId(folderId);
  if (!safeId || !token) return { ok: false, error: "参数无效" };
  var url = "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(safeId) +
    "?supportsAllDrives=true&fields=id,name,mimeType";
  var headers = { "Authorization": "Bearer " + token };
  if (resourceKey) {
    headers["X-Goog-Drive-Resource-Keys"] = safeId + "/" + resourceKey;
  }
  var res = UrlFetchApp.fetch(url, {
    method: "get",
    headers: headers,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var text = res.getContentText() || "";
  var json = null;
  try { json = JSON.parse(text); } catch (e) {}
  if (code >= 200 && code < 300 && json && json.id) {
    return { ok: true, id: json.id, name: json.name || "", mimeType: json.mimeType || "" };
  }
  var msg = (json && json.error && json.error.message) ? json.error.message : ("HTTP " + code);
  return { ok: false, error: msg };
}

// ============================================================
//  GCP 服务账号 (Service Account JSON) 授权与受限文档处理
// ============================================================

function safeJsonParse_(text) {
  try { return JSON.parse(String(text || "")); } catch (e) { return null; }
}

function getServiceAccountAccessToken_(sa) {
  var cacheKey = "sa_tok_" + String(sa.client_email || "").slice(0, 80);
  try {
    if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
      var cached = CacheService.getScriptCache().get(cacheKey);
      if (cached) return cached;
    }
  } catch (eCache) {}

  var now = Math.floor(Date.now() / 1000);
  var header = { alg: "RS256", typ: "JWT" };
  var claim = {
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now
  };
  var base64Header = Utilities.base64EncodeWebSafe(JSON.stringify(header));
  var base64Claim = Utilities.base64EncodeWebSafe(JSON.stringify(claim));
  var signInput = base64Header + "." + base64Claim;

  var privateKey = (sa.private_key || "").replace(/\\n/g, "\n");
  var signature = Utilities.computeRsaSha256Signature(signInput, privateKey);
  var base64Sig = Utilities.base64EncodeWebSafe(signature);
  var jwt = signInput + "." + base64Sig;

  var resp = UrlFetchApp.fetch("https://oauth2.googleapis.com/token", {
    method: "post",
    contentType: "application/x-www-form-urlencoded",
    payload: {
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt
    },
    muteHttpExceptions: true
  });
  var json = safeJsonParse_(resp.getContentText());
  if (json && json.access_token) {
    try {
      if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
        CacheService.getScriptCache().put(cacheKey, json.access_token, 2900);
      }
    } catch (ePut) {}
    return json.access_token;
  }
  console.error("GCP OAuth 换取 Token 失败: " + (json && json.error ? json.error : ("HTTP " + resp.getResponseCode())));
  throw new Error("GCP 服务账号授权失败");
}

function grantDrivePermissionOnce_(fileId, email, token, role) {
  var cleanId = extractId(fileId);
  if (!cleanId || !email || !token) return;
  var gk = "sa_perm_" + cleanId + "_" + String(email).slice(0, 60);
  try {
    if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
      if (CacheService.getScriptCache().get(gk)) return;
    }
  } catch (eC) {}
  grantDrivePermission_(cleanId, email, token, role);
  try {
    if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
      CacheService.getScriptCache().put(gk, "1", 21600);
    }
  } catch (eP) {}
}

function grantDrivePermission_(fileId, email, token, role) {
  var cleanId = extractId(fileId);
  if (!cleanId || !token) return;
  try {
    var url = "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(cleanId) +
      "/permissions?supportsAllDrives=true" + (email ? "&sendNotificationEmail=false" : "");
    var payload = email ? {
      role: role || "writer",
      type: "user",
      emailAddress: email
    } : {
      role: role || "reader",
      type: "anyone"
    };
    UrlFetchApp.fetch(url, {
      method: "post",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json"
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
  } catch (e) {
    console.warn("权限设置异常");
  }
}

function getOrCreateFolderWithToken_(parentId, folderName, token) {
  var safeParentId = extractId(parentId);
  if (!safeParentId) throw new Error("父文件夹 ID 无效");
  var q = "'" + escapeDriveQueryStr_(safeParentId) + "' in parents and name = '" + escapeDriveQueryStr_(folderName) + "' and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
  var searchUrl = "https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(q) + "&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name)";
  var res = UrlFetchApp.fetch(searchUrl, {
    headers: { "Authorization": "Bearer " + token },
    muteHttpExceptions: true
  });
  var searchCode = res.getResponseCode();
  var json = safeJsonParse_(res.getContentText());
  if (searchCode === 401 || searchCode === 403) {
    throw new Error("无权限访问目标受限网盘文件夹 (HTTP " + searchCode + ")");
  }
  if (json && json.files && json.files.length > 0) {
    return json.files[0].id;
  }
  var createUrl = "https://www.googleapis.com/drive/v3/files?supportsAllDrives=true";
  var createRes = UrlFetchApp.fetch(createUrl, {
    method: "post",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json"
    },
    payload: JSON.stringify({
      name: folderName,
      mimeType: "application/vnd.google-apps.folder",
      parents: [safeParentId]
    }),
    muteHttpExceptions: true
  });
  var created = safeJsonParse_(createRes.getContentText());
  if (created && created.id) return created.id;
  console.error("创建受限网盘文件夹失败 (HTTP " + createRes.getResponseCode() + ")");
  throw new Error("创建受限网盘文件夹失败");
}

function uploadFileWithToken_(folderId, decodedBytes, fileName, token) {
  var safeFolderId = extractId(folderId);
  if (!safeFolderId) throw new Error("目标文件夹 ID 无效");
  var boundary = "-------314159265358979323846";
  var delimiter = "\r\n--" + boundary + "\r\n";
  var closeDelim = "\r\n--" + boundary + "--";

  var metadata = {
    name: fileName,
    parents: [safeFolderId]
  };

  var base64Data = Utilities.base64Encode(decodedBytes);

  var multipartBody =
    delimiter +
    "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
    JSON.stringify(metadata) +
    delimiter +
    "Content-Type: image/jpeg\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\n" +
    base64Data +
    closeDelim;

  var uploadUrl = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true";
  var uploadRes = UrlFetchApp.fetch(uploadUrl, {
    method: "post",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "multipart/related; boundary=" + boundary
    },
    payload: multipartBody,
    muteHttpExceptions: true
  });
  var fileInfo = safeJsonParse_(uploadRes.getContentText());
  if (fileInfo && fileInfo.id) {
    grantDrivePermission_(fileInfo.id, "", token, "reader");
    return fileInfo.id;
  }
  console.error("上传图片至受限网盘失败 (HTTP " + uploadRes.getResponseCode() + ")");
  throw new Error("上传图片至受限网盘失败");
}
