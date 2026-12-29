import { ExportNameField } from '../components/ExportNameField';
import { useEffect, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  FileText,
  FileUp,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { useApp } from '../state';
import { PdfSourceCard } from '../components/PdfSourceCard';
import { ArtifactButtons } from '../components/ArtifactButtons';
import { LanOfficePanel, type LanConversionResult } from '../components/LanOfficePanel';
import { InlineNotice, Segmented, Toggle } from '../components/ui';
import { buildDocxFromPdf, docxOutputName } from '../lib/office';
import { resolveExportFilename, parsePageRange, errorMessage, formatBytes, mimeForName, stripExtension } from '../lib/utils';
import { safeAddHistory } from '../lib/storage';

type Direction = 'pdf2word' | 'word2pdf';

interface WordResult {
  name: string;
  bytes: Uint8Array;
  pages: number;
  snapshots: boolean;
}

export default function WordPage() {
  const app = useApp();
  const [outputName, setOutputName] = useState('');
  const [direction, setDirection] = useState<Direction>(app.navHint === 'word2pdf' ? 'word2pdf' : 'pdf2word');
  const [pageRange, setPageRange] = useState('');
  const [includeSnapshots, setIncludeSnapshots] = useState(true);
  const [wordResult, setWordResult] = useState<WordResult | null>(null);
  const [lanResult, setLanResult] = useState<LanConversionResult | null>(null);
  const [lanOpen, setLanOpen] = useState(false);

  useEffect(() => {
    setWordResult(null);
    setPageRange('');
    setLanResult(null);
  }, [app.pdfDoc]);

  const changeDirection = (next: Direction) => {
    setDirection(next);
    setLanOpen(next === 'word2pdf');
  };

  const generateWord = async () => {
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
    app.showBusy('正在将 PDF 转换为 Word…', `准备处理 ${pageNumbers.length} 页`);
    try {
      const blob = await buildDocxFromPdf(app.pdfDoc, pageNumbers, {
        sourceName: app.fileName || 'document.pdf',
        includeSnapshots,
        onProgress: (done, total, detail) => app.updateBusy(`${detail}（${done}/${total}）`),
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const name = resolveExportFilename(outputName, stripExtension(docxOutputName(app.fileName || 'document.pdf')), 'docx');
      setWordResult({ name, bytes, pages: pageNumbers.length, snapshots: includeSnapshots });
      app.toast('DOCX 已生成', 'success', 2800);
      safeAddHistory({
        operation: 'pdf-to-word',
        label: 'PDF 转 Word',
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: [name],
        outputCount: 1,
        sizeBytes: bytes.byteLength,
        detail: `${pageNumbers.length} 页${pageNumbers.length < app.numPages ? `（${pageRange.trim()}）` : '（全文）'} · ${includeSnapshots ? '文字段落 + 页面快照' : '仅文字段落'}`,
        params: { pages: pageNumbers.length, includeSnapshots, pageRange: pageRange.trim() || 'all' },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      app.toast(`PDF 转 Word 失败：${errorMessage(error)}`, 'error', 6000);
    } finally {
      app.hideBusy();
    }
  };

  return (
    <div className="tool-page word-page">
      <Segmented<Direction>
        value={direction}
        onChange={changeDirection}
        ariaLabel="Word 转换方向"
        options={[
          { value: 'pdf2word', label: 'PDF → Word', icon: <FileText size={17} /> },
          { value: 'word2pdf', label: 'Word → PDF', icon: <FileUp size={17} /> },
        ]}
      />

      {direction === 'pdf2word' ? (
        <>
          <PdfSourceCard
            neededLabel="PDF → Word"
            emptyTitle="选择 PDF 生成 DOCX"
            emptyDescription="逐页提取文字，可附原页快照。"
          />

          {app.pdfDoc ? (
            <section className="option-card card">
              <div className="option-heading"><b>Word 输出设置</b><span>可编辑文字</span></div>
              <div className="option-field">
                <label htmlFor="word-page-range">页码范围</label>
                <input
                  id="word-page-range"
                  className="text-input"
                  value={pageRange}
                  onChange={(event) => setPageRange(event.target.value)}
                  placeholder="留空 = 全部页面，例如 1-3,5"
                  inputMode="text"
                  autoCapitalize="off"
                />
                <p className="field-help">文档共 {app.numPages} 页，按原页分页。</p>
              </div>
              <Toggle
                checked={includeSnapshots}
                onChange={setIncludeSnapshots}
                label="添加页面快照"
                hint="关闭后仅保留文字。"
              />
              <div className="feature-trio">
                <span><CheckCircle2 size={15} />逐页段落文字</span>
                <span><CheckCircle2 size={15} />可选页面快照</span>
                <span><CheckCircle2 size={15} />可继续编辑</span>
              </div>
              <ExportNameField value={outputName} onChange={setOutputName} />
              <button type="button" className="btn btn-primary btn-block" onClick={generateWord}>
                <Sparkles size={18} />生成 Word 文档（.docx）
              </button>
            </section>
          ) : null}

          {wordResult ? (
            <section className="result-card card success">
              <div className="result-head">
                <span className="result-icon"><CheckCircle2 size={24} /></span>
                <div><span className="eyebrow">READY</span><b>Word 文档已生成</b></div>
              </div>
              <div className="result-file-row">
                <span className="file-badge docx">DOCX</span>
                <div><b>{wordResult.name}</b><span>{formatBytes(wordResult.bytes.byteLength)} · {wordResult.pages} 页 · {wordResult.snapshots ? '段落 + 页面快照' : '仅文字段落'}</span></div>
              </div>
              <ArtifactButtons name={wordResult.name} bytes={wordResult.bytes} mime={mimeForName(wordResult.name)} />
              <p className="result-tip">可用 Word 或 WPS 打开，排版可能与原文不同。</p>
            </section>
          ) : null}

        </>
      ) : (
        <>
          <InlineNotice tone="warn" icon={<ShieldAlert size={19} />}>
            <b>Word → PDF 需要电脑端协助</b>
            <p>文件将发送到指定电脑进行转换。</p>
          </InlineNotice>
          <LanOfficePanel kind="word" open={lanOpen} onOpenChange={setLanOpen} onResult={setLanResult} />
          {lanResult ? (
            <section className="result-card card success">
              <div className="result-head">
                <span className="result-icon"><CheckCircle2 size={24} /></span>
                <div><span className="eyebrow">RETURNED FROM PC</span><b>PDF 已生成</b></div>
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
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
