import type { PDFDocumentProxy } from 'pdfjs-dist';
import { combinedRotation, renderPageToBlob, renderPageToCanvas } from './pdfEngine';
import { safeFileName } from './utils';

export interface CanvasLimits {
  /** 单张位图最大高度（像素）。 */
  maxHeight: number;
  /** 单张位图最大面积（像素数），用于限制 RGBA 内存峰值。 */
  maxPixels: number;
}

export const DEFAULT_LONG_IMAGE_LIMITS: CanvasLimits = {
  maxHeight: 16_000,
  maxPixels: 20_000_000,
};
export const ABSOLUTE_MAX_CANVAS_DIMENSION = 32_767;
export const MIN_LONG_IMAGE_SCALE = 0.4;

export interface LongImageOptions {
  /** 输出像素 / PDF 点（1 点 = 1/72 英寸）的缩放系数。 */
  scale: number;
  gap: number;
  separator: boolean;
  separatorColor?: string;
  background?: string;
  quality?: number;
  minScale?: number;
  limits?: Partial<CanvasLimits>;
}

export interface LongPageInput {
  page: number;
  width: number;
  height: number;
}

export interface LongLayout {
  width: number;
  height: number;
  pageHeights: number[];
  pageWidths: number[];
}

export interface LongImageSegment {
  pages: number[];
  scale: number;
  width: number;
  height: number;
  downscaled: boolean;
}

export interface LongImagePlan {
  requestedScale: number;
  segments: LongImageSegment[];
  downscaled: boolean;
  split: boolean;
  messages: string[];
}

function normalizeLimits(limits?: Partial<CanvasLimits>): CanvasLimits {
  const maxHeight = Math.floor(limits?.maxHeight ?? DEFAULT_LONG_IMAGE_LIMITS.maxHeight);
  const maxPixels = Math.floor(limits?.maxPixels ?? DEFAULT_LONG_IMAGE_LIMITS.maxPixels);
  if (!Number.isFinite(maxHeight) || maxHeight < 64 || maxHeight > ABSOLUTE_MAX_CANVAS_DIMENSION) {
    throw new Error(`单张长图高度上限应在 64–${ABSOLUTE_MAX_CANVAS_DIMENSION} 像素之间`);
  }
  if (!Number.isFinite(maxPixels) || maxPixels < 4096) throw new Error('单张长图像素上限过小');
  return { maxHeight, maxPixels };
}

/** 与渲染器共用的布局计算，确保规划尺寸与实际 Canvas 一致。 */
export function measureLongLayout(pages: LongPageInput[], scale: number, gap: number): LongLayout {
  const pageWidths = pages.map((page) => Math.max(1, Math.ceil(page.width * scale)));
  const pageHeights = pages.map((page) => Math.max(1, Math.ceil(page.height * scale)));
  return {
    width: pageWidths.length ? Math.max(...pageWidths) : 0,
    height: pageHeights.reduce((total, value) => total + value, 0) + Math.max(0, pages.length - 1) * gap,
    pageWidths,
    pageHeights,
  };
}

function fits(pages: LongPageInput[], scale: number, gap: number, limits: CanvasLimits): boolean {
  const layout = measureLongLayout(pages, scale, gap);
  return (
    layout.width <= ABSOLUTE_MAX_CANVAS_DIMENSION &&
    layout.height <= limits.maxHeight &&
    layout.width * layout.height <= limits.maxPixels
  );
}

/** 在 [floor, requested] 内寻找能放下的最大缩放；放不下返回 0。 */
function bestScale(pages: LongPageInput[], requested: number, floor: number, gap: number, limits: CanvasLimits): number {
  if (!fits(pages, floor, gap, limits)) return 0;
  if (fits(pages, requested, gap, limits)) return requested;
  let low = floor;
  let high = requested;
  for (let iteration = 0; iteration < 28; iteration += 1) {
    const middle = (low + high) / 2;
    if (fits(pages, middle, gap, limits)) low = middle;
    else high = middle;
  }
  // 向下取整到千分位，给 Canvas 取整留出安全余量。
  return Math.max(floor, Math.floor(low * 1000) / 1000);
}

function makeSegment(pages: LongPageInput[], scale: number, requested: number, gap: number): LongImageSegment {
  const layout = measureLongLayout(pages, scale, gap);
  return {
    pages: pages.map((page) => page.page),
    scale,
    width: layout.width,
    height: layout.height,
    downscaled: scale < requested - 0.0005,
  };
}

/**
 * 手机 Canvas 高度/面积保护策略：
 * 1) 能单张容纳时保持原始清晰度；
 * 2) 超过上限时先自动等比降采样（最低到 minScale，默认 0.4）；
 * 3) 降到下限仍超过上限时自动分段为多张长图，绝不创建超限位图。
 */
export function planLongImage(
  pages: LongPageInput[],
  options: Pick<LongImageOptions, 'scale' | 'gap' | 'minScale' | 'limits'>,
): LongImagePlan {
  if (!pages.length) throw new Error('没有可导出的页面');
  for (const page of pages) {
    if (!Number.isFinite(page.width) || !Number.isFinite(page.height) || page.width <= 0 || page.height <= 0) {
      throw new Error(`第 ${page.page} 页尺寸无效`);
    }
  }
  const limits = normalizeLimits(options.limits);
  const gap = Math.floor(options.gap ?? 0);
  if (!Number.isFinite(gap) || gap < 0 || gap > 160) throw new Error('页间距应在 0–160 像素之间');
  const minScale = options.minScale ?? MIN_LONG_IMAGE_SCALE;
  if (!Number.isFinite(minScale) || minScale <= 0 || minScale > 1) throw new Error('最小缩放比例无效');
  const requestedScale = Math.max(minScale, options.scale);
  if (!Number.isFinite(requestedScale) || requestedScale <= 0 || requestedScale > 8) throw new Error('清晰度缩放应在 0.1–8 之间');

  const messages: string[] = [];

  if (fits(pages, requestedScale, gap, limits)) {
    return {
      requestedScale,
      segments: [makeSegment(pages, requestedScale, requestedScale, gap)],
      downscaled: false,
      split: false,
      messages,
    };
  }

  if (fits(pages, minScale, gap, limits)) {
    const scale = bestScale(pages, requestedScale, minScale, gap, limits);
    messages.push(
      `已自动优化：原设置会超过单张长图的尺寸上限（高 ${limits.maxHeight}px / ${(limits.maxPixels / 1_000_000).toFixed(0)}MP），已等比降采样到 ${Math.round(scale * 100)}%。`,
    );
    return {
      requestedScale,
      segments: [makeSegment(pages, scale, requestedScale, gap)],
      downscaled: true,
      split: false,
      messages,
    };
  }

  // 连最小缩放都无法容纳全部页面：按页序切分，每个分段独立寻找最大可行缩放。
  const segments: LongImageSegment[] = [];
  let start = 0;
  while (start < pages.length) {
    let end = start + 1;
    let selectedScale = bestScale(pages.slice(start, end), requestedScale, minScale, gap, limits);
    for (let candidateEnd = start + 2; candidateEnd <= pages.length; candidateEnd += 1) {
      const candidateScale = bestScale(pages.slice(start, candidateEnd), requestedScale, minScale, gap, limits);
      if (candidateScale <= 0) break;
      end = candidateEnd;
      selectedScale = candidateScale;
    }
    if (selectedScale <= 0) {
      // 单页超高：允许突破“保底清晰度”，仅对当前单页进一步等比缩小。
      end = start + 1;
      selectedScale = bestScale(pages.slice(start, end), requestedScale, 0.02, gap, limits);
      if (selectedScale <= 0) throw new Error(`第 ${pages[start].page} 页尺寸异常，无法满足长图尺寸上限`);
    }
    segments.push(makeSegment(pages.slice(start, end), selectedScale, requestedScale, gap));
    start = end;
  }
  messages.push(
    `已自动优化：全部页面降至 ${Math.round(minScale * 100)}% 仍超过单张长图的尺寸上限，已按页序分成 ${segments.length} 张长图；每张均不超过 ${limits.maxHeight}px 高。`,
  );
  return {
    requestedScale,
    segments,
    downscaled: segments.some((segment) => segment.downscaled),
    split: segments.length > 1,
    messages,
  };
}

/** 读取指定页面旋转后的原始尺寸（scale = 1），供长图规划与 UI 预览。 */
export async function getLongPageInputs(
  doc: PDFDocumentProxy,
  pageNumbers: number[],
  rotation = 0,
): Promise<LongPageInput[]> {
  const inputs: LongPageInput[] = [];
  for (const pageNumber of pageNumbers) {
    const page = await doc.getPage(pageNumber);
    const effectiveRotation = combinedRotation(page, rotation);
    const viewport = page.getViewport({ scale: 1, rotation: effectiveRotation });
    inputs.push({ page: pageNumber, width: viewport.width, height: viewport.height });
    page.cleanup();
  }
  return inputs;
}

export interface LongImageOutput {
  name: string;
  blob: Blob;
  width: number;
  height: number;
  pages: number[];
  scale: number;
}

function fillSeparator(
  context: CanvasRenderingContext2D,
  width: number,
  y: number,
  gap: number,
  color: string,
): void {
  if (gap <= 0) return;
  const thickness = Math.max(1, Math.min(4, Math.floor(gap / 2)));
  context.fillStyle = color;
  context.fillRect(0, y + Math.floor((gap - thickness) / 2), width, thickness);
}

export async function renderLongImageSegments(
  doc: PDFDocumentProxy,
  inputs: LongPageInput[],
  plan: LongImagePlan,
  options: Pick<LongImageOptions, 'gap' | 'separator' | 'separatorColor' | 'background' | 'quality'> & { rotation?: number },
  stem: string,
  onProgress?: (done: number, total: number, page: number) => void,
): Promise<LongImageOutput[]> {
  const gap = Math.max(0, Math.floor(options.gap));
  const background = options.background || '#ffffff';
  const separatorColor = options.separatorColor || '#cbd5e1';
  const quality = options.quality ?? 0.9;
  const byPage = new Map(inputs.map((input) => [input.page, input]));
  const total = inputs.length;
  const outputs: LongImageOutput[] = [];
  let done = 0;

  for (let segmentIndex = 0; segmentIndex < plan.segments.length; segmentIndex += 1) {
    const segment = plan.segments[segmentIndex];
    if (
      segment.height > ABSOLUTE_MAX_CANVAS_DIMENSION ||
      segment.width > ABSOLUTE_MAX_CANVAS_DIMENSION ||
      segment.width * segment.height > 100_000_000 ||
      !Number.isFinite(segment.height)
    ) {
      throw new Error('长图分段尺寸超出安全上限，已停止以避免内存溢出');
    }
    const canvas = document.createElement('canvas');
    canvas.width = segment.width;
    canvas.height = segment.height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('无法创建长图画布');
    context.fillStyle = background;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';

    let y = 0;
    for (let pageIndex = 0; pageIndex < segment.pages.length; pageIndex += 1) {
      const pageNumber = segment.pages[pageIndex];
      const pageInput = byPage.get(pageNumber);
      if (!pageInput) throw new Error(`缺少第 ${pageNumber} 页尺寸信息`);
      const page = await doc.getPage(pageNumber);
      try {
        const rendered = await renderPageToCanvas(page, {
          scale: segment.scale,
          rotation: options.rotation ?? 0,
          pixelRatio: 1,
          background,
        });
        const layout = measureLongLayout([pageInput], segment.scale, 0);
        const x = Math.floor((segment.width - rendered.canvas.width) / 2);
        context.drawImage(rendered.canvas, x, y);
        rendered.canvas.width = 0;
        rendered.canvas.height = 0;
        done += 1;
        onProgress?.(done, total, pageNumber);
        y += layout.height;
      } finally {
        page.cleanup();
      }
      if (pageIndex < segment.pages.length - 1) {
        if (options.separator) fillSeparator(context, segment.width, y, gap, separatorColor);
        y += gap;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (value) => (value ? resolve(value) : reject(new Error('长图编码失败，请降低清晰度或缩小页码范围'))),
        'image/jpeg',
        quality,
      );
    });
    canvas.width = 0;
    canvas.height = 0;
    const cleanStem = safeFileName(stem, 'document').replace(/\.[^.]+$/, '');
    const name =
      plan.segments.length > 1
        ? `${cleanStem}-长图-${String(segmentIndex + 1).padStart(2, '0')}.jpg`
        : `${cleanStem}-长图.jpg`;
    outputs.push({
      name,
      blob,
      width: segment.width,
      height: segment.height,
      pages: segment.pages,
      scale: segment.scale,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return outputs;
}

export interface PageImageOptions {
  scale: number;
  quality?: number;
  rotation?: number;
}

export interface PageImageOutput {
  name: string;
  blob: Blob;
  page: number;
  width: number;
  height: number;
}

/** 逐页 JPG 导出：一次只保留一张正在渲染的画布，结果以压缩后的 Blob 存放。 */
export async function renderPageImages(
  doc: PDFDocumentProxy,
  pageNumbers: number[],
  options: PageImageOptions,
  stem: string,
  onProgress?: (done: number, total: number, page: number) => void,
): Promise<PageImageOutput[]> {
  const outputs: PageImageOutput[] = [];
  const cleanStem = safeFileName(stem, 'document').replace(/\.[^.]+$/, '');
  for (let index = 0; index < pageNumbers.length; index += 1) {
    const pageNumber = pageNumbers[index];
    const page = await doc.getPage(pageNumber);
    try {
      const result = await renderPageToBlob(page, {
        scale: options.scale,
        rotation: options.rotation ?? 0,
        pixelRatio: 1,
        type: 'image/jpeg',
        quality: options.quality ?? 0.9,
        background: '#ffffff',
      });
      outputs.push({
        name: `${cleanStem}-第${String(pageNumber).padStart(2, '0')}页.jpg`,
        blob: result.blob,
        page: pageNumber,
        width: result.width,
        height: result.height,
      });
    } finally {
      page.cleanup();
    }
    onProgress?.(index + 1, pageNumbers.length, pageNumber);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return outputs;
}
