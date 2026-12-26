# 📸 智能截图助手 Pro v2.4.1

> 一款专为自媒体、运营与研究人员打造的高效素材采集工具：支持多平台一键视频截图、自由框选、**Google Gemini / Groq 多引擎语音识别（原生攻克马达加斯加语等 100+ 小语种）**、**Google Gemini / NVIDIA NIM / Groq 多引擎 AI 翻译**、OCR 图片识字与 Gemini 视觉兜底、**四大平台互动数据自动抓取**、**VPN 稳定中转容灾**与**三档重要度表格高亮**，自动保存高清截图至 Google Drive 并同步至 Google Sheets（受限文档支持导入 GCP 服务账号 JSON）。

---

## 🆕 v2.4.1 重要修复（2026-12-26）

* **🔑 修复新版 Google AI Studio `AQ.` Key 误走 Vertex 报 403**：自 2026 年起在 `aistudio.google.com` 新申请的免费 Key 均为 `AQ.` 开头，现改为**所有 `AIza...` 与 `AQ....` Key 一律默认优先直连 Google AI Studio (`generativelanguage.googleapis.com/v1beta`)**；仅当纯 Vertex Express Key 遭遇 `401/403` 端点未启用时才自动回退至 `aiplatform.googleapis.com` 并按脱敏指纹记忆；兼容含 `=` 字符的 `AQ.` Key，同步更新 GAS 后端中转 (`apps_script.gs`) 与完整中文错误引导。

## 🆕 v2.4 核心升级亮点（大版本）

1. **🪄 极简「智能 AI Key 池」（一个框随便丢，全自动识别与多 Key 轮询防限流）**：
   * 打开插件 **「🔍 OCR/AI」** 只需把任意 Key 粘进输入框点加入（支持一次贴多个，换行/逗号/空格分隔），自动归类打标：
     * `AIza...` / `AQ....` ➔ **🟢 Google Gemini / Vertex AI Express**（推荐：最新 `gemini-3.5-flash-lite` / `gemini-3.8-flash` / `gemini-4-hydrogen`，小语种语音直出识别+翻译、文本翻译、OCR 视觉兜底；彻底淘汰已下架 `1.x/2.x`）
     * `nvapi-...` ➔ **💚 NVIDIA NIM**（欧美主流在役模型：`meta/llama-4-scout-17b-16e-instruct`、`nemotron-3.5`、`gemma-4`、`mistral-large-3`，省 Gemini 额度）
     * `gsk_...` ➔ **⚡ Groq**（备选语音 `whisper-large-v3-turbo` 极速转写 + `openai/gpt-oss-20b` / `llama-3.3-70b` 翻译）
     * `K8...` / `ocr:Key` ➔ **📷 OCR.Space**（可选，不填亦可使用默认公共 Key）
   * **全部容错默认开启，全面提速零调试**：
     * **15 分钟通道健康度缓存 + 并发一键体检**：自动模式记住当前最快的健康通道（直连或 GAS 后端中转），免去 VPN 环境下每次重复等超时；`AQ.` 探测与「⚡ 一键体检」全面并发化；
     * **同平台多 Key 自动轮询**：放多个 Gemini / Groq / NVIDIA / OCR Key 时，遇 `429` 限流免长睡直接秒切下一个 Key 或备选档位；
     * **⚡ 多平台 0 秒字幕直抓（默认开启）**：YouTube（普通视频 & Shorts）、TikTok、Facebook、Instagram 及任意带字幕轨视频，**0 秒秒抓官方/自动字幕并极速翻译**，不用等视频播完；无字幕轨视频自动无缝切换录音听写，弹窗支持「🎙️ 改用录音重提」；
     * **语音识别默认优先极速 Gemini 3.5/4**：攻克马达加斯加语等 100+ 小语种，免去重思考排队，一步出准确原文+完整中文翻译；仅放 Groq Key 时自动使用极速 `whisper-large-v3-turbo`（可选切 `whisper-large-v3`）；MV3 长连接保活 + 实时跳秒进度显示；
     * **图片文字识别 (OCR) 默认关闭**：谁需要谁在「🎛️ 选项」开启或在截图弹窗按需勾选；默认走 OCR.Space（Engine 2 自动多语种识别），不可用/429/识别为空时自动切池内 Google Gemini 视觉兜底；
     * **VPN 与双重自动更新**：遇 VPN 403 或地区不支持自动切 **GAS 后端中转**；每 12 小时自动向 Google 同步最新在役 Gemini 模型（自动淘汰下架旧代，免手动改代码），并支持在「⚙️ 配置」填写 GitHub 仓库自动检测插件新版本（角标 `NEW` + 弹窗下载横幅，清空即关闭）；
   * **导出配置新增「包含 AI Key 池」开关（默认不勾选）**：发同事保持不勾安全零泄露（取消勾选自动清空预览快照防误复制），自己跨浏览器迁移一键勾选二次确认同步！

## ✨ v2.3.x 核心特性延续

1. **🛣️ 彻底解决 Groq 在全局 VPN（如 NordVPN）下的 `403 Access denied` 拦截**：
   * **自动容灾 / GAS 后端中转（零额外注册，最省事）**：新版 `apps_script.gs` 内置 Groq 中转路由，经由 Google 服务器出口请求 Groq，自动绕开本机 VPN 共享出口 IP 风控，无需配复杂访问口令；
   * **自定义 Base URL 中转**：支持填写美国官方免费的 **Cloudflare AI Gateway** 地址，或直接部署项目附带的 [`cloudflare-worker-groq-proxy.js`](cloudflare-worker-groq-proxy.js) 反向代理脚本；
   * **统一通道诊断**：在插件「🔍 OCR/AI」点击「⚡ 一键测试 Groq 通道与 Key」，实时展示命中通道、延迟与排障明细。
2. **🖼️ 更大预览图、高清灯箱 & 大内容框**：
   * 右下角保存弹窗默认加宽至 `450px`，顶部支持一键 **「⤢ 放大视图」**（展开至 `740px`），底部按钮栏固定不跑出屏幕；
   * 截图预览区增高且支持**点击弹出全屏高清大图灯箱**（点空白或按 `ESC` 关闭）；
   * 下方内容框默认增高至 **8 行**，支持右下角自由拖拽拉大，附带字数统计与一键复制/清空；
   * 独立台词弹窗同步加宽加高、支持 **「⤢ 全屏预览」**，安全 DOM 渲染防 `<...>` 吞字。
3. **🏷️ 灵感框上方三档快捷重要度标记 & 表格底色高亮（绝不串色）**：
   * 内容框正上方新增 **`⚪ 一般` / `⭐ 重要` / `🔥 必看`** 一键切换按钮，联动内容框高亮边框；
   * Google Sheets 横/竖排双模式同步标注：**「⭐ 重要」**暖金黄底色 + 琥珀边框 + `⭐` 前缀；**「🔥 必看」**珊瑚红底色 + 深红边框 + `🔥` 前缀；**「⚪ 一般」**显式清空底色与边框，绝不串色！
4. **🎙️ 长视频防漏内容**：
   * 新增 **「完整视频（自动播完停止，上限 30 分钟）」** 及 `10 分钟 / 15 分钟` 时长档位，默认 **2.0x 极速**录制并新增 **`3.0x 极限加速`**（保调不静音，可选 `1.0x / 1.5x / 2.0x / 3.0x`）；
   * 缓冲/暂停自动暂停录制不误扣时长，自动检测循环短视频防重复录制，彻底修复 **「⏮️ 从头识别」** 真正清空归零重录；
   * 语音码率优化 + 超长视频自动分段转写 + 长文本语义分块并发翻译（防 `max_tokens` 截断）；本地台词缓存自动限制 30 条 / 3.5MB / 7 天并支持一键清空。
5. **📅 修复日期/分类检测机制**：
   * 横/竖排全部改按表格真实可见内容（`getDisplayValues()` + 纯文本 `@`）定位，手动把表格里今天的日期改成昨天后，下次上传会准确在顶部新开一行；
   * 统一采用本地时区日期，修复零点跨天错位。
6. **🛡️ 防快速连截频繁报 `429` 保护**：
   * 后台新增 OCR / Groq 串行排队节流、旧弹窗切走自动取消作废任务、`429` 自动退避重试；
   * 自动 OCR 加入 `600ms` 防抖、同图缓存与「连截模式暂停自动 OCR」开关；语音提取全局单实例复用锁。
7. **📊 四大视频平台互动数据自动抓取 & 双开关写入（v2.3.1）**：
   * 支持 **Facebook / YouTube（普通视频 & Shorts）/ TikTok / Instagram** 截图时自动识别当前视频的 **播放量、点赞数、留言数、转发数**，在保存弹窗展示可微调的 4 格数据条并支持 **「🔄 重抓」**；
   * 插件「🎛️ 选项」提供 2 个独立开关，按需单选或同开：
     * **📊 互动写入备注（默认开启）**：自动置顶写入备注第一行（`📊 ▶️ 播放 ... · 👍 赞 ... · 💬 评 ... · ↗️ 转 ...`），零改动兼容现有 Google 表格；
     * **📊 互动独立一行（默认关闭）**：在 Google Sheets 预览图紧下方写入专属互动单元格（横排独立行 / 竖排独立列，需更新部署新版 `apps_script.gs`）。
8. **🎧 语音防幻觉与防串台加固（v2.3.1）**：
   * 录音自动保持视频发声并接入 `AnalyserNode` 实时音量检测，全静音自动拦截防 Whisper 胡编；
   * 按视口可见交集面积锁定当前视频，切视频立即停止防混录，默认使用极速 `whisper-large-v3-turbo`（可选切换 `whisper-large-v3` 高精度）并过滤静音幻觉段。

---

## 🚀 安装与部署指南

### 第一步：安装或刷新 Chrome 扩展

1. 打开 Google Chrome（或 Microsoft Edge），访问 `chrome://extensions`；
2. 打开右上角「**开发者模式 (Developer mode)**」；
3. 首次安装点击「**加载已解压的扩展程序**」，选中包含 `manifest.json` 的文件夹；旧版升级直接点击卡片上的 **🔄 刷新** 按钮，并刷新已打开的视频网页。

---

### 第二步：部署 Google Apps Script 后端（开箱即用，无需配令牌）

1. 打开 [Google Apps Script 控制台](https://script.google.com)，新建项目（或打开原有项目）；
2. 全选替换粘贴本项目中的新版 [`apps_script.gs`](apps_script.gs) 并保存；
3. 点击右上角「**部署 → 新建部署**」（旧项目选 **「管理部署 → ✏️ 编辑 → 版本选『新版本』→ 部署」**）：
   * **部署类型**：Web 应用
   * **执行身份**：以我自己身份执行
   * **访问权限**：所有人（含匿名用户）
4. 复制生成的 `/exec` 结尾链接，填入插件「⚙️ 配置 → GAS 部署链接」，再粘贴你的 Google 表格链接与 Google Drive 根文件夹链接即可开始使用！
   * 上传至网盘的截图默认凭链接可见，Google Sheets 表格内会直接显示高清 `=IMAGE(...)` 缩略图。

---

### 第三步：受限表格/网盘专用 — 导入 GCP 服务账号 (JSON)（公开文档跳过）

如果目标表格或网盘因包含其他资料处于**受限（非公开）**状态：
1. 在插件「**⚙️ 配置 → 🔐 GCP 服务账号 (JSON)**」点击 **「📂 选择 JSON 文件」** 或 **「📋 粘贴 JSON 文本」** 导入对应 GCP 服务账号 JSON；
2. 点击 **「📋 复制服务账号邮箱」**；
3. 打开受限的 Google 表格和网盘根文件夹 → 点击右上角 **「共享 (Share)」** → 将该邮箱添加为 **「编辑器 (Editor)」** 即可直接读写。

---

### 第四步：往「🪄 智能 AI Key 池」丢入 Key（10 秒搞定）

打开插件「**🔍 OCR/AI**」页，把你手头任意免费 Key 直接粘进输入框点 **「➕ 自动识别并加入池子」** 即可（支持一次粘贴多个、同平台丢多个自动轮询防 429）：
* **🟢 Google Gemini / Vertex Key（`AIza...` / `AQ....`，最推荐）**：到 [aistudio.google.com](https://aistudio.google.com) 或 Google Cloud Vertex AI Express 获取，丢入即可解锁小语种语音识别+翻译与 OCR 视觉兜底；
* **💚 NVIDIA NIM Key（`nvapi-...`，可选）**：到 [build.nvidia.com](https://build.nvidia.com) 免费获取，自动分担大模型翻译；
* **⚡ Groq API Key（`gsk_...`，可选）**：到 [console.groq.com](https://console.groq.com) 免费获取，作语音/翻译备选；
* **📷 OCR.Space Key（`K8...`，可选）**：图片识字默认关闭，开启后默认先走 OCR.Space（不填用公共 Key），不可用时自动切池内 Gemini 兜底；
* 点 **「⚡ 一键体检」** 即可一次性测完池内所有 Key 并自动探测最新可用的 Gemini Flash 模型（VPN 遇阻会自动切 GAS 后端中转，前提已部署 v2.4 `apps_script.gs`）。

---

## 📁 项目文件架构

```text
├── manifest.json                   # Chrome 扩展清单 (Manifest V3, v2.4.1, 精确主机白名单 + 标准正方图标)
├── background.js                   # Service Worker：Gemini/Vertex/NVIDIA/Groq 多引擎容灾、通道缓存、并发体检与防吞字翻译
├── content.js                      # 页面交互引擎：大内容框、高清灯箱、三档重要度、四平台互动抓取、0秒字幕与保真音频引擎
├── content.css                     # 悬浮工具栏、放大视图弹窗、灯箱、互动条、三档高亮与台词弹窗样式
├── popup.html                      # 扩展配置面板（智能 Key 池、最新在役模型、互动双开关、GCP JSON 导入与导出）
├── popup.js                        # 扩展弹窗控制逻辑、一键并发体检与配置安全导入导出
├── icon16.png / icon32.png / icon48.png / icon128.png # Chrome 商店合规正方形多尺寸图标
├── icon.png                        # 原始高分辨率源图
├── apps_script.gs                  # Google Apps Script 后端模板（Drive/Sheets 同步、三引擎 VPN 中转、互动独立行、三档高亮）
├── cloudflare-worker-groq-proxy.js # 可选：Cloudflare Workers Groq 反向代理部署模板
├── LICENSE                         # MIT 开源许可证
├── CHANGELOG.md                    # 版本更新日志
├── .gitignore                      # Git 忽略配置
├── 安全审核报告.md                  # 深度安全与上架前自检报告
└── README.md                       # 项目详细说明文档
```

> 💡 **上架 Chrome 应用商店打包提示**：提交至 Chrome Web Store 打包 `.zip` 时，仅需打包扩展运行文件（`manifest.json`、`background.js`、`content.js`、`content.css`、`popup.html`、`popup.js`、`icon16.png`、`icon32.png`、`icon48.png`、`icon128.png`）；`apps_script.gs`、`cloudflare-worker-groq-proxy.js` 与 Markdown 文档供本地/后端部署参考，无需打入商店安装包。

---

## 📄 开源许可证

本项目基于 [MIT License](LICENSE) 开源发布，欢迎自由使用、优化与分发。
