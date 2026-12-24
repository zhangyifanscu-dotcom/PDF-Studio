import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  Download,
  FilePlus2,
  FileText,
  ImagePlus,
  Images,
  Share2,
  Trash2,
  X,
} from 'lucide-react';
import { useApp } from '../state';
import { pickLocalFiles, saveToDevice, shareBytes } from '../lib/native';
import {
  IMAGE_INPUT_ACCEPT,
  composeImagePdf,
  imagePdfOutputName,
  isSupportedImageName,
  prepareImageFiles,
  type ImagePageMode,
} from '../lib/imagePdf';
import { formatBytes, mimeForName, safeFileName } from '../lib/utils';
import { safeAddHistory } from '../lib/storage';
import { InlineNotice, Segmented } from '../components/ui';

interface ImageItem {
  id: string;
  file: File;
  previewUrl: string;
}

interface GeneratedPdf {
  name: string;
  bytes: Uint8Array;
}

const PAGE_MODES: Array<{ value: ImagePageMode; label: string }> = [
  { value: 'original', label: '原图尺寸' },
  { value: 'a4-portrait', label: 'A4 竖版' },
  { value: 'a4-landscape', label: 'A4 横版' },
];
const PAGE_MODE_LABELS: Record<ImagePageMode, string> = {
  original: '原图尺寸',
  'a4-portrait': 'A4 竖版',
  'a4-landscape': 'A4 横版',
};

function makeId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `img-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }
}

export default function ImagesToPdfPage() {
  const app = useApp();
  const [items, setItems] = useState<ImageItem[]>([]);
  const [mode, setMode] = useState<ImagePageMode>('a4-portrait');
  const [marginMm, setMarginMm] = useState(10);
  const [result, setResult] = useState<GeneratedPdf | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  const invalidateResult = () => setResult(null);

  const pickImages = useCallback(async () => {
    try {
      const files = await pickLocalFiles(IMAGE_INPUT_ACCEPT, true);
      if (!files.length) return;
      const accepted: ImageItem[] = [];
      const rejected: string[] = [];
      for (const file of files) {
        if (!isSupportedImageName(file.name) && !/^image\/(jpeg|png|webp|bmp|gif)$/i.test(file.type)) {
          rejected.push(file.name);
          continue;
        }
        const previewUrl = URL.createObjectURL(file);
        previewUrlsRef.current.add(previewUrl);
        accepted.push({ id: makeId(), file, previewUrl });
      }
      if (accepted.length) {
        setItems((current) => [...current, ...accepted]);
        setResult(null);
        app.toast(`已添加 ${accepted.length} 张图片，可继续调整顺序`, 'success', 2400);
      }
      if (rejected.length) {
        app.toast(`已忽略不支持的文件：${rejected.slice(0, 3).join('、')}${rejected.length > 3 ? ' 等' : ''}`, 'warn', 4200);
      }
    } catch (error) {
      app.toast(error instanceof Error ? error.message : '选择图片失败', 'error', 4200);
    }
  }, [app]);

  const removeItem = (id: string) => {
    setItems((current) => {
      const target = current.find((item) => item.id === id);
      if (target) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return current.filter((item) => item.id !== id);
    });
    setResult(null);
  };

  const moveItem = (index: number, direction: -1 | 1) => {
    setItems((current) => {
      const target = index + direction;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setResult(null);
  };

  const generate = async () => {
    if (!items.length) {
      app.toast('请先添加至少一张图片', 'warn');
      return;
    }
    const cleanMargin = Math.max(0, Math.min(40, Number.isFinite(marginMm) ? marginMm : 0));
    app.showBusy('正在将图片合成 PDF…', `准备处理 ${items.length} 张图片（透明区域自动铺白）`);
    try {
      const prepared = await prepareImageFiles(
        items.map((item) => item.file),
        (done, total, name) => app.updateBusy(`正在解码 ${done}/${total}：${name}`),
      );
      app.updateBusy('正在布局页面并写入 PDF…');
      const bytes = await composeImagePdf(
        prepared,
        { mode, marginMm: cleanMargin, title: items[0]?.file.name || 'PDF Studio 图片合集' },
        (done, total) => app.updateBusy(`正在排版并写入第 ${done}/${total} 张图片`),
      );
      const name = safeFileName(imagePdfOutputName(items[0]?.file.name || 'images'), 'images.pdf');
      setResult({ name, bytes });
      app.toast(`已生成 ${name}`, 'success', 2800);
      safeAddHistory({
        operation: 'images-to-pdf',
        label: '图片合成 PDF',
        sourceNames: items.map((item) => item.file.name),
        outputNames: [name],
        outputCount: 1,
        sizeBytes: bytes.byteLength,
        detail: `${items.length} 张图片 · ${PAGE_MODE_LABELS[mode]} · 边距 ${cleanMargin} mm`,
        params: { images: items.length, mode, marginMm: cleanMargin },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      app.toast(error instanceof Error ? error.message : '图片合成 PDF 失败', 'error', 5200);
    } finally {
      app.hideBusy();
    }
  };

  const saveResult = async () => {
    if (!result) return;
    app.showBusy('正在保存到手机…', '写入 Download/PDFStudio/');
    try {
      const saved = await saveToDevice(result.name, result.bytes, 'application/pdf');
      app.toast(`已保存到 ${saved.locationLabel}`, 'success', 3600);
    } catch (error) {
      app.toast(error instanceof Error ? error.message : '保存失败', 'error', 4200);
    } finally {
      app.hideBusy();
    }
  };

  const shareResult = async () => {
    if (!result) return;
    try {
      await shareBytes(result.name, result.bytes, 'application/pdf');
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        app.toast(error instanceof Error ? error.message : '调起系统分享失败', 'error', 4000);
      }
    }
  };

  return (
    <div className="tool-page images-page">
      <InlineNotice tone="offline" icon={<Images size={18} />}>
        <b>全部在手机本地处理</b>
        <p>支持 JPG、PNG、WebP、BMP、GIF（GIF 取首帧）。透明通道会铺白底，多张图片按下方顺序合并；每张图片单独占一页。</p>
      </InlineNotice>

      {!items.length ? (
        <button type="button" className="upload-zone" onClick={pickImages}>
          <span className="upload-icon"><ImagePlus size={30} /></span>
          <b>选择图片，开始合成 PDF</b>
          <p>可一次多选；自动按选择顺序排好，之后还能上移 / 下移 / 删除。</p>
          <span className="upload-button-look"><FilePlus2 size={18} />从手机选择图片</span>
        </button>
      ) : (
        <>
          <div className="section-heading compact">
            <div><span className="eyebrow">ORDER &amp; PREVIEW</span><h2>已选择 {items.length} 张图片</h2></div>
            <button type="button" className="btn btn-soft btn-sm" onClick={pickImages}><ImagePlus size={16} />继续添加</button>
          </div>
          <div className="image-list">
            {items.map((item, index) => (
              <article className="image-card card" key={item.id}>
                <div className="image-preview-box"><img src={item.previewUrl} alt={`第 ${index + 1} 张：${item.file.name}`} loading="lazy" /></div>
                <div className="image-card-copy">
                  <span className="image-index">第 {index + 1} 页</span>
                  <b title={item.file.name}>{item.file.name}</b>
                  <small>{formatBytes(item.file.size)} · {item.file.type || '图片'}</small>
                </div>
                <div className="image-card-actions">
                  <button type="button" className="icon-button" onClick={() => moveItem(index, -1)} disabled={index === 0} aria-label="上移"><ArrowUp size={18} /></button>
                  <button type="button" className="icon-button" onClick={() => moveItem(index, 1)} disabled={index === items.length - 1} aria-label="下移"><ArrowDown size={18} /></button>
                  <button type="button" className="icon-button danger" onClick={() => removeItem(item.id)} aria-label="删除这张图片"><Trash2 size={18} /></button>
                </div>
              </article>
            ))}
          </div>

          <section className="option-card card">
            <div className="option-heading"><b>页面设置</b><span>所有图片使用同一套页面规则</span></div>
            <div className="option-field">
              <label>纸张与尺寸</label>
              <Segmented value={mode} options={PAGE_MODES} onChange={(value) => { setMode(value); invalidateResult(); }} ariaLabel="PDF 页面模式" />
            </div>
            <div className="option-field">
              <label htmlFor="image-margin">页边距（mm）</label>
              <div className="margin-controls">
                <input
                  id="image-margin"
                  type="number"
                  min={0}
                  max={40}
                  step={1}
                  inputMode="decimal"
                  value={marginMm}
                  onChange={(event) => { setMarginMm(Number(event.target.value)); invalidateResult(); }}
                />
                <div className="margin-presets">
                  {[0, 5, 10, 15, 20].map((value) => (
                    <button key={value} type="button" className={`mini-chip ${marginMm === value ? 'is-active' : ''}`} onClick={() => { setMarginMm(value); invalidateResult(); }}>{value} mm</button>
                  ))}
                </div>
              </div>
            </div>
            <p className="option-note">“原图尺寸”按 96 dpi 将像素换算为 PDF 点；A4 模式会等比缩放并居中，不裁切图片。</p>
            <button type="button" className="btn btn-primary btn-block" onClick={generate}>
              <FileText size={19} />生成 PDF（{items.length} 页 · {PAGE_MODE_LABELS[mode]}）
            </button>
          </section>
        </>
      )}

      {result ? (
        <section className="result-card card success">
          <div className="result-head">
            <span className="result-icon"><CheckCircle2 size={24} /></span>
            <div><span className="eyebrow">READY</span><b>PDF 已在本地生成</b></div>
          </div>
          <div className="result-file-row">
            <span className="file-badge pdf">PDF</span>
            <div><b>{result.name}</b><span>{formatBytes(result.bytes.byteLength)} · {items.length} 页</span></div>
          </div>
          <div className="result-actions">
            <button type="button" className="btn btn-primary" onClick={async () => {
              const opened = await app.openPdf({ name: result.name, bytes: result.bytes }, { goReader: true });
              if (opened) app.toast('已在阅读器中打开', 'success', 2200);
            }}><BookOpen size={18} />在阅读器打开</button>
            <button type="button" className="btn btn-soft" onClick={saveResult}><Download size={18} />保存到手机</button>
            <button type="button" className="btn btn-soft" onClick={shareResult}><Share2 size={18} />系统分享</button>
          </div>
          <p className="result-tip">保存位置：手机 <b>Download/PDFStudio/</b>，也可直接分享给其他 App。</p>
        </section>
      ) : null}

      {items.length ? (
        <div className="sticky-action-note"><X size={14} />调整顺序或删除图片后，需要重新点击“生成 PDF”。</div>
      ) : null}
    </div>
  );
}
