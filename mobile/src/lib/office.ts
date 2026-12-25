import {
  AlignmentType,
  Document,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  TextRun,
} from 'docx';
import PptxGenJS from 'pptxgenjs';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { combinedRotation, extractPageText, renderPageToBlob } from './pdfEngine';
import { bytesToBase64, clamp, withExtension } from './utils';

export type PptExportMode = 'image' | 'text';
export type LanOfficeTarget = 'word-to-pdf' | 'ppt-to-pdf';

export interface OfficeProgress {
  (done: number, total: number, detail: string): void;
}

export interface PdfToWordOptions {
  sourceName: string;
  includeSnapshots?: boolean;
  onProgress?: OfficeProgress;
}

export interface PdfToPptOptions {
  sourceName: string;
  mode: PptExportMode;
  onProgress?: OfficeProgress;
}

export interface DocxSection {
  heading?: string;
  text: string;
}

const DOCX_FONT = 'Microsoft YaHei';
const PPTX_FONT = 'Microsoft YaHei';

function imageDisplaySize(pixelWidth: number, pixelHeight: number, maxWidth = 560): { width: number; height: number } {
  const width = Math.min(maxWidth, Math.max(1, pixelWidth));
  return { width, height: Math.max(1, Math.round((width * pixelHeight) / Math.max(1, pixelWidth))) };
}

function textParagraphs(text: string): Paragraph[] {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return [];
  return lines.map(
    (line) =>
      new Paragraph({
        spacing: { after: 100, line: 320 },
        children: [new TextRun({ text: line, font: DOCX_FONT, size: 22, color: '1f2a44' })],
      }),
  );
}

/**
 * PDF → Word：逐页提取文字行并按 PDF 页面顺序写入段落；每页可选嵌入一张 JPEG 页面快照，
 * 保证扫描页/复杂排版也能在 Word 中辨认。使用 docx 在内存中离线生成。
 */
export async function buildDocxFromPdf(
  doc: PDFDocumentProxy,
  pageNumbers: number[],
  options: PdfToWordOptions,
): Promise<Blob> {
  const includeSnapshots = options.includeSnapshots !== false;
  const children: Array<Paragraph> = [];
  const total = pageNumbers.length;
  children.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 240 },
      children: [new TextRun({ text: options.sourceName.replace(/\.[^.]+$/, ''), bold: true, size: 34, color: '15213a', font: DOCX_FONT })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 320 },
      children: [new TextRun({ text: `PDF Studio · 共 ${total} 页`, size: 18, color: '748198', font: DOCX_FONT })],
    }),
  );

  for (let index = 0; index < total; index += 1) {
    const pageNumber = pageNumbers[index];
    const page = await doc.getPage(pageNumber);
    try {
      options.onProgress?.(index, total, `正在提取第 ${pageNumber} 页`);
      const text = await extractPageText(page);
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: index === 0 ? 0 : 220, after: 140 },
          children: [new TextRun({ text: `第 ${pageNumber} 页`, bold: true, size: 27, color: '344ee0', font: DOCX_FONT })],
        }),
      );
      const paragraphs = textParagraphs(text);
      if (paragraphs.length) children.push(...paragraphs);
      else {
        children.push(
          new Paragraph({
            spacing: { after: 140 },
      children: [new TextRun({ text: '本页没有可选择的文本层，请参考下方页面快照或使用 OCR 识别。', italics: true, size: 20, color: '748198', font: DOCX_FONT })],
          }),
        );
      }

      if (includeSnapshots) {
        const viewport = page.getViewport({ scale: 1, rotation: combinedRotation(page, 0) });
        const targetScale = clamp(1000 / Math.max(1, viewport.width), 0.65, 1.5);
        const snapshot = await renderPageToBlob(page, {
          scale: targetScale,
          pixelRatio: 1,
          type: 'image/jpeg',
          quality: 0.74,
          background: '#ffffff',
        });
        const size = imageDisplaySize(snapshot.pixelWidth, snapshot.pixelHeight);
        const data = new Uint8Array(await snapshot.blob.arrayBuffer());
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 160, after: 120 },
            children: [
              new ImageRun({
                data,
                type: 'jpg',
                transformation: { width: size.width, height: size.height },
                altText: {
                  title: `第 ${pageNumber} 页快照`,
                  description: `PDF 第 ${pageNumber} 页页面快照`,
                  name: `page-${pageNumber}`,
                },
              } as ConstructorParameters<typeof ImageRun>[0]),
            ],
          }),
        );
      }
      if (index < total - 1) children.push(new Paragraph({ children: [new PageBreak()] }));
    } finally {
      page.cleanup();
    }
    options.onProgress?.(index + 1, total, `已完成第 ${pageNumber} 页`);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  const document = new Document({
    creator: 'PDF Studio',
    title: options.sourceName.replace(/\.[^.]+$/, ''),
    description: '由 PDF Studio Android 生成',
    styles: {
      default: {
        document: {
          run: { font: DOCX_FONT, size: 22, color: '1f2a44' },
          paragraph: { spacing: { line: 320 } },
        },
      },
    },
    sections: [
      {
        properties: { page: { margin: { top: 720, right: 720, bottom: 720, left: 720 } } },
        children,
      },
    ],
  });
  return Packer.toBlob(document);
}

export async function buildDocxFromText(
  title: string,
  sections: DocxSection[],
  subtitle = 'PDF Studio · 提取文本',
): Promise<Blob> {
  const children: Array<Paragraph> = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 180 },
      children: [new TextRun({ text: title || '未命名文档', bold: true, size: 34, color: '15213a', font: DOCX_FONT })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 300 },
      children: [new TextRun({ text: subtitle, size: 18, color: '748198', font: DOCX_FONT })],
    }),
  ];
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index];
    if (section.heading) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: index === 0 ? 0 : 180, after: 120 },
          children: [new TextRun({ text: section.heading, bold: true, size: 27, color: '344ee0', font: DOCX_FONT })],
        }),
      );
    }
    children.push(...textParagraphs(section.text));
  }
  const document = new Document({
    creator: 'PDF Studio',
    title: title || '未命名文档',
    description: '由 PDF Studio Android 生成',
    styles: { default: { document: { run: { font: DOCX_FONT, size: 22, color: '1f2a44' } } } },
    sections: [{ properties: { page: { margin: { top: 720, right: 720, bottom: 720, left: 720 } } }, children }],
  });
  return Packer.toBlob(document);
}

function fitInSlide(imageWidth: number, imageHeight: number, slideWidth: number, slideHeight: number) {
  const imageRatio = imageWidth / Math.max(1, imageHeight);
  const slideRatio = slideWidth / slideHeight;
  if (imageRatio > slideRatio) {
    const width = slideWidth;
    const height = slideWidth / imageRatio;
    return { x: 0, y: (slideHeight - height) / 2, w: width, h: height };
  }
  const height = slideHeight;
  const width = slideHeight * imageRatio;
  return { x: (slideWidth - width) / 2, y: 0, w: width, h: height };
}

/**
 * PDF → PPT：
 * - image 模式：逐页高清渲染并嵌入 pptxgenjs，适合扫描件、图表与复杂版式；
 * - text 模式：逐页提取可编辑文字，适合纯文本演示稿。
 */
export async function buildPptxFromPdf(
  doc: PDFDocumentProxy,
  pageNumbers: number[],
  options: PdfToPptOptions,
): Promise<Uint8Array> {
  if (!pageNumbers.length) throw new Error('没有可导出的页面');
  const total = pageNumbers.length;
  const pptx = new PptxGenJS();
  pptx.author = 'PDF Studio';
  pptx.company = 'Yifan Zhang';
  pptx.subject = 'PDF Studio Android 转换';
  pptx.title = options.sourceName.replace(/\.[^.]+$/, '');
  pptx.theme = {
    headFontFace: PPTX_FONT,
    bodyFontFace: PPTX_FONT,
  };

  if (options.mode === 'image') {
    const firstPage = await doc.getPage(pageNumbers[0]);
    const firstViewport = firstPage.getViewport({ scale: 1, rotation: combinedRotation(firstPage, 0) });
    const ratio = firstViewport.width / Math.max(1, firstViewport.height);
    firstPage.cleanup();
    const maxSide = 13.333;
    const slideWidth = ratio >= 1 ? maxSide : maxSide * ratio;
    const slideHeight = ratio >= 1 ? maxSide / ratio : maxSide;
    const layoutName = 'PDF_STUDIO_PAGE';
    pptx.defineLayout({ name: layoutName, width: slideWidth, height: slideHeight });
    pptx.layout = layoutName;

    for (let index = 0; index < total; index += 1) {
      const pageNumber = pageNumbers[index];
      const page = await doc.getPage(pageNumber);
      try {
        options.onProgress?.(index, total, `正在渲染第 ${pageNumber} 页为高清图片`);
        const viewport = page.getViewport({ scale: 1, rotation: combinedRotation(page, 0) });
        const scale = clamp(1600 / Math.max(1, viewport.width), 1.1, 2.6);
        const snapshot = await renderPageToBlob(page, {
          scale,
          pixelRatio: 1,
          type: 'image/jpeg',
          quality: 0.86,
          background: '#ffffff',
        });
        const base64 = bytesToBase64(new Uint8Array(await snapshot.blob.arrayBuffer()));
        const slide = pptx.addSlide();
        slide.background = { color: 'FFFFFF' };
        slide.addImage({
          data: `image/jpeg;base64,${base64}`,
          ...fitInSlide(snapshot.pixelWidth, snapshot.pixelHeight, slideWidth, slideHeight),
        });
      } finally {
        page.cleanup();
      }
      options.onProgress?.(index + 1, total, `已完成第 ${pageNumber} 页`);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  } else {
    pptx.layout = 'LAYOUT_WIDE';
    for (let index = 0; index < total; index += 1) {
      const pageNumber = pageNumbers[index];
      const page = await doc.getPage(pageNumber);
      let text = '';
      try {
        options.onProgress?.(index, total, `正在提取第 ${pageNumber} 页文字`);
        text = await extractPageText(page);
      } finally {
        page.cleanup();
      }
      const slide = pptx.addSlide();
      slide.background = { color: 'FFFFFF' };
      slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.13, h: 7.5, fill: { color: '4560F0' }, line: { color: '4560F0' } });
      slide.addText(`第 ${pageNumber} 页`, {
        x: 0.5,
        y: 0.28,
        w: 8.5,
        h: 0.5,
        fontFace: PPTX_FONT,
        fontSize: 20,
        bold: true,
        color: '344EE0',
        margin: 0,
      });
      slide.addText(`PDF Studio · ${options.sourceName}`, {
        x: 8.9,
        y: 0.34,
        w: 3.95,
        h: 0.35,
        fontFace: PPTX_FONT,
        fontSize: 9,
        color: '748198',
        align: 'right',
        margin: 0,
      });
      const trimmed = text.trim();
      if (trimmed) {
        const length = trimmed.length;
        const fontSize = length <= 450 ? 18 : length <= 1000 ? 15 : length <= 1900 ? 12.5 : length <= 3200 ? 10 : 8;
        slide.addText(trimmed, {
          x: 0.56,
          y: 1.02,
          w: 12.25,
          h: 5.85,
          fontFace: PPTX_FONT,
          fontSize,
          color: '1F2A44',
          valign: 'top',
          margin: 0.05,
          breakLine: false,
          fit: 'shrink',
        });
      } else {
        slide.addText('本页没有可提取的文本层，建议切换到“高保真图片模式”保留原始版面。', {
          x: 0.56,
          y: 1.08,
          w: 12.2,
          h: 1,
          fontFace: PPTX_FONT,
          fontSize: 16,
          color: '748198',
          margin: 0,
        });
      }
      slide.addText(`${index + 1} / ${total}`, {
        x: 11.7,
        y: 6.98,
        w: 1.1,
        h: 0.3,
        fontFace: PPTX_FONT,
        fontSize: 9,
        color: '9AA6B9',
        align: 'right',
        margin: 0,
      });
      options.onProgress?.(index + 1, total, `已完成第 ${pageNumber} 页`);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  const output = await pptx.write({ outputType: 'arraybuffer' });
  if (output instanceof ArrayBuffer) return new Uint8Array(output);
  if (ArrayBuffer.isView(output)) return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
  if (output instanceof Blob) return new Uint8Array(await output.arrayBuffer());
  throw new Error('PPTX 编码结果格式不受支持');
}

export function docxOutputName(sourceName: string): string {
  return withExtension(sourceName, 'docx');
}

export function pptxOutputName(sourceName: string): string {
  return withExtension(sourceName, 'pptx');
}

export function normalizeLanBaseUrl(input: string): string {
  let raw = (input || '').trim();
  if (!raw) throw new Error('请填写局域网电脑端 PDF Studio 地址，例如 http://192.168.1.20:8000');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('局域网地址格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('仅支持 http:// 或 https:// 地址');
  if (!url.hostname) throw new Error('局域网地址缺少主机名');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`.replace(/\/+$/, '');
}

/**
 * 可选的 Word/PPT → PDF 转发：手机离线无法运行 Office/LibreOffice，因此仅在用户明确填入
 * 同一局域网内桌面端 PDF Studio 地址时，才把文件上传给该电脑转换并取回 PDF。
 */
export async function convertOfficeViaLan(options: {
  baseUrl: string;
  file: File;
  target: LanOfficeTarget;
  outputName?: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ bytes: Uint8Array; name: string }> {
  const base = normalizeLanBaseUrl(options.baseUrl);
  const doFetch = options.fetcher || fetch;
  const form = new FormData();
  form.append('file', options.file, options.file.name);
  if (options.outputName) form.append('output_name', options.outputName);
  let response: Response;
  try {
    response = await doFetch(`${base}/api/convert/${options.target}`, { method: 'POST', body: form, signal: options.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new Error('无法连接局域网电脑端 PDF Studio。请检查电脑端是否已启动、手机与电脑是否在同一 Wi-Fi，以及电脑防火墙是否允许该端口。');
  }
  const responseText = await response.text();
  if (!response.ok) {
    let message = responseText.slice(0, 300);
    try {
      const payload = JSON.parse(responseText) as { detail?: string; message?: string };
      message = payload.detail || payload.message || message;
    } catch {
      // 使用原始响应片段。
    }
    throw new Error(`电脑端转换失败（HTTP ${response.status}）：${message || '未知错误'}`);
  }
  let payload: { download_url?: string; name?: string; detail?: string };
  try {
    payload = JSON.parse(responseText) as typeof payload;
  } catch {
    throw new Error('电脑端返回格式无法解析，请确认它是 PDF Studio 桌面端');
  }
  if (!payload.download_url) throw new Error('电脑端未返回下载地址');
  const downloadUrl = new URL(payload.download_url, `${base}/`).href;
  let pdfResponse: Response;
  try {
    pdfResponse = await doFetch(downloadUrl, { signal: options.signal });
  } catch {
    throw new Error('电脑端已转换，但下载 PDF 失败');
  }
  if (!pdfResponse.ok) throw new Error(`下载电脑端生成的 PDF 失败（HTTP ${pdfResponse.status}）`);
  const buffer = await pdfResponse.arrayBuffer();
  if (!buffer.byteLength) throw new Error('电脑端返回的 PDF 为空');
  const name = payload.name || withExtension(options.file.name, 'pdf');
  return { bytes: new Uint8Array(buffer), name };
}
