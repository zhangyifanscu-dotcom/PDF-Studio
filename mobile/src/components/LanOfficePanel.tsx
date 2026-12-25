import { ExportNameField } from './ExportNameField';
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, FileUp, FolderOpen, Laptop, LockKeyhole, RefreshCw, Wifi } from 'lucide-react';
import { useApp } from '../state';
import { pickLocalFiles } from '../lib/native';
import { convertOfficeViaLan, type LanOfficeTarget } from '../lib/office';
import { errorMessage, extensionOf, formatBytes, resolveExportFilename, stripExtension } from '../lib/utils';
import { loadLanUrl, safeAddHistory, saveLanUrl } from '../lib/storage';
import { Spinner } from './ui';

export interface LanConversionResult {
  name: string;
  bytes: Uint8Array;
  sourceName: string;
}

const CONFIG = {
  word: {
    label: 'Word',
    target: 'word-to-pdf' as LanOfficeTarget,
    extensions: ['doc', 'docx'],
    accept: '.doc,.docx,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    endpoint: '/api/convert/word-to-pdf',
  },
  ppt: {
    label: 'PPT',
    target: 'ppt-to-pdf' as LanOfficeTarget,
    extensions: ['ppt', 'pptx'],
    accept: '.ppt,.pptx,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation',
    endpoint: '/api/convert/ppt-to-pdf',
  },
} as const;

export function LanOfficePanel({
  kind,
  open,
  onOpenChange,
  onResult,
  summaryHint,
}: {
  kind: 'word' | 'ppt';
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onResult: (result: LanConversionResult | null) => void;
  summaryHint?: ReactNode;
}) {
  const app = useApp();
  const [outputName, setOutputName] = useState('');
  const config = CONFIG[kind];
  const [lanUrl, setLanUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadLanUrl().then((value) => {
      if (!cancelled) setLanUrl((current) => current || value);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const chooseFile = async () => {
    setPicking(true);
    try {
      const files = await pickLocalFiles(config.accept, false);
      if (!files.length) return;
      const file = files[0];
      if (!(config.extensions as readonly string[]).includes(extensionOf(file.name))) {
        app.toast(`请选择 ${config.label} 文件（${config.extensions.map((ext) => `.${ext}`).join(' / ')}）`, 'warn', 3800);
        return;
      }
      setSelectedFile(file);
      onResult(null);
    } catch (error) {
      app.toast(errorMessage(error), 'error', 3800);
    } finally {
      setPicking(false);
    }
  };

  const forward = async () => {
    if (!selectedFile) {
      app.toast(`请先选择要转换的 ${config.label} 文件`, 'warn');
      return;
    }
    app.showBusy(`正在转发 ${config.label} → PDF…`, '把文件发送给你填写的局域网电脑端 PDF Studio');
    try {
      const savedUrl = lanUrl.trim();
      const result = await convertOfficeViaLan({ baseUrl: savedUrl, file: selectedFile, target: config.target, outputName });
      const name = resolveExportFilename(outputName, stripExtension(result.name), 'pdf');
      saveLanUrl(savedUrl).catch(() => undefined);
      onResult({ name, bytes: result.bytes, sourceName: selectedFile.name });
      app.toast('电脑端已完成转换，PDF 已取回手机', 'success', 3200);
      safeAddHistory({
        operation: 'office-to-pdf-lan',
        label: `局域网 ${config.label} 转 PDF`,
        sourceNames: [selectedFile.name],
        outputNames: [name],
        outputCount: 1,
        sizeBytes: result.bytes.byteLength,
        detail: `由用户指定的局域网电脑端 PDF Studio 转换 · ${config.endpoint}`,
        params: { transport: 'lan', target: config.target },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      app.toast(errorMessage(error), 'error', 6000);
    } finally {
      app.hideBusy();
    }
  };

  return (
    <details
      className="lan-details card"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next !== open) onOpenChange(next);
      }}
    >
      <summary>
        <span className="lan-summary-icon"><Laptop size={21} /></span>
        <span className="lan-summary-copy">
          <b>{summaryHint || `${config.label} → PDF（可选局域网电脑端转发）`}</b>
          <small>把文件发到同一 Wi-Fi 下你填写的电脑端 PDF Studio 完成转换。</small>
        </span>
        <ChevronDown size={19} className="lan-chevron" />
      </summary>
      <div className="lan-body">
        <div className="lan-steps">
          <span><b>1</b> 在电脑上启动 PDF Studio 桌面版</span>
          <span><b>2</b> 确认手机与电脑连接同一 Wi-Fi</span>
          <span><b>3</b> 填写电脑端地址并选择文件</span>
        </div>
        <label className="field-label" htmlFor={`lan-url-${kind}`}>电脑端 PDF Studio 地址</label>
        <div className="input-with-icon">
          <Wifi size={18} />
          <input
            id={`lan-url-${kind}`}
            type="url"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            placeholder="例如 http://192.168.1.20:8000"
            value={lanUrl}
            onChange={(event) => setLanUrl(event.target.value)}
            onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'center', behavior: 'smooth' })}
          />
        </div>
        <p className="field-help">地址就是桌面版启动后显示的本地网址（通常以 http:// 开头）。请确保电脑防火墙允许同一局域网访问；桌面端未开启时，请先启动电脑端 PDF Studio。</p>

        <div className="lan-file-area">
          <button type="button" className="btn btn-soft btn-block" onClick={chooseFile} disabled={picking}>
            {picking ? <Spinner size={17} /> : <FolderOpen size={18} />}
            {selectedFile ? '更换文件' : `选择 ${config.label} 文件`}
          </button>
          {selectedFile ? (
            <div className="lan-file-card">
              <span className="lan-file-icon"><FileUp size={19} /></span>
              <div><b title={selectedFile.name}>{selectedFile.name}</b><span>{formatBytes(selectedFile.size)} · 只发送到上方局域网地址</span></div>
            </div>
          ) : null}
        </div>

        <ExportNameField value={outputName} onChange={setOutputName} />
        <button type="button" className="btn btn-primary btn-block" onClick={forward} disabled={!selectedFile || !lanUrl.trim()}>
          {kind === 'ppt' ? <RefreshCw size={18} /> : <RefreshCw size={18} />}
          通过局域网电脑端转换为 PDF
        </button>
        <div className="lan-privacy"><LockKeyhole size={14} /><span>文件只会直接发送到你填写的电脑端地址，本 App 不中转、不保存。</span></div>
      </div>
    </details>
  );
}
