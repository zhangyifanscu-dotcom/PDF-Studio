import { FileText, FolderOpen } from 'lucide-react';
import { useApp } from '../state';
import { usePdfPicker } from '../hooks/usePdfPicker';
import { formatBytes } from '../lib/utils';
import { Spinner } from './ui';

export function PdfSourceCard({
  emptyTitle = '选择 PDF',
  emptyDescription,
  neededLabel = 'PDF 文档',
}: {
  emptyTitle?: string;
  emptyDescription?: string;
  neededLabel?: string;
}) {
  const app = useApp();
  const { pick, picking } = usePdfPicker(false);
  const loading = picking || app.pdfLoading;

  if (!app.pdfDoc) {
    return (
      <div className="pdf-source-empty card">
        <span className="pdf-source-empty-icon"><FileText size={28} /></span>
        <div className="pdf-source-empty-copy">
          <span className="eyebrow">{neededLabel}</span>
          <b>{emptyTitle}</b>
          {emptyDescription ? <p>{emptyDescription}</p> : null}
        </div>
        <button type="button" className="btn btn-primary" onClick={pick} disabled={loading}>
          {loading ? <Spinner size={17} /> : <FolderOpen size={18} />}
          <span>{loading ? '正在打开…' : '选择 PDF 文件'}</span>
        </button>
        {app.pdfError ? <p className="pdf-source-error">{app.pdfError}</p> : null}
      </div>
    );
  }

  return (
    <div className="pdf-source-card card">
      <span className="file-badge pdf">PDF</span>
      <div className="pdf-source-copy">
        <b title={app.fileName || '未命名.pdf'}>{app.fileName || '未命名.pdf'}</b>
        <span>{app.numPages} 页 · {formatBytes(app.fileSize)}</span>
      </div>
      <button type="button" className="btn btn-soft btn-sm" onClick={pick} disabled={loading}>
        {loading ? <Spinner size={15} /> : <FolderOpen size={15} />}
        <span>更换 PDF</span>
      </button>
    </div>
  );
}
