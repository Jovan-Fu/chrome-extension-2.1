// ============================================================
//  智能截图助手 Pro v2.3 — Google Apps Script
//
//  部署方式：Extensions → Apps Script → 粘贴代码 → 部署为 Web 应用
//  执行身份：以我自己身份执行
//  访问权限：所有人（含匿名用户）
//
//  核心特性：
//  1. 开箱即用：无需配置额外访问令牌；网盘截图默认凭链接可见，表格直接显示高清缩略图。
//  2. 支持受限文档：配合插件「⚙️ 配置」导入的高低配 GCP 服务账号 JSON，自动打通受限表格/网盘读写。
//  3. 内置 Groq 后端中转（groqTest / groqChat / groqTranscribe），解决全局 VPN 触发 403。
//  4. 实时扫描表格真实可见日期/分类（修复手动改日期写回旧行）+ 三档重要度底色高亮（一般不串色）。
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
  "whisper-large-v3": true,
  "distil-whisper-large-v3-en": true
};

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

    // ── Groq 后端中转路由（解决桌面 VPN 下 Groq 403 拦截）──────────
    if (action === "groqTest") {
      return handleGroqTestRelay_(data);
    }
    if (action === "groqChat") {
      return handleGroqChatRelay_(data);
    }
    if (action === "groqTranscribe") {
      return handleGroqTranscribeRelay_(data);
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

    var decodedImg = Utilities.base64Decode(base64Data);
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
    var optDownload = (data.optDownload !== false);
    var optFolder   = (data.optFolder   !== false);
    var optNotes    = (data.optNotes    !== false);
    var optUrl      = (data.optUrl      !== false);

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
          grantDrivePermission_(parentFolderId, deployerEmail, saToken, "writer");
          grantDrivePermission_(sheetId, deployerEmail, saToken, "writer");
        }
      } catch (saErr) {
        console.warn("服务账号授权记录: " + saErr.message);
      }
    }

    // 1. 处理网盘文件夹与上传图片
    var fileId = "";
    var videoFolderId = "";
    var timestamp = Utilities.formatDate(new Date(), "GMT+8", "HH-mm-ss");
    var fileName  = platform + "_截图_" + timestamp + ".jpg";

    var rootFolder = null;
    try {
      rootFolder = DriveApp.getFolderById(parentFolderId);
    } catch (err) {
      if (!saToken) {
        console.error("无法打开网盘文件夹: " + err.message);
        return jsonOutput_({
          status: "error",
          message: "无法打开目标网盘文件夹。若为受限网盘，请在插件「⚙️ 配置」导入 GCP 服务账号 JSON 并在网盘添加该服务账号邮箱为编辑器"
        });
      }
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
      // 受限模式：通过服务账号 Token 经由 REST API 上传并开放图片链接预览
      var dateFolderId = getOrCreateFolderWithToken_(parentFolderId, dateStr, saToken);
      videoFolderId    = getOrCreateFolderWithToken_(dateFolderId, folderName, saToken);
      fileId           = uploadFileWithToken_(videoFolderId, decodedImg, fileName, saToken);
    }

    var safeFileId       = extractId(fileId);
    var safeVideoFldId   = extractId(videoFolderId);
    var imageUrlForSheet = "https://drive.google.com/thumbnail?id=" + safeFileId + "&sz=w400";
    var downloadUrl      = "https://drive.google.com/uc?export=download&id=" + safeFileId;
    var folderUrl        = "https://drive.google.com/drive/folders/" + safeVideoFldId;

    // 2. 打开表格，定位 Sheet（带并发锁）
    var lock = LockService.getScriptLock();
    var hasLock = false;
    try {
      hasLock = lock.tryLock(30000);
    } catch (errLock) {}

    try {
      var ss;
      try {
        ss = SpreadsheetApp.openById(sheetId);
      } catch (err) {
        console.error("无法打开谷歌表格: " + err.message);
        var hint = (sa && sa.client_email)
          ? "。请确保在受限表格「共享」中已将服务账号邮箱「" + sa.client_email + "」添加为「编辑器」"
          : "。若为受限表格，请在插件「⚙️ 配置」导入 GCP 服务账号 JSON 并在表格添加协作者";
        return jsonOutput_({
          status: "error",
          message: "无法打开目标谷歌表格" + hint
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
                      downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance);
      } else {
        writeHorizontal(sheet, category, dateStr, videoUrl, imageUrlForSheet,
                        downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance);
      }
    } finally {
      if (hasLock) {
        try { lock.releaseLock(); } catch (errRel) {}
      }
    }

    return jsonOutput_({ status: "success", message: "上传成功", version: "2.3" });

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

  var model = (data.model && typeof data.model === "string") ? data.model.trim() : "whisper-large-v3-turbo";
  if (!ALLOWED_GROQ_WHISPER_MODELS_[model]) {
    return jsonOutput_({ status: "error", httpCode: 400, ok: false, message: "不允许的 Whisper 模型" });
  }

  var audioBytes = Utilities.base64Decode(audioBase64);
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
    relayVersion: "2.3",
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
    .setFontWeight("normal");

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

// ── 横排写入 ─────────────────────────────────────────────────
function writeHorizontal(sheet, category, dateStr, videoUrl, imageUrlForSheet,
                         downloadUrl, folderUrl, notes,
                         optDownload, optFolder, optNotes, optUrl, importance) {

  var TRACK_ROWS = 2 + (optDownload ? 1 : 0) + (optFolder ? 1 : 0) + (optNotes ? 1 : 0) + (optUrl ? 1 : 0);
  var normCategory = normalizeCategoryKey_(category);

  var realMap = scanHorizontalCategoryMap_(sheet);
  var INDEX_CELL = sheet.getRange(1, 1);
  var R;

  if (realMap[normCategory] !== undefined) {
    R = realMap[normCategory];
    sheet.getRange(R, 4, TRACK_ROWS, 1).insertCells(SpreadsheetApp.Dimension.COLUMNS);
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
        .setFontWeight("normal");

      Object.keys(realMap).forEach(function(cat) {
        realMap[cat] = realMap[cat] + catHeight;
      });
    }
    R = 2;

    sheet.getRange(R, 1)
      .setNumberFormat("@")
      .setValue(String(category))
      .setFontWeight("bold")
      .setFontColor("#000000")
      .setBackground(null);

    var rowOffset = 0;
    sheet.setRowHeight(R + rowOffset, 26);  rowOffset++;
    sheet.setRowHeight(R + rowOffset, 160); rowOffset++;
    if (optDownload) { sheet.setRowHeight(R + rowOffset, 25); rowOffset++; }
    if (optFolder)   { sheet.setRowHeight(R + rowOffset, 25); rowOffset++; }
    if (optNotes)    { sheet.setRowHeight(R + rowOffset, 80); rowOffset++; }
    if (optUrl)      { sheet.setRowHeight(R + rowOffset, 25); rowOffset++; }
    sheet.setRowHeight(R + rowOffset, 16);

    realMap[normCategory] = R;
  }

  saveIndex(INDEX_CELL, realMap);

  writeCard(sheet, R, 4, TRACK_ROWS, dateStr, videoUrl, imageUrlForSheet,
            downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance);
}

// ── 竖排写入 ─────────────────────────────────────────────────
function writeVertical(sheet, category, dateStr, videoUrl, imageUrlForSheet,
                       downloadUrl, folderUrl, notes,
                       optDownload, optFolder, optNotes, optUrl, importance) {

  var TRACK_COLS = 2 + (optDownload ? 1 : 0) + (optFolder ? 1 : 0) + (optNotes ? 1 : 0) + (optUrl ? 1 : 0);
  var normCategory = normalizeCategoryKey_(category);

  var lastCol  = Math.max(sheet.getLastColumn(), 1);
  var row1vals = sheet.getRange(1, 1, 1, lastCol).getDisplayValues()[0];
  var foundCol = -1;
  for (var i = 0; i < row1vals.length; i++) {
    if (normalizeCategoryKey_(row1vals[i]) === normCategory) {
      foundCol = i + 1;
      break;
    }
  }

  var C;
  if (foundCol !== -1) {
    C = foundCol;
    sheet.getRange(2, C, 1, TRACK_COLS).insertCells(SpreadsheetApp.Dimension.ROWS);
  } else {
    C = row1vals.some(function(v){ return String(v).trim() !== ""; }) ? lastCol + 2 : 1;
    sheet.getRange(1, C)
      .setNumberFormat("@")
      .setValue(String(category))
      .setFontWeight("bold");

    var colOffset = 0;
    sheet.setColumnWidth(C + colOffset, 105); colOffset++;
    sheet.setColumnWidth(C + colOffset, 160); colOffset++;
    if (optDownload) { sheet.setColumnWidth(C + colOffset, 110); colOffset++; }
    if (optFolder)   { sheet.setColumnWidth(C + colOffset, 110); colOffset++; }
    if (optNotes)    { sheet.setColumnWidth(C + colOffset, 240); colOffset++; }
    if (optUrl)      { sheet.setColumnWidth(C + colOffset, 110); colOffset++; }
  }

  sheet.setRowHeight(2, 160);
  writeRow(sheet, 2, C, TRACK_COLS, dateStr, videoUrl, imageUrlForSheet,
           downloadUrl, folderUrl, notes, optDownload, optFolder, optNotes, optUrl, importance);
}

// ── 横排：写一列多行 ──────────────────────────────────────────
function writeCard(sheet, startRow, col, trackRows, dateStr, videoUrl, imageUrlForSheet,
                   downloadUrl, folderUrl, notes,
                   optDownload, optFolder, optNotes, optUrl, importance) {
  var cardRange = sheet.getRange(startRow, col, trackRows, 1);
  var dateCell  = sheet.getRange(startRow, col);
  applyCardStyle_(cardRange, dateCell, dateStr, importance);

  var safeVideoUrl = escapeFormulaStr_(videoUrl);
  var safeImgUrl   = escapeFormulaStr_(imageUrlForSheet);
  var safeDlUrl    = escapeFormulaStr_(downloadUrl);
  var safeFldUrl   = escapeFormulaStr_(folderUrl);

  var row = startRow + 1;
  writePreviewCell_(sheet.getRange(row, col), safeVideoUrl, safeImgUrl); row++;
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
                  optDownload, optFolder, optNotes, optUrl, importance) {
  var cardRange = sheet.getRange(row, startCol, 1, trackCols);
  var dateCell  = sheet.getRange(row, startCol);
  applyCardStyle_(cardRange, dateCell, dateStr, importance);

  var safeVideoUrl = escapeFormulaStr_(videoUrl);
  var safeImgUrl   = escapeFormulaStr_(imageUrlForSheet);
  var safeDlUrl    = escapeFormulaStr_(downloadUrl);
  var safeFldUrl   = escapeFormulaStr_(folderUrl);

  var col = startCol + 1;
  writePreviewCell_(sheet.getRange(row, col), safeVideoUrl, safeImgUrl); col++;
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

// ── 严格 Google Drive / Sheets ID 提取与白名单字符校验 ─────────
function extractId(input) {
  if (!input || typeof input !== "string") return "";
  var trimmed = input.trim();
  var candidate = "";
  if (trimmed.indexOf("http") === 0) {
    var parts = trimmed.split("/");
    for (var i = 0; i < parts.length; i++) {
      var clean = parts[i].split("?").shift().split("#").shift();
      if (/^[a-zA-Z0-9_-]{20,120}$/.test(clean)) {
        candidate = clean;
      }
    }
  } else {
    candidate = trimmed.split("?").shift().split("#").shift();
  }
  return /^[a-zA-Z0-9_-]{10,120}$/.test(candidate) ? candidate : "";
}

// ============================================================
//  GCP 服务账号 (Service Account JSON) 授权与受限文档处理
// ============================================================

function getServiceAccountAccessToken_(sa) {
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
  var json = JSON.parse(resp.getContentText());
  if (json && json.access_token) {
    return json.access_token;
  }
  console.error("GCP OAuth 换取 Token 失败: " + (json && json.error ? json.error : "unknown"));
  throw new Error("GCP 服务账号授权失败");
}

function grantDrivePermission_(fileId, email, token, role) {
  var cleanId = extractId(fileId);
  if (!cleanId || !token) return;
  try {
    var url = "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(cleanId) + "/permissions?supportsAllDrives=true";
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
  var json = JSON.parse(res.getContentText());
  if (json.files && json.files.length > 0) {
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
  var created = JSON.parse(createRes.getContentText());
  if (created && created.id) return created.id;
  console.error("创建受限网盘文件夹失败");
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
  var fileInfo = JSON.parse(uploadRes.getContentText());
  if (fileInfo && fileInfo.id) {
    grantDrivePermission_(fileInfo.id, "", token, "reader");
    return fileInfo.id;
  }
  console.error("上传图片至受限网盘失败");
  throw new Error("上传图片至受限网盘失败");
}
