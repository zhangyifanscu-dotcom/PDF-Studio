import { ExportNameField } from '../components/ExportNameField';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ClipboardCopy,
  Download,
  FileCode2,
  FileText,
  FileType2,
  FolderOpen,
  ImagePlus,
  Languages,
  ScanLine,
  ScanText,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useApp } from '../state';
import { PdfSourceCard } from '../components/PdfSourceCard';
import { InlineNotice, Segmented } from '../components/ui';
import { pickLocalFiles, copyToClipboard, isAndroidNative, recognizeImageOffline, saveToDevice } from '../lib/native';
import { combinedRotation, renderPageToBlob, type ExtractedPage } from '../lib/pdfEngine';
import { IMAGE_INPUT_ACCEPT, isSupportedImageName, prepareImage } from '../lib/imagePdf';
import { buildDocxFromText, docxOutputName } from '../lib/office';
import { resolveExportFilename, errorMessage, formatBytes, parsePageRange, stripExtension } from '../lib/utils';
import { safeAddHistory } from '../lib/storage';

type SourceMode = 'pdf' | 'image';

interface SelectedImage {
  id: string;
  file: File;
  url: string;
}

interface ResultMeta {
  ocr: boolean;
  fromImages: boolean;
  title: string;
  unitLabel: string;
  sourceNames: string[];
}

function createId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `ocr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

export default function ExtractPage() {
  const app = useApp();
  const [outputName, setOutputName] = useState('');
  const [sourceMode, setSourceMode] = useState<SourceMode>('pdf');
  const [pageRange, setPageRange] = useState('');
  const [images, setImages] = useState<SelectedImage[]>([]);
  const [results, setResults] = useState<ExtractedPage[]>([]);
  const [meta, setMeta] = useState<ResultMeta | null>(null);
  const imageUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const urls = imageUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  useEffect(() => {
    setResults([]);
    setMeta(null);
    setPageRange('');
  }, [app.pdfDoc]);

  const chooseImages = async () => {
    try {
      const files = await pickLocalFiles(IMAGE_INPUT_ACCEPT, true);
      if (!files.length) return;
      const accepted: SelectedImage[] = [];
      let rejected = 0;
      for (const file of files) {
        if (!isSupportedImageName(file.name) && !/^image\/(jpeg|png|webp|bmp|gif)$/i.test(file.type)) {
          rejected += 1;
          continue;
        }
        const url = URL.createObjectURL(file);
        imageUrlsRef.current.add(url);
        accepted.push({ id: createId(), file, url });
      }
      if (accepted.length) {
        setImages((current) => [...current, ...accepted]);
        setResults([]);
        setMeta(null);
      }
      if (rejected) app.toast(`已忽略 ${rejected} 个不支持的图片文件`, 'warn', 3600);
    } catch (error) {
      app.toast(errorMessage(error), 'error', 4000);
    }
  };

  const removeImage = (id: string) => {
    setImages((current) => {
      const target = current.find((item) => item.id === id);
      if (target) {
        URL.revokeObjectURL(target.url);
        imageUrlsRef.current.delete(target.url);
      }
      return current.filter((item) => item.id !== id);
    });
  };

  const extractText = async () => {
    if (!app.pdfDoc) {
      app.toast('请先选择一份 PDF 文档', 'warn');
      return;
    }
    let pageNumbers: number[];
    try {
      pageNumbers = parsePageRange(pageRange, app.numPages);
    } catch (error) {
      app.toast(errorMessage(error), 'warn', 3600);
      return;
    }
    app.showBusy('正在提取 PDF 文本…', `读取第 1/${pageNumbers.length} 页的文字层`);
    try {
      const pages = await app.getAllTexts(pageNumbers, (done, total, page) => app.updateBusy(`正在读取文本层：第 ${page} 页（${done}/${total}）`));
      setResults(pages);
      setMeta({ ocr: false, fromImages: false, title: app.fileName || 'document.pdf', unitLabel: '页', sourceNames: [app.fileName || 'document.pdf'] });
      setSourceMode('pdf');
      const chars = pages.reduce((sum, page) => sum + page.text.length, 0);
      app.toast(chars ? `已提取 ${pages.length} 页，共 ${chars.toLocaleString()} 个字符` : '没有提取到文字层，这份 PDF 可能是扫描版，请运行“OCR 识别”', chars ? 'success' : 'warn', 4200);
      safeAddHistory({
        operation: 'pdf-to-text',
        label: 'PDF 文字提取',
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: [],
        outputCount: 0,
        detail: `${pages.length} 页 · ${chars.toLocaleString()} 个字符 · 文本层提取`,
        params: { pages: pages.length, chars, ocr: false },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      app.toast(`文字提取失败：${errorMessage(error)}`, 'error', 5200);
    } finally {
      app.hideBusy();
    }
  };

  const ocrPdf = async () => {
    if (!app.pdfDoc) {
      app.toast('请先选择一份 PDF 文档', 'warn');
      return;
    }
    if (!isAndroidNative()) {
      app.toast('OCR 识别仅在 Android 应用中可用。', 'warn', 5000);
      return;
    }
    let pageNumbers: number[];
    try {
      pageNumbers = parsePageRange(pageRange, app.numPages);
    } catch (error) {
      app.toast(errorMessage(error), 'warn', 3600);
      return;
    }
    app.showBusy('正在识别文字…', `逐页识别中 · 共 ${pageNumbers.length} 页`);
    try {
      const pages: ExtractedPage[] = [];
      for (let index = 0; index < pageNumbers.length; index += 1) {
        const pageNumber = pageNumbers[index];
        app.updateBusy(`正在渲染并识别第 ${pageNumber} 页（${index + 1}/${pageNumbers.length}）`);
        const page = await app.pdfDoc.getPage(pageNumber);
        try {
          const viewport = page.getViewport({ scale: 1, rotation: combinedRotation(page, 0) });
          const scale = Math.max(1.4, Math.min(2.8, 1800 / Math.max(1, viewport.width)));
          const snapshot = await renderPageToBlob(page, {
            scale,
            pixelRatio: 1,
            type: 'image/jpeg',
            quality: 0.92,
            background: '#ffffff',
          });
          const bytes = new Uint8Array(await snapshot.blob.arrayBuffer());
          const text = await recognizeImageOffline(bytes, 'image/jpeg');
          pages.push({ page: pageNumber, text });
        } finally {
          page.cleanup();
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      setResults(pages);
      setMeta({ ocr: true, fromImages: false, title: app.fileName || 'document.pdf', unitLabel: '页', sourceNames: [app.fileName || 'document.pdf'] });
      setSourceMode('pdf');
      app.applyTextOverrides(pages);
      const chars = pages.reduce((sum, page) => sum + page.text.length, 0);
      app.toast(`OCR 完成：${pages.length} 页，共 ${chars.toLocaleString()} 个字符。已用于搜索与 AI 总结。`, 'success', 4200);
      safeAddHistory({
        operation: 'pdf-ocr',
        label: 'PDF OCR 识别',
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: [],
        outputCount: 0,
        detail: `${pages.length} 页 · ${chars.toLocaleString()} 个字符 · OCR 识别`,
        params: { pages: pages.length, chars, ocr: true },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      app.toast(`OCR 识别失败：${errorMessage(error)}`, 'error', 6000);
    } finally {
      app.hideBusy();
    }
  };

  const ocrImages = async () => {
    if (!images.length) {
      app.toast('请先选择至少一张图片', 'warn');
      return;
    }
    if (!isAndroidNative()) {
      app.toast('OCR 识别仅在 Android 应用中可用。', 'warn', 5000);
      return;
    }
    app.showBusy('正在识别图片文字…', `逐张识别中 · 共 ${images.length} 张图片`);
    try {
      const pages: ExtractedPage[] = [];
      for (let index = 0; index < images.length; index += 1) {
        const item = images[index];
        app.updateBusy(`正在识别第 ${index + 1}/${images.length} 张：${item.file.name}`);
        const prepared = await prepareImage(item.file, item.file.name, 3800);
        const text = await recognizeImageOffline(prepared.data, 'image/jpeg');
        pages.push({ page: index + 1, text });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      setResults(pages);
      setMeta({ ocr: true, fromImages: true, title: '图片 OCR 结果', unitLabel: '张', sourceNames: images.map((item) => item.file.name) });
      setSourceMode('image');
      const chars = pages.reduce((sum, page) => sum + page.text.length, 0);
      app.toast(`图片 OCR 完成：${pages.length} 张，共 ${chars.toLocaleString()} 个字符`, 'success', 3600);
      safeAddHistory({
        operation: 'pdf-ocr',
        label: '图片 OCR 识别',
        sourceNames: images.map((item) => item.file.name),
        outputNames: [],
        outputCount: 0,
        detail: `${images.length} 张图片 · ${chars.toLocaleString()} 个字符 · OCR 识别`,
        params: { images: images.length, chars, ocr: true },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      app.toast(`图片 OCR 失败：${errorMessage(error)}`, 'error', 6000);
    } finally {
      app.hideBusy();
    }
  };

  const resultText = (separator = '\n\n'): string => {
    if (!meta) return '';
    return results
      .map((page) => {
        const heading = meta.fromImages
          ? `===== 第 ${page.page} 张 · ${meta.sourceNames[page.page - 1] || ''} =====`
          : `===== 第 ${page.page} 页 =====`;
        return `${heading}\n${page.text || '（未识别到文字）'}`;
      })
      .join(separator);
  };

  const buildMarkdown = (): string => {
    if (!meta) return '';
    const lines: string[] = [];
    lines.push(`# ${stripExtension(meta.title)} · 提取文本`, '');
    lines.push(`- 来源：${meta.sourceNames.join('、')}`);
    lines.push(`- 方式：${meta.ocr ? 'OCR 文字识别' : 'PDF 文本层提取'}`);
    lines.push(`- 处理时间：${new Date().toLocaleString('zh-CN')}`);
    lines.push('', '> 本文件由 PDF Studio Android 生成；OCR 结果可能有少量误识别，请核对重要内容。', '');
    for (const page of results) {
      const title = meta.fromImages ? `第 ${page.page} 张 · ${meta.sourceNames[page.page - 1] || ''}` : `第 ${page.page} 页`;
      lines.push(`## ${title}`, '', page.text || '（未识别到文字）', '');
    }
    return lines.join('\n').trimEnd() + '\n';
  };

  const copyAll = async () => {
    if (!meta) return;
    try {
      app.showBusy('正在复制文本…', '写入系统剪贴板');
      await copyToClipboard(resultText());
      app.toast('已复制全文到系统剪贴板', 'success', 2400);
    } catch (error) {
      app.toast(`复制失败：${errorMessage(error)}`, 'error', 3600);
    } finally {
      app.hideBusy();
    }
  };

  const exportFile = async (kind: 'txt' | 'md' | 'docx') => {
    if (!meta || !results.length) return Promise.resolve();
    const base = meta.fromImages ? '图片OCR结果' : stripExtension(meta.title || 'document');
    let name: string;
    let bytes: Uint8Array;
   app.showBusy(`正在导出 ${kind.toUpperCase()}…`, '在本地生成文件');
    try {
      if (kind === 'txt') {
        name = `${base}-${meta.ocr ? 'OCR识别' : '提取文字'}.txt`;
        bytes = new TextEncoder().encode(resultText() + '\n');
      } else if (kind === 'md') {
        name = `${base}-${meta.ocr ? 'OCR识别' : '提取文字'}.md`;
        bytes = new TextEncoder().encode(buildMarkdown());
      } else {
        const blob = await buildDocxFromText(
          `${base} · ${meta.ocr ? 'OCR 识别结果' : '提取文本'}`,
          results.map((page) => ({
            heading: meta.fromImages ? `第 ${page.page} 张 · ${meta.sourceNames[page.page - 1] || ''}` : `第 ${page.page} 页`,
            text: page.text || '（未识别到文字）',
          })),
          `PDF Studio · ${meta.ocr ? 'OCR 文字识别' : 'PDF 文本层提取'}`,
        );
        bytes = new Uint8Array(await blob.arrayBuffer());
        name = docxOutputName(`${base}-${meta.ocr ? 'OCR识别' : '提取文字'}`);
      }
      name = resolveExportFilename(outputName, stripExtension(name), kind);
      app.updateBusy(`正在保存 ${name} 到 Download/PDFStudio/`);
      const saved = await saveToDevice(name, bytes);
      await safeAddHistory({
        operation: meta.ocr ? 'pdf-ocr' : 'pdf-to-text', label: '文字导出',
        sourceNames: meta.sourceNames, outputNames: [name], outputCount: 1,
        sizeBytes: bytes.byteLength, status: 'success',
      });
      app.toast(`已导出 ${name} → ${saved.locationLabel}`, 'success', 3600);
    } catch (error) {
      app.toast(`导出失败：${errorMessage(error)}`, 'error', 4800);
    } finally {
      app.hideBusy();
    }
  };

  return (
    <div className="tool-page extract-page">
      <InlineNotice tone="info" icon={<Languages size={18} />}>
        <b>扫描件也能提取文字</b>
        <p>电子版 PDF 可直接读取文本层；扫描版 PDF 与手机图片可使用 OCR 识别中文和英文。识别结果可能有少量误识，请核对重要内容。</p>
      </InlineNotice>

      <Segmented<SourceMode>
        value={sourceMode}
        onChange={setSourceMode}
        ariaLabel="文字提取来源"
        options={[
          { value: 'pdf', label: 'PDF 文档', icon: <FileText size={17} /> },
          { value: 'image', label: '手机图片', icon: <ImagePlus size={17} /> },
        ]}
      />

      {sourceMode === 'pdf' ? (
        <>
          <PdfSourceCard
            neededLabel="PDF 文本 · 电子版提取 / 扫描版 OCR"
            emptyTitle="选择 PDF，提取全文或运行 OCR"
            emptyDescription="先尝试“提取文本”；如果页面是扫描图片、提取不到文字，再运行“OCR 识别”。"
          />
          {app.pdfDoc ? (
            <section className="option-card card">
              <div className="option-heading"><b>选择处理方式</b><span>共 {app.numPages} 页 · 选择适合这份文档的方式</span></div>
              <div className="option-field">
                <label htmlFor="extract-page-range">页码范围</label>
                <input
                  id="extract-page-range"
                  className="text-input"
                  value={pageRange}
                  onChange={(event) => setPageRange(event.target.value)}
                  placeholder="留空 = 全部页面，例如 1-3,5"
                  autoCapitalize="off"
                />
              </div>
              <div className="extract-action-grid">
                <button type="button" className="btn btn-primary btn-block" onClick={extractText}>
                  <FileText size={18} />直接提取文本层
                </button>
                <button type="button" className="btn btn-teal btn-block" onClick={ocrPdf}>
                  <ScanText size={18} />OCR 识别扫描件
                </button>
              </div>
              <p className="option-note"><b>直接提取：</b>速度快、准确度高，适合带文字层的 PDF。<b>OCR 识别：</b>逐页渲染后识别，适合扫描件；完成后会自动用于阅读器全文搜索与 AI 总结。</p>
            </section>
          ) : null}
        </>
      ) : (
        <>
          <div className="ocr-image-select card">
            <div className="section-heading compact">
              <div><span className="eyebrow">PHONE IMAGES</span><h2>选择需要识别的图片</h2></div>
              <button type="button" className="btn btn-soft btn-sm" onClick={chooseImages}><ImagePlus size={16} />{images.length ? '继续添加' : '选择图片'}</button>
            </div>
            {!images.length ? (
              <button type="button" className="upload-zone compact" onClick={chooseImages}>
                <span className="upload-icon"><ScanLine size={28} /></span>
                <b>选择图片进行 OCR 识别</b>
                <p>支持 JPG / PNG / WebP / BMP / GIF（首帧），可多选。透明区域会铺白后识别。</p>
                <span className="upload-button-look"><FolderOpen size={17} />从手机选择图片</span>
              </button>
            ) : (
              <div className="ocr-image-list">
                {images.map((item, index) => (
                  <div className="ocr-image-item" key={item.id}>
                    <img src={item.url} alt={`待识别图片 ${index + 1}`} />
                    <div><b title={item.file.name}>{item.file.name}</b><span>第 {index + 1} 张 · {formatBytes(item.file.size)}</span></div>
                    <button type="button" className="icon-button danger" onClick={() => removeImage(item.id)} aria-label={`删除 ${item.file.name}`}><Trash2 size={17} /></button>
                  </div>
                ))}
              </div>
            )}
            {images.length ? (
              <button type="button" className="btn btn-teal btn-block" onClick={ocrImages}>
                <ScanText size={18} />开始 OCR 识别（{images.length} 张）
              </button>
            ) : null}
          </div>
        </>
      )}

      {!isAndroidNative() ? (
        <div className="tool-footnote"><Sparkles size={15} /><span>OCR 识别仅在 Android 应用中可用。</span></div>
      ) : null}

      {meta && results.length ? (
        <section className="extract-result card">
          <div className="extract-result-head">
            <div>
              <span className="eyebrow">EXTRACTED TEXT</span>
              <h2>{meta.ocr ? 'OCR 识别结果' : 'PDF 文本提取结果'}</h2>
              <p>
                {meta.fromImages ? `${meta.sourceNames.length} 张图片` : `${results.length} 页`} · {results.reduce((sum, page) => sum + page.text.length, 0).toLocaleString()} 个字符 · {meta.ocr ? 'OCR 文字识别' : 'PDF 文本层'}
              </p>
            </div>
            <span className="result-icon"><CheckCircle2 size={24} /></span>
          </div>
          <ExportNameField value={outputName} onChange={setOutputName} />
          <div className="extract-toolbar">
            <button type="button" className="btn btn-soft btn-sm" onClick={copyAll}><ClipboardCopy size={16} />复制全文</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => exportFile('txt')}><FileCode2 size={16} />导出 .txt</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => exportFile('md')}><FileType2 size={16} />导出 .md</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => exportFile('docx')}><FileText size={16} />导出 .docx</button>
          </div>
          <p className="extract-export-hint"><Download size={14} />导出文件会保存到手机的 <b>Download/PDFStudio/</b> 目录；可随时回来复制或再次导出。</p>
          <div className="extracted-pages">
            {results.map((page) => (
              <article className="extracted-page" key={`${meta.fromImages ? 'img' : 'pdf'}-${page.page}`}>
                <h3>{meta.fromImages ? `第 ${page.page} 张${meta.sourceNames[page.page - 1] ? ` · ${meta.sourceNames[page.page - 1]}` : ''}` : `第 ${page.page} 页`}</h3>
                {page.text.trim() ? <pre>{page.text}</pre> : <p className="extracted-empty">没有识别到文字。可尝试更清晰的图片或裁剪后再识别。</p>}
              </article>
            ))}
          </div>
          {meta.ocr && !meta.fromImages ? (
            <p className="extract-ai-hint"><Sparkles size={14} />OCR 文本已写入当前文档，现在可直接到“AI 文档助手”做总结与问答，或在阅读器中搜索。</p>
          ) : null}
        </section>
      ) : null}

      <div className="tool-footnote"><ShieldCheck size={15} /><span>复制与导出都在本机完成；本页面不会把图片或识别结果发送到网络。</span></div>
    </div>
  );
}
