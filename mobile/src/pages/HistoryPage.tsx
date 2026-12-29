import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clock3,
  FileImage,
  FileText,
  History,
  Image,
  Presentation,
  ScanText,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useApp } from '../state';
import {
  clearHistoryRecords,
  deleteHistoryRecord,
  historyOperationLabel,
  loadHistory,
  type HistoryOperation,
  type HistoryRecord,
} from '../lib/storage';
import { errorMessage, formatBytes } from '../lib/utils';
import { Spinner } from '../components/ui';

type FilterKey = 'all' | 'convert' | 'text' | 'ai';

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'convert', label: '格式转换' },
  { key: 'text', label: 'OCR / 文本' },
  { key: 'ai', label: 'AI 笔记' },
];

const FILTER_OPS: Record<FilterKey, HistoryOperation[] | null> = {
  all: null,
  convert: ['images-to-pdf', 'pdf-to-word', 'pdf-to-pptx', 'pdf-to-long-image', 'pdf-to-page-images', 'office-to-pdf-lan'],
  text: ['pdf-to-text', 'pdf-ocr'],
  ai: ['ai-summary', 'ai-export'],
};

function operationIcon(operation: HistoryOperation) {
  switch (operation) {
    case 'images-to-pdf':
      return <Image size={20} />;
    case 'pdf-to-long-image':
    case 'pdf-to-page-images':
      return <FileImage size={20} />;
    case 'pdf-to-word':
      return <FileText size={20} />;
    case 'pdf-to-pptx':
      return <Presentation size={20} />;
    case 'pdf-to-text':
    case 'pdf-ocr':
      return <ScanText size={20} />;
    case 'ai-summary':
    case 'ai-export':
      return <Sparkles size={20} />;
    default:
      return <History size={20} />;
  }
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export default function HistoryPage() {
  const app = useApp();
  const [items, setItems] = useState<HistoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<FilterKey>('all');

  useEffect(() => {
    let cancelled = false;
    loadHistory()
      .then((records) => {
        if (!cancelled) setItems(records);
      })
      .catch((error) => {
        if (!cancelled) app.toast(`读取记录失败：${errorMessage(error)}`, 'error');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [app.toast]);

  const filtered = useMemo(() => {
    const allowed = FILTER_OPS[filter];
    return allowed ? items.filter((item) => allowed.includes(item.operation)) : items;
  }, [filter, items]);

  const removeOne = async (record: HistoryRecord) => {
    if (!window.confirm(`删除“${record.label}”的记录？输出文件将保留。`)) return;
    try {
      const next = await deleteHistoryRecord(record.id);
      setItems(next);
      app.toast('记录已删除', 'info', 2200);
    } catch (error) {
      app.toast(`删除失败：${errorMessage(error)}`, 'error');
    }
  };

  const clearAll = async () => {
    if (!items.length) return;
    if (!window.confirm(`清空全部 ${items.length} 条记录？输出文件将保留。`)) return;
    try {
      await clearHistoryRecords();
      setItems([]);
      app.toast('记录已清空', 'info', 2200);
    } catch (error) {
      app.toast(`清空失败：${errorMessage(error)}`, 'error');
    }
  };

  return (
    <div className="tool-page history-page">
      <div className="history-top card">
        <div>
          <span className="eyebrow">ON-DEVICE HISTORY</span>
          <b>最近任务</b>
          <p>保留最近 80 条记录。</p>
        </div>
        <button type="button" className="btn btn-soft btn-sm" onClick={clearAll} disabled={!items.length}><Trash2 size={16} />清空记录</button>
      </div>

      <div className="filter-chip-row" role="group" aria-label="记录类型筛选">
        {FILTERS.map((item) => (
          <button key={item.key} type="button" className={`mini-chip ${filter === item.key ? 'is-active' : ''}`} onClick={() => setFilter(item.key)}>{item.label}</button>
        ))}
      </div>

      {loading ? (
        <div className="panel-loading"><Spinner size={24} /><span>正在读取记录…</span></div>
      ) : !filtered.length ? (
        <div className="history-empty card">
          <span className="history-empty-icon"><History size={34} /></span>
          <b>{items.length ? '这个分类还没有记录' : '还没有转换记录'}</b>
          <p>{items.length ? '试试其他分类。' : '完成转换后可在这里查看记录。'}</p>
          <button type="button" className="btn btn-primary" onClick={() => app.navigate('convert')}><Sparkles size={17} />前往转换工作台</button>
        </div>
      ) : (
        <div className="history-list">
          {filtered.map((record) => (
            <article className="history-card card" key={record.id}>
              <span className="history-icon">{operationIcon(record.operation)}</span>
              <div className="history-copy">
                <div className="history-head-row">
                  <b>{record.label}</b>
                  <span className={`history-status ${record.status === 'success' ? 'ok' : 'failed'}`}>
                    {record.status === 'success' ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                    {record.status === 'success' ? '成功' : '失败'}
                  </span>
                </div>
                <span className="history-time"><Clock3 size={13} />{formatTime(record.createdAt)}</span>
                {record.detail ? <p>{record.detail}</p> : null}
                <div className="history-file-row">
                  <span className="history-tag source">来源</span>
                  <span className="history-file-names" title={record.sourceNames.join('、')}>{record.sourceNames.join('、') || '—'}</span>
                </div>
                <div className="history-file-row">
                  <span className="history-tag output">{record.outputCount > 1 ? `${record.outputCount} 个输出` : '输出'}</span>
                  <span className="history-file-names" title={record.outputNames.join('、')}>
                    {record.outputNames.length ? record.outputNames.join('、') : record.operation === 'pdf-to-text' || record.operation === 'pdf-ocr' || record.operation === 'ai-summary' ? '在完成页复制 / 导出' : '未保存输出'}
                  </span>
                </div>
                <div className="history-meta-row">
                  {record.sizeBytes ? <span>{formatBytes(record.sizeBytes)}</span> : null}
                  {record.outputCount ? <span>{record.outputCount} 个文件</span> : null}
                  <span>{historyOperationLabel(record.operation)}</span>
                </div>
              </div>
              <button type="button" className="icon-button history-delete" onClick={() => removeOne(record)} aria-label={`删除 ${record.label} 记录`}><Trash2 size={17} /></button>
            </article>
          ))}
        </div>
      )}

    </div>
  );
}
