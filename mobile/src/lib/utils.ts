export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value.toFixed(index === 0 ? 0 : decimals)} ${units[index]}`;
}

export function stripExtension(name: string): string {
  const clean = name.replace(/^.*[\\/]/, '');
  const index = clean.lastIndexOf('.');
  return index > 0 ? clean.slice(0, index) : clean;
}

export function extensionOf(name: string): string {
  const clean = name.replace(/^.*[\\/]/, '');
  const index = clean.lastIndexOf('.');
  return index > 0 ? clean.slice(index + 1).toLowerCase() : '';
}

/** 清理输出文件名：去掉路径、控制字符和跨平台非法字符，并保留扩展名。 */
export function safeFileName(name: string, fallback = 'document'): string {
  const leaf = name.replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  const clean = leaf.replace(/[. ]+$/g, '');
  if (!clean || clean === '.' || clean === '..') return fallback;
  return clean.slice(0, 160);
}

export function resolveExportFilename(
  customName: string | undefined,
  fallbackBase: string,
  ext: string,
  sequence?: number,
): string {
  const suffix = '.' + ext.replace(/^\./, '').toLowerCase();
  const clean = (text: string) => (text.split(/[\\/]/).pop() || '')
    .replace(/[\u0000-\u001f\u007f-\u009f<>:"|?*]/g, '').replace(/^[\s.]+|[\s.]+$/g, '');
  let stem = clean(customName || '');
  while (stem.toLowerCase().endsWith(suffix)) stem = clean(stem.slice(0, -suffix.length));
  const number = stem && sequence ? '-' + String(sequence).padStart(3, '0') : '';
  stem = stem || clean(fallbackBase) || 'document';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\s*(\.|$)/i.test(stem)) stem = '_' + stem;
  // 为后缀和 Android 同名文件编号留出空间。
  return clean(Array.from(stem).slice(0, 60 - number.length).join('')) + number + suffix;
}

export function withExtension(name: string, extension: string): string {
  const ext = extension.replace(/^\./, '');
  const stem = stripExtension(name).replace(/[. ]+$/g, '') || 'document';
  return safeFileName(`${stem}.${ext}`);
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/**
 * 解析页码范围，返回升序去重后的 1-based 页码列表。
 * 支持 "1-3, 5，8" 这类桌面端常见写法；空输入返回全部页面。
 */
export function parsePageRange(input: string, totalPages: number, allowEmpty = true): number[] {
  if (!Number.isInteger(totalPages) || totalPages < 1) throw new Error('文档页数无效');
  const raw = (input || '').trim();
  if (!raw) {
    if (allowEmpty) return Array.from({ length: totalPages }, (_, index) => index + 1);
    throw new Error('请输入页码范围，例如 1-3,5');
  }
  const pages = new Set<number>();
  const tokens = raw.replace(/[，、；;]/g, ',').split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) throw new Error('页码范围格式不正确');
  for (const token of tokens) {
    const range = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(token);
    const single = /^\d+$/.test(token) ? Number(token) : null;
    let start: number;
    let end: number;
    if (range) {
      start = Number(range[1]);
      end = Number(range[2]);
      if (start > end) [start, end] = [end, start];
    } else if (single !== null) {
      start = end = single;
    } else {
      throw new Error(`无法识别的页码片段：${token}`);
    }
    if (start < 1 || end > totalPages) {
      throw new Error(`页码超出范围：文档共 ${totalPages} 页`);
    }
    for (let page = start; page <= end; page += 1) pages.add(page);
  }
  if (!pages.size) throw new Error('页码范围未包含任何页面');
  return [...pages].sort((a, b) => a - b);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBlob(bytes: Uint8Array, type: string): Blob {
  return new Blob([bytes.slice().buffer], { type });
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return '未知错误';
  }
}

export function nowStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  bmp: 'image/bmp',
  gif: 'image/gif',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  apk: 'application/vnd.android.package-archive',
};

export function mimeForName(name: string): string {
  return MIME_BY_EXTENSION[extensionOf(name)] || 'application/octet-stream';
}
