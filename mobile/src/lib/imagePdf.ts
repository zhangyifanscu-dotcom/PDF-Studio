import { PDFDocument } from 'pdf-lib';
import { canvasToBlob } from './pdfEngine';
import { extensionOf, safeFileName, withExtension } from './utils';

export type ImagePageMode = 'original' | 'a4-portrait' | 'a4-landscape';

export interface ImagePdfOptions {
  mode: ImagePageMode;
  /** 页边距（毫米）；对“原图尺寸”同样按 72dpi 换算为点。 */
  marginMm: number;
  title?: string;
}

export interface PreparedImage {
  data: Uint8Array;
  width: number;
  height: number;
  type: 'jpg' | 'png';
  name: string;
}

export interface ImagePlacement {
  pageWidth: number;
  pageHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export const A4_POINTS = { width: 595.28, height: 841.89 } as const;
export const SUPPORTED_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'] as const;
export const IMAGE_INPUT_ACCEPT = 'image/jpeg,image/png,image/webp,image/bmp,image/gif,.jpg,.jpeg,.png,.webp,.bmp,.gif';
export const MAX_DECODED_IMAGE_SIDE = 5000;

export function mmToPoints(mm: number): number {
  return (Math.max(0, mm) * 72) / 25.4;
}

export function isSupportedImageName(name: string): boolean {
  return (SUPPORTED_IMAGE_EXTENSIONS as readonly string[]).includes(extensionOf(name));
}

/**
 * 计算图片在单页上的页面尺寸与绘制矩形。
 * “原图尺寸”按 96dpi（px × 0.75）换算为 PDF 点，其他模式使用 A4 并等比 contain。
 */
export function computeImagePlacement(
  imageWidth: number,
  imageHeight: number,
  options: Pick<ImagePdfOptions, 'mode' | 'marginMm'>,
): ImagePlacement {
  if (!Number.isFinite(imageWidth) || !Number.isFinite(imageHeight) || imageWidth <= 0 || imageHeight <= 0) {
    throw new Error('图片尺寸无效');
  }
  const margin = mmToPoints(options.marginMm);
  if (options.mode === 'original') {
    const width = imageWidth * 0.75;
    const height = imageHeight * 0.75;
    return {
      pageWidth: width + margin * 2,
      pageHeight: height + margin * 2,
      x: margin,
      y: margin,
      width,
      height,
    };
  }
  const pageWidth = options.mode === 'a4-landscape' ? A4_POINTS.height : A4_POINTS.width;
  const pageHeight = options.mode === 'a4-landscape' ? A4_POINTS.width : A4_POINTS.height;
  const availableWidth = pageWidth - margin * 2;
  const availableHeight = pageHeight - margin * 2;
  if (availableWidth <= 10 || availableHeight <= 10) throw new Error('页边距过大，没有可用的图片绘制区域');
  const scale = Math.min(availableWidth / imageWidth, availableHeight / imageHeight);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  return {
    pageWidth,
    pageHeight,
    x: (pageWidth - width) / 2,
    y: (pageHeight - height) / 2,
    width,
    height,
  };
}

/** 将已解码图片（JPEG/PNG 字节）按当前顺序合法合成标准 PDF。纯本地、可单元测试。 */
export async function composeImagePdf(
  images: PreparedImage[],
  options: ImagePdfOptions,
  onProgress?: (done: number, total: number) => void,
): Promise<Uint8Array> {
  if (!images.length) throw new Error('请至少添加一张图片');
  if (!Number.isFinite(options.marginMm) || options.marginMm < 0 || options.marginMm > 60) {
    throw new Error('页边距应在 0–60 mm 之间');
  }
  const pdf = await PDFDocument.create();
  pdf.setTitle(safeFileName(options.title || 'PDF Studio 图片合集'));
  pdf.setAuthor('PDF Studio');
  pdf.setCreator('PDF Studio · 图片合成 PDF');
  pdf.setProducer('PDF Studio (pdf-lib)');
  pdf.setLanguage('zh-CN');
  pdf.setCreationDate(new Date());
  pdf.setModificationDate(new Date());

  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    const placement = computeImagePlacement(image.width, image.height, options);
    const embedded = image.type === 'png' ? await pdf.embedPng(image.data) : await pdf.embedJpg(image.data);
    const page = pdf.addPage([placement.pageWidth, placement.pageHeight]);
    page.drawImage(embedded, {
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
    });
    onProgress?.(index + 1, images.length);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return pdf.save();
}

export function normalizedImageName(name: string, index: number): string {
  const clean = safeFileName(name, `image-${index + 1}`);
  return clean || `image-${index + 1}`;
}

async function decodeWithImageElement(blob: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('浏览器无法解码该图片格式'));
      image.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/**
 * 用 Canvas 解码 JPG/PNG/WebP/BMP/GIF（首帧），透明区域铺白底，再编码为可嵌入 PDF 的 JPEG。
 * WebView 不一定支持 createImageBitmap 的所有参数，因此带 HTMLImageElement 回退。
 */
export async function prepareImage(
  blob: Blob,
  name: string,
  maxSide = MAX_DECODED_IMAGE_SIDE,
): Promise<PreparedImage> {
  let decoded: { source: CanvasImageSource; width: number; height: number; close: () => void };
  if (typeof createImageBitmap === 'function') {
    try {
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(blob);
      }
      decoded = { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      decoded = await decodeWithImageElement(blob);
    }
  } else {
    decoded = await decodeWithImageElement(blob);
  }

  try {
    if (!decoded.width || !decoded.height) throw new Error('图片内容为空或已损坏');
    const ratio = Math.min(1, maxSide / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * ratio));
    const height = Math.max(1, Math.round(decoded.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('无法创建 Canvas 上下文');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(decoded.source, 0, 0, width, height);
    const jpeg = await canvasToBlob(canvas, 'image/jpeg', 0.93);
    canvas.width = 0;
    canvas.height = 0;
    return {
      data: new Uint8Array(await jpeg.arrayBuffer()),
      width,
      height,
      type: 'jpg',
      name: normalizedImageName(name, 0),
    };
  } finally {
    decoded.close();
  }
}

export async function prepareImageFiles(
  files: File[],
  onProgress?: (done: number, total: number, name: string) => void,
): Promise<PreparedImage[]> {
  if (!files.length) return [];
  const invalid = files.find((file) => !isSupportedImageName(file.name) && !file.type.startsWith('image/'));
  if (invalid) throw new Error(`不支持的图片格式：${invalid.name}。请选择 JPG、PNG、WebP、BMP 或 GIF。`);
  const prepared: PreparedImage[] = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (!isSupportedImageName(file.name) && !/^image\/(jpeg|png|webp|bmp|gif)$/i.test(file.type)) {
      throw new Error(`不支持的图片格式：${file.name}`);
    }
    const image = await prepareImage(file, file.name);
    image.name = normalizedImageName(file.name, index);
    prepared.push(image);
    onProgress?.(index + 1, files.length, file.name);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return prepared;
}

export function imagePdfOutputName(firstName: string): string {
  return withExtension(firstName || 'images', 'pdf');
}
