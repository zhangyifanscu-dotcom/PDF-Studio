import { ExportNameField } from '../components/ExportNameField';
import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileImage,
  Files,
  Image as ImageIcon,
  Layers,
  Save,
  SplitSquareVertical,
  X,
  ZoomIn,
} from 'lucide-react';
import { useApp } from '../state';
import { PdfSourceCard } from '../components/PdfSourceCard';
import { ArtifactButtons } from '../components/ArtifactButtons';
import { InlineNotice, Modal, ProgressBar, Segmented, Toggle } from '../components/ui';
import {
  DEFAULT_LONG_IMAGE_LIMITS,
  MIN_LONG_IMAGE_SCALE,
  getLongPageInputs,
  planLongImage,
  renderLongImageSegments,
  renderPageImages,
  type LongImagePlan,
} from '../lib/longImage';
import { pickPdfAsLocalFile, saveToDevice } from '../lib/native';
import { resolveExportFilename, parsePageRange, errorMessage, formatBytes, stripExtension } from '../lib/utils';
import { safeAddHistory } from '../lib/storage';

type ExportMode = 'long' | 'pages';

interface PreviewArtifact {
  name: string;
  bytes: Uint8Array;
  url: string;
  width: number;
  height: number;
  pages: number[];
  scale: number;
}

interface PreviewSeal {
  name: string;
  bytes: Uint8Array;
  url: string;
  width: number;
  height: number;
  pages: number[];
  scale: number;
  kind: ExportMode;
}

const CLARITY_OPTIONS = [
  { value: 1.5, label: '标准 1.5×' },
  { value: 2, label: '高清 2×' },
  { value: 2.5, label: '超清 2.5×' },
  { value: 3, label: '极致 3×' },
];
const GAP_OPTIONS = [0, 8, 16, 24];
const SEPARATOR_COLORS = ['#cbd5e1', '#4560f0', '#169d8c', '#e69220'];

function makeObjectUrl(bytes: Uint8Array): string {
  return URL.createObjectURL(new Blob([bytes.slice().buffer], { type: 'image/jpeg' }));
}

export default function LongImagePage() {
  const app = useApp();
  const [outputName, setOutputName] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const renameProps = (url: string) => ({
    draft: drafts[url] ?? '',
    onDraftChange: (value: string) => setDrafts(previous => ({ ...previous, [url]: value })),
  });
  const [mode, setMode] = useState<ExportMode>('long');
  const [scale, setScale] = useState(2);
  const [pageRange, setPageRange] = useState('');
  const [gap, setGap] = useState(12);
  const [separator, setSeparator] = useState(true);
  const [separatorColor, setSeparatorColor] = useState('#cbd5e1');
  const [longOutputs, setLongOutputs] = useState<PreviewArtifact[]>([]);
  const [pageOutputs, setPageOutputs] = useState<PreviewArtifact[]>([]);
  const [longPlan, setLongPlan] = useState<LongImagePlan | null>(null);
  const [preview, setPreview] = useState<PreviewSeal | null>(null);
  const [savingAll, setSavingAll] = useState(false);

  useEffect(() => {
    setLongOutputs([]);
    setPageOutputs([]);
    setLongPlan(null);
    setPageRange('');
    setPreview(null);
  }, [app.pdfDoc]);

  // 当输出被替换或页面卸载时释放 Blob URL，避免长时间使用后占用内存。
  useEffect(() => () => longOutputs.forEach((item) => URL.revokeObjectURL(item.url)), [longOutputs]);
  useEffect(() => () => pageOutputs.forEach((item) => URL.revokeObjectURL(item.url)), [pageOutputs]);

  const parseSelectedPages = (): number[] | null => {
    if (!app.pdfDoc) {
      app.toast('请先选择一份 PDF 文档', 'warn');
      return null;
    }
    try {
      return parsePageRange(pageRange, app.numPages);
    } catch (error) {
      app.toast(errorMessage(error), 'warn', 3600);
      return null;
    }
  };

  const generateLong = async () => {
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
    app.showBusy('正在规划长图…', '检查长图尺寸与清晰度');
    try {
      const normalizedGap = Math.max(0, Math.floor(Number(gap) || 0));
      const inputs = await getLongPageInputs(app.pdfDoc, pageNumbers, 0);
      const plan = planLongImage(inputs, {
        scale,
        gap: normalizedGap,
        minScale: MIN_LONG_IMAGE_SCALE,
        limits: DEFAULT_LONG_IMAGE_LIMITS,
      });
      setLongPlan(plan);
      app.updateBusy(`正在渲染 ${plan.segments.length} 张长图，共 ${inputs.length} 页…`);
      const outputs = await renderLongImageSegments(
        app.pdfDoc,
        inputs,
        plan,
        {
          gap: normalizedGap,
          separator,
          separatorColor,
          background: '#ffffff',
          quality: 0.9,
        },
        app.fileName || 'document.pdf',
        (done, total, page) => app.updateBusy(`正在拼接 ${done}/${total} 页 · 当前第 ${page} 页`),
      );
      setDrafts({});
      const artifacts: PreviewArtifact[] = [];
      for (const output of outputs) {
        const bytes = new Uint8Array(await output.blob.arrayBuffer());
        artifacts.push({
          name: resolveExportFilename(outputName, stripExtension(output.name), 'jpg',
            outputs.length > 1 ? artifacts.length + 1 : undefined),
          bytes,
          url: makeObjectUrl(bytes),
          width: output.width,
          height: output.height,
          pages: output.pages,
          scale: output.scale,
        });
      }
      setLongOutputs(artifacts);
      setPageOutputs([]);
      setPreview(null);
      const totalBytes = artifacts.reduce((sum, item) => sum + item.bytes.byteLength, 0);
      safeAddHistory({
        operation: 'pdf-to-long-image',
        label: 'PDF 转长图 JPG',
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: artifacts.map((item) => item.name),
        outputCount: artifacts.length,
        sizeBytes: totalBytes,
        detail: `${pageNumbers.length} 页 → ${artifacts.length} 张长图 · 清晰度 ${Math.round(plan.segments[0]?.scale * 100) || Math.round(scale * 100)}%${plan.downscaled ? ' · 自动降采样' : ''}${plan.split ? ' · 自动分段' : ''} · 间距 ${normalizedGap}px`,
        params: {
          pages: pageNumbers.length,
          outputs: artifacts.length,
          scale,
          gap: normalizedGap,
          separator,
          downscaled: plan.downscaled,
          split: plan.split,
        },
        status: 'success',
      }).catch(() => undefined);
      app.toast(
        plan.split ? `已生成 ${artifacts.length} 张分段长图` : '长图已生成，可在下方预览、保存或分享',
        'success',
        3300,
      );
    } catch (error) {
      app.toast(`长图生成失败：${errorMessage(error)}`, 'error', 6500);
    } finally {
      app.hideBusy();
    }
  };

  const generatePages = async () => {
    if (!app.pdfDoc) {
      app.toast('请先选择一份 PDF 文档', 'warn');
      return;
    }
    const pageNumbers = parseSelectedPages();
    if (!pageNumbers) return;
    app.showBusy('正在逐页导出 JPG…', `清晰度 ${scale}× · 共 ${pageNumbers.length} 页`);
    try {
      const outputs = await renderPageImages(
        app.pdfDoc,
        pageNumbers,
        { scale, quality: 0.92, rotation: 0 },
        app.fileName || 'document.pdf',
        (done, total, page) => app.updateBusy(`正在渲染第 ${page} 页（${done}/${total}）`),
      );
      setDrafts({});
      const artifacts: PreviewArtifact[] = [];
      for (const output of outputs) {
        const bytes = new Uint8Array(await output.blob.arrayBuffer());
        artifacts.push({
          name: resolveExportFilename(outputName, stripExtension(output.name), 'jpg',
            outputs.length > 1 ? artifacts.length + 1 : undefined),
          bytes,
          url: makeObjectUrl(bytes),
          width: output.width,
          height: output.height,
          pages: [output.page],
          scale,
        });
      }
      setPageOutputs(artifacts);
      setLongOutputs([]);
      setLongPlan(null);
      setPreview(null);
      const totalBytes = artifacts.reduce((sum, item) => sum + item.bytes.byteLength, 0);
      safeAddHistory({
        operation: 'pdf-to-page-images',
        label: 'PDF 逐页转 JPG',
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: artifacts.map((item) => item.name),
        outputCount: artifacts.length,
        sizeBytes: totalBytes,
        detail: `${pageNumbers.length} 页逐页导出 · 清晰度 ${scale}×`,
        params: { pages: pageNumbers.length, scale },
        status: 'success',
      }).catch(() => undefined);
      app.toast(`已生成 ${artifacts.length} 张逐页 JPG，可按页保存或分享`, 'success', 3000);
    } catch (error) {
      app.toast(`逐页导出失败：${errorMessage(error)}`, 'error', 6200);
    } finally {
      app.hideBusy();
    }
  };

  const outputs = mode === 'long' ? longOutputs : pageOutputs;

  const saveAll = async () => {
    if (savingAll || !outputs.length) return;
    setSavingAll(true);
    app.showBusy('正在保存全部图片…', `写入 Download/PDFStudio/（0/${outputs.length}）`);
    let saved = 0;
    try {
      for (let index = 0; index < outputs.length; index += 1) {
        const item = outputs[index];
        const filename = resolveExportFilename(drafts[item.url], stripExtension(item.name), 'jpg');
        app.updateBusy(`正在保存 ${index + 1}/${outputs.length}：${filename}`);
        try {
          await saveToDevice(filename, item.bytes, 'image/jpeg');
          saved += 1;
        } catch {
          // 单个文件失败时继续保存剩余图片，最后统一提示数量。
        }
      }
      if (saved === outputs.length) app.toast(`已保存 ${saved} 张图片到 Download/PDFStudio/`, 'success', 3600);
      else app.toast(`已保存 ${saved}/${outputs.length} 张；部分文件写入失败，请重试`, 'warn', 5000);
    } finally {
      app.hideBusy();
      setSavingAll(false);
    }
  };

  const totalSize = outputs.reduce((sum, item) => sum + item.bytes.byteLength, 0);

  return (
    <div className="tool-page long-page">
      <PdfSourceCard
        neededLabel="PDF → 长图 JPG"
        emptyTitle="选择 PDF，导出为长图或逐页图片"
        emptyDescription="可将多页拼成一张长图，也可逐页导出 JPG；透明图片不受影响，页面按原比例高清渲染。"
      />

      {app.pdfDoc ? (
        <section className="option-card card">
          <div className="option-heading"><b>导出设置</b><span>当前共 {app.numPages} 页</span></div>
          <div className="option-field">
            <label>导出方式</label>
            <Segmented<ExportMode>
              value={mode}
              onChange={setMode}
              ariaLabel="图片导出方式"
              options={[
                { value: 'long', label: '单张长图拼接', icon: <Files size={16} /> },
                { value: 'pages', label: '逐页图片导出', icon: <ImageIcon size={16} /> },
              ]}
            />
          </div>
          <div className="option-field">
            <label>清晰度缩放</label>
            <div className="chip-select-row">
              {CLARITY_OPTIONS.map((option) => (
                <button key={option.value} type="button" className={`mini-chip ${scale === option.value ? 'is-active' : ''}`} onClick={() => setScale(option.value)}>{option.label}</button>
              ))}
            </div>
          </div>
          <div className="option-field">
            <label htmlFor="long-page-range">页码范围</label>
            <input
              id="long-page-range"
              className="text-input"
              value={pageRange}
              onChange={(event) => setPageRange(event.target.value)}
              placeholder="留空 = 全部页面，例如 1-3,5"
              autoCapitalize="off"
            />
          </div>
          {mode === 'long' ? (
            <>
              <div className="option-field">
                <label>页间距（像素）</label>
                <div className="chip-select-row">
                  {GAP_OPTIONS.map((option) => (
                    <button key={option} type="button" className={`mini-chip ${gap === option ? 'is-active' : ''}`} onClick={() => setGap(option)}>{option === 0 ? '无缝' : `${option} px`}</button>
                  ))}
                </div>
              </div>
              <Toggle
                checked={separator}
                onChange={setSeparator}
                label="显示页间分隔线"
                hint={gap === 0 ? '页间距为 0 时不会显示分隔线。' : `在相邻两页之间绘制 1–4px 细线（间距 ${gap}px）。`}
                disabled={gap === 0}
              />
              {separator && gap > 0 ? (
                <div className="option-field color-field">
                  <label>分隔线颜色</label>
                  <div className="color-swatches">
                    {SEPARATOR_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        className={`color-swatch ${separatorColor === color ? 'is-active' : ''}`}
                        style={{ background: color }}
                        aria-label={`分隔线颜色 ${color}`}
                        onClick={() => setSeparatorColor(color)}
                      />
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
          <ExportNameField value={outputName} onChange={setOutputName} />
          <button type="button" className="btn btn-primary btn-block" onClick={mode === 'long' ? generateLong : generatePages}>
            {mode === 'long' ? <Layers size={18} /> : <Files size={18} />}
            {mode === 'long' ? '生成并预览长图' : '逐页生成 JPG'}
          </button>
        </section>
      ) : null}

      {longPlan?.messages.length ? (
        <InlineNotice tone={longPlan.split || longPlan.downscaled ? 'warn' : 'info'} icon={longPlan.split ? <SplitSquareVertical size={18} /> : <AlertTriangle size={18} />}>
          <b>长图已自动优化</b>
          {longPlan.messages.map((message) => <p key={message}>{message}</p>)}
        </InlineNotice>
      ) : null}

      {outputs.length ? (
        <section className="outputs-section">
          <div className="section-heading compact">
            <div>
              <span className="eyebrow">PREVIEW &amp; EXPORT</span>
              <h2>{mode === 'long' ? `长图预览（${outputs.length} 张）` : `逐页 JPG（${outputs.length} 张）`}</h2>
            </div>
            {outputs.length > 1 ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={saveAll} disabled={savingAll}><Save size={16} />全部保存</button>
            ) : null}
          </div>
          <div className="outputs-summary"><ImageIcon size={15} /><span>共 {outputs.length} 张 · {formatBytes(totalSize)} · 点击图片可放大查看</span></div>
          <div className={`artifact-grid ${mode === 'pages' ? 'is-page-grid' : ''}`}>
            {outputs.map((item, index) => (
              <article className="artifact-card card" key={item.url}>
                <button
                  type="button"
                  className="artifact-preview-button"
                  onClick={() => setPreview({ ...item, kind: mode })}
                  aria-label={`放大预览 ${item.name}`}
                >
                  <img src={item.url} alt={item.name} loading="lazy" />
                  <span className="preview-zoom"><ZoomIn size={18} /></span>
                </button>
                <div className="artifact-copy">
                  <b title={item.name}>{item.name}</b>
                  <span>
                    {item.width} × {item.height} px · {formatBytes(item.bytes.byteLength)}
                    {mode === 'long'
                      ? ` · 第 ${item.pages[0]}${item.pages.length > 1 ? `–${item.pages[item.pages.length - 1]}` : ''} 页 · 缩放 ${Math.round(item.scale * 100)}%`
                      : ` · 第 ${item.pages[0]} 页 · ${Math.round(item.scale * 100)}%`}
                  </span>
                </div>
                <ArtifactButtons {...renameProps(item.url)} name={item.name} bytes={item.bytes} mime="image/jpeg" />
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {mode === 'pages' && outputs.length === 1 ? (
        <div className="tool-footnote"><CheckCircle2 size={15} /><span>逐页模式只生成选中的页面；如需一张长图，请切换回“单张长图拼接”。</span></div>
      ) : null}

      <Modal
        open={preview !== null}
        title={preview?.name || '图片预览'}
        subtitle={preview ? `${preview.width} × ${preview.height} px · ${formatBytes(preview.bytes.byteLength)} · 可上下滚动查看完整内容` : undefined}
        onClose={() => setPreview(null)}
        size="lg"
        footer={preview ? (
          <ArtifactButtons {...renameProps(preview.url)} name={preview.name} bytes={preview.bytes} mime="image/jpeg" className="modal-artifact-buttons" />
        ) : undefined}
      >
        {preview ? (
          <div className="full-preview-scroll">
            <img src={preview.url} alt={preview.name} className="full-preview-image" />
          </div>
        ) : null}
      </Modal>

      <div className="tool-footnote">
        <Download size={15} />
        <span>保存位置：Android 手机 <b>Download/PDFStudio/</b>；也可通过系统分享发送到相册、微信或网盘。</span>
      </div>
    </div>
  );
}
