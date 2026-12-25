import { useId, useState } from 'react';
import { loadHistory } from '../lib/storage';
import { stripExtension } from '../lib/utils';

export function ExportNameField({ value, onChange, rename = false, placeholder }: {
  value: string;
  onChange: (value: string) => void;
  rename?: boolean;
  placeholder?: string;
}) {
  const id = useId();
  const [recent, setRecent] = useState<string[] | null>(null);
  const toggleRecent = async () => {
    if (recent) return setRecent(null);
    const records = await loadHistory().catch(() => []);
    setRecent([...new Set(records.flatMap(record => record.outputNames).map(stripExtension))].slice(0, 20));
  };
  return (
    <div className="option-field export-name-field">
      <label htmlFor={id}>{rename ? '保存或分享时重命名' : '自定义导出文件名（可选）'}</label>
      <div className="export-name-row">
        <input id={id} type="text" value={value} maxLength={120} placeholder={placeholder || '留空自动命名，无需输入后缀'}
          onChange={event => onChange(event.target.value)} />
        <button type="button" className="text-button" aria-expanded={!!recent} onClick={toggleRecent}>历史</button>
      </div>
      {recent && (recent.length ? (
        <select aria-label="复用历史文件名" value="" onChange={event => { onChange(event.target.value); setRecent(null); }}>
          <option disabled value="">选择历史名称</option>
          {recent.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      ) : <small>暂无历史名称</small>)}
    </div>
  );
}
