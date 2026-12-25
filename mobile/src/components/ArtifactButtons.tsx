import { useEffect, useState } from 'react';
import { Download, Share2 } from 'lucide-react';
import { useApp } from '../state';
import { saveToDevice, shareBytes } from '../lib/native';
import { ExportNameField } from './ExportNameField';
import { errorMessage, extensionOf, mimeForName, resolveExportFilename, stripExtension } from '../lib/utils';
import { Spinner } from './ui';

export function ArtifactButtons({
  name,
  bytes,
  mime,
  className = '',
  draft,
  onDraftChange,
}: {
  name: string;
  bytes: Uint8Array;
  mime?: string;
  className?: string;
  draft?: string;
  onDraftChange?: (value: string) => void;
}) {
  const app = useApp();
  const [saving, setSaving] = useState(false);
  const [localName, setLocalName] = useState('');
  useEffect(() => { setLocalName(''); }, [bytes]);
  const customName = draft ?? localName;
  const filename = resolveExportFilename(customName, stripExtension(name), extensionOf(name));
  const resolvedMime = mime || mimeForName(name);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    app.showBusy('正在保存到手机…', '写入 Download/PDFStudio/ 或浏览器下载目录');
    try {
      const saved = await saveToDevice(filename, bytes, resolvedMime);
      app.toast(`已保存到 ${saved.locationLabel}`, 'success', 3600);
    } catch (error) {
      app.toast(`保存失败：${errorMessage(error)}`, 'error', 4400);
    } finally {
      app.hideBusy();
      setSaving(false);
    }
  };

  const share = async () => {
    try {
      await shareBytes(filename, bytes, resolvedMime);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        app.toast(`无法调起系统分享：${errorMessage(error)}`, 'error', 4200);
      }
    }
  };

  return (
    <div className={`artifact-buttons ${className}`}>
      <ExportNameField rename value={customName} onChange={onDraftChange ?? setLocalName} placeholder={name} />
      <button type="button" className="btn btn-soft" onClick={save} disabled={saving}>
        {saving ? <Spinner size={17} /> : <Download size={18} />}保存到手机
      </button>
      <button type="button" className="btn btn-soft" onClick={share} disabled={saving}><Share2 size={18} />系统分享</button>
    </div>
  );
}
