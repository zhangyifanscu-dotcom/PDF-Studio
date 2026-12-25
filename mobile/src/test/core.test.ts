import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvas, DOMMatrix, ImageData, Path2D, loadImage } from '@napi-rs/canvas';

// pdf.js 的 Canvas 渲染路径在 Node 中需要这些浏览器图形全局量；先设置再动态导入核心模块。
Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });

const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
const engine = await import('../lib/pdfEngine');
const imagePdf = await import('../lib/imagePdf');
const longImage = await import('../lib/longImage');
const { parsePageRange, resolveExportFilename, safeFileName, withExtension, stripExtension } = await import('../lib/utils');
const { APP_VERSION } = await import('../lib/updater');

function here(relative: string): string {
  return fileURLToPath(new URL(relative, import.meta.url));
}

async function makeTextPdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page1 = pdf.addPage([300, 400]);
  page1.drawText('Hello PDF Studio', { x: 30, y: 330, size: 20, font, color: rgb(0.1, 0.2, 0.5) });
  page1.drawText('Offline reader page one', { x: 30, y: 290, size: 12, font });
  const page2 = pdf.addPage([300, 400]);
  page2.drawText('Second Page Search Keyword', { x: 30, y: 330, size: 14, font });
  return pdf.save();
}

async function makeShapePdf(): Promise<Uint8Array> {
  // 纯矢量图形不依赖字体路径数据，在 Node Canvas 中可以完整验证真实渲染像素。
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 400]);
  page.drawRectangle({ x: 20, y: 60, width: 240, height: 280, color: rgb(0.2, 0.3, 0.85) });
  page.drawRectangle({ x: 60, y: 120, width: 160, height: 90, color: rgb(0.95, 0.55, 0.15) });
  page.drawCircle({ x: 150, y: 300, size: 38, color: rgb(0.1, 0.72, 0.62) });
  return pdf.save();
}

test('版本号与桌面端 backend/config.py、package.json 对齐为 1.0.1', () => {
  const backend = readFileSync(here('../../../backend/config.py'), 'utf8');
  const versionMatch = /^APP_VERSION\s*=\s*["']([^"']+)["']/m.exec(backend);
  assert.ok(versionMatch, 'backend/config.py 中未找到 APP_VERSION');
  const packageJson = JSON.parse(readFileSync(here('../../package.json'), 'utf8')) as { version: string };
  const androidGradle = readFileSync(here('../../android/app/build.gradle'), 'utf8');
  const capacitorConfig = readFileSync(here('../../capacitor.config.ts'), 'utf8');
  assert.equal(APP_VERSION, '1.0.1');
  assert.equal(versionMatch[1], APP_VERSION);
  assert.equal(packageJson.version, APP_VERSION);
  const lock = JSON.parse(readFileSync(here('../../package-lock.json'), 'utf8'));
  assert.equal(lock.version, APP_VERSION);
  assert.equal(lock.packages[''].version, APP_VERSION);
  assert.match(androidGradle, /versionCode\s+2\b/);
  assert.match(androidGradle, /applicationId "com\.yifanzhang\.pdfstudio"/);
  assert.match(androidGradle, new RegExp(`versionName "${APP_VERSION.replace(/\./g, '\\.')}"`));
  assert.match(capacitorConfig, /appId: 'com\.yifanzhang\.pdfstudio'/);
  assert.match(capacitorConfig, /appName: 'PDF Studio'/);
});

test('离线 PDF.js 资源已复制到包内：CMap、标准字体与品牌图标', () => {
  const cmapsDir = here('../../public/pdfjs/cmaps');
  const fontsDir = here('../../public/pdfjs/standard_fonts');
  assert.ok(existsSync(cmapsDir), '缺少 offline CMap 目录，请先运行 npm run prepare:assets');
  assert.ok(existsSync(fontsDir), '缺少 offline 标准字体目录');
  const cmaps = readdirSync(cmapsDir);
  assert.ok(cmaps.length > 100, `CMap 数量异常：${cmaps.length}`);
  assert.ok(cmaps.includes('UniGB-UCS2-H.bcmap'), '缺少简体中文 CMap UniGB-UCS2-H');
  assert.ok(cmaps.includes('UniGB-UCS2-V.bcmap'), '缺少简体中文竖排 CMap');
  assert.ok(readdirSync(fontsDir).length >= 10, '标准字体文件数量不足');
  assert.ok(existsSync(here('../../public/brand/pdf_studio_1024.png')), '缺少品牌图标副本');
});

test('Android 图标满出血：传统图标全不透明，自适应前景透明且位于安全区', async () => {
  const res = here('../../android/app/src/main/res');
  const densities: Array<[string, number, number]> = [
    ['mdpi', 48, 108],
    ['hdpi', 72, 162],
    ['xhdpi', 96, 216],
    ['xxhdpi', 144, 324],
    ['xxxhdpi', 192, 432],
  ];
  for (const [density, legacyEdge, adaptiveEdge] of densities) {
    for (const name of ['ic_launcher.png', 'ic_launcher_round.png']) {
      const image = await loadImage(readFileSync(`${res}/mipmap-${density}/${name}`));
      assert.equal(image.width, legacyEdge, `${density} ${name} 宽度`);
      assert.equal(image.height, legacyEdge, `${density} ${name} 高度`);
      const canvas = createCanvas(legacyEdge, legacyEdge);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, legacyEdge, legacyEdge).data;
      for (const [x, y] of [[0, 0], [legacyEdge - 1, 0], [0, legacyEdge - 1], [legacyEdge - 1, legacyEdge - 1]]) {
        const offset = (y * legacyEdge + x) * 4;
        assert.equal(pixels[offset + 3], 255, `${density} ${name} 四角必须完全不透明（满出血）`);
      }
      const topLeft = [pixels[0], pixels[1], pixels[2]];
      const bottomRight = pixels.slice((legacyEdge * legacyEdge - 1) * 4, legacyEdge * legacyEdge * 4);
      for (let channel = 0; channel < 3; channel += 1) {
        assert.ok(Math.abs(topLeft[channel] - [0x7a, 0x96, 0xff][channel]) <= 2, `${density} ${name} 左上角应为品牌蓝`);
        assert.ok(Math.abs(bottomRight[channel] - [0x2d, 0xd4, 0xc4][channel]) <= 2, `${density} ${name} 右下角应为品牌青`);
      }
    }

    const foreground = await loadImage(readFileSync(`${res}/mipmap-${density}/ic_launcher_foreground.png`));
    assert.equal(foreground.width, adaptiveEdge, `${density} 自适应前景宽度`);
    assert.equal(foreground.height, adaptiveEdge, `${density} 自适应前景高度`);
    const canvas = createCanvas(adaptiveEdge, adaptiveEdge);
    const context = canvas.getContext('2d');
    context.drawImage(foreground, 0, 0);
    const pixels = context.getImageData(0, 0, adaptiveEdge, adaptiveEdge).data;
    for (const [x, y] of [[0, 0], [adaptiveEdge - 1, 0], [0, adaptiveEdge - 1], [adaptiveEdge - 1, adaptiveEdge - 1]]) {
      const offset = (y * adaptiveEdge + x) * 4;
      assert.equal(pixels[offset + 3], 0, `${density} 自适应前景四角必须透明`);
    }
    const center = ((adaptiveEdge / 2) * adaptiveEdge + adaptiveEdge / 2) * 4;
    assert.ok(pixels[center + 3] > 200, `${density} 自适应前景中心应有白色 PDF 文档图形`);
  }
  const background = readFileSync(`${res}/values/ic_launcher_background.xml`, 'utf8');
  assert.match(background, /#5B87F5/i, 'values 兜底背景色应为 #5B87F5');
  const gradient = readFileSync(`${res}/drawable/ic_launcher_background.xml`, 'utf8');
  assert.match(gradient, /#7A96FF/i);
  assert.match(gradient, /#2DD4C4/i);
  const adaptive = readFileSync(`${res}/mipmap-anydpi-v26/ic_launcher.xml`, 'utf8');
  assert.match(adaptive, /@drawable\/ic_launcher_background/);
  assert.match(adaptive, /@mipmap\/ic_launcher_foreground/);
});

test('页码范围解析：全文、区间、单页、去重排序与错误提示', () => {
  assert.deepEqual(parsePageRange('', 4), [1, 2, 3, 4]);
  assert.deepEqual(parsePageRange('1-3, 5，8、6', 10), [1, 2, 3, 5, 6, 8]);
  assert.deepEqual(parsePageRange('3-1, 2 2', 3), [1, 2, 3]);
  assert.throws(() => parsePageRange('0-2', 3), /超出范围/);
  assert.throws(() => parsePageRange('abc', 3), /无法识别/);
  assert.throws(() => parsePageRange('', 3, false), /请输入页码范围/);
});

test('文件名与扩展名工具可安全处理中文名与跨平台非法字符', () => {
  assert.equal(safeFileName('../目录/报告:终版?.pdf'), '报告_终版_.pdf');
  assert.equal(safeFileName('   ...   ', 'fallback.pdf'), 'fallback.pdf');
  assert.equal(withExtension('季度报告.final.pdf', '.docx'), '季度报告.final.docx');
  assert.equal(stripExtension('年度总结'), '年度总结');
});

test('图片合成 PDF：页面尺寸、页数、边距与多图顺序全部正确', async () => {
  const c1 = createCanvas(160, 100);
  const ctx1 = c1.getContext('2d');
  ctx1.fillStyle = '#eaf2ff';
  ctx1.fillRect(0, 0, 160, 100);
  ctx1.fillStyle = '#4560f0';
  ctx1.fillRect(20, 20, 90, 50);
  const c2 = createCanvas(90, 160);
  const ctx2 = c2.getContext('2d');
  ctx2.fillStyle = '#e8f8f5';
  ctx2.fillRect(0, 0, 90, 160);
  ctx2.fillStyle = '#169d8c';
  ctx2.fillRect(15, 30, 55, 90);
  const images = [
    { data: new Uint8Array(c1.toBuffer('image/png')), width: 160, height: 100, type: 'png' as const, name: 'first.png' },
    { data: new Uint8Array(c2.toBuffer('image/png')), width: 90, height: 160, type: 'png' as const, name: 'second.png' },
  ];
  assert.equal(imagePdf.isSupportedImageName('photo.WEBP'), true);
  assert.equal(imagePdf.isSupportedImageName('photo.bmp'), true);
  assert.equal(imagePdf.isSupportedImageName('scan.tiff'), false);

  const bytes = await imagePdf.composeImagePdf(images, { mode: 'a4-portrait', marginMm: 10, title: '测试合集' });
  assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), '%PDF-');
  const merged = await PDFDocument.load(bytes);
  assert.equal(merged.getPageCount(), 2);
  const first = merged.getPage(0);
  assert.ok(Math.abs(first.getWidth() - imagePdf.A4_POINTS.width) < 0.02);
  assert.ok(Math.abs(first.getHeight() - imagePdf.A4_POINTS.height) < 0.02);

  // 原图尺寸 + 5mm 边距：px × 0.75 + 两倍边距。
  const original = await imagePdf.composeImagePdf([images[0]], { mode: 'original', marginMm: 5, title: '原图' });
  const originalPdf = await PDFDocument.load(original);
  const marginPoints = imagePdf.mmToPoints(5);
  assert.ok(Math.abs(originalPdf.getPage(0).getWidth() - (160 * 0.75 + marginPoints * 2)) < 0.02);
  assert.ok(Math.abs(originalPdf.getPage(0).getHeight() - (100 * 0.75 + marginPoints * 2)) < 0.02);
  await assert.rejects(() => imagePdf.composeImagePdf([], { mode: 'original', marginMm: 0 }), /至少添加一张/);
});

test('图片布局计算：原图 / A4 竖版 / A4 横版保持比例并居中', () => {
  const original = imagePdf.computeImagePlacement(800, 600, { mode: 'original', marginMm: 0 });
  assert.deepEqual(original, { pageWidth: 600, pageHeight: 450, x: 0, y: 0, width: 600, height: 450 });
  const portrait = imagePdf.computeImagePlacement(800, 600, { mode: 'a4-portrait', marginMm: 10 });
  assert.equal(portrait.pageWidth, imagePdf.A4_POINTS.width);
  assert.ok(Math.abs(portrait.width / portrait.height - 800 / 600) < 1e-9);
  assert.ok(portrait.x >= 0 && portrait.y >= 0);
  assert.ok(Math.abs(imagePdf.mmToPoints(10) - 28.3464567) < 0.001);
  const landscape = imagePdf.computeImagePlacement(800, 600, { mode: 'a4-landscape', marginMm: 0 });
  assert.equal(landscape.pageWidth, imagePdf.A4_POINTS.height);
  assert.equal(landscape.pageHeight, imagePdf.A4_POINTS.width);
  // 10:1 超宽图片放入 A4 竖版时以宽度为限制，高度自动缩小，不裁切。
  const wide = imagePdf.computeImagePlacement(1000, 100, { mode: 'a4-portrait', marginMm: 0 });
  assert.ok(Math.abs(wide.width - imagePdf.A4_POINTS.width) < 0.001);
  assert.ok(wide.height < 100);
  assert.throws(() => imagePdf.computeImagePlacement(100, 100, { mode: 'a4-portrait', marginMm: 110 }), /边距过大/);
  assert.throws(() => imagePdf.computeImagePlacement(0, 100, { mode: 'a4-portrait', marginMm: 0 }), /尺寸无效/);
});

test('PDF 加载、逐页文本提取与真实 Canvas 高清渲染', async () => {
  const textDoc = await engine.loadPdfDocument(await makeTextPdf());
  try {
    assert.equal(textDoc.numPages, 2);
    const extracted = await engine.extractDocumentText(textDoc);
    assert.equal(extracted.length, 2);
    assert.match(extracted[0].text, /Hello PDF Studio/);
    assert.match(extracted[0].text, /Offline reader page one/);
    assert.match(extracted[1].text, /Second Page Search Keyword/);
    const page = await textDoc.getPage(1);
    const content = await page.getTextContent();
    assert.ok(content.items.length >= 2);
    page.cleanup();
  } finally {
    await engine.destroyPdfDocument(textDoc);
  }

  const shapeDoc = await engine.loadPdfDocument(await makeShapePdf());
  try {
    const page = await shapeDoc.getPage(1);
    const canvas = createCanvas(1, 1);
    const rendered = await engine.renderPageToCanvas(page, {
      canvas: canvas as unknown as HTMLCanvasElement,
      scale: 1.5,
      pixelRatio: 1,
    });
    assert.equal(rendered.width, 450);
    assert.equal(rendered.height, 600);
    assert.equal(canvas.width, 450);
    assert.equal(canvas.height, 600);
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let colored = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] < 240 || pixels[i + 1] < 240 || pixels[i + 2] < 240) colored += 1;
    }
    assert.ok(colored > 30_000, `渲染结果彩色像素太少（${colored}），可能是空白页`);
    page.cleanup();
  } finally {
    await engine.destroyPdfDocument(shapeDoc);
  }
});

test('长图保护：正常尺寸保持原始清晰度，不触发降采样或分段', () => {
  const pages = [
    { page: 1, width: 600, height: 800 },
    { page: 2, width: 600, height: 800 },
  ];
  const plan = longImage.planLongImage(pages, { scale: 2, gap: 10, minScale: 0.4 });
  assert.equal(plan.segments.length, 1);
  assert.equal(plan.downscaled, false);
  assert.equal(plan.split, false);
  assert.deepEqual(plan.segments[0].pages, [1, 2]);
  assert.equal(plan.segments[0].scale, 2);
  assert.equal(plan.segments[0].width, 1200);
  assert.equal(plan.segments[0].height, 3210);
  assert.equal(plan.messages.length, 0);
});

test('长图保护：超出默认 Canvas 高度时优先自动等比降采样到单张', () => {
  const pages = Array.from({ length: 16 }, (_, index) => ({ page: index + 1, width: 600, height: 800 }));
  const plan = longImage.planLongImage(pages, { scale: 2, gap: 12, minScale: 0.4 });
  assert.equal(plan.segments.length, 1);
  assert.equal(plan.downscaled, true);
  assert.equal(plan.split, false);
  const segment = plan.segments[0];
  assert.ok(segment.scale < 2 && segment.scale >= 0.4, `scale=${segment.scale}`);
  assert.ok(segment.height <= longImage.DEFAULT_LONG_IMAGE_LIMITS.maxHeight);
  assert.ok(segment.width * segment.height <= longImage.DEFAULT_LONG_IMAGE_LIMITS.maxPixels);
  assert.equal(segment.width, Math.ceil(600 * segment.scale));
  assert.equal(segment.height, 16 * Math.ceil(800 * segment.scale) + 15 * 12);
  assert.ok(plan.messages.some((message) => message.includes('降采样')));
});

test('长图保护：降到最低清晰度仍超限时自动分段，页序完整且不超限', () => {
  const pages = Array.from({ length: 70 }, (_, index) => ({ page: index + 1, width: 600, height: 900 }));
  const plan = longImage.planLongImage(pages, { scale: 2.5, gap: 10, minScale: 0.4 });
  assert.equal(plan.split, true);
  assert.ok(plan.segments.length >= 2, `应分为多张长图，实际 ${plan.segments.length}`);
  const covered: number[] = [];
  for (const segment of plan.segments) {
    covered.push(...segment.pages);
    assert.ok(segment.height <= longImage.DEFAULT_LONG_IMAGE_LIMITS.maxHeight, `height=${segment.height}`);
    assert.ok(segment.width * segment.height <= longImage.DEFAULT_LONG_IMAGE_LIMITS.maxPixels, '像素面积超限');
    assert.ok(segment.scale >= 0.4, `分段 scale=${segment.scale}`);
    const layout = longImage.measureLongLayout(pages.filter((page) => segment.pages.includes(page.page)), segment.scale, 10);
    assert.equal(segment.width, layout.width);
    assert.equal(segment.height, layout.height);
  }
  assert.deepEqual(covered, pages.map((page) => page.page));
  assert.equal(new Set(covered).size, pages.length);
  assert.ok(plan.messages.some((message) => message.includes('分成')));
});

test('长图保护：单页超高也必须在 Canvas 高度内（继续等比缩小当前页）', () => {
  const pages = [{ page: 1, width: 600, height: 50_000 }];
  const plan = longImage.planLongImage(pages, { scale: 2, gap: 10, minScale: 0.4 });
  assert.equal(plan.segments.length, 1);
  const segment = plan.segments[0];
  assert.ok(segment.scale < 0.4, `单页超高需要继续缩小，实际 scale=${segment.scale}`);
  assert.ok(segment.height <= longImage.DEFAULT_LONG_IMAGE_LIMITS.maxHeight);
  assert.ok(segment.width * segment.height <= longImage.DEFAULT_LONG_IMAGE_LIMITS.maxPixels);
  assert.ok(plan.downscaled);
});

test('长图保护：非法页尺寸、负间距与空输入会被拒绝', () => {
  assert.throws(() => longImage.planLongImage([], { scale: 2, gap: 0 }), /没有可导出/);
  assert.throws(() => longImage.planLongImage([{ page: 1, width: 0, height: 100 }], { scale: 2, gap: 0 }), /尺寸无效/);
  assert.throws(() => longImage.planLongImage([{ page: 1, width: 100, height: 100 }], { scale: 2, gap: -1 }), /页间距/);
  assert.throws(() => longImage.planLongImage([{ page: 1, width: 100, height: 100 }], { scale: 0, gap: 0, minScale: 0 }), /最小缩放/);
  const plan = longImage.planLongImage([{ page: 1, width: 100, height: 100 }], { scale: 2, gap: 0, limits: { maxHeight: 500, maxPixels: 100_000 } });
  assert.ok(plan.segments[0].height <= 500);
});

test('自定义导出名清理路径、非法字符并保留目标格式', () => {
  const pdf = (name?: string) => resolveExportFilename(name, '默认', '.pdf');
  assert.equal(pdf(' 季度汇报 '), '季度汇报.pdf');
  assert.equal(pdf('季度汇报.PDF.pdf'), '季度汇报.pdf');
  assert.equal(pdf('../..\\ .报<>:"|?*\u0001告. '), '报告.pdf');
  assert.equal(pdf('NUL'), '_NUL.pdf');
  assert.equal(pdf(' .<>:*?'), '默认.pdf');
  assert.equal(pdf(), '默认.pdf');
  assert.equal(resolveExportFilename('图册.jpg', '默认', 'jpg', 2), '图册-002.jpg');
  assert.equal(resolveExportFilename('', '默认-第02页', 'jpg', 2), '默认-第02页.jpg');
  assert.ok(resolveExportFilename('图'.repeat(120), '默认', 'jpg', 12).endsWith('-012.jpg'));
});
