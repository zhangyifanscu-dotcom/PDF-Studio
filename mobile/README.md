# PDF Studio · Android 移动版

`mobile/` 是基于 **Capacitor 7 + Vite + React + TypeScript** 的独立 Android 移植工程，包名 `com.yifanzhang.pdfstudio`，应用名 **PDF Studio**，版本 **1.0.0**（与 `backend/config.py` 的 `APP_VERSION`、桌面端一致）。桌面端 Python 代码（`app.py`、`backend/`、`frontend/`、`installer/`、`tests/`）不参与本工程的构建，也不会被修改。

- **核心功能 100% 本地离线**：阅读、图片合 PDF、PDF 转长图、PDF → Word / PPT、文本提取、Google ML Kit 中文 OCR 都在手机本地完成。
- **100% 离线打包**：`pdfjs-dist` 的 Worker、CMap（含 `UniGB-UCS2-H` 等简体中文 CMap）与标准字体全部复制到 `public/pdfjs/`，再由 Vite 打包进 APK 的 `assets/public/`。不使用任何 CDN、远程字体或在线脚本。
- **移动端设计**：顶部栏 + 抽屉导航 + 底部 5 个标签页，安全区 `env(safe-area-inset-*)`，触控友好的按钮尺寸，竖屏 / 横屏与平板响应式布局。

> 本机环境实测记录、APK 产物、测试与 ADB 安装结果见仓库根目录 `README.md` 的 Android 章节与最终交付说明。

## 功能总览

| 模块 | 离线能力 | 实现 |
| --- | --- | --- |
| 阅读器 | 系统文件选择器 / `ACTION_VIEW` 接收 PDF、高清 Canvas 渲染、缩放、适宽/整页、页码跳转、左右旋转、白纸/护眼/暗色、懒加载缩略图、目录大纲、全文搜索与页面黄色高亮；支持**全屏沉浸阅读**（隐藏系统栏、悬浮控制条、返回键优先退出）与**收起/展开菜单**（保留状态栏、悬浮页码） | `pdfjs-dist` + `src/pages/ReaderPage.tsx` + `src/lib/pdfEngine.ts` + `PdfStudioNativePlugin.setImmersive` |
| 图片 → PDF | 多选 JPG/PNG/WebP/BMP/GIF（首帧）、上移/下移/删除、透明通道铺白、原图 / A4 竖 / A4 横、0–40mm 边距、生成后直接阅读、保存或分享 | Canvas + `pdf-lib` + `src/lib/imagePdf.ts` |
| PDF → 长图 | 清晰度 1.5×–3×、页码范围、页间距、分隔线、单张长图拼接、逐页 JPG、预览弹窗、单张/全部保存、系统分享 | `pdfjs-dist` + Canvas + `src/lib/longImage.ts` |
| 长图保护 | 高度 ≤ 16000px、面积 ≤ 20MP（RGBA 约 80MB 上限）；超限先等比降采样到最低 40%，仍超限则按页序分段；单页超高继续缩小当前页；规划与渲染共用同一尺寸计算 | `planLongImage` / `measureLongLayout` |
| PDF → Word | 逐页提取文本段落并生成标准 `.docx`，默认嵌入每页 JPEG 快照（可关闭以减少体积） | `pdfjs-dist` 提取 + Canvas 快照 + `docx` |
| PDF → PPT | 高保真图片模式逐页渲染并完整嵌入幻灯片；文本提取模式生成可编辑文本框；输出标准 `.pptx` | `pdfjs-dist` + `pptxgenjs` |
| Word / PPT → PDF | 手机离线无法运行 Office/LibreOffice，会明确提示。可选：把文件直接上传到用户填写的局域网电脑端 PDF Studio，取回 PDF | `src/components/LanOfficePanel.tsx` + `src/lib/office.ts` 的 `convertOfficeViaLan` |
| 文字提取 | 电子版 PDF 读取文本层，按页展示、复制全文，导出 `.txt` / `.md` / `.docx` | `pdfjs-dist` + `docx` |
| 离线 OCR | 扫描版 PDF / 手机图片 → 原生 Capacitor 插件 → ML Kit Text Recognition (Chinese)，识别中英文；结果可复制、导出三种格式；PDF 的 OCR 结果会自动写入本地文本缓存供搜索与 AI 使用 | `com.google.mlkit:text-recognition-chinese:16.0.1` + `PdfStudioNativePlugin.recognizeText` |
| AI 助手 | DeepSeek / 通义千问 / 智谱 / Kimi / OpenAI / 自定义 OpenAI 兼容接口；4 套总结模板、长文 Map-Reduce 分段汇总、SSE 流式输出、点击 `[第N页]` 跳阅读器、多轮问答、导出 Markdown | `src/lib/ai.ts` + `src/pages/AiPage.tsx` |
| 入门教程 | 首次启动 4 步教程，使用 Capacitor Preferences 持久记录已读；关于页可重新打开 | `src/components/Shell.tsx` `Onboarding` + `src/lib/storage.ts` |
| 关于与更新 | 作者 Yifan Zhang & Gemini Neon；微信号 `zhangyifan5045` 一键复制到系统剪贴板；GitHub Release 检查更新；403/429 时公开网页回退；优先匹配 `.apk` 资产并引导系统安装 | `src/pages/AboutPage.tsx` + `src/lib/updater.ts` |
| 转换记录 | 最多保留 80 条本机元数据（类型、文件名、页数、大小、时间），不含文档正文或 API Key | `HistoryPage.tsx` + `storage.ts` |

## 目录结构

```text
mobile/
├── package.json / package-lock.json
├── vite.config.ts / tsconfig.json / capacitor.config.ts / index.html
├── public/
│   ├── brand/pdf_studio_1024.png        # prepare:assets 从仓库 assets/ 复制（已忽略）
│   └── pdfjs/{cmaps,standard_fonts}/    # prepare:assets 从 node_modules/pdfjs-dist 复制（已忽略）
├── scripts/
│   ├── prepare-assets.mjs               # 离线 CMap / 字体 / 品牌图标准备
│   ├── generate-android-icons.py        # 由品牌 PNG 生成桌面图标和启动图
│   ├── range-download.py                # 构建环境辅助：HTTP Range 并行下载（不参与运行时）
│   └── curl-range-download.py           # 慢速/不稳定网络下的 cURL 并行下载回退
├── src/
│   ├── main.tsx / App.tsx / state.tsx   # 入口 / 页面壳层 / 全局工作区状态
│   ├── components/                      # Shell、MarkdownView、ArtifactButtons、LanOfficePanel 等
│   ├── pages/                           # Reader / Convert / Images / Word / PPT / Long / Extract / AI / History / About
│   ├── hooks/usePdfPicker.ts
│   ├── lib/
│   │   ├── pdfEngine.ts                 # pdf.js 加载、文本提取、渲染、大纲、本地资源 URL
│   │   ├── imagePdf.ts                  # 图片解码铺白、布局计算、pdf-lib 合成
│   │   ├── longImage.ts                 # Canvas 上限规划、分段、长图/逐页渲染
│   │   ├── office.ts                    # DOCX / PPTX 生成与局域网转发
│   │   ├── ai.ts                        # 预设/模板、分块、检索、SSE、总结、问答、Markdown
│   │   ├── updater.ts                   # 版本比较、APK 资产选择、API + 公开网页回退
│   │   ├── native.ts                    # Capacitor 原生桥 JS 封装、文件选择、保存、分享、复制、OCR
│   │   ├── storage.ts                   # Preferences 设置 / 记录 / 教程标记
│   │   ├── search.ts / textLayer.ts     # 全文搜索、透明文本层与高亮
│   │   └── utils.ts
│   ├── styles/app.css
│   └── test/                            # node:test + tsx 单元测试
└── android/
    ├── app/src/main/java/com/yifanzhang/pdfstudio/
    │   ├── MainActivity.java            # 注册本地插件
    │   └── PdfStudioNativePlugin.java   # URI 读取、MediaStore、FileProvider、HTTP、APK 安装、ML Kit OCR
    ├── app/src/main/AndroidManifest.xml # ACTION_VIEW PDF、INTERNET、未知来源安装、旧版存储
    ├── app/src/main/res/                # 由品牌图标生成的 mipmap / splash 资源
    ├── app/build.gradle                 # applicationId / versionName 1.0.0 / ML Kit 依赖
    ├── build.gradle                     # 将全部 Android 子工程锁定为 Java 17（兼容 JDK 17）
    └── gradlew / gradlew.bat
```

## 原生插件 `PdfStudioNative`

| JS 方法 | 说明 |
| --- | --- |
| `getLaunchFile()` / `fileOpened` 事件 | 读取冷启动 / 热启动 `ACTION_VIEW` 传入的 `content://` 或 `file://` PDF |
| `readUri({ uri })` | 用 `ContentResolver` 读取外部 PDF（≤ 80MB），返回 base64、名称、MIME |
| `httpGet({ url, headers })` | 原生 `HttpURLConnection` GET，跟随重定向并返回最终 URL；用于 GitHub 公开回退通道，避免 WebView CORS 限制 |
| `saveToDownloads({ name, data, mime })` | Android 10+ 使用 `MediaStore.Downloads` 写入公共 `Download/PDFStudio/`；Android 9 及以下使用外部存储目录 + 权限 |
| `shareFile({ name, data, mime })` | 写入缓存后通过 `FileProvider` + `ACTION_SEND` 调起系统分享 |
| `recognizeText({ data })` | 写入临时 JPEG → `InputImage.fromFilePath`（自动处理 EXIF）→ 内置 ML Kit 中文识别 → 返回文本 |
| `installApk({ url, name })` | HTTPS 下载到缓存 → 校验长度 → 检查“安装未知应用”权限 → 拉起系统安装器；不静默安装 |
| `openExternal({ url })` | 打开 HTTPS 外链（GitHub Release 页面） |

### Android 权限

- `INTERNET`：只用于用户主动配置的 AI 请求与 GitHub 更新检查；核心功能不联网。
- `REQUEST_INSTALL_PACKAGES`：仅用于更新 APK；由系统界面让用户确认，应用不会静默安装。
- `WRITE_EXTERNAL_STORAGE`（`maxSdkVersion="28"`）：仅 Android 9 及以下保存到公共 Download 时请求；Android 10+ 使用 MediaStore，无需此权限。
- `android:usesCleartextTraffic="true"`：允许连接用户填写的局域网电脑端（`http://192.168.x.x:...`）或自建 AI 网关。应用不包含自建中转服务器。

## 离线资产与安全边界

- `npm run prepare:assets` 会复制 `node_modules/pdfjs-dist/cmaps`、`standard_fonts` 到 `public/pdfjs/`，并复制品牌图标到 `public/brand/`；`npm run build` 时 Vite 把 `public/` 原样放入 `dist/`。
- `loadPdfDocument()` 总是传入本地 `cMapUrl` / `standardFontDataUrl`，因此中文 PDF 的 CMap 在飞行模式下也能加载；`initPdfWorker()` 使用 Vite 输出的本地 Worker 模块。
- AI 设置只写入 Capacitor Preferences（应用私有存储），不会写入转换记录或导出的 Markdown；导出的总结与问答包含可点击的 `[第N页]` 引用。
- 转换记录只存元数据；输出文件只有用户点击“保存到手机”后才进入公共 `Download/PDFStudio/`，会话级产物离开对应页面后不保证保留。
- 不包含遥测、广告 SDK、远程字体或第三方分析脚本。

## 本地开发与构建

前置：Node.js 20+ / npm 10+、JDK 17、Android SDK（`platform-tools`、`platforms;android-35`、`build-tools;35.0.0`）。

```powershell
cd mobile
npm ci
npm test                 # 离线核心模块单元测试（32 项）
npm run build            # prepare:assets + tsc --noEmit + vite build
npx cap sync android     # 复制 dist 到 android/app/src/main/assets/public 并更新插件
```

### 本机 JDK 17 / Android SDK 环境（无 Android Studio）

本机实际使用 **Microsoft OpenJDK 17.0.21.1**（JDK 17，`%LOCALAPPDATA%\Programs\Microsoft\jdk-17.0.21.1+2`）和 Android Command-Line Tools（`commandlinetools-win-11076708_latest.zip`，位于 `%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest`）。SDK 许可通过 `sdkmanager --licenses` 接受，并安装：

```powershell
$env:JAVA_HOME = "$env:LOCALAPPDATA\Programs\Microsoft\jdk-17.0.21.1+2"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"
sdkmanager --sdk_root="$env:ANDROID_HOME" --install "platform-tools" "platforms;android-35" "build-tools;35.0.0"
```

`android/local.properties` 只需写入 `sdk.dir=C:/Users/<you>/AppData/Local/Android/Sdk`（本机文件，已被忽略）。README 中的 `winget install --id EclipseAdoptium.Temurin.17.JDK ...` 是另一条可行路径；本机实测时 winget 的 GitHub 下载长时间停滞，因此改用 Microsoft 官方 OpenJDK 17 ZIP 完成安装。CI 使用 `actions/setup-java@v4` 的 Temurin 17。

> Capacitor 7.6.x 的模板默认写 `JavaVersion.VERSION_21`。本工程的 `mobile/android/build.gradle` 用 `subprojects { afterEvaluate { ... } }` 将 Android 子工程统一锁定为 **Java 17**（源码未使用 Java 21 专有 API），因此本机 JDK 17 与 CI 的 JDK 17 均可构建。

### 编译 APK

```powershell
$env:JAVA_HOME = "$env:LOCALAPPDATA\Programs\Microsoft\jdk-17.0.21.1+2"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"
cd mobile\android
.\gradlew.bat assembleDebug
```

产物：`mobile/android/app/build/outputs/apk/debug/app-debug.apk`。将其复制为发布命名：

```powershell
Copy-Item mobile\android\app\build\outputs\apk\debug\app-debug.apk "dist\PDFStudio-1.0.0-android-debug.apk"
```

> 本地与 CI 的 Android 包目前均为 **debug 签名**（安装可用，适合真机测试）。正式上架 / 正式更新应配置自己的 release keystore（未包含在本仓库中）。不同调试证书签名的 APK 无法覆盖安装，需要先卸载旧调试版（会清空应用内设置和记录）。

### 图标与启动图

```powershell
.\.venv\Scripts\python.exe mobile\scripts\generate-android-icons.py
```

脚本使用 Pillow（已在桌面端 `.venv` 中）直接绘制 **满出血** 的 `mipmap-{mdpi..xxxhdpi}/ic_launcher*.png`：蓝青品牌渐变 `#7A96FF → #2DD4C4` 铺满 100% 画布（无透明边、无黑框），自适应前景 `ic_launcher_foreground.png` 透明背景，白色折角 PDF 文档居中放在安全区（约 66% 对角线）；同时写入 `drawable/ic_launcher_background.xml` 渐变、`values/ic_launcher_background.xml` 兜底 `#5B87F5` 与 `mipmap-anydpi-v26` 自适应 XML，并沿用 `assets/pdf_studio_1024.png` 生成启动图 `drawable*/splash.png`。

### ADB 真机安装

```powershell
adb devices
adb install -r dist\PDFStudio-1.0.0-android-debug.apk
adb shell monkey -p com.yifanzhang.pdfstudio -c android.intent.category.LAUNCHER 1
adb logcat -d -s AndroidRuntime:E Capacitor/Console:E
```

也可测试外部打开：

```powershell
adb shell am start -a android.intent.action.VIEW -d "content://..." -t application/pdf -n com.yifanzhang.pdfstudio/.MainActivity
```

## 自动更新与发布

- 更新源固定为 `https://github.com/zhangyifanscu-dotcom/PDF-Studio`。
- 正常通道：`GET /repos/zhangyifanscu-dotcom/PDF-Studio/releases/latest`。
- 回退通道（HTTP 403/429）：`github.com/<repo>/releases/latest` → 最终跳转 URL 或 canonical/og:url 解析 tag → `github.com/<repo>/releases/expanded_assets/<tag>` 解析 `.apk` 链接。原生 `httpGet` 用于此回退，不受 WebView CORS 影响。
- 资产优先级：`PDFStudio-<version>-android.apk` → 含版本与 `android` 的 `.apk` → 任意 `.apk`。
- `publish-release` 现在同时要求并发布 Windows `.exe`、macOS `.dmg` 与 `PDFStudio-<version>-android.apk`。CI 的 Android 资产也是 debug 签名构建，名称与更新器匹配。
- 关于页提供“启动时自动检查更新”开关（默认关闭、持久保存）；开启后每次进入关于页所在启动会话最多自动检查一次，不发送文档内容。

## 测试

`npm test` 通过 `node --import tsx --test` 运行 `src/test/*.test.ts`，`pretest` 会先准备离线资源。覆盖：

- `core.test.ts`：版本对齐、离线 CMap / 字体资产、页码范围、文件名校验、图片合 PDF 真实 `pdf-lib` 合成与布局、PDF 文本提取与真实 Canvas 像素渲染、长图保护（正常 / 降采样 / 分段 / 单页超高 / 非法输入）。
- `office.test.ts`：真实 DOCX / 文本 DOCX / PPTX（文本模式）ZIP 结构与内容、局域网转发地址规范化与 mock 请求。
- `ai.test.ts`：5 个服务商预设、4 套模板、分块、相关页检索、SSE 流式解析、JSON 回退、错误消息、短/长文档 Map-Reduce、多轮问答与 Markdown 导出（不含 Key）。
- `updater.test.ts`：语义版本、APK 优先级、API 正常通道、403/429 公开网页回退、HTML 解析、错误路径。

桌面端 Python 测试独立运行，不受 `mobile/` 影响：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

### 本机实测记录（2026-12-25）

- **Android 真机**：`4ZB0225515008547`（HUAWEI PLR-AL30，Android 12，WebView Chrome 114.0.5735.196）；`adb install -r` 成功，`am start` 冷启动 ~0.5 秒，`AndroidRuntime:E` 日志无 FATAL EXCEPTION。
- **真机功能冒烟**：ACTION_VIEW 传入 PDF → 中文页面高清渲染；关键词“合同”2 处匹配并跳转第 2 页高亮；缩略图与中文目录大纲；2 页长图（1190×3380 JPG）；DOCX（61.8KB，段落+页面快照）；PPTX（237.6KB，2 张高保真幻灯片）；文字提取与 `.txt` 导出到 `Download/PDFStudio/smoke-提取文字.txt`；原生 `saveToDownloads` 与 `readUri` 成功。
- **原生离线 OCR**：`PdfStudioNative.recognizeText` 对中文测试图片返回 `PDF Studio ·离线0CR 真机测试 / 离线中文文字识别 / 付款条款:验收后30日内支付。/ PDF Studio OCR 2026`，确认 Hani 中文模型随 APK 加载；ML Kit 对个别字母数字会有误识别。
- **WebView 兼容修复**：Chrome 114 缺少 `Promise.withResolvers`。已增加主线程与 Worker 双补丁（`polyfills.ts` + `pdfWorkerEntry.ts`），并在真机重新验证 PDF 加载、搜索、转换全部正常。
- **浏览器端到端 QA**：Vite 预览在 headless Chromium 的手机视口走通系统文件选择器载入 PDF、阅读搜索高亮、旋转/护眼主题、Word / PPT / 长图 / 图片合 PDF、文字提取、AI 设置鉴权门禁与教程重开，控制台异常为 0。
- **桌面端回归**：原 Python 测试 155 项全部通过；Android 单元测试 32 项全部通过（新增图标满出血 / 安全区测试）。APK 为 52,513,772 字节（约 50.1 MiB），SHA-256 见最终交付说明。
- 测试截图与 JSON 报告（本机产物，位于被忽略的 `build/android-smoke/`）包含 `device-flow-report.json`、`web-flow-report.json`、`device-native-report.json` 及对应截图。

## 已知限制

1. 受密码保护的 PDF 暂未提供密码输入界面（会给出明确中文提示）；请在桌面端或 PDF 工具解除密码。
2. GIF 只取首帧；TIFF 不在图片合 PDF 支持范围（与桌面端相比有意精简以控制 APK 体积）。
3. Word / PPT → PDF 在手机离线时不可用，这是平台能力限制而非伪装功能；仅可选手动转发到局域网桌面端。
4. PDF → Word 是流式重排文档（文字段落 + 页面快照），不保证逐像素还原；PDF → PPT 图片模式为每页一张嵌入图，文本模式保留可编辑文字但复杂版式会简化。
5. 离线 OCR 使用 ML Kit 中文模型，中英文混排可识别但有误识别率；重要内容请人工核对。OCR 需要 Android 原生运行环境，浏览器 `npm run dev` 预览会明确提示并在调用时拒绝。
6. 旧 Android（9 及以下）保存到公共 Download 需要存储权限；Android 10+ 不需要。未在 Android 9 及以下真机实测。
7. 自动更新下载安装的是 debug 签名包；如果本地已装不同签名的调试版，系统会拒绝覆盖，需先卸载旧版（会丢失应用内设置和记录）。
8. 没有 Play Store 上架配置、release keystore、签名校验或 Play Integrity；GitHub 自动更新只支持 Android APK 侧载。
9. 本轮未使用真实付费 AI Key 做联网验收；AI 协议层由单元测试 mock 覆盖。GitHub 更新检查逻辑由单元测试 mock 覆盖，真机联网检查视网络而定。
