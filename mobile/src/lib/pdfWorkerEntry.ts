// Vite 的 worker 入口：先安装兼容补丁，再加载 pdf.js 官方 Worker 模块。
// 这样 pdf.worker 在 Chrome 114 等旧 WebView 的 Worker 上下文中也能使用
// Promise.withResolvers，且 Worker 本身仍完全由 APK 本地资产提供。
import './polyfills';
import 'pdfjs-dist/build/pdf.worker.min.mjs';
