import { Capacitor, registerPlugin } from '@capacitor/core';
import { Clipboard } from '@capacitor/clipboard';
import type { FetchResponseLike, FetchLike, UpdateAsset } from './updater';
import { base64ToBytes, bytesToBase64, errorMessage, mimeForName, safeFileName } from './utils';

export interface LaunchFileInfo {
  uri: string;
  name?: string;
  mime?: string;
}

export interface NativeHttpResponse {
  status: number;
  body: string;
  url: string;
  contentType?: string;
}

export interface SaveDownloadResult {
  uri: string;
  displayName: string;
  path: string;
}

interface PdfStudioNativePlugin {
  getLaunchFile(): Promise<LaunchFileInfo | null>;
  readUri(options: { uri: string }): Promise<{ data: string; name: string; mime: string; size: number }>;
  httpGet(options: { url: string; headers?: Record<string, string> }): Promise<NativeHttpResponse>;
  saveToDownloads(options: { name: string; data: string; mime: string }): Promise<SaveDownloadResult>;
  shareFile(options: { name: string; data: string; mime: string }): Promise<void>;
  recognizeText(options: { data: string; mime?: string }): Promise<{ text: string }>;
  installApk(options: { url: string; name?: string }): Promise<void>;
  openExternal(options: { url: string }): Promise<void>;
  setImmersive(options: { enabled: boolean }): Promise<void>;
  addListener(eventName: 'fileOpened', listener: (data: LaunchFileInfo) => void): Promise<{ remove: () => Promise<void> }>;
}

const PdfStudioNative = registerPlugin<PdfStudioNativePlugin>('PdfStudioNative');

export function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function isNativeRuntime(): boolean {
  return Capacitor.isNativePlatform();
}

export async function getLaunchFile(): Promise<LaunchFileInfo | null> {
  if (!isAndroidNative()) return null;
  try {
    return await PdfStudioNative.getLaunchFile();
  } catch {
    return null;
  }
}

export async function onLaunchFile(listener: (info: LaunchFileInfo) => void): Promise<() => void> {
  if (!isAndroidNative()) return () => undefined;
  const handle = await PdfStudioNative.addListener('fileOpened', listener);
  return () => {
    handle.remove().catch(() => undefined);
  };
}

export async function readContentUri(uri: string): Promise<{
  name: string;
  mime: string;
  bytes: Uint8Array;
}> {
  if (!isAndroidNative()) throw new Error('读取系统文件 URI 仅在 Android App 中可用');
  const result = await PdfStudioNative.readUri({ uri });
  if (!result.data) throw new Error('系统没有返回文件内容，请重新选择文件');
  const bytes = base64ToBytes(result.data);
  return {
    name: safeFileName(result.name || 'document.pdf', 'document.pdf'),
    mime: result.mime || mimeForName(result.name || 'document.pdf'),
    bytes,
  };
}

export interface PickedLocalFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
  size: number;
}

function fileInput(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.opacity = '0';
    input.setAttribute('aria-hidden', 'true');
    document.body.appendChild(input);
    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', onWindowFocus);
      input.remove();
      resolve(files);
    };
    // 部分旧版 Android WebView 不触发 <input type=file> 的 cancel 事件；
    // 回到页面后若仍未选中文件，用 focus 回退结束等待，避免按钮一直停在“选择中”。
    let focusTimer = 0;
    const onWindowFocus = () => {
      window.clearTimeout(focusTimer);
      focusTimer = window.setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) finish([]);
      }, 900);
    };
    input.addEventListener('change', () => finish(Array.from(input.files || [])));
    input.addEventListener('cancel', () => finish([]));
    window.addEventListener('focus', onWindowFocus);
    input.click();
  });
}

export async function fileToPickedLocal(file: File): Promise<PickedLocalFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return {
    name: safeFileName(file.name || 'document.pdf', 'document.pdf'),
    mime: file.type || mimeForName(file.name || 'document.pdf'),
    bytes,
    size: bytes.byteLength,
  };
}

/** 调用 Android WebView 的系统文件选择器（JPG/PNG/WebP/BMP/GIF 等）。 */
export async function pickLocalFiles(accept: string, multiple = false): Promise<File[]> {
  return fileInput(accept, multiple);
}

export async function pickPdfAsLocalFile(): Promise<PickedLocalFile | null> {
  const files = await fileInput('application/pdf,.pdf', false);
  if (!files.length) return null;
  const picked = await fileToPickedLocal(files[0]);
  if (!/\.pdf$/i.test(picked.name) && picked.mime !== 'application/pdf') {
    throw new Error('请选择 PDF 文件（.pdf）');
  }
  return picked;
}

function webDownload(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeFileName(name, 'download');
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 保存到手机公共 Download/PDFStudio/；浏览器预览时退化为普通下载。 */
export async function saveToDevice(
  name: string,
  bytes: Uint8Array,
  mime = mimeForName(name),
): Promise<{ locationLabel: string }> {
  const clean = safeFileName(name, 'download');
  if (isAndroidNative()) {
    const result = await PdfStudioNative.saveToDownloads({ name: clean, data: bytesToBase64(bytes), mime });
    return { locationLabel: result.path || `Download/PDFStudio/${result.displayName || clean}` };
  }
  webDownload(new Blob([bytes.slice().buffer], { type: mime }), clean);
  return { locationLabel: `浏览器下载/${clean}` };
}

/** 调用 Android 系统分享面板；浏览器预览时退化为下载。 */
export async function shareBytes(name: string, bytes: Uint8Array, mime = mimeForName(name)): Promise<void> {
  const clean = safeFileName(name, 'download');
  if (isAndroidNative()) {
    await PdfStudioNative.shareFile({ name: clean, data: bytesToBase64(bytes), mime });
    return;
  }
  const blob = new Blob([bytes.slice().buffer], { type: mime });
  if (typeof navigator.share === 'function' && typeof File !== 'undefined') {
    try {
      const file = new File([blob], clean, { type: mime });
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: clean });
        return;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
    }
  }
  webDownload(blob, clean);
}

export async function copyToClipboard(text: string): Promise<void> {
  try {
    await Clipboard.write({ string: text });
    return;
  } catch {
    // 某些 WebView 版本在后台时 Capacitor Clipboard 可能失败，尝试网页 API。
  }
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // 最终回退到临时 textarea。
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.focus();
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error('复制失败，请长按文字手动复制');
}

/** GitHub 公开通道使用原生 HTTP，绕过 WebView CORS，并带回最终重定向 URL。 */
export const githubFetch: FetchLike = async (url, init) => {
  if (isAndroidNative()) {
    const response = await PdfStudioNative.httpGet({ url, headers: init?.headers || {} });
    return { status: response.status, text: response.body, url: response.url };
  }
  const response = await fetch(url, {
    method: 'GET',
    headers: init?.headers,
    redirect: 'follow',
  });
  return { status: response.status, text: await response.text(), url: response.url };
};

export async function openExternalUrl(url: string): Promise<void> {
  if (!/^https:\/\//i.test(url)) throw new Error('仅允许打开 HTTPS 链接');
  if (isAndroidNative()) {
    await PdfStudioNative.openExternal({ url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * 进入 / 退出全屏沉浸阅读。
 * Android 端由原生插件隐藏状态栏与导航栏（下滑可临时呼出）；浏览器预览退化为 Fullscreen API。
 */
export async function setReaderImmersive(enabled: boolean): Promise<void> {
  if (isAndroidNative()) {
    await PdfStudioNative.setImmersive({ enabled });
    return;
  }
  if (typeof document === 'undefined') return;
  try {
    if (enabled) {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      await document.exitFullscreen();
    }
  } catch {
    // 浏览器全屏需要用户手势；失败时仍在页面内隐藏全部界面元素，不影响沉浸阅读。
  }
}

/** 原生下载 APK 到应用缓存并拉起系统安装器；浏览器里则打开下载链接。 */
export async function installUpdateAsset(asset: UpdateAsset): Promise<{ mode: 'native' | 'browser' }> {
  if (!/^https:\/\//i.test(asset.url)) throw new Error('更新包下载地址必须是 HTTPS');
  if (isAndroidNative()) {
    await PdfStudioNative.installApk({ url: asset.url, name: safeFileName(asset.name || asset.recommendedName, 'update.apk') });
    return { mode: 'native' };
  }
  window.open(asset.url, '_blank', 'noopener,noreferrer');
  return { mode: 'browser' };
}

/** 调用手机内置的文字识别能力，对图片进行 OCR。 */
export async function recognizeImageOffline(bytes: Uint8Array, mime = 'image/jpeg'): Promise<string> {
  if (!isAndroidNative()) {
    throw new Error('OCR 识别仅在 Android 应用中可用。');
  }
  try {
    const result = await PdfStudioNative.recognizeText({ data: bytesToBase64(bytes), mime });
    return (result.text || '').trim();
  } catch (error) {
    throw new Error(`OCR 识别失败：${errorMessage(error)}`);
  }
}

export { PdfStudioNative };
