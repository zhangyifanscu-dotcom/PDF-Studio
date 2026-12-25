import { ExportNameField } from '../components/ExportNameField';
import { useEffect, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  FileUp,
  Image as ImageIcon,
  LockKeyhole,
  Presentation,
  ShieldAlert,
  Sparkles,
  Type,
} from 'lucide-react';
import { useApp } from '../state';
import { PdfSourceCard } from '../components/PdfSourceCard';
import { ArtifactButtons } from '../components/ArtifactButtons';
import { LanOfficePanel, type LanConversionResult } from '../components/LanOfficePanel';
import { InlineNotice, Segmented } from '../components/ui';
import { buildPptxFromPdf, pptxOutputName, type PptExportMode } from '../lib/office';
import { resolveExportFilename, parsePageRange, errorMessage, formatBytes, stripExtension } from '../lib/utils';
import { safeAddHistory } from '../lib/storage';

type Direction = 'pdf2ppt' | 'ppt2pdf';

interface PptResult {
  name: string;
  bytes: Uint8Array;
  pages: number;
  mode: PptExportMode;
}

const MODE_LABEL: Record<PptExportMode, string> = {
  image: '高保真图片模式',
  text: '文本提取模式',
};

export default function PptPage() {
  const app = useApp();
  const [outputName, setOutputName] = useState('');
  const [direction, setDirection] = useState<Direction>(app.navHint === 'ppt2pdf' ? 'ppt2pdf' : 'pdf2ppt');
  const [mode, setMode] = useState<PptExportMode>('image');
  const [pageRange, setPageRange] = useState('');
  const [pptResult, setPptResult] = useState<PptResult | null>(null);
  const [lanResult, setLanResult] = useState<LanConversionResult | null>(null);
  const [lanOpen, setLanOpen] = useState(false);

  useEffect(() => {
    setPptResult(null);
    setPageRange('');
    setLanResult(null);
  }, [app.pdfDoc]);

  const changeDirection = (next: Direction) => {
    setDirection(next);
    setLanOpen(next === 'ppt2pdf');
  };

  const generatePpt = async () => {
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
    app.showBusy('正在将 PDF 转换为 PPT…', `${MODE_LABEL[mode]} · ${pageNumbers.length} 页`);
    try {
      const bytes = await buildPptxFromPdf(app.pdfDoc, pageNumbers, {
        sourceName: app.fileName || 'document.pdf',
        mode,
        onProgress: (done, total, detail) => app.updateBusy(`${detail}（${done}/${total}）`),
      });
      const name = resolveExportFilename(outputName, stripExtension(pptxOutputName(app.fileName || 'document.pdf')), 'pptx');
      setPptResult({ name, bytes, pages: pageNumbers.length, mode });
      app.toast('PPTX 已生成', 'success', 2800);
      safeAddHistory({
        operation: 'pdf-to-pptx',
        label: 'PDF 转 PPT',
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: [name],
        outputCount: 1,
        sizeBytes: bytes.byteLength,
        detail: `${pageNumbers.length} 页 · ${MODE_LABEL[mode]}${pageNumbers.length < app.numPages ? `（${pageRange.trim()}）` : '（全文）'}`,
        params: { pages: pageNumbers.length, mode, pageRange: pageRange.trim() || 'all' },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      app.toast(`PDF 转 PPT 失败：${errorMessage(error)}`, 'error', 6200);
    } finally {
      app.hideBusy();
    }
  };

  return (
    <div className="tool-page ppt-page">
      <Segmented<Direction>
        value={direction}
        onChange={changeDirection}
        ariaLabel="PPT 转换方向"
        options={[
          { value: 'pdf2ppt', label: 'PDF → PPT', icon: <Presentation size={17} /> },
          { value: 'ppt2pdf', label: 'PPT → PDF', icon: <FileUp size={17} /> },
        ]}
      />

      {direction === 'pdf2ppt' ? (
        <>
          <PdfSourceCard
            neededLabel="PDF → PPT"
            emptyTitle="选择 PDF，生成标准 PPTX"
            emptyDescription="高保真图片模式逐页渲染嵌入，适合扫描件、图表和复杂版式；文本提取模式生成可编辑文本框，适合纯文字演示。"
          />

          {app.pdfDoc ? (
            <section className="option-card card">
              <div className="option-heading"><b>PPT 输出设置</b><span>图片或文本模式自由选择</span></div>
              <div className="option-field">
                <label>转换模式</label>
                <Segmented<PptExportMode>
                  value={mode}
                  onChange={setMode}
                  ariaLabel="PPT 转换模式"
                  options={[
                    { value: 'image', label: '高保真图片', icon: <ImageIcon size={16} /> },
                    { value: 'text', label: '文本提取', icon: <Type size={16} /> },
                  ]}
                />
                <p className="field-help">
                  {mode === 'image'
                    ? '每页 PDF 渲染为高清 JPEG，再按原比例完整嵌入幻灯片（不裁切，必要时留白），视觉还原度最高。'
                    : '每页提取文字并写入可编辑文本框，自动调整字号；扫描版 PDF 可能没有文本，请使用图片模式或先 OCR。'}
                </p>
              </div>
              <div className="option-field">
                <label htmlFor="ppt-page-range">页码范围</label>
                <input
                  id="ppt-page-range"
                  className="text-input"
                  value={pageRange}
                  onChange={(event) => setPageRange(event.target.value)}
                  placeholder="留空 = 全部页面，例如 1-3,5"
                  autoCapitalize="off"
                />
                <p className="field-help">文档共 {app.numPages} 页。每页 PDF 对应一张幻灯片。</p>
              </div>
              <div className="feature-trio">
                <span><CheckCircle2 size={15} />标准 .pptx</span>
                <span><CheckCircle2 size={15} />逐页保留版式 / 文本</span>
                <span><CheckCircle2 size={15} />可继续编辑</span>
              </div>
              <ExportNameField value={outputName} onChange={setOutputName} />
              <button type="button" className="btn btn-primary btn-block" onClick={generatePpt}>
                <Sparkles size={18} />生成 PPT 演示文稿（.pptx）
              </button>
            </section>
          ) : null}

          {pptResult ? (
            <section className="result-card card success">
              <div className="result-head">
                <span className="result-icon"><CheckCircle2 size={24} /></span>
                <div><span className="eyebrow">READY</span><b>PPTX 已生成</b></div>
              </div>
              <div className="result-file-row">
                <span className="file-badge pptx">PPTX</span>
                <div><b>{pptResult.name}</b><span>{formatBytes(pptResult.bytes.byteLength)} · {pptResult.pages} 张幻灯片 · {MODE_LABEL[pptResult.mode]}</span></div>
              </div>
              <ArtifactButtons name={pptResult.name} bytes={pptResult.bytes} />
              <p className="result-tip">标准 .pptx 可保存到 <b>Download/PDFStudio/</b>，再用 WPS Office / Microsoft PowerPoint 打开和编辑。</p>
            </section>
          ) : null}

          <InlineNotice tone="info" icon={<Presentation size={18} />}>
            <b>需要把 PPT 转成 PDF？</b>
            <p>切换到上方“PPT → PDF”。手机暂不支持直接排版 PPT 文档；如局域网内有运行桌面版 PDF Studio 的电脑，可使用可选转发。</p>
          </InlineNotice>
        </>
      ) : (
        <>
          <InlineNotice tone="warn" icon={<ShieldAlert size={19} />}>
            <b>PPT → PDF 需要电脑端协助</b>
            <p>手机暂不支持直接排版 PPT 文档，因此 PPT → PDF 仅作为可选的局域网电脑端转发：文件直接发送到你填写的电脑端地址，本 App 不中转、不保存。</p>
          </InlineNotice>
          <LanOfficePanel kind="ppt" open={lanOpen} onOpenChange={setLanOpen} onResult={setLanResult} />
          {lanResult ? (
            <section className="result-card card success">
              <div className="result-head">
                <span className="result-icon"><CheckCircle2 size={24} /></span>
                <div><span className="eyebrow">RETURNED FROM PC</span><b>电脑端转换完成，PDF 已取回</b></div>
              </div>
              <div className="result-file-row">
                <span className="file-badge pdf">PDF</span>
                <div><b>{lanResult.name}</b><span>{formatBytes(lanResult.bytes.byteLength)} · 来源：{lanResult.sourceName}</span></div>
              </div>
              <div className="result-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={async () => {
                    const opened = await app.openPdf({ name: lanResult.name, bytes: lanResult.bytes }, { goReader: true });
                    if (opened) app.toast('已在阅读器中打开', 'success', 2200);
                  }}
                >
                  <BookOpen size={18} />在阅读器打开
                </button>
                <ArtifactButtons name={lanResult.name} bytes={lanResult.bytes} mime="application/pdf" />
              </div>
              <p className="result-tip">也可以在阅读器中继续做长图、Word 或 OCR 等处理。</p>
            </section>
          ) : null}
          <div className="lan-footnote"><LockKeyhole size={14} /><span>不填写地址时，不会使用局域网转发功能。</span></div>
        </>
      )}
    </div>
  );
}
