# PDF Studio — 全能 PDF 转换与阅读器

PDF Studio 是一款面向 Windows 和 macOS 的本地离线桌面应用：内置高清 PDF 阅读器，支持 Word / PPT 与 PDF 双向转换、多格式图片合成 PDF、PDF 转长图、本地离线 OCR（RapidOCR）与可搜索双层 PDF、本机转换历史管理，以及可选的 OpenAI 兼容 AI 总结与文档问答。

阅读、转换、OCR 与双层 PDF 全部在本机完成，**不加载 CDN、不需要 Node.js 构建，也不依赖云端转换服务**。只有你主动使用 AI 总结 / 问答并配置服务商后，所选文档的文本才会发送给你指定的 AI 服务；默认未配置 Key，不会发起任何 AI 请求（详见下方“隐私与 AI 数据边界”）。

## 功能清单

### PDF 阅读器

- 100% 离线渲染，后端基于 PyMuPDF，中文与内嵌字体由本机直接绘制。
- 打开本地 PDF（点击选择或拖拽），支持多份文档会话缓存。
- 工具栏：放大 / 缩小、恢复 100%、适应宽度、适应整页、上一页 / 下一页、页码跳转、左旋 / 右旋 90°。
- 阅读背景：白纸、护眼、暗色，主题选择自动保存在本机。
- 左侧面板：缩略图、文档目录大纲（TOC）、搜索结果。
- 全文搜索：不区分大小写，支持中文；返回命中页码、上下文片段与归一化高亮框，回车自动跳到第一处，并在画布上覆盖黄色高亮。
- 快捷转换：对当前打开的 PDF 一键「转 Word」「转 PPT」「转长图」，无需重复上传。
- 键盘操作：`←` / `→` 或 `PageUp` / `PageDown` 翻页，`Home` / `End` 首尾页，`Ctrl + +` / `Ctrl + -` 缩放，`Ctrl + 0` 恢复 100%。
- **AI 助手抽屉**（阅读器右侧，可展开 / 收起）：文档总结、多轮文档问答、本页 / 全文 OCR；独立于阅读区，可一边看原文一边生成。
  - 总结：核心速览 / 章节大纲 / 合同审查 / 论文精读四种风格，可填自定义要求与页码范围；长文档自动 Map-Reduce。
  - 问答：围绕当前 PDF 多轮追问，长文档按问题相关性选页并带入摘要；回答中的 `[第N页]` 可点击跳转到对应页面。
  - OCR：本地识别当前页或整份 PDF，结果可复制、导出 TXT / Markdown / Word，或一键生成可搜索双层 PDF。
  - AI 输出用轻量本地 Markdown 渲染（不加载任何外部库），支持复制与导出 Markdown / Word。
- 左侧栏底部「AI 设置」入口与 AI 配置状态实时显示。

### Word / PPT 互转

| 方向 | 实现 | 说明 |
| --- | --- | --- |
| Word → PDF | 本机 COM（Microsoft Word → WPS 文字）优先，失败自动回退 LibreOffice headless | 支持 `.doc`、`.docx`，兼容中文路径 |
| PPT → PDF | 本机 COM（Microsoft PowerPoint → WPS 演示）优先，失败自动回退 LibreOffice headless | 支持 `.ppt`、`.pptx` |
| PDF → Word | `pdf2docx` | 输出 `.docx`，支持 `1-3,5` 或留空全部页面 |
| PDF → PPT | PyMuPDF + `python-pptx` | `visual` 高保真 / `editable` 可编辑两种模式，支持页码范围 |

**PPT 双模式说明**

- `visual`（高保真，默认）：PyMuPDF 以指定 DPI 高分辨率渲染每一页为 PNG，再放入与第一页宽高比精确一致的幻灯片。完整保留字体、矢量图形、图表与排版。若 PDF 混合了不同页面尺寸，其余页面会等比缩放并居中，不拉伸变形。
- `editable`（可编辑）：提取文本块的位置、字号、粗体、斜体、颜色、字体，重建为 PowerPoint 文本框；图片单独提取并放回原位置。适合二次编辑，复杂排版与矢量图形建议使用高保真模式。

**Office 引擎探测与安全清理**

- 后端实时探测本机注册的 `Word.Application`、`KWPS.Application` / `wps.Application`、`PowerPoint.Application`、`KWPP.Application` / `wpp.Application`，以及 `soffice` 可执行文件。
- 左侧栏底部展示 Microsoft Office / WPS Office / LibreOffice 的可用状态，点击刷新可重新探测。
- COM 调用在独立线程中执行，严格配对 `pythoncom.CoInitialize()` / `CoUninitialize()`；文档在 `finally` 中关闭、应用退出，释放 COM 引用后再卸载 COM 库。程序记录本次 `DispatchEx` 新建的进程 PID（带短暂重试）；若优雅退出超时，只清理本次启动的进程，不影响用户已打开的 Office 文档。
- 所有引擎都不可用或转换失败时，返回清晰中文错误，并列出每个引擎的失败原因；不会留下半成品输出。

### 图片合 PDF

- 支持 `.jpg` / `.jpeg` / `.png` / `.webp` / `.bmp` / `.tiff` / `.tif` / `.gif`，一次可添加多张不同格式的图片。
- 自动应用 EXIF 方向（`ImageOps.exif_transpose`）；RGBA / LA / 带透明信息的调色板图会合成到白底；动图取第一帧。
- 图片网格支持拖拽排序，以及上移、下移、单张删除、清空。
- 页面模式：
  - `original`：页面宽高比跟随每张原图，96 DPI 像素到 PDF 点的映射；
  - `a4`：A4 纵向 `210 × 297 mm` 或横向 `297 × 210 mm`，等比缩放、水平垂直居中，四周边距可设 `mm` 或 `px`，不裁剪原图。
- 输出为 PDF 后可直接下载、另存为、打开所在文件夹，或在内置阅读器中打开。

### PDF 转长图

- DPI：100 / 150 / 200 / 300；页码范围支持 `1-3,5` 等格式。
- 输出模式：单张长图 JPG，或逐页 JPG 打包 ZIP。
- 可配置页间距、背景色、分隔线颜色（2px 居中分隔线）、JPG 质量 60–95。
- **超长图保护**：
  - 遵循 JPG 单边最大 65,535 px 的规范限制；
  - 额外限制画布总像素（默认 60,000,000 像素，约 180 MB RGB 画布）以避免超大内存占用；
  - 超限时可选择「自动等比降采样」生成安全尺寸的单张长图，或选择「分段打包 ZIP」按页面边界拆成多张不超过限制的长图；
  - 单页本身超限时也会进行保护；
  - 两种保护的实际触发都会在响应的 `notice` 字段和界面结果中明确告知用户，并附带原始尺寸、实际尺寸、等效 DPI、分段数等信息。
- 逐页模式也会检查单张 JPG 的尺寸上限；某页超限时仅对该页降采样并提示。
- 生成后右侧显示长图缩略预览、规格标签和保护提示，可点击原图放大或下载；ZIP 模式展示分段摘要。

### OCR 识别（本地离线）

独立页面位于左侧「OCR 识别」，同时阅读器 AI 抽屉中也可对当前页 / 全文做 OCR。

- **引擎**：`rapidocr-onnxruntime`（RapidOCR + ONNX Runtime），中英文识别模型随 Python 依赖安装在本机。
  - **懒加载**：只有第一次真正识别时才创建引擎，启动页面 / 打开阅读器 / 普通转换不会加载 OCR 模型。
  - 单进程内引擎复用同一实例，带线程锁；不联网、不调用云 OCR。
- **输入**：
  - 一个扫描版 PDF（可用页码范围，如 `1-3,5`，留空为全部页）；
  - 或多张图片（JPG / JPEG / PNG / WebP / BMP / TIFF / GIF，一次最多 80 张，按添加顺序逐页识别）。
  - 一个任务只接受「一个 PDF」或「多张图片」，不允许混合；自动处理 EXIF 方向、透明背景白底、动图首帧。
- **清晰度**：渲染 DPI 可选 150 / 200 / 300（默认 200）。初次识别会加载模型，通常需要数秒；页数越多耗时越长。
- **页面结果**：每页文本、行数、字符数、像素尺寸、平均置信度（0–1 分数，界面以百分比显示）与逐行框；整体结果含总字符数、平均置信度、带 `--- 第 N 页 ---` 标记的合并文本。
- **文字导出**：TXT / Markdown / Word（`.docx` 用 `python-docx` 生成，正常段落与标题），文件名以 `_OCR` 结尾；记录历史为 `ocr-export`。
- **可搜索双层 PDF**：
  - 扫描页：按 OCR 行的位置、大小写入**不可见文字层**（PyMuPDF `render_mode=3`），原页面图像与外观完整保留；
  - 原生文字页：已有足够文字层的页面直接保留，不重复叠加 OCR；混合型 PDF 只处理扫描页；旋转 / 裁剪偏移页或图片源会重建栅格页并叠加文字层；
  - 字体：优先嵌入 `simhei.ttf` → `simsun.ttc` → `msyh.ttc` 并做子集化，尽量保留中英文与空格；没有可用系统字体时回退 PyMuPDF 内置 `china-s`；
  - 输出 `_可搜索双层.pdf`，可在 PDF Studio 阅读器中直接打开、搜索、高亮与复制，也可用 PyMuPDF `get_text()` / `search_for()` 验证；
  - 记录历史为 `ocr-searchable-pdf`。
- **任务生命周期**：OCR 任务源文件复制到 `data/ocr_jobs/{job_id}/`；内存中最多保留 16 个最近任务，12 小时后过期并清理对应目录。重启应用后旧任务失效，需要重新识别；导出的文件本身仍保留在 `data/outputs`。
- **说明**：`PDF → Word` 与 `editable` PPT 仍只重建已有文字层，不会自动应用 OCR；需要扫描件的可编辑内容时，先用本页「OCR 识别」导出 Word / 生成双层 PDF。AI 总结 / 问答在勾选“扫描件自动 OCR”时可自动触发本地 OCR。

### AI 总结与文档问答（OpenAI 兼容）

左侧栏底部「AI 设置」配置服务商；阅读器顶部「AI 助手」打开抽屉使用。

**预设服务商**（均为 OpenAI 兼容的 `POST {base_url}/chat/completions`）：

| 预设 ID | 显示名称 | 默认 Base URL | 默认模型 | 是否需要 API Key |
| --- | --- | --- | --- | --- |
| `deepseek` | DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` | 是 |
| `qwen` | 通义千问 Qwen | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` | 是 |
| `zhipu` | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-flash` | 是 |
| `kimi` | Kimi（月之暗面） | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` | 是 |
| `openai` | OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` | 是 |
| `ollama` | 本地 Ollama | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` | 否（也可填自定义地址 / 模型） |

也可以修改为任意 OpenAI 兼容端点（Base URL 不应包含末尾 `/chat/completions` 重复路径）。本机 `127.0.0.1` / `localhost` / `::1` 地址允许不填 Key（例如 Ollama、LM Studio 的兼容接口）。

**AI 设置**

- 保存到 `data/ai_settings.json`；可设 `base_url`、`model`、`api_key`、`temperature`（0–2，默认 0.3）、`max_chunk_chars`（500–30000，默认 12000）、`auto_ocr_for_scan`（默认开）。
- **API Key 脱敏**：`GET/PUT /api/ai/settings` 的响应永远不含 `api_key` 原文，只返回 `has_api_key` 与 `api_key_masked`（如 `sk-****1234`）；界面输入框从不回显已保存密钥。
- 更新设置时：`api_key` 为空 / 未传且未显式清除时保留旧 Key；输入新值替换；`clear_api_key=true` 清除（同时传入的新值也不会生效）。Cookie/前端不做持久化，密钥只在后端本机配置文件。注意：配置文件中的 Key 是明文存储，请自行保护本机与 `data/` 目录。
- 「测试连接」发送一条极短的 OpenAI 兼容请求（非流式），返回耗时与模型回显；401/403、404、429、5xx、超时、连接失败都有中文错误说明。测试时可使用未保存的草稿值。
- Ollama 预设假定本机已运行 Ollama 并拉取了相应模型（如 `ollama pull qwen2.5:7b`）；本项目不会代你安装 / 启动 Ollama，测试也没有真实运行 Ollama。

**文档总结**

- 四种模式：`summary` 核心速览、`outline` 章节大纲、`contract` 合同审查、`paper` 论文精读；支持补充自定义提示与页码范围。
- 文本来源：PDF 已有文字层；扫描页在 `auto_ocr_for_scan=true` 时使用本地 OCR（进度中显示处理到第几页）；关闭时若整份 PDF 都无文字层，会返回中文错误（`scanned_pdf_needs_ocr`），混合型只提取文字页并标出跳过页。
- **SSE 流式**（`text/event-stream`）事件：
  - `status`：阶段进度（提取 / OCR / 生成 / 分段 / 汇总，含页码与分段进度）
  - `meta`：文档画像（`text` / `mixed` / `scanned`）、页数、字符数、是否使用 OCR、是否 Map-Reduce、分段数与分段上限
  - `delta`：增量文本（`text` 字段）
  - `done`：最终 `content`、模式、是否 Map-Reduce、页数、模型等
  - `error`：流内错误（`message` 中文说明 + `code`）
- **短文档**：单次流式调用直出；**长文档**：按页边界分块（尽量不拆页，超长页按长度切段并重复页码标记）→ 逐块 Map 精炼成带页码的要点 → Reduce 流式生成最终总结。提示词要求引用 `[第N页]`，界面会把该格式渲染为可点击引用标签并跳转到对应页。
- 导出 Markdown / Word：SSE 完成后通过 `/api/ai/export` 生成，历史记录类型 `ai-export`。

**文档问答**

- SSE 流式多轮问答，界面发送最近 12 条完整对话作为 `history`；用户输入框 Enter 发送、Shift+Enter 换行；可随时停止生成。
- 短文档（全文 ≤ 当前分段阈值）：直接把带页码的全文作为上下文。
- 长文档：先取调用方提供的 AI 总结（若已有该文档总结）或本地抽取式摘要，再按问题关键词对每页打分，按相关度选取页片段，按原页顺序拼接进上下文；前端会在请求中带上当前总结（如有）。响应 `meta` 提供 `selected_pages`、`page_scores`、`long_document`、`summary_used` 等用于界面提示。
- 检索是轻量的关键词 / 字词匹配，不是向量数据库；问题过泛或文档很长时可能选不到全部相关页，建议指明关键词 / 页码范围，或先做总结。
- 空问题返回 `400 empty_question`；上游错误在流内 `error` 事件中返回；问答导出为 Markdown / Word，历史上仍是 `ai-export`。
- AI 输出可能不准确、引用页码由模型生成，请以 PDF 原文为准；`[第N页]` 若超出当前文档页码只会提示，不会跳转。

**隐私与 AI 数据边界**

- OCR、阅读、转换、长图、OCR 文本导出与双层 PDF 全程本机，不向 AI 服务发送任何内容。
- 只有点击「开始总结」/「发送」时，后端才把**提取后的文档文本（或长文的相关片段与摘要）、问题、最近对话与自定义提示**发送到你配置的 AI Base URL。不会上传原始 PDF 文件本身（除了扫描件先在本地 OCR，发送的是 OCR 文本）。
- 未配置 Key 时远程预设不会发起 AI 请求，只会给出配置提示；本地地址（Ollama 等）允许无 Key。
- 应用自身没有遥测；AI 服务商的数据使用政策由其自身决定。

### 转换记录

- 记录保存在 `data/history.json`，最多保留最近 500 条，支持按转换类型筛选、刷新、移除记录。
- 每条记录包含输出名、转换类型、来源文件、大小、时间等。
- 历史操作：图片 / PDF 预览（在阅读器打开 PDF）、下载 / 另存为、打开所在文件夹、删除记录。
- 删除历史记录**不会删除**输出文件；删除输出文件后，记录可能保留，但下载会返回带中文说明的 404。

### 首次入门与自动更新

- 首次打开应用会自动弹出 4 步入门教程（欢迎、阅读、互转与 OCR、AI 与更新），插画全部为本地内联 SVG；可点击步骤圆点或使用左右方向键切换，`Esc` 关闭。关闭后写入 `localStorage` 标记 `pdf_studio_onboarding_v1`，后续启动不再自动弹出。
- 可随时在「关于软件」页面点击「查看入门教程」重新打开。
- 自动更新卡片只保留版本号、上次检查时间、状态徽章、「启动时自动检查更新」开关与「检查更新」按钮；切换开关后即时调用 `PUT /api/update/settings` 保存 `auto_check`，无需再点保存。
- 点击「检查更新」直接调用 `POST /api/update/check`（不携带仓库 / 渠道 / 分支 / Token 草稿），由后端使用内置仓库与已保存配置；检测到新版本时展示版本号、发布时间、更新日志、「前往 GitHub 发布页」。源码版提供「一键更新」，安装版有匹配附件时提供「下载安装包」。

### 桌面特性

- 后台线程启动本地 FastAPI / Uvicorn 服务，监听 `127.0.0.1` 的随机空闲端口。
- 通过 pywebview 打开原生窗口。Windows 使用 Edge WebView2，macOS 使用 Cocoa 和 WKWebView。
- 通过 pywebview JS API 提供：
  - 原生「另存为」文件对话框并复制输出文件（`save_as`）；
  - 在资源管理器中打开输出目录（`open_output_folder`）；
  - 在资源管理器中定位某个输出文件（`reveal_output`）。
- 浏览器调试模式（`--web`）下，这些操作自动退化为浏览器下载和请求本地接口打开目录。

## 界面预览（功能结构）

```text
┌──────────────┬─────────────────────────────────────────────────────┐
│ PDF Studio   │ 顶部标题 / 本机处理提示 / 输出目录                  │
│              ├─────────────────────────────────────────────────────┤
│ PDF 阅读器   │                                                     │
│ Word 互转    │                当前功能页面                         │
│ PPT 互转     │                                                     │
│ 图片合 PDF   │                                                     │
│ PDF 转长图   │                                                     │
│ OCR 识别     │                                                     │
│ 转换记录     │                                                     │
│              │                                                     │
│ AI 设置      │                                                     │
│ 本机引擎状态 │                                                     │
│ Office/WPS…  │                                                     │
└──────────────┴─────────────────────────────────────────────────────┘
```

界面使用本地系统字体栈（微软雅黑 / Segoe UI 等）与内嵌 SVG 图标，无任何远程字体、脚本或样式。

## 技术栈

- Python 3.12
- FastAPI + Uvicorn + python-multipart
- pywebview（Windows 下使用 Edge WebView2 / Chromium）
- PyMuPDF（PDF 读取、渲染、提取、长图）
- Pillow + img2pdf（图片规范化与 PDF 处理）
- pdf2docx（PDF → Word）
- python-pptx（PDF → PPTX）
- python-docx（OCR 文本 / AI 内容导出 Word）
- RapidOCR + ONNX Runtime（`rapidocr-onnxruntime`，本地中英文 OCR 与双层 PDF 文字层）
- pywin32（Word / PowerPoint 的 COM 自动化）
- httpx（OpenAI 兼容接口的非流式 / SSE 流式客户端，禁用系统代理 `trust_env=False`）
- 原生 HTML5 + CSS3 + ES6 JavaScript（无框架、无打包器、无 Node 依赖）
- pytest + httpx / FastAPI TestClient

本次验证的依赖版本：FastAPI 0.168.4、Uvicorn 0.58.0、PyMuPDF 2.3、pywebview 6.2.1、python-pptx 1.0.2、pdf2docx 0.5.13、Pillow 13.0.0、pywin32 312、rapidocr-onnxruntime 1.4.4、onnxruntime 1.32.0、python-docx 1.2.0、httpx 0.29.0。`requirements.txt` 使用兼容的版本范围约束。

## Android 移动版（`mobile/`）

`mobile/` 是基于 **Capacitor 7 + Vite + React + TypeScript** 的独立 Android 工程（包名 `com.yifanzhang.pdfstudio`，应用名 `PDF Studio`，版本 `1.0.0`），与桌面 Python 代码完全隔离：

- **100% 离线核心**：`pdfjs-dist` 阅读器（本地 Worker、中文 CMap 与标准字体）、图片合 PDF（`pdf-lib` + Canvas）、PDF 转长图（含 Canvas 高度/面积保护）、PDF → Word（`docx`，文字段落 + 页面快照）、PDF → PPT（`pptxgenjs`，高保真图片 / 文本模式）、文字提取与 Google ML Kit 中文离线 OCR（原生 Capacitor 插件）。
- **可选联网能力**：与桌面端一致的 OpenAI 兼容 AI 总结 / 多轮问答（4 套模板、长文 Map-Reduce、流式输出、可点击 `[第N页]` 引用），以及关于页的 GitHub Release 自动更新（403/429 限流时公开网页回退，优先 `.apk` 资产）。
- **移动体验**：顶部栏 + 抽屉 + 底部导航、安全区适配、横竖屏 / 平板布局、首次 4 步教程（Preferences 持久记录）、本机转换记录、作者与微信一键复制。
- **原生入口**：支持 Android 系统文件选择器与 `ACTION_VIEW`（“用其他应用打开”）传入 PDF；保存到公共 `Download/PDFStudio/` 或调用系统分享；截图 / 扫描件离线 OCR；可选局域网转发 Word / PPT → PDF。
- **三端发布**：`.github/workflows/release.yml` 新增 `build-android`（`ubuntu-latest`、Node 20、JDK 17、Android 35），并随 Windows `.exe`、macOS `.dmg` 一起发布 `PDFStudio-<version>-android.apk`。

完整架构、原生插件方法、权限、构建命令、测试与限制见 **[mobile/README.md](mobile/README.md)**。普通桌面端用户不受影响，仍按下方说明运行与构建。

## 环境要求

- Windows 10 / 11 64 位或 macOS。仅 Windows 支持 COM 自动化。
- Python 3.12，安装时建议勾选 `Add python.exe to PATH`。
- Windows 需要 Microsoft Edge WebView2 Runtime（Windows 11 通常已内置；Windows 10 如缺失请安装 Evergreen Runtime）。
- Word / PPT 转 PDF 需要至少一种本机办公引擎：
  - Microsoft Office（Word 与 PowerPoint）；
  - WPS Office（WPS 文字与 WPS 演示）；
  - 或 LibreOffice（`soffice` 位于 PATH 或默认安装目录，仅作自动回退）。
- PDF 阅读、PDF → Word、PDF → PPT、图片合 PDF、PDF 转长图、本地 OCR 与双层 PDF 不需要任何 Office 软件或 AI Key。
- AI 总结 / 问答需要你在「AI 设置」中配置的 OpenAI 兼容服务（远程服务通常需 API Key；本地 Ollama 需自行安装并启动）；不使用 AI 功能时完全不需要联网。
- 运行时不依赖互联网。首次创建虚拟环境并安装依赖时需要网络（或使用内网 pip 镜像）；RapidOCR 的 ONNX 模型随 `rapidocr-onnxruntime` 包安装，装好后 OCR 可完全离线运行。

> 普通用户无需自行安装 Python 与依赖：直接运行 `dist\PDFStudio-Setup-<version>.exe` 安装即可（见「构建安装程序与卸载」）。下面各节面向源码运行与开发。

## 启动方式

### 方式一：一键启动（推荐）

双击 `run.bat`，或在命令行中执行：

```bat
run.bat
```

脚本会自动：

1. 查找 Python 3.12 并创建 `.venv`（如不存在）；
2. 检查依赖是否缺失，必要时执行 `pip install -r requirements.txt`；
3. 启动 `app.py`，打开桌面窗口。

> 若 `.venv` 已存在但不是 Python 3.12，请先关闭占用它的程序，删除项目内的 `.venv` 文件夹，再重新运行 `run.bat`。

### 方式二：手动启动

```powershell
cd "D:\AI项目全新栏目"
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

### 浏览器调试模式

```powershell
# 仅启动本地服务，自动打开默认浏览器（控制台会打印实际端口）
.\.venv\Scripts\python.exe app.py --web

# 不自动打开浏览器，适合自动化或远程调试
.\.venv\Scripts\python.exe app.py --web --no-browser

# 指定端口
.\.venv\Scripts\python.exe app.py --web --no-browser --port 8765
```

`app.py` 可用参数：

| 参数 | 说明 |
| --- | --- |
| `--web` | 不打开 pywebview 桌面窗口，仅启动本地 Web 服务 |
| `--no-browser` | 与 `--web` 合用，不自动打开浏览器 |
| `--host` | 监听地址，默认 `127.0.0.1`（仅本机可访问） |
| `--port` | 端口，默认 `0` 自动分配随机空闲端口 |
| `--debug` | 详细日志；桌面模式开启 WebView 开发者工具 |

## 数据目录与隐私

默认工作根目录为项目目录（Windows 便携版为可执行文件所在目录，macOS 安装版为用户的 Application Support 目录），数据位于：

```text
data/
├── uploads/
│   └── readers/          # 阅读器已打开文档的本地副本（用于会话渲染与直接转换）
├── outputs/              # 转换输出文件（实际文件名为 <file_id>__<显示名>）
├── ocr_jobs/             # OCR 任务的临时源文件（按 job_id，12 小时过期，最多 16 个任务）
├── logs/                 # 仅窗口态无控制台启动时写入的日志（app.log / app-error.log，见下文）
├── ai_settings.json      # AI 服务商 / 模型 / API Key 等设置（本机明文 JSON）
└── history.json          # 转换历史记录（JSON，UTF-8）
```

目录选择规则（实现见 `backend/config.py`）：

1. 显式设置了 `PDF_STUDIO_DATA_DIR` / `PDF_STUDIO_HOME` 时始终以环境变量为准；
2. 非冻结态（`python app.py`）默认使用项目目录下的 `data\`；
3. 冻结态（`PDFStudio.exe`）默认使用可执行文件旁的 `data\`（便携式；例如安装到 `%LOCALAPPDATA%\Programs\PDF Studio` 时为 `%LOCALAPPDATA%\Programs\PDF Studio\data`，当前用户可写）；
4. 冻结态下两个环境变量都未设置、且安装目录不可写（例如安装到 `C:\Program Files\PDF Studio`）时，自动回退到 `%LOCALAPPDATA%\PDF Studio\data`，避免运行时权限报错。可写探测只在安装目录创建并立即删除一个临时探测文件，不改动已有文件；`backend.config.USING_FALLBACK_DATA_DIR` 标记当前是否处于回退状态。

可通过环境变量调整：

| 变量 | 说明 |
| --- | --- |
| `PDF_STUDIO_DATA_DIR` | 直接指定 data 目录 |
| `PDF_STUDIO_HOME` | 指定工作根目录（其下创建 data） |
| `PDF_STUDIO_MAX_UPLOAD_MB` | 单文件上传上限，默认 `300` |
| `PDF_STUDIO_MAX_CANVAS_PIXELS` | 长图总像素保护线，默认 `60000000`，上限受 `ImageLimits` 默认值封顶 |
| `PDF_STUDIO_COM_TIMEOUT` | 单次 COM 转换超时秒数，默认 `180` |
| `PDF_STUDIO_LIBREOFFICE_TIMEOUT` | LibreOffice 单次超时秒数，默认 `180` |
| `PDF_STUDIO_SOFFICE` / `SOFFICE_PATH` | 显式指定 `soffice` 可执行文件路径 |

**隐私说明**：阅读、转换、OCR 等文件处理均在本机进程内完成，后端只监听 `127.0.0.1`，没有遥测、统计或外部 CDN 请求。**只有主动使用 AI 总结 / 问答时**，才会向你配置的 AI 服务发送提取后的文档文本（或长文片段 + 摘要）、问题、最近对话与自定义提示；原始 PDF 不会直接上传，扫描件先在本机 OCR。`data/ai_settings.json` 中的 API Key 为明文保存，请保护本机数据目录，勿把该文件 / `data/` 提交或分享。转换输出会一直保留在 `data/outputs`，需要时请手动清理；界面中的「打开输出目录」可以快速定位。

## 项目结构

```text
AI项目全新栏目/
├── app.py                              # 桌面入口：本地服务线程 + pywebview + JS API + --web
├── run.bat                             # Windows 一键启动（.venv / 依赖检测）
├── requirements.txt
├── README.md
├── pytest.ini                          # 测试配置（testpaths / 关闭 faulthandler 噪声）
├── .gitignore
├── assets/
│   ├── pdf_studio.ico                  # 16/32/48/64/128/256 多分辨率图标（主程序 + 安装/卸载共用）
│   └── pdf_studio_preview.png          # 图标多尺寸预览（generate_icon.py 生成）
├── installer/
│   ├── generate_icon.py                # Pillow 图标生成脚本（可复现）
│   ├── pdf_studio.spec                 # PyInstaller onedir / windowed 打包配置
│   ├── pdf_studio.iss                  # Inno Setup 6 中文安装 / 卸载脚本
│   ├── build_installer.ps1             # 一键构建：图标 → 主程序 → 冒烟 → 测试 → 安装包
│   ├── build_installer.bat             # 双击封装（调用 build_installer.ps1）
│   └── third_party/ChineseSimplified.isl  # Inno Setup 官方简体中文语言文件
├── backend/
│   ├── __init__.py
│   ├── config.py                       # 路径（冻结态数据目录回退）、后缀白名单、上传与长图限制
│   ├── errors.py                       # 中文业务异常
│   ├── models.py                       # Pydantic 模型 + 线程安全历史记录
│   ├── storage.py                      # 上传保存、输出查找、MIME、资源管理器定位
│   ├── main.py                         # FastAPI 路由、异常处理、静态文件托管
│   └── services/
│       ├── __init__.py
│       ├── pdf_utils.py                # 页码范围解析、旋转归一化、归一化高亮框变换
│       ├── office_service.py           # 引擎探测、COM 线程、LibreOffice 回退、PDF↔Word/PPT
│       ├── image_service.py            # 图片合 PDF、PDF 长图、超长图保护规划
│       ├── pdf_service.py              # PDF 阅读器会话、渲染、缩略图、全文搜索
│       ├── ocr_service.py              # RapidOCR 懒加载、识别任务、导出、可搜索双层 PDF
│       └── ai_service.py               # AI 设置/脱敏、OpenAI 兼容调用、总结/问答、导出
├── frontend/
│   ├── index.html                      # 语义化页面结构 + 内嵌 SVG 图标库
│   ├── styles.css                      # 现代桌面 UI、响应式、动画与主题
│   └── app.js                          # 原生 ES6 交互（阅读器、转换、拖拽排序、历史）
├── mobile/                             # 独立 Capacitor Android 工程（构建产物与 node_modules 已忽略）
│   ├── README.md                       # Android 架构、环境、构建与限制
│   ├── src/lib/                        # pdfEngine / imagePdf / longImage / office / ai / updater 等
│   ├── src/pages/                      # 移动端 10 个功能页面
│   ├── src/test/                       # node:test + tsx 单元测试（31 项）
│   ├── android/                        # 原生 Android 工程 + PdfStudioNativePlugin（ML Kit OCR 等）
│   └── scripts/                        # 离线资产准备、品牌图标生成、构建环境辅助下载
├── tests/
│   ├── conftest.py                     # 整个 pytest 会话共享的隔离临时数据目录
│   ├── test_converters.py              # 基础转换 / 阅读器 / 历史等验收测试（21 项）
│   ├── test_ai_ocr.py                  # RapidOCR、双层 PDF、AI 设置 / SSE / Mock 测试（17 项）
│   ├── test_updater.py                 # GitHub 自动更新 / 安装包更新器（含 Mock GitHub 服务）
│   ├── test_desktop_bridge.py          # 桌面桥接 JS API（配套 desktop_bridge.test.cjs）
│   ├── test_config_paths.py            # 数据目录决策 / 冻结态回退（12 项）
│   ├── test_windowed_stdio.py          # 窗口态 stdout/stderr 为 None 的启动回归（2 项）
│   └── desktop_bridge.test.cjs
├── build/                              # 构建中间产物（.gitignore；可删除重建）
├── dist/
│   ├── PDFStudio/                      # PyInstaller onedir 主程序（PDFStudio.exe + _internal/）
│   ├── PDFStudio-Setup-<version>.exe   # Inno Setup 安装程序（由 build_installer.ps1 生成）
│   └── PDFStudio-<version>-android-debug.apk  # Android 移动版调试签名 APK
└── data/                               # 运行时自动创建（不包含在源码清单中）
```

## API 一览

所有接口位于同一本地服务下，默认前缀 `http://127.0.0.1:<port>`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查（含引擎探测、OCR 运行时状态与 AI 概要；不返回密钥） |
| GET | `/api/engines` | 探测 Word / PPT 可用引擎（Office / WPS / LibreOffice） |
| POST | `/api/convert/word-to-pdf` | 上传 `.doc/.docx` → 生成 PDF |
| POST | `/api/convert/ppt-to-pdf` | 上传 `.ppt/.pptx` → 生成 PDF |
| POST | `/api/convert/pdf-to-word` | 上传 PDF 或传 `doc_id`；表单 `page_range` 可选 |
| POST | `/api/convert/pdf-to-ppt` | 上传 PDF 或传 `doc_id`；`mode=visual\|editable`，`page_range`，`dpi` |
| POST | `/api/convert/images-to-pdf` | 多文件字段 `files`；`page_mode`、`orientation`、`margin`、`margin_unit` |
| POST | `/api/convert/pdf-to-long-image` | 上传 PDF 或传 `doc_id`；`dpi`、`page_range`、`mode=long\|pages`、`page_gap`、`background`、`separator_color`、`jpg_quality`、`oversize_strategy=downscale\|split` |
| POST | `/api/reader/open` | 上传 PDF，创建内存会话并返回元信息、每页宽高与 TOC |
| GET | `/api/reader/{doc_id}/info` | 重新获取会话文档信息 |
| GET | `/api/reader/{doc_id}/page/{page_num}` | 渲染页面：`zoom` 或 `dpi`、`rotation=0\|90\|180\|270`、`format=png\|webp\|jpeg` |
| GET | `/api/reader/{doc_id}/thumb/{page_num}` | PNG 缩略图 |
| GET | `/api/reader/{doc_id}/search?q=...&rotation=...` | 全文搜索，返回 `page`、`snippet`、`rects`（归一化高亮框） |
| GET | `/api/files/{file_id}/download` | 下载输出文件（`Content-Disposition: attachment`） |
| GET | `/api/files/{file_id}/preview` | 内嵌预览（`inline`，用于图片或 PDF） |
| POST | `/api/files/{file_id}/reveal` | 在资源管理器中定位输出文件 |
| POST | `/api/open-output-dir` | 浏览器调试模式打开输出目录 |
| GET | `/api/history` | 获取转换记录 `{ items, total }` |
| DELETE | `/api/history/{item_id}` | 删除单条历史记录（不删除输出文件） |
| POST | `/api/ocr/recognize` | 本地 OCR：multipart `file`（一个 PDF）或 `files`（多张图片），可选 `doc_id`（阅读器会话）、`page_range`、`dpi=150\|200\|300`；返回任务与逐页结果 |
| POST | `/api/ocr/recognize/stream` | 同上，SSE 流：`progress`（`current/total/page/message`）、`result`、`error` |
| POST | `/api/ocr/export` | JSON `{job_id, format: "txt"\|"md"\|"docx"}`；导出 OCR 文本 / Word 并记历史 `ocr-export` |
| POST | `/api/ocr/searchable-pdf` | JSON `{job_id}`；生成可搜索双层 PDF 并记历史 `ocr-searchable-pdf` |
| GET | `/api/ai/settings` | 返回脱敏后的 AI 设置、6 个预设、限制范围与 `has_api_key/api_key_masked`（无 Key 原文） |
| PUT | `/api/ai/settings` | 更新预设 / `base_url` / `model` / `api_key` / `clear_api_key` / `temperature` / `max_chunk_chars` / `auto_ocr_for_scan` |
| POST | `/api/ai/test` | 连通性测试；可传未保存的覆盖字段（`provider_preset/base_url/api_key/model` 等），返回 `ok/message/latency_ms` |
| POST | `/api/ai/summarize` | 文档总结 SSE：JSON（`doc_id`、`mode`、`custom_prompt`、`page_range`、`max_chunk_chars`）或 multipart（`file` + 表单字段）；流事件 `status/meta/delta/done/error` |
| POST | `/api/ai/chat` | 文档问答 SSE：JSON（`doc_id`、`question`、`history`、`summary`、`page_range`、`max_chunk_chars`）或 multipart（`file`、`question`、`history` JSON 字符串…） |
| POST | `/api/ai/export` | JSON `{format: "md"\|"docx", title, content, kind: "summary"\|"chat"\|"other"}`；导出 AI 内容并记历史 `ai-export` |

转换接口成功时统一返回文件描述对象：`file_id`、`name`、`size_bytes`、`mime`、`kind`（`pdf/docx/pptx/image/zip`）、`previewable`、`created_at`、`download_url`、`preview_url`，并附带各转换专属字段（如 `engine`、`page_count`、`notice`、`width/height`、`segments` 等）。错误统一返回 `{ "detail": "中文说明", "code": "error_code", ... }`。

`/api/ocr/recognize` 返回的 OCR 任务对象包含 `job_id`、`source_type`、`source_names`、`page_count`、`page_numbers`、`dpi`、`profile`、`confidence`、`total_chars`、`text` 与 `pages[]`（每页 `page/index/text/lines/line_count/char_count/avg_confidence/min_confidence/width/height/dpi`；`lines[]` 含 `text/score/box`）。`ocr-export`、`ocr-searchable-pdf`、`ai-export` 输出同样是上述文件描述对象，另带 `format/page_count/avg_confidence/layer_pages/preserved_pages/raster_pages` 或 `content_kind` 等附加字段。

SSE 响应使用标准 `event: <type>` + `data: <JSON>\n\n` 分帧；`/api/ai/*` 的请求校验、缺少 Key 等错误在开始流之前以普通 HTTP JSON 错误返回，开始流后的提取 / OCR / 上游模型错误以 `error` 事件返回。AI 接口向上游发送 `stream:true`（Map 阶段除外），支持标准 OpenAI 兼容 SSE 与非流 JSON 回退。

### 搜索高亮坐标约定

`rects` 内每个矩形为 `[x0, y0, x1, y1]`，均为 `0–1` 的归一化值，原点在**当前显示方向**的页面左上角。它已经同时包含：

1. PDF 页面自身的 `/Rotate` 旋转；
2. 阅读器视图旋转（`rotation` 参数）的顺时针 90° 变换。

因此前端只需按百分比把框覆盖在渲染图上即可，无需再次转换。

## 自动化测试

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m pytest -v
# 或只跑基础测试 / 新增 OCR 与 AI 测试：
.\.venv\Scripts\python.exe -m pytest -v tests/test_converters.py
.\.venv\Scripts\python.exe -m pytest -v tests/test_ai_ocr.py
```

`tests/conftest.py` 通过 `PDF_STUDIO_DATA_DIR` 为整次 pytest 会话创建独立临时数据目录，不会污染真实 `data/`；各测试文件共享该会话临时目录，测试之间可独立运行也可一起运行。Windows 构建脚本会先运行更新器与桌面桥接测试。

Android 工程有独立测试，不混入 pytest：在 `mobile/` 中执行 `npm test`（`node --import tsx --test src/test/*.test.ts`，31 项）。覆盖离线图片合 PDF / 文本提取与真实 Canvas 渲染、长图保护、DOCX / PPTX ZIP 结构、AI SSE / Map-Reduce / 多轮问答、GitHub 更新 API 与公开回退通道、版本 / CMap 资产对齐等。

> `pytest.ini` 关闭了 pytest 的 faulthandler 插件：PowerPoint 正常退出后，pywin32 释放 COM 代理时会触发由 COM 层处理的首次 RPC 异常，faulthandler 会把它打印成 `Windows fatal exception` 噪声（测试进程仍正常退出且 PDF 有效）。关闭该可选诊断插件后测试输出更清晰；如需诊断超时，可临时传入 `-p faulthandler`。

覆盖范围：

1. `/api/health`、`/api/engines`、静态首页与离线无 CDN 检查；
2. 图片合 PDF：PNG 透明通道、JPEG、WebP、BMP 多格式混排、原图 / A4 纵向 / A4 横向、边距、EXIF 方向、居中、预览下载与打开目录；
3. PDF 转长图：拼接尺寸与顺序、页码范围、页间距与分隔线、逐页 ZIP；超长图降采样与分段规划的纯函数单测；低阈值下真实走通降采样和分段 ZIP 两种保护路径；
4. PDF → Word：合法 DOCX、非空、中文内容、页码范围、从阅读器 `doc_id` 直接转换、越界页码中文错误；
5. PDF → PPT：`visual` 与 `editable` 两种模式、幻灯片数量、比例、图片、可编辑文本、粗体与颜色保留、从阅读器 `doc_id` 直接转换；
6. PDF 阅读器：打开、元信息、大纲、PNG / WebP 渲染、旋转渲染、缩略图、中文与英文全文搜索、高亮像素命中验证、视图旋转后的坐标变换、自带 `/Rotate` 页面的坐标正确性；
7. Word / PPT → PDF：若本机检测到可用 Office / WPS / LibreOffice，则进行真实端到端转换并检查转换后无新增残留进程；否则验证优雅的中文错误；同时无论本机是否安装办公软件，都用 mock 覆盖「COM 失败 → LibreOffice 成功」「全部失败」「无引擎」与 PPT 回退逻辑；
8. 历史记录新增、筛选、下载、删除、404 与无效文件编号；转换参数校验中文错误。
9. 桌面入口 JS API：使用假窗口验证另存为复制、缺少后缀自动补全、取消保存、非法文件编号拒绝、定位输出文件与打开输出目录（测试不弹真实对话框）。
10. **本地 OCR（真实 RapidOCR 推理）**：懒加载与单例；动态生成含中文 / 英文文字的真实图片与扫描 PDF（无文字层）；文本型 / 混合型 / 扫描型 PDF 的页数与文本画像；多格式图片 PNG / JPEG(EXIF 方向) / WebP / BMP / 透明 PNG；页码范围与 `doc_id` 来源；SSE 进度事件；每页文本、置信度与行框；TXT / Markdown / DOCX 导出与历史记录。
11. **可搜索双层 PDF**：扫描 PDF → 双层 PDF 后 PyMuPDF `get_text()` 可读、`search_for()` 可命中每页 OCR 行与中英文关键词；原始页面尺寸 / 图片保留；图片源与阅读器搜索接口（中文查询、高亮框）可用；`layer_pages/preserved_pages/raster_pages` 等结果字段正确。
12. **AI 设置**：6 个预设与默认值、API Key 响应脱敏、磁盘明文持久化（测试临时目录）、留空保留、输入新值替换、`clear_api_key` 清除优先、非法范围校验；mock 连通性测试、覆盖模型、缺 Key 中文错误与不可达地址中文错误。
13. **AI 总结 SSE**：短文档直出（多个 delta、`meta/done`、提示含引用规则与自定义要求）、multipart 上传 + 页码范围、流内页码越界错误；长文档触发 Map-Reduce（分段请求数量、每段非流式 / 最终 Reduce 流式、分块长度上限、分段页码保留、Reduce 汇总）；扫描 PDF 自动 OCR 进度与文本注入、关闭自动 OCR 的中文错误 / 混合型跳过扫描页。
14. **AI 问答 SSE**：短文档全文上下文；长文档关键词相关性选页（付款问题选中第 2 页、排除无关第 6 页附录）、第二轮带历史与摘要上下文并选中争议页、`history` 原样进入模型消息、流式增量拼接、空问题错误、multipart 上传；本地上下文选择 / 分块 / 自定义提示等辅助函数。
15. **AI 导出**：Markdown 与 Word 导出文件内容、标题与引用保留；历史 `ai-export` 记录；空内容校验；额外检查 OCR / AI 历史筛选。

> 说明：本机安装了 Microsoft Office 的 Word 与 PowerPoint，测试会对它们进行真实 COM 转换（首次启动各需要十几到二十几秒）。WPS 与 LibreOffice 在本机未安装，因此真实端到端未覆盖这两条路径；它们与优先级/回退逻辑由 mock 测试覆盖。

> OCR / AI 测试要点：`tests/test_ai_ocr.py` 使用真实 `rapidocr-onnxruntime` 对**测试运行时用 Windows 中文字体动态生成的图片 / 扫描 PDF**做推理（本机使用微软雅黑 / 黑体 / 宋体；可用环境变量 `PDF_STUDIO_OCR_TEST_FONT` 指定字体文件），不是打桩；首次加载模型与多页推理会花费数十秒，建议给 pytest 足够时间。AI 测试不调用任何付费 API：会话级 fixture 在本机 `127.0.0.1` 随机端口启动一个支持流式 SSE 与普通 JSON 的 mock OpenAI 兼容服务，记录并断言请求内容和调用次数。长文 Map-Reduce、自动 OCR、多轮问答与导出都在该 mock 上验证；**没有使用真实 DeepSeek / Qwen / 智谱 / Kimi / OpenAI / Ollama 账号做联网验收**。另外使用 Playwright（仅开发验证，不在 requirements/pytest 内）对 Web 模式做过新功能界面端到端冒烟。

## 在 macOS 构建与安装

在 macOS 上安装 Python 3.12，在项目根目录运行以下命令。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt pyinstaller
bash installer/build_macos.sh
```

脚本用 Pillow 生成 ICNS 和 1024 像素 PNG，用 PyInstaller 打包 `dist/PDF Studio.app`，以 `--web --no-browser` 在临时数据目录检查健康接口、版本和冻结态，再用 `hdiutil` 制作并校验 `dist/PDFStudio-<version>-macOS-<arch>.dmg`。每次构建只包含运行 Python 的架构。打开镜像后将应用拖入 Applications。当前流程没有配置 Developer ID 签名和 Apple 公证，下载后可能遇到 Gatekeeper 拦截。

安装版默认使用 `~/Library/Application Support/PDF Studio/data`。Windows 安装目录只读时回退到 `%LOCALAPPDATA%\PDF Studio\data`，其他系统只读时回退到 `~/.local/share/PDF Studio/data`。仍可设置 `PDF_STUDIO_HOME` 或 `PDF_STUDIO_DATA_DIR`。macOS 的 Word / PPT 转 PDF 需要另装 LibreOffice，程序会检测 `/Applications/LibreOffice.app/Contents/MacOS/soffice` 和 PATH 里的 `soffice`。

## GitHub Actions 三端发布

`.github/workflows/release.yml` 使用 Python 3.12 在 Windows、macOS 上分别构建并上传安装包；`build-android` Job 在 `ubuntu-latest` 上安装 Node 20、Temurin JDK 17、Android SDK 35 与 build-tools 35.0.0，运行移动端单元测试后构建 `PDFStudio-<version>-android.apk` 并上传 artifact。

1. 在 `backend/config.py` 更新 `APP_VERSION` 并提交。例如版本为 `1.0.1` 时，在对应提交上运行 `git tag v1.0.1` 和 `git push origin v1.0.1`。
2. 三端构建成功且文件名与标签版本一致后，发布任务用 `contents: write` 创建或更新 Release，自动生成说明并上传 Windows EXE、macOS DMG 与 Android APK。
3. 在 Actions 的 **Build and release PDF Studio** 中手动运行，默认只上传构建产物。需要补发时选择已有的 `v*` 标签并勾选 `publish`。分支运行始终跳过发布。

## Windows 构建安装程序与卸载

Windows 发行版由两层组成：PyInstaller `onedir` 主程序目录 + Inno Setup 6 安装程序（内含标准 Windows 卸载程序）。**版本号的唯一事实来源是 `backend/config.py` 的 `APP_VERSION`**；主程序文件版本资源、安装程序文件名、Windows「设置 → 应用」中显示的版本都由它派生。每次升级版本只需修改 `APP_VERSION` 后重新运行一键构建。

### 产物一览

| 路径 | 说明 |
| --- | --- |
| `dist\PDFStudio\PDFStudio.exe` | 主程序（`onedir`，窗口模式无控制台黑框；需与 `_internal\` 一起分发） |
| `dist\PDFStudio-Setup-<version>.exe` | 单文件安装程序（Inno Setup 6，中文 / 英文界面）；GitHub Release 资产 |
| `assets\pdf_studio.ico` | 16 / 32 / 48 / 64 / 128 / 256 px 多分辨率图标，嵌入主程序与安装 / 卸载程序 |
| `assets\pdf_studio_preview.png` | 图标多尺寸预览图 |

`build/` 与 `dist/` 已被 `.gitignore` 忽略（`installer/pdf_studio.spec` 通过 `!` 例外保留在版本控制中），构建产物不要提交到仓库。

### 环境准备（一次性）

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m pip install pyinstaller          # 本次使用 PyInstaller 6.22.3
winget install --id JRSoftware.InnoSetup -e --silent --accept-package-agreements --accept-source-agreements
```

- 只需在现有 `.venv` 中追加 PyInstaller，不会升级 / 改动其它依赖。
- Inno Setup 6 本次使用 6.7.3：脚本会自动探测 `PATH`、`%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe`、`Program Files (x86)` 与 `Program Files`；也可用 `-IsccPath` 指定。找不到时脚本会给出上面的 winget 安装命令。
- 简体中文语言文件已随项目内置：`installer\third_party\ChineseSimplified.isl`（来自 Inno Setup 官方仓库 `jrsoftware/issrc` 的 `Files/Languages/ChineseSimplified.isl`）；缺失或传入 `-ForceDownloadLanguage` 时，脚本会从同一 URL 重新获取。

### 一键构建（升级版本只需这一条）

双击 `installer\build_installer.bat`，或在 PowerShell 中执行：

```powershell
.\installer\build_installer.ps1
```

默认依次执行 5 步，任一步失败立即中止并返回非零退出码：

1. **图标**：`installer\generate_icon.py --verify` → 重新生成 `assets\pdf_studio.ico`（6 个尺寸）与预览图；
2. **主程序**：`python -m PyInstaller ... installer\pdf_studio.spec` → `dist\PDFStudio\`；
3. **冻结态冒烟**：启动 `dist\PDFStudio\PDFStudio.exe --web --no-browser --port <空闲端口>`（使用独立临时 `PDF_STUDIO_DATA_DIR`），校验 `GET /api/health`、`GET /`、`GET /api/engines`、`GET /api/update/settings` 均为 200 且版本 / `frozen=true` / 默认仓库正确，随后关闭并确认无残留进程；
4. **回归测试**：`.venv\Scripts\python.exe -m pytest -q tests/test_updater.py tests/test_desktop_bridge.py`；
5. **安装程序**：`ISCC.exe /DMyAppVersion=<version> /DMyAppVersionQuad=<x.x.x.0> installer\pdf_studio.iss` → `dist\PDFStudio-Setup-<version>.exe`，最后打印产物大小与 SHA256。

可选参数：

| 参数 | 作用 |
| --- | --- |
| `-SkipIcon` / `-SkipPyInstaller` / `-SkipSmoke` / `-SkipTests` / `-SkipInstaller` | 跳过对应步骤（调试用） |
| `-SmokePort <n>` | 指定冒烟端口（默认自动挑选空闲端口） |
| `-IsccPath <path>` | 显式指定 `ISCC.exe` 完整路径 |
| `-ForceDownloadLanguage` | 重新下载 Inno Setup 简体中文语言文件 |

**升级版本流程**：修改 `backend/config.py` 的 `APP_VERSION`（例如 `1.0.1`）→ 运行 `build_installer.bat` → 把 `dist\PDFStudio-Setup-1.0.1.exe` 作为 GitHub Release 资产上传。脚本同时支持 Windows PowerShell 5.1 与 PowerShell 7；`build_installer.bat` 只是 `powershell -ExecutionPolicy Bypass -File` 的封装并在结尾暂停，方便双击（设置环境变量 `PDFSTUDIO_BUILD_NOPAUSE=1` 可取消暂停）。

### 图标（可复现）

`installer/generate_icon.py` 只依赖 Pillow + numpy：沿用前端品牌标记的蓝青对角渐变（`#7A96FF → #2DD4C4`）圆角方块、白色折角文档与蓝色文本线条，并加入高光、投影、翻折角与右上角星芒。每次从 1024 设计稿（2048 超采样）重新绘制，再生成 16 / 32 / 48 / 64 / 128 / 256 六个尺寸的 ICO 帧（32 位 BMP 帧，兼容 Inno Setup / 资源管理器 / PyInstaller）。

```powershell
.\.venv\Scripts\python.exe installer\generate_icon.py --verify
```

输出 `assets\pdf_studio.ico` 与 `assets\pdf_studio_preview.png`。修改配色 / 形状只需改脚本后重新运行；`build_installer.ps1` 第一步会自动执行。

### PyInstaller 主程序打包

- 配置：`installer\pdf_studio.spec` —— `onedir`、`console=False`（窗口模式）、`icon=assets/pdf_studio.ico`，并生成 / 嵌入 FileVersion / ProductVersion 与公司、版权、产品名等 Windows 版本资源。
- 资源与隐式依赖（均已在 spec 中显式收集）：
  - `frontend/` 全部静态文件与 `assets/pdf_studio.ico`；
  - `rapidocr_onnxruntime`（3 个 ONNX 模型 + `config.yaml`）、`onnxruntime` 原生 DLL、`cv2`、`shapely`、`pyclipper`、`yaml`；
  - `pymupdf`（PyMuPDF 原生库与附带资源）、`pdf2docx`、`python-pptx`、`python-docx`、`PIL`、`img2pdf` / `pikepdf`；
  - `pywebview` 的 `webview/lib`（WebView2 / WinForms DLL 与 runtimes）、`pythonnet` / `clr_loader`；
  - `pywin32`（`win32com`、`pythoncom`、`pywintypes`、`win32clipboard` 等）与 `win32timezone`；
  - `uvicorn`、`fastapi`、`httpx` 及其动态导入的协议 / 后端模块。
- 手动打包（等价于脚本第 2 步）：

```powershell
.\.venv\Scripts\python.exe -m PyInstaller --noconfirm --clean `
  --distpath dist --workpath build\pyinstaller installer\pdf_studio.spec
```

- 产物位于 `dist\PDFStudio\`：`PDFStudio.exe` 与 `_internal\`（Python 运行时、DLL、模型、前端、元数据）。**分发时必须整个目录一起打包**；`dist\PDFStudio\PDFStudio.exe --web --no-browser --port 8795` 可用于命令行冒烟。
- 冻结态数据目录：可写安装目录使用 `{app}\data`（便携式）；只读安装目录（如 `C:\Program Files\PDF Studio`）且未设置 `PDF_STUDIO_HOME` / `PDF_STUDIO_DATA_DIR` 时自动回退到 `%LOCALAPPDATA%\PDF Studio\data`（见「数据目录与隐私」）。
- 窗口态（双击）启动时没有控制台，`sys.stdout` / `sys.stderr` 为 `None`；`app.ensure_windowed_stdio()` 会在 Uvicorn 初始化前把它们重定向到数据目录下的 `logs\app.log` / `logs\app-error.log`（打不开数据目录时退回 `os.devnull`）。这修复了「窗口态双击启动时 Uvicorn 日志格式化器因 `sys.stderr is None` 报 `Unable to configure formatter 'default'` 而退出」的问题，排查启动问题时可先看这两个日志。
- 目标机器仍需 Microsoft Edge WebView2 Runtime（Windows 11 通常已内置）；Word / PPT → PDF 仍依赖目标电脑上的 Microsoft Office、WPS 或 LibreOffice（不随包分发，应用会动态探测）；RapidOCR 模型与 ONNX Runtime / OpenCV 原生库已随包分发，OCR 可完全离线使用。

### 可选验收脚本（深度冒烟 + 安装/卸载沙箱）

```powershell
# 1) 冻结态深度冒烟：真实 OCR / 转换 / 导出（约 15 秒；使用独立临时数据目录并自动清理）
.\.venv\Scripts\python.exe installer\smoke_test_deep.py

# 2) 安装 / 卸载沙箱验证（约 1–2 分钟；要求本机当前没有已有的 PDF Studio 安装与快捷方式）
powershell -NoProfile -ExecutionPolicy Bypass -File installer\test_installer.ps1
```

- `smoke_test_deep.py` 启动 `dist\PDFStudio\PDFStudio.exe --web --no-browser`，依次验证：基础 GET 接口、图片合 PDF、PDF → Word、PDF → PPT（editable + visual）、真实 RapidOCR 识别、OCR 导出 Markdown / DOCX、AI DOCX 导出、PDF 转长图与历史记录，结束后确认无残留进程（`--keep` 可保留临时输出，`--exe` 可指定其它主程序路径）。
- `test_installer.ps1` 以 `/CURRENTUSER` + `/DIR=build\installer_sandbox\PDF Studio` 静默安装到临时沙箱，校验程序文件、HKCU 卸载注册表项（DisplayName / DisplayVersion / Publisher / InstallLocation / UninstallString / QuietUninstallString / DisplayIcon / EstimatedSize）、桌面与开始菜单快捷方式、已安装程序可运行且默认使用便携 `{app}\data`；随后验证「保留数据卸载」→「重新安装后数据仍在」→「`/DELETEDATA` 卸载同时删除两处数据与整个安装目录」。脚本在 `finally` 中清理沙箱、测试注册表项与快捷方式；若本机已有同 AppId 安装或同名快捷方式会直接中止，避免影响已有安装（`-KeepLogs` 可保留日志排查）。

### 安装程序行为（Inno Setup 6）

脚本：`installer\pdf_studio.iss`（`AppId={{6777E81B-05C9-4824-870F-1BD99AD232E7}` 固定不变，升级与卸载识别依赖它）。

| 项目 | 行为 |
| --- | --- |
| 默认安装目录 | `PrivilegesRequired=lowest`，`{autopf}\PDF Studio` 在默认当前用户模式下解析为 `%LOCALAPPDATA%\Programs\PDF Studio`，**不弹 UAC** |
| 全局安装 | 启动时的「选择安装模式」对话框可选择「为所有用户安装」→ `C:\Program Files\PDF Studio`（UAC 提权） |
| 可选任务 | 创建桌面快捷方式（默认未勾选）、创建开始菜单快捷方式（默认勾选）、安装完成后立即运行 PDF Studio（默认勾选） |
| 快捷方式 | 开始菜单 `PDF Studio` 组内含「PDF Studio」与「卸载 PDF Studio」；卸载时自动清理 |
| 卸载程序 | Inno Setup 标准 `unins000.exe`；注册到 `HKCU` / `HKLM` 的 `Software\Microsoft\Windows\CurrentVersion\Uninstall\{6777E81B-...}_is1`，在「设置 → 应用 / 控制面板 → 卸载程序」显示名称、版本、图标、发布者、大小与卸载按钮 |
| 升级安装 | `UsePreviousAppDir=yes` 沿用旧目录；`CloseApplications=yes` 通过 Restart Manager 关闭正在运行的 PDF Studio；不覆盖 / 不删除已有 `data\`；卸载项只保留一份 |
| 安装界面 | Inno Setup 6 modern 风格；简体中文（默认）+ English，按 Windows 显示语言自动选择 |
| 安装范围 | 仅 64 位 Windows 10 1809+ / Windows 11（`x64compatible`） |

**数据清理**：卸载时（`CurUninstallStepChanged` 的 `usUninstall`，即删除程序文件之前）若存在以下任一目录，会弹出确认框（默认按钮「否」）；同意后递归删除并写入卸载日志（随后 Inno Setup 会把空的安装目录也一并移除）：

- `{app}\data`（用户安装 / 可写目录下的便携数据）；
- `%LOCALAPPDATA%\PDF Studio\data`（安装目录只读时的回退数据）。

其中包含转换输出、阅读器副本、OCR 任务、历史记录以及 `ai_settings.json`（API Key 为明文）——删除前请确认。选择「否」则保留数据，之后重新安装可继续使用。

**静默安装 / 卸载与测试**（Inno Setup 标准参数，非交互）：

```powershell
# 静默安装到自定义目录（当前用户；显式指定快捷方式任务，不自动启动）
.\dist\PDFStudio-Setup-1.0.0.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER `
  /DIR="D:\Apps\PDF Studio" /TASKS="desktopicon,startmenuicon" /LOG="D:\install.log"

# 静默卸载并删除本地用户数据；不传 /DELETEDATA 时静默卸载默认保留数据
"D:\Apps\PDF Studio\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DELETEDATA
```

- 卸载参数：`/DELETEDATA` 明确删除本地用户数据；`/KEEPDATA` 明确保留（与默认一致）。交互式卸载没有这两个参数时会弹窗询问。
- 常用安装参数：`/CURRENTUSER` 当前用户；`/ALLUSERS` 所有用户（管理员）；`/DIR="..."` 安装目录；`/TASKS="desktopicon,startmenuicon,runapp"`；`/LOG="..."`；`/NOICONS` 等。静默覆盖升级正在运行的应用时请加 `/CLOSEAPPLICATIONS`（交互式安装会给出自动关闭提示）。
- **未做代码签名**：从网络下载的安装包首次运行可能触发 SmartScreen「未知发布者」提示（选择「更多信息 → 仍要运行」）。正式对外分发建议购买代码签名证书，用 `signtool` 签名安装程序（并可在 `[Setup]` 中配置 `SignTool`）。
- 安装程序与卸载程序图标来自 `assets\pdf_studio.ico`；`UninstallDisplayIcon` 指向 `{app}\PDFStudio.exe`（该 EXE 已嵌入全部尺寸的图标）。

### 与 GitHub 自动更新的衔接

安装版只检查正式 Release。仓库没有正式版本时显示已是最新版本。新版本缺少适用的安装包时，可前往 GitHub 发布页查看。源码版的自动渠道仍可回退到分支提交。

Windows 依次选择 EXE、MSI、ZIP。macOS 优先选择当前架构的 DMG，再尝试通用 DMG、PKG、ZIP。发布时请在文件名中标明系统和架构，避免将源码作为无标识 ZIP 附件上传。下载文件保存在 `data/updates/`。退出应用后，在 Windows 运行安装程序，或在 macOS 打开 DMG 并拖入 Applications 替换旧版。

### 卸载说明

1. 打开 Windows「设置 → 应用 → 已安装的应用」（或「控制面板 → 卸载程序」），找到 **PDF Studio 1.0.0** → 卸载；
2. 或使用开始菜单 `PDF Studio → 卸载 PDF Studio`；或直接运行 `{安装目录}\unins000.exe`；
3. 按提示确认卸载；完成后如存在本地用户数据，会询问是否一并删除（默认保留）。选择删除后，`{app}\data` 与 `%LOCALAPPDATA%\PDF Studio\data` 都会被清理；
4. 程序文件、开始菜单 / 桌面快捷方式、卸载注册表项由 Inno Setup 自动移除。

> 若曾手工设置 `PDF_STUDIO_DATA_DIR` 指向其它目录，卸载程序不会触碰那个目录，请自行清理。

### 1.0.0 构建验收记录（本机实测）

- **主程序**：`dist\PDFStudio\PDFStudio.exe` 22,282,144 字节（21.25 MB，文件版本 1.0.0.0），整个 `dist\PDFStudio\` 408.04 MB / 1,615 个文件；已在 `_internal\` 中确认 RapidOCR 的 3 个 ONNX 模型与 `config.yaml`、`webview\lib` 的 WebView2 / WinForms DLL 与 runtimes、`pythonnet\runtime\Python.Runtime.dll`、`pywin32_system32\pythoncom312.dll`、`cv2`、`onnxruntime` 原生库、前端静态资源等齐全。
- **安装程序**：`dist\PDFStudio-Setup-1.0.0.exe` 157,830,973 字节（150.52 MB，Inno Setup 6.7.3 编译，版本资源 1.0.0.0；SHA256 `24EA8602517AD65D1B8FF57ACCE3AB8743C622B636FE32408213C3F5DE220D24`）。主程序与安装程序均已嵌入 `assets\pdf_studio.ico`（用 `ExtractAssociatedIcon` 提取确认），均**未做数字签名**（`NotSigned`）。
- **基础冒烟**：`dist\PDFStudio\PDFStudio.exe --web --no-browser --port 8795` → `GET /api/health`（status=ok、version=1.0.0）、`GET /`（80,439 字符 HTML）、`GET /api/engines`（Word / PowerPoint 均可用）、`GET /api/update/settings`（current_version=1.0.0、`frozen=true`、repo 为 `zhangyifanscu-dotcom/PDF-Studio`）全部 200；强制关闭后无残留 `PDFStudio` 进程、8795 端口已释放、stderr 为空。
- **双击式（ShellExecute，无重定向）启动**：通过 `Start-Process` 默认 ShellExecute 启动 `--web` 可正常就绪；不带参数启动桌面模式后出现窗口「PDF Studio · 全能 PDF 转换与阅读器」，数据目录生成 `logs\app.log` / `app-error.log`。这修复了窗口态 `sys.stderr is None` 导致 Uvicorn 日志初始化失败（`Unable to configure formatter 'default'`）而双击闪退的问题（`app.ensure_windowed_stdio()`，带回归测试）。
- **深度冒烟**（`installer\smoke_test_deep.py`，最终产物）：图片合 PDF、PDF→Word、PDF→PPT（editable / visual）、真实 RapidOCR 识别（4.0 秒、8 行、平均置信度 99.2%、含中文「文档转换 / 测试」）、OCR 导出 Markdown / DOCX、AI DOCX 导出、PDF 转长图、历史记录共 12 项检查全部通过，无残留进程。
- **数据目录回退**（临时副本 + ACL 拒绝写安装目录）：程序不在安装目录创建 `data`，自动在 `%LOCALAPPDATA%\PDF Studio\data` 创建 `uploads / outputs / ocr_jobs / updates` 并 `/api/health` 正常；测试后已清理。只读探测使用单次 `os.open(O_CREAT|O_EXCL)`——实测发现 Python 3.12 的 `tempfile.mkstemp` 在 ACL 拒绝写入的 Windows 目录上会因 `os.access(W_OK)` 误判而循环重试（卡住启动），已避开并加回归测试。
- **安装 / 卸载沙箱**（`installer\test_installer.ps1`，最终安装程序）：**57 项断言全部通过**——自定义目录静默安装、HKCU 卸载项（`DisplayName=PDF Studio 1.0.0`、`DisplayVersion=1.0.0`、Publisher、InstallLocation、UninstallString、QuietUninstallString、DisplayIcon、EstimatedSize=422,407 KB）、桌面与开始菜单快捷方式（指向正确、中文「卸载 PDF Studio」）、已安装程序可运行并默认使用便携 `{app}\data`、不带 `/DELETEDATA` 卸载时两处用户数据保留、重装后数据仍在、`/DELETEDATA` 后两处数据 + 整个安装目录 + 快捷方式 + 注册表项全部清除；结束时进程 / 卸载项 / 快捷方式 / 沙箱目录 / 回退目录均为零残留。另用 `/ALLUSERS` 验证全局安装（HKLM 卸载项 + 公共开始菜单，13 项断言）通过并清理。
- **回归测试**：`.venv\Scripts\python.exe -m pytest -q tests/test_updater.py tests/test_desktop_bridge.py` → **65 passed**；`tests/test_config_paths.py` + `tests/test_windowed_stdio.py` → 14 passed。完整套件当前共 117 项，本次重跑了上述 79 项；耗时较长的 OCR / AI 与 COM 转换旧套件（38 项）未在本次重新运行。
- **未覆盖项**：未做代码签名；未向真实 GitHub 发布 Release 做端到端自动更新下载（更新器下载 / 资产筛选由 Mock 测试与本地安装包沙箱验证覆盖）；`/ALLUSERS` 仅在提权会话中实测。

## 已知限制与注意事项

- **加密 PDF**：当前不弹出密码输入，打开/转换会返回明确中文提示；请先用其他工具解除密码。
- **OCR 范围与识别率**：本地 RapidOCR 适合清晰印刷体中英文；模糊、手写、竖排、表格密集或低对比度页面可能需要更高 DPI（300）或人工校对。`PDF → Word` 与 `editable` PPT 仍只重建原有文字层，不自动使用 OCR；扫描件可先在「OCR 识别」导出 Word / 生成双层 PDF，AI 总结 / 问答支持自动 OCR。OCR 页码、文本导出只对当前任务的页范围负责。
- **可搜索双层 PDF 的细节**：原生文字页直接保留、不重复叠加 OCR；只有扫描页 / 图片源 / 旋转或裁剪偏移页会重建栅格页 + 不可见文字层。英文空格与标点由 OCR 结果决定（可能出现 `PDFStudio` 之类的合并，`search_for` 请按识别文本搜索）；双层 PDF 的可复制文本来自 OCR 文字层，不保证与视觉文字逐字一致。字体子集化只嵌入用到的字形，个别生僻字 / 符号可能回退为内置字体；本机没有可用中文字体时回退 PyMuPDF 内置 `china-s`。已生成的双层 PDF 与导出文件不受 OCR 任务过期影响。
- **OCR 临时任务**：`data/ocr_jobs/{job_id}/` 与内存任务只保留 12 小时 / 最多 16 个；应用重启后内存任务失效，旧 `job_id` 不能继续导出或生成双层 PDF，需要重新识别。任务过期清理不会删除已生成的输出文件。
- **AI 仅验证了 OpenAI 兼容 Mock**：本机没有真实付费 API Key，自动化测试与 UI 冒烟都没有联网调用 DeepSeek / Qwen / 智谱 / Kimi / OpenAI；Ollama 未安装、未做真实推理测试。各服务商的接口兼容性、账号权限、模型名称与最终摘要质量需要你填入真实 Key 后自行确认；预设默认值可能随服务商调整，可在设置中改 Base URL / 模型。
- **AI 质量与检索边界**：关键词选页不是向量检索，长文问答可能遗漏只被间接表述的相关页；Map-Reduce 会增加调用次数与等待时间，也会产生费用（按你的服务商计费）；模型生成的摘要 / 答案与 `[第N页]` 引用可能不准确或超范围，请以原文为准。流式回答中途停止会保留已生成的部分文本；网络中断会显示中文错误。
- **AI 数据出站与密钥**：使用 AI 时文档文本、问题、最近对话、摘要会发往你配置的服务商；敏感 / 受管制文档请先确认合规要求。`data/ai_settings.json` 中 API Key 明文保存，UI 仅做显示脱敏，不是加密保险箱；不要把 `data/` 或该文件提交到公开仓库。自定义 Base URL 请确认其可信且兼容 OpenAI `/chat/completions` 协议。
- **可编辑 PPT 的还原度**：文本块、字号、颜色、粗体/斜体、图片会被重建；复杂矢量图、图表、分栏与旋转文本的还原无法达到高保真模式的效果，重要版式请优先用 `visual`。
- **混合页面尺寸的 PDF → PPT**：PowerPoint 一份演示文稿只有一套幻灯片尺寸，因此以第一页宽高比为基准；其余页面会等比缩放居中，不会拉伸。
- **Office 自动化环境**：Microsoft Word / PowerPoint COM 需要本机安装已激活、可正常启动的桌面版 Office；服务器版或未激活环境可能失败并回退/报错。转换首次启动较慢，属于 Office 正常冷启动。
- **LibreOffice / WPS**：代码实现并做了 mock 测试，但本机未安装，未做真实转换验收；如遇到具体版本兼容问题，可先手动用对应办公软件打开确认文件本身可读。
- **`--web` 调试模式**：不提供原生文件对话框，保存操作变为浏览器下载；桌面模式才启用 pywebview 的「另存为」对话框。
- **资源目录清理**：输出文件不会自动删除；历史只保留最近 500 条记录。阅读器打开文档的本地副本会保留在 `data/uploads/readers`（用于会话渲染与快捷转换），普通转换的临时上传文件会在完成后自动删除；如需释放空间可手动清理 `data/uploads/readers`。
- **安装程序 / 代码签名 / 运行环境**：安装程序仅支持 64 位 Windows 10 1809+ / Windows 11；**未做代码签名**，SmartScreen 可能提示「未知发布者」。安装程序不会联网安装 WebView2 Runtime——桌面窗口依赖系统已有的 Microsoft Edge WebView2 Runtime（Windows 11 一般已内置；Windows 10 如缺失请先安装 Evergreen Runtime，Web 调试模式不受影响）。
- **单进程本地服务**：uvicorn 监听 `127.0.0.1`，不支持多人远程访问；这是桌面本地应用的隐私边界设计。

## 许可与第三方组件

本项目自身源码可自由用于个人与商业项目。第三方依赖遵循各自许可，分发打包产物时请一并遵守 FastAPI、PyMuPDF（AGPL / 商业许可，请根据你的分发方式评估）、PyMuPDF 依赖、pdf2docx、python-pptx、python-docx、RapidOCR / rapidocr-onnxruntime、ONNX Runtime、OpenCV、Pillow、pywebview、pywin32 等组件的许可要求；RapidOCR 模型与 OpenCV / ONNX Runtime 的具体再分发条款请以各自上游仓库为准。
