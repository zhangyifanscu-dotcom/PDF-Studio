import './polyfills';
import * as pdfjsLib from 'pdfjs-dist';
import { GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';

export type { PDFDocumentProxy, PDFPageProxy };

export interface PdfTextItem {
  str: string;
  dir?: string;
  width?: number;
  height?: number;
  transform?: number[];
  fontName?: string;
  hasEOL?: boolean;
}

export interface ExtractedPage {
  page: number;
  text: string;
}

export interface OutlineNode {
  title: string;
  page: number | null;
  children: OutlineNode[];
}

export interface RenderPageOptions {
  scale?: number;
  rotation?: number;
  pixelRatio?: number;
  canvas?: HTMLCanvasElement;
  background?: string;
  signal?: AbortSignal;
}

export interface RenderedPage {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  scale: number;
  rotation: number;
}

export interface RenderBlobResult {
  blob: Blob;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
}

export interface ThumbnailRenderOptions {
  /** 目标像素宽度（默认约 160px，足够手机缩略图清晰又节省内存）。 */
  targetWidth?: number;
  rotation?: number;
  /** JPEG 压缩质量（默认 0.68）。 */
  quality?: number;
  signal?: AbortSignal;
  background?: string;
}

let workerReady = false;

/** 将 pdf.js Worker 指向 Vite 打包出的本地模块（绝不使用 CDN）。 */
export async function initPdfWorker(): Promise<void> {
  if (workerReady || typeof window === 'undefined') return;
  // 使用自己的 Worker 入口：先补 Promise.withResolvers，再加载 pdf.js Worker。
  // ?worker&url 让 Vite 把该入口及依赖打包为单个本地 worker 文件，不访问 CDN。
  const workerModule = await import('./pdfWorkerEntry?worker&url');
  GlobalWorkerOptions.workerSrc = workerModule.default;
  workerReady = true;
}

function localResourceUrl(path: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  try {
    return new URL(path, document.baseURI).href;
  } catch {
    return undefined;
  }
}

export interface LoadPdfOptions {
  password?: string;
}

/** 加载内存中的 PDF 字节；CMap 与标准字体由 APK 内置的 /pdfjs 资源提供。 */
export async function loadPdfDocument(data: Uint8Array, options: LoadPdfOptions = {}): Promise<PDFDocumentProxy> {
  await initPdfWorker();
  const params: Parameters<typeof pdfjsLib.getDocument>[0] = {
    data: data.slice(),
    cMapPacked: true,
    useWorkerFetch: true,
    isEvalSupported: false,
    password: options.password,
  };
  const cMapUrl = localResourceUrl('pdfjs/cmaps/');
  const standardFontDataUrl = localResourceUrl('pdfjs/standard_fonts/');
  if (cMapUrl) params.cMapUrl = cMapUrl;
  if (standardFontDataUrl) params.standardFontDataUrl = standardFontDataUrl;
  return pdfjsLib.getDocument(params).promise;
}

function isTextItem(item: unknown): item is PdfTextItem {
  return Boolean(item && typeof item === 'object' && typeof (item as PdfTextItem).str === 'string');
}

function needsSpace(left: string, right: string): boolean {
  if (!left || !right) return false;
  const a = left[left.length - 1];
  const b = right[0];
  return /[A-Za-z0-9]/.test(a) && /[A-Za-z0-9]/.test(b);
}

/** 把 pdf.js 的文本项还原为逐行文本，供 Word、搜索与 AI 总结复用。 */
export function textItemsToLines(items: unknown[]): string[] {
  const lines: string[] = [];
  let current = '';
  const flush = () => {
    const line = current.replace(/[ \t]+/g, ' ').trim();
    if (line) lines.push(line);
    current = '';
  };
  for (const raw of items) {
    if (!isTextItem(raw)) continue;
    const value = raw.str || '';
    if (value) {
      if (needsSpace(current, value)) current += ' ';
      current += value;
    }
    if (raw.hasEOL) flush();
  }
  flush();
  return lines;
}

export async function extractPageText(page: PDFPageProxy): Promise<string> {
  const content = await page.getTextContent();
  return textItemsToLines(content.items as unknown[]).join('\n');
}

export async function extractDocumentText(
  doc: PDFDocumentProxy,
  selectedPages?: number[],
  onProgress?: (done: number, total: number, page: number) => void,
): Promise<ExtractedPage[]> {
  const pageNumbers = selectedPages?.length
    ? [...new Set(selectedPages)].sort((a, b) => a - b)
    : Array.from({ length: doc.numPages }, (_, index) => index + 1);
  const result: ExtractedPage[] = [];
  for (let index = 0; index < pageNumbers.length; index += 1) {
    const pageNumber = pageNumbers[index];
    const page = await doc.getPage(pageNumber);
    try {
      result.push({ page: pageNumber, text: await extractPageText(page) });
    } finally {
      page.cleanup();
    }
    onProgress?.(index + 1, pageNumbers.length, pageNumber);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return result;
}

export function combinedRotation(page: PDFPageProxy, userRotation = 0): number {
  return (((page.rotate || 0) + userRotation) % 360 + 360) % 360;
}

export async function renderPageToCanvas(page: PDFPageProxy, options: RenderPageOptions = {}): Promise<RenderedPage> {
  const scale = options.scale ?? 1;
  const pixelRatio = Math.max(0.25, options.pixelRatio ?? 1);
  const rotation = combinedRotation(page, options.rotation ?? 0);
  const viewport = page.getViewport({ scale, rotation });
  const pixelWidth = Math.max(1, Math.floor(viewport.width * pixelRatio));
  const pixelHeight = Math.max(1, Math.floor(viewport.height * pixelRatio));
  const canvas = options.canvas ?? document.createElement('canvas');
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('无法创建 Canvas 2D 上下文');
  context.save();
  context.fillStyle = options.background || '#ffffff';
  context.fillRect(0, 0, pixelWidth, pixelHeight);
  context.restore();
  const transform = pixelRatio !== 1 ? [pixelRatio, 0, 0, pixelRatio, 0, 0] : undefined;
  if (options.signal?.aborted) throw new DOMException('渲染已取消', 'AbortError');
  const task = page.render({ canvasContext: context, viewport, transform });
  const abort = () => task.cancel();
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    await task.promise;
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
  return {
    canvas,
    width: viewport.width,
    height: viewport.height,
    pixelWidth,
    pixelHeight,
    scale,
    rotation,
  };
}

export function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/jpeg', quality = 0.9): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('图片编码失败，可能是画布过大导致内存不足'))),
      type,
      quality,
    );
  });
}

export async function renderPageToBlob(
  page: PDFPageProxy,
  options: RenderPageOptions & { type?: string; quality?: number } = {},
): Promise<RenderBlobResult> {
  const rendered = await renderPageToCanvas(page, options);
  try {
    const blob = await canvasToBlob(rendered.canvas, options.type || 'image/jpeg', options.quality ?? 0.9);
    return {
      blob,
      width: rendered.width,
      height: rendered.height,
      pixelWidth: rendered.pixelWidth,
      pixelHeight: rendered.pixelHeight,
    };
  } finally {
    // 尽早释放大画布，降低连续渲染时的峰值内存。
    rendered.canvas.width = 0;
    rendered.canvas.height = 0;
  }
}

/**
 * 以轻量宽度渲染缩略图并编码为紧凑 JPEG。
 * 渲染完成后立即把离屏 canvas 重置为 0×0，释放 GPU/位图内存；DOM 中只需挂载轻量 <img>。
 */
export async function renderThumbnailBlob(
  page: PDFPageProxy,
  options: ThumbnailRenderOptions = {},
): Promise<RenderBlobResult> {
  const targetWidth = Math.max(60, Math.min(320, Math.round(options.targetWidth ?? 160)));
  const rotation = options.rotation ?? 0;
  const base = page.getViewport({ scale: 1, rotation: combinedRotation(page, rotation) });
  const scale = targetWidth / Math.max(1, base.width);
  const canvas = document.createElement('canvas');
  try {
    const rendered = await renderPageToCanvas(page, {
      scale,
      rotation,
      pixelRatio: 1,
      canvas,
      signal: options.signal,
      background: options.background || '#ffffff',
    });
    const blob = await canvasToBlob(canvas, 'image/jpeg', options.quality ?? 0.68);
    return {
      blob,
      width: rendered.width,
      height: rendered.height,
      pixelWidth: rendered.pixelWidth,
      pixelHeight: rendered.pixelHeight,
    };
  } finally {
    // 立即重置离屏 canvas 尺寸为 0×0，释放 GPU 纹理与位图内存。
    canvas.width = 0;
    canvas.height = 0;
  }
}

interface RawOutlineItem {
  title: string;
  dest: string | unknown[] | null;
  items?: RawOutlineItem[];
}

export async function getDocumentOutline(doc: PDFDocumentProxy): Promise<OutlineNode[]> {
  const raw = (await doc.getOutline()) as RawOutlineItem[] | null;
  if (!raw?.length) return [];

  const resolvePage = async (dest: string | unknown[] | null): Promise<number | null> => {
    try {
      let destination = dest;
      if (typeof destination === 'string') destination = await doc.getDestination(destination);
      if (!Array.isArray(destination) || !destination.length) return null;
      const ref = destination[0];
      if (typeof ref === 'number') return Math.floor(ref) + 1;
      if (ref) return (await doc.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0])) + 1;
    } catch {
      // 部分 PDF 的大纲目标损坏，不影响其余章节显示。
    }
    return null;
  };

  const walk = async (nodes: RawOutlineItem[], depth: number): Promise<OutlineNode[]> => {
    if (depth > 12) return [];
    const output: OutlineNode[] = [];
    for (const node of nodes) {
      output.push({
        title: (node.title || '未命名章节').trim() || '未命名章节',
        page: await resolvePage(node.dest),
        children: node.items?.length ? await walk(node.items, depth + 1) : [],
      });
    }
    return output;
  };

  return walk(raw, 0);
}

export async function destroyPdfDocument(doc: PDFDocumentProxy | null | undefined): Promise<void> {
  if (!doc) return;
  try {
    await doc.destroy();
  } catch {
    // 文档可能已被释放。
  }
}
