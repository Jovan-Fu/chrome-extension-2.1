# 更新日志 (Changelog)

本项目遵循语义化版本规范，记录「智能截图助手 Pro」的主要功能升级与优化变更。

---

## [v2.4.1] — 2026-12-26（紧急修复：新版 Google AI Studio `AQ.` Key 智能双端点路由）

### 关键修复
- **🔑 彻底修复 Google AI Studio 新版 `AQ.` Key 报 `403 Agent Platform API disabled`**：
  - 纠正将所有 `AQ.` 前缀强制路由到 Vertex AI Express（`aiplatform.googleapis.com`）的错误逻辑；改为**无论旧版 `AIza...` 还是 2026 新版 `AQ....`，默认一律优先请求 Google AI Studio（`generativelanguage.googleapis.com/v1beta`）**，支持直接拉取完整在线模型列表；
  - 仅当纯 Vertex AI Express `AQ.` Key 在 AI Studio 返回 `401/403`（`SERVICE_DISABLED` / `API_KEY_SERVICE_BLOCKED` / `ACCESS_TOKEN_TYPE_UNSUPPORTED`）时自动无缝回退到 `aiplatform.googleapis.com`，并按脱敏指纹记忆实际生效端点（二次请求直达零试错）；
  - 兼容含 `=` 字符的 `AQ.` Key 识别；将 `403 SERVICE_DISABLED` 报错转为清晰中文引导；同步升级 `apps_script.gs` GAS 中转双端点路由。

---

## [v2.4] — 2026-12-19（重大升级：极简智能 AI Key 池 · 多 Key 轮询 · Google Gemini + NVIDIA + Groq）

### 新增功能与交互重构
- **🪄 极简「智能 AI Key 池」（一个框丢进去就用，彻底告别繁琐接口配置）**：
  - 支持一次性批量粘贴 1 个或多个 Key，自动按前缀识别归类：`AIza...`（Google Gemini）、`nvapi-...`（NVIDIA NIM）、`gsk_...`（Groq）、`K8...` / `ocr:...`（OCR.Space），脱敏胶囊列表展示并支持 **「⚡ 一键体检」**；
  - **同平台多 Key 自动轮询防 429**：同一平台可放多个 Key，遇到限流或失效自动无缝接力下一个 Key，并记忆健康游标；
  - 全部容错（VPN 遇阻自动切 GAS、Gemini 模型自动探测、小模型吞字自动重翻、OCR.Space 失败自动切 Gemini 兜底）**默认全开**，高级微调项统一收纳至默认折叠的「⚙️ 高级设置」；自动无感迁移旧版单 Key。
- **⚡ 多平台 0 秒官方字幕直抓 + Gemini 默认极速 `Flash-Lite` + 防休眠实时进度**：
  - 默认开启 **0 秒字幕直抓**（支持 YouTube 普通视频 & Shorts、TikTok 官方/自动 WebVTT 字幕、Facebook 官方字幕轨与 `captions_url`、Instagram / 通用 HTML5 `<track>`/`textTracks`）：有公开字幕轨的视频无需等待播放录制，0.5 秒直接提取完整台词并翻译；无字幕轨自动无缝回退录音听写；台词弹窗支持「🎙️ 改用录音重提」；
  - Gemini 自动模型策略改为 **默认优先极速 3.x `Flash-Lite`**（`gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-flash-lite-latest`，开启 `thinkingLevel: "MINIMAL"` 极速零思考；其余标准 3.x Flash 模型统一 `thinkingLevel: "LOW"`），彻底清除已下架的 Gemini `2.0/2.5` 旧代模型并自动迁移旧配置、收紧超时（30s），彻底解决排队慢与 404 问题；同时加固 JSON 解析器自动拆包 `Flash-Lite` 偶发返回的 JSON 数组 `[{...}]`，杜绝原始 JSON 泄漏到界面；
  - **🔄 双重自动更新系统（AI 模型库 + 插件 GitHub 版本）**：
    - 后台通过 `chrome.alarms` 每 12 小时自动向 Google 同步最新在役 Gemini 模型列表（自动写入下拉框与候选池，支持手动点击「🔄 同步最新模型」），未来新模型上线免改插件代码；
    - 插件「⚙️ 配置」新增 GitHub 仓库更新源设置（随导出配置自动同步给同事），每 12 小时自动检查 GitHub Releases 最新版本，发现新版自动亮起 **`NEW`** 角标并弹出顶部下载横幅，一键在浏览器打开新版下载地址覆盖更新（浏览器内全部 Key 与表格配置自动保留）；
  - 语音提取改用 **Chrome MV3 防休眠长连接 + 12s 保活心跳**，悬浮条实时跳秒并展示当前调用模型与引擎进度，杜绝 30 秒后台休眠死卡。
- **🟢 原生 Google Gemini 语音直出 + 翻译 + OCR 视觉兜底**：
  - 语音提取自动优先使用池内 Google Gemini，直接听写 `audio/webm` 原声，精准攻克 **马达加斯加语等 100+ 小语种**并一步输出「准确原文 + 完整逐句中文翻译」；仅放 Groq Key 时自动回退 Groq Whisper；
  - **图片识字 (OCR) 改为默认关闭**（谁需要谁开启或截图时按需勾选），开启后默认优先 OCR.Space，不可用/429/识别为空时自动切池内 Google Gemini 视觉兜底。
- **💚 原生 NVIDIA NIM 强力大模型翻译 + Groq 70B 升级防吞字**：
  - 翻译默认按 `Gemini → NVIDIA → Groq (Llama 70B) → Google 免费翻译` 自动接力，新增严重吞字检测与推理模型 `<think>` 标签过滤；
  - `apps_script.gs` 新增 `geminiTest` / `geminiGenerate` / `nvidiaTest` / `nvidiaChat` 安全中转路由（请求头传 Key，拦截路径穿越）。
- **📤 导出配置新增「包含 AI Key 池」独立开关**：
  - 默认不勾选（发给同事安全零泄露）；自己多浏览器切换时勾选即可连同 Key 池一键导入迁移。

### 深度自检、最新模型对齐与全链路提速加固（2026-12-25，保持 v2.4）
- **🤖 全面更新至最新在役模型 & 合规清理**：
  - 彻底清除已下架的 Gemini `1.x / 2.x`（含 `2.5`）及过期预览名；**修正新版 Google AI Studio `AQ.` Key 智能双端点路由**（所有 `AIza...` 与新版 `AQ....` Key 一律默认优先走 Google AI Studio `generativelanguage.googleapis.com/v1beta`，仅当纯 Vertex Express `AQ.` Key 遭遇 `401/403` 端点未启用时才自动回退至 `aiplatform.googleapis.com` 并按脱敏指纹记忆，彻底解决 AI Studio `AQ.` Key 误走 Vertex 报 `403 Agent Platform API disabled` 的问题）；优先 `gemini-3.5-flash-lite`、`gemini-3.8-flash`、`gemini-4-hydrogen`、`gemini-3.1-flash-lite`（均启用 `thinkingLevel` 极速低延迟）；
  - NVIDIA NIM 全面更新为欧美主流最新在役模型（默认 `meta/llama-4-scout-17b-16e-instruct`，另含 `nvidia/nemotron-3.5-lightning-30b-a3b`、`nvidia/nemotron-3-ultra-550b-a55b`、`google/gemma-4-31b-it`、`mistralai/mistral-large-3-675b-instruct-2512`、`meta/llama-3.3-70b-instruct`，自动迁移旧配置）；
  - Groq 语音默认切至极速 `whisper-large-v3-turbo`（快 3~4 倍，保留 `whisper-large-v3` 选项），翻译升级为 `openai/gpt-oss-20b → llama-3.3-70b-versatile → llama-3.1-8b-instant` 快切链。
- **⚡ 全面提速（解决 Groq & Google Key 慢卡顿）**：
  - 新增 15 分钟通道健康度缓存（自动模式遇 VPN 超时切 GAS 成功后，后续请求直走 GAS 免反复干等）；
  - 拆分 `geminiQueue` / `nvidiaQueue` / `groqQueue` 独立队列，并发化 `AQ.` 探测与「⚡ 一键体检」，翻译分块支持死引擎熔断与 2 路并发，429 限流快切多 Key/降档不再长睡；
  - `apps_script.gs` 接入 `CacheService` 缓存 GCP SA OAuth Token（50 分钟）与 Drive 权限（6 小时）并关闭重复授权邮件通知。
- **🐛 上架前深度自检修复（P0/P1 全清零）**：
  - **修复 MV3 长连接断连误杀死锁**：正常返回后不再将请求标为取消，彻底解决 Groq Whisper 后续翻译及长视频第 2 段被误中止、悬浮条残留与锁死问题；
  - **修复「互动独立一行」表格排版与旧 GAS 静默失败**：`apps_script.gs` 支持同日中途开关 `optMetricsRow` 自动扩/缩行且不压扁竖排旧缩略图、不缩小表头字号；后台自动识别线上旧版 GAS 并在前端给出醒目升级提示；增强 FB Reels 互动抓取（深度 22 层 + Relay JSON 兜底）并修复西/德/繁中数字误解析与 YT Shorts 评论数误入播放量问题；
  - **修复 MV3 字幕代理 `redirect: "manual"` 返回 `status: 0` 问题**：改为 `redirect: "follow"` + 读取正文前二次白名单校验最终落地 URL；
  - **修复 Popup 导出取消勾选敏感项后误复制旧明文快照、删默认分类清空列表、导入覆写状态提示、截图把浮层拍进画面、音频静音误判与多处边界 Bug**；补齐 Chrome 应用商店规范的 `16/32/48/128px` 正方形多尺寸图标。

---

## [v2.3.1] — 2026-12-19（音频捕获防串台修复 + 四平台互动数据自动抓取）

### 新增功能
- **四大视频平台互动数据自动抓取（Facebook / YouTube / TikTok / Instagram）**：
  - 截图时自动从当前播放视频所在容器提取公开可见的 **播放量 (`views`)、点赞数 (`likes`)、留言数 (`comments`)、转发数 (`shares`)**，兼容中/英/多语言数字与 K/M/B/万/亿简写；
  - 保存弹窗内新增紧凑的 4 格互动数据条（支持手动微调与点击 **「🔄 重抓」** 实时刷新，支持在平台动态加载完数字后补抓）。
- **两套写入方式独立双开关（支持单开、同开或全关，配置导入导出同步）**：
  - **方案 A — `📊 互动写入备注`（默认开启）**：上传时自动将 `📊 ▶️ 播放 ... · 👍 赞 ... · 💬 评 ... · ↗️ 转 ...` 置顶写入备注第一行（自动防重复前缀），零改动兼容现有 Google 表格；
  - **方案 B — `📊 互动独立一行`（默认关闭）**：在 Google Sheets 卡片预览图正下方写入独立互动单元格（横排模式独立一行 / 竖排模式独立一列，纯文本 `@` 防公式解析，需更新部署新版 `apps_script.gs`）。

### 关键 Bug 修复
- **彻底修复静音录成空白导致 Whisper 幻觉胡编**：移除录制时强制 `video.muted = true; video.volume = 0;`（该设置会在 Chrome 中把 `captureStream()` 音轨归零为静音），改为录制时自动取消静音并挂载 `AnalyserNode` 实时音量监测；全静音时直接拦截提醒，绝不送往 Groq 胡编台词。
- **彻底修复 30 秒视频识别成 2 分钟 / 串台到后台视频**：
  - 重写 `findActiveVideo()` 为视口真实可见交集面积 + 屏幕居中优先打分，严格屏蔽屏幕外后台预加载视频；
  - 录制期间实时监控 `location.href`、`video.currentSrc` 与 DOM 状态，切视频/自动连播立即停止防混录；
  - 单条视频录音时长严格封顶不超过 `video.duration`，短视频（≤ 2 分钟）自动从 `00:00` 完整录一圈防循环错位；
  - 修复 Facebook 首页/信息流/Watch 列表页多视频共用同一缓存键导致串台的问题（新增 `/videos/`、`/share/r/`、`/share/v/` 匹配与无 ID 信息流独立指纹）。
- **升级 Whisper 模型与幻觉段过滤**：默认改用对非洲/小语种（马达加斯加语、斯瓦希里语等）识别准确率更高的 `whisper-large-v3`（可在选项切回 `turbo`），并基于 `verbose_json` 的 `no_speech_prob` / `avg_logprob` / `compression_ratio` 自动过滤静音幻觉与复读段。
- **竖屏视频截图防越界**：`handleVideoCapture()` 对超出视口的视频矩形做边界裁剪，防止黑边或截偏。

---

## [v2.3] — 2026-12-11

### 新增功能与体验升级
- **Groq VPN 稳定中转与自动容灾**：
  - 在 `apps_script.gs` 内置 Groq 中转路由（`groqTest` / `groqChat` / `groqTranscribe`），经由 Google 服务器出口请求 Groq，解决 NordVPN 等全局桌面 VPN 共享出口 IP 触发 `403 Access denied` 的问题，开箱即用无需配额外令牌；
  - 支持「自动容灾（优先直连/自定义 → 自动切换 GAS 中转）」、「仅 GAS 后端中转」、「仅自定义中转（Cloudflare AI Gateway / 自建 Worker）」与「仅直连」四种路由模式；
  - 新增 `cloudflare-worker-groq-proxy.js` 反向代理模板（可选 `PROXY_TOKEN`，不配即开箱可用），并在插件「🔍 OCR/AI」页提供统一通道诊断测试。
- **大预览图、高清灯箱 & 大内容框**：
  - 右下角保存弹窗默认加宽至 `450px` 并支持顶部一键「⤢ 放大视图」（展开至 `740px`），底部操作栏固定可见；
  - 截图预览区加高且支持点击打开全屏高清大图灯箱（点空白或按 `ESC` 关闭）；
  - 下方灵感/识别内容框默认增高至 8 行并支持右下角自由拖拽调高，附带字数统计与一键复制/清空；
  - 独立台词弹窗同步加宽加高、支持「⤢ 全屏预览」，全面改用 `textContent` 安全渲染，修复 `<...>` 吞字问题。
- **三档快捷重要度标记 & Google Sheets 醒目高亮（绝不串色）**：
  - 灵感内容框正上方新增 `⚪ 一般` / `⭐ 重要` / `🔥 必看` 一键切换按钮，联动内容框高亮边框提示；
  - Google Sheets 横排与竖排同步标注：`⭐ 重要` 使用暖金黄底色 + 琥珀边框 + `⭐` 前缀，`🔥 必看` 使用珊瑚红底色 + 深红边框 + `🔥` 前缀，`⚪ 一般` 显式清空背景与边框，杜绝插列/插行串色。
- **长视频防漏内容**：
  - 语音提取时长新增「完整视频（自动播完停止，上限 30 分钟）」及 `10 分钟 / 15 分钟` 档位，并新增 `1.0x / 1.5x / 2.0x` 倍速可选；
  - 仅在视频实际播放推进时计时（缓冲/暂停自动暂停录制），自动检测循环短视频（Reels / TikTok / Shorts）防重复录制，修复「⏮️ 从头识别」真正清空前段并从 00:00 重录；
  - 语音码率瘦身（32kbps Opus）+ 超长视频自动分段转写 + 长文本智能语义分块翻译（防 `max_tokens` 截断并自动检测 `finish_reason` 补齐）；本地台词缓存限制上限 50 条 / 7 天并支持一键清空。
- **日期/分类检测机制修复**：
  - 横排/竖排全面改为实时扫描表格真实可见内容（`getDisplayValues()` + 日期规范化 + 纯文本 `@`），解决手动修改表格日期或插删行后 `A1` 隐藏索引脱节的问题；
  - 统一使用本地时区日期，修复零点跨天 UTC 时区错位。
- **防快速连截频繁报 `429` 保护**：
  - 后台加入 OCR / Groq 全局串行队列节流、旧弹窗切走自动取消作废任务、`429` 自动退避重试；
  - 前端加入自动 OCR `600ms` 防抖、同图内存缓存、「连截模式暂停自动 OCR」开关及语音识别全局单实例任务复用锁。
- **受限文档支持与无感底层优化**：
  - 完整保留插件端「🔐 GCP 服务账号 (JSON)」一键文件选择 / 文本粘贴 / 复制邮箱 / 可选团队配置导出，普通公开文档留空即用，受限表格与网盘导入服务账号 JSON 即刻打通；
  - 网盘截图默认凭链接可见，Google Sheets 开箱直接显示高清缩略图；
  - 修复 Drive 查询与 Sheets 公式转义，优化后台消息来源校验与截图频控自动重试。

---

## [v2.2] — 2026-11-22
- 支持多平台一键视频截图、自由框选截图、Groq Whisper 语音转台词、OCR.Space 图片文字识别与 AI 翻译；
- 自动归档至 Google Drive 并同步至 Google Sheets（支持横排 / 竖排模式与 GCP 服务账号授权）。
