import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas';
import JSZip from 'jszip';

Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });

const { PDFDocument, StandardFonts } = await import('pdf-lib');
const engine = await import('../lib/pdfEngine');
const office = await import('../lib/office');

async function makeTextPdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const one = pdf.addPage([420, 595]);
  one.drawText('Hello PDF Studio', { x: 42, y: 520, size: 20, font });
  one.drawText('Quarterly report paragraph one', { x: 42, y: 480, size: 12, font });
  const two = pdf.addPage([420, 595]);
  two.drawText('Second page with actions and risks', { x: 42, y: 520, size: 14, font });
  return pdf.save();
}

test('PDF → DOCX 本地离线生成：标准 ZIP、含逐页标题与段落文本', async () => {
  const doc = await engine.loadPdfDocument(await makeTextPdf());
  try {
    const progress: string[] = [];
    const blob = await office.buildDocxFromPdf(doc, [1, 2], {
      sourceName: '测试报告.pdf',
      includeSnapshots: false,
      onProgress: (_done, _total, detail) => progress.push(detail),
    });
    assert.ok(blob.size > 2_000, `docx 太小：${blob.size}`);
    assert.equal(await office.docxOutputName('测试报告.pdf'), '测试报告.docx');
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    assert.ok(zip.file('word/document.xml'), '缺少 word/document.xml');
    const xml = await zip.file('word/document.xml')!.async('string');
    assert.match(xml, /Hello PDF Studio/);
    assert.match(xml, /Quarterly report paragraph one/);
    assert.match(xml, /Second page with actions and risks/);
    assert.match(xml, /第 1 页/);
    assert.match(xml, /第 2 页/);
    assert.ok(!zip.file('word/media/image1.jpg'), '关闭快照后不应嵌入页面快照');
    assert.ok(progress.some((detail) => detail.includes('第 1 页')));
    assert.equal(progress.at(-1), '已完成第 2 页');
  } finally {
    await engine.destroyPdfDocument(doc);
  }
});

test('文本 → DOCX：OCR / 文字提取的分节内容可生成标准文档', async () => {
  const blob = await office.buildDocxFromText(
    '扫描件 OCR 结果',
    [
      { heading: '第 1 页', text: '第一段识别文字。\n第二段识别文字。' },
      { heading: '第 2 页', text: '关键日期 2026-12-25。' },
    ],
    'PDF Studio · ML Kit 中文离线 OCR',
  );
  assert.ok(blob.size > 1_500);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml')!.async('string');
  assert.match(xml, /扫描件 OCR 结果/);
  assert.match(xml, /第一段识别文字/);
  assert.match(xml, /关键日期 2026-12-25/);
  assert.match(xml, /ML Kit 中文离线 OCR/);
});

test('PDF → PPTX 文本提取模式：本地生成标准 PPTX，每页 PDF 对应一张幻灯片', async () => {
  const doc = await engine.loadPdfDocument(await makeTextPdf());
  try {
    assert.equal(office.pptxOutputName('演示材料.pdf'), '演示材料.pptx');
    const bytes = await office.buildPptxFromPdf(doc, [1, 2], {
      sourceName: '演示材料.pdf',
      mode: 'text',
    });
    assert.ok(bytes.byteLength > 5_000, `pptx 太小：${bytes.byteLength}`);
    assert.equal(new TextDecoder().decode(bytes.slice(0, 2)), 'PK');
    const zip = await JSZip.loadAsync(bytes);
    const slideFiles = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    assert.equal(slideFiles.length, 2, `实际幻灯片：${slideFiles.join(', ')}`);
    const slide1 = await zip.file('ppt/slides/slide1.xml')!.async('string');
    const slide2 = await zip.file('ppt/slides/slide2.xml')!.async('string');
    assert.match(slide1, /Hello PDF Studio/);
    assert.match(slide1, /第 1 页/);
    assert.match(slide2, /Second page with actions and risks/);
    assert.match(slide2, /第 2 页/);
    assert.ok(zip.file('ppt/presentation.xml'), '缺少 ppt/presentation.xml');
  } finally {
    await engine.destroyPdfDocument(doc);
  }
});

test('局域网 Office 转发：地址规范化、表单上传与 PDF 下载取回', async () => {
  assert.equal(office.normalizeLanBaseUrl('192.168.1.20:8000/'), 'http://192.168.1.20:8000');
  assert.equal(office.normalizeLanBaseUrl('http://192.168.1.20:8000///'), 'http://192.168.1.20:8000');
  assert.equal(office.normalizeLanBaseUrl('https://studio.local/sub/'), 'https://studio.local/sub');
  assert.throws(() => office.normalizeLanBaseUrl(''), /请填写/);
  assert.throws(() => office.normalizeLanBaseUrl('ftp://192.168.1.2'), /仅支持/);

  const calls: Array<{ url: string; method: string; isForm: boolean }> = [];
  const pdfBytes = new TextEncoder().encode('%PDF-1.7 fake converted result');
  const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method || 'GET', isForm: init?.body instanceof FormData });
    if (url === 'http://192.168.1.20:8000/api/convert/word-to-pdf') {
      assert.equal(init?.method, 'POST');
      assert.ok(init?.body instanceof FormData);
      const form = init.body as FormData;
      assert.ok(form.get('file'), '上传 FormData 应包含 file 字段');
      return new Response(JSON.stringify({ file_id: 'abc', name: 'demo.pdf', download_url: '/api/files/abc/download' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'http://192.168.1.20:8000/api/files/abc/download') {
      return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }
    throw new Error(`unexpected URL ${url}`);
  }) as typeof fetch;
  const file = new File([new Uint8Array([1, 2, 3, 4])], 'demo.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const result = await office.convertOfficeViaLan({
    baseUrl: '192.168.1.20:8000',
    file,
    target: 'word-to-pdf',
    fetcher: fakeFetch,
  });
  assert.equal(result.name, 'demo.pdf');
  assert.deepEqual([...result.bytes], [...pdfBytes]);
  assert.deepEqual(calls.map((call) => call.url), [
    'http://192.168.1.20:8000/api/convert/word-to-pdf',
    'http://192.168.1.20:8000/api/files/abc/download',
  ]);

  const failed = await office.convertOfficeViaLan({
    baseUrl: 'http://192.168.1.20:8000',
    file,
    target: 'ppt-to-pdf',
    fetcher: (async () => new Response(JSON.stringify({ detail: '未检测到 PowerPoint 引擎' }), { status: 503, headers: { 'Content-Type': 'application/json' } })) as typeof fetch,
  }).then(() => null, (error: unknown) => error as Error);
  assert.match(failed?.message || '', /电脑端转换失败（HTTP 503）：未检测到 PowerPoint 引擎/);

  const unreachable = await office.convertOfficeViaLan({
    baseUrl: 'http://192.168.1.20:8000',
    file,
    target: 'word-to-pdf',
    fetcher: (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch,
  }).then(() => null, (error: unknown) => error as Error);
  assert.match(unreachable?.message || '', /无法连接局域网电脑端 PDF Studio/);
});
