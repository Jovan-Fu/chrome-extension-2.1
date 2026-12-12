# 📸 智能截图助手 Pro v2.3

> 一款专为自媒体、运营与研究人员打造的高效素材采集工具：支持多平台一键视频截图、自由框选、台词语音识别 (Whisper)、图片文字提取 (OCR)、AI 智能翻译、**VPN 稳定中转容灾**与**三档重要度表格高亮**，自动保存高清截图至 Google Drive 并同步至 Google Sheets（支持在受限表格/网盘下直接导入 GCP 服务账号 JSON 授权读写）。

---

## 🆕 v2.3 核心升级亮点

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
   * 新增 **「完整视频（自动播完停止，上限 30 分钟）」** 及 `10 分钟 / 15 分钟` 时长档位，新增 `1.0x / 1.5x / 2.0x` 倍速可选；
   * 缓冲/暂停自动暂停录制不误扣时长，自动检测循环短视频防重复录制，彻底修复 **「⏮️ 从头识别」** 真正清空归零重录；
   * 语音码率优化 + 超长视频自动分段转写 + 长文本语义分块翻译（防 `max_tokens` 截断）；本地台词缓存自动限制 50 条 / 7 天并支持一键清空。
5. **📅 修复日期/分类检测机制**：
   * 横/竖排全部改按表格真实可见内容（`getDisplayValues()` + 纯文本 `@`）定位，手动把表格里今天的日期改成昨天后，下次上传会准确在顶部新开一行；
   * 统一采用本地时区日期，修复零点跨天错位。
6. **🛡️ 防快速连截频繁报 `429` 保护**：
   * 后台新增 OCR / Groq 串行排队节流、旧弹窗切走自动取消作废任务、`429` 自动退避重试；
   * 自动 OCR 加入 `600ms` 防抖、同图缓存与「连截模式暂停自动 OCR」开关；语音提取全局单实例复用锁。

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
1. 在插件「**⚙️ 配置 → 🔐 GCP 服务账号 (JSON)**」点击 **「📂 选择 JSON 文件」** 或 **「📋 粘贴 JSON 文本」** 导入对应高低配的 GCP 服务账号 JSON；
2. 点击 **「📋 复制服务账号邮箱」**；
3. 打开受限的 Google 表格和网盘根文件夹 → 点击右上角 **「共享 (Share)」** → 将该邮箱添加为 **「编辑器 (Editor)」** 即可直接读写。

---

### 第四步：配置 OCR 与 Groq VPN 稳定通道（可选）

打开插件「**🔍 OCR/AI**」页：
* **OCR.Space API Key**：留空即用公共测试 Key（`helloworld`）；高频使用推荐到 [ocr.space/ocrapi/freekey](https://ocr.space/ocrapi/freekey) 免费注册个人 Key（每月 25,000 次，更稳不易 429）。
* **Groq API Key（`gsk_...`）与 VPN 中转**：
  * **方案 1（最省事，推荐）**：完成第二步 GAS 部署后，通道保持 **「🔄 自动容灾」** 或设为 **「☁️ 仅 GAS 后端中转」**，点「⚡ 一键测试 Groq 通道与 Key」确认通畅即可；
  * **方案 2（Cloudflare AI Gateway 官方免费）**：填入 `https://gateway.ai.cloudflare.com/v1/<AccountID>/<GatewayName>/groq/openai/v1`；
  * **方案 3（自建 Cloudflare Worker 反向代理）**：将 [`cloudflare-worker-groq-proxy.js`](cloudflare-worker-groq-proxy.js) 粘贴部署到 Cloudflare Workers，把生成的 `https://xxx.workers.dev` 填入「自定义 Groq 接口地址」（`PROXY_TOKEN` 为可选项，不配即可开箱使用）。

---

## 📁 项目文件架构

```text
├── manifest.json                   # Chrome 扩展清单 (Manifest V3, v2.3)
├── background.js                   # Service Worker：Groq VPN 路由容灾、串行队列、429 重试、分块翻译
├── content.js                      # 页面交互引擎：大内容框、高清灯箱、三档重要度、防漏录音频引擎
├── content.css                     # 悬浮工具栏、放大视图弹窗、灯箱、三档高亮与台词弹窗样式
├── popup.html                      # 扩展配置面板（含 GCP JSON 导入、Groq 通道与长视频/防连截选项）
├── popup.js                        # 扩展弹窗控制逻辑、通道诊断与配置导入导出
├── apps_script.gs                  # Google Apps Script 后端（网盘/表格同步、三档高亮、GCP 受限授权、Groq 中转）
├── cloudflare-worker-groq-proxy.js # 可选：Cloudflare Workers Groq 反向代理部署模板
├── icon.png                        # 扩展应用图标
├── LICENSE                         # MIT 开源许可证
├── CHANGELOG.md                    # 版本更新日志
├── .gitignore                      # Git 忽略配置
└── README.md                       # 项目详细说明文档
```

---

## 📄 开源许可证

本项目基于 [MIT License](LICENSE) 开源发布，欢迎自由使用、优化与分发。
