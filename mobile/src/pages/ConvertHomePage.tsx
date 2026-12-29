import {
  ArrowRight,
  BookOpen,
  ChevronRight,
  FileImage,
  FileText,
  History,
  Image,
  Presentation,
  ScanText,
  Sparkles,
} from 'lucide-react';
import { useApp } from '../state';

const CONVERTERS = [
  {
    key: 'images' as const,
    title: '图片 → PDF',
    description: '排列图片，选择原图尺寸或 A4。',
    icon: Image,
    tone: 'blue',
  },
  {
    key: 'long' as const,
    title: 'PDF → 长图 JPG',
    description: '拼接长图或逐页导出 JPG。',
    icon: FileImage,
    tone: 'teal',
  },
  {
    key: 'word' as const,
    title: 'PDF ⇄ Word',
    description: '导出 DOCX，Word 转 PDF 需电脑协助。',
    icon: FileText,
    tone: 'violet',
  },
  {
    key: 'ppt' as const,
    title: 'PDF ⇄ PPT',
    description: '导出 PPTX，PPT 转 PDF 需电脑协助。',
    icon: Presentation,
    tone: 'amber',
  },
  {
    key: 'extract' as const,
    title: '文字提取与 OCR',
    description: '提取 PDF 或图片文字。',
    icon: ScanText,
    tone: 'rose',
  },
  {
    key: 'ai' as const,
    title: 'AI 总结与问答',
    description: '生成总结，点击页码查看原文。',
    icon: Sparkles,
    tone: 'indigo',
  },
];

export default function ConvertHomePage() {
  const app = useApp();
  return (
    <div className="convert-home">
      <section className="convert-hero">
        <div className="convert-hero-copy">
          <span className="eyebrow light"><Sparkles size={14} /> PDF TOOLBOX</span>
          <h1>文档工具</h1>
          <p>选择文件开始阅读或转换。</p>
          <div className="convert-hero-actions">
            <button type="button" className="btn btn-white" onClick={() => app.navigate('reader')}><BookOpen size={18} />打开 PDF 阅读</button>
            {app.pdfDoc ? (
              <button type="button" className="btn btn-glass" onClick={() => app.navigate('long')}><FileImage size={18} />导出长图</button>
            ) : (
              <button type="button" className="btn btn-glass" onClick={() => app.navigate('images')}><Image size={18} />图片合 PDF</button>
            )}
          </div>
        </div>
        <div className="convert-hero-badges" aria-hidden="true">
          <div className="hero-badge-card"><BookOpen size={19} /><span><b>沉浸阅读</b><small>全屏与搜索</small></span></div>
          <div className="hero-badge-card"><FileImage size={19} /><span><b>常用转换</b><small>图片 / 长图 / Word / PPT</small></span></div>
          <div className="hero-badge-card"><Sparkles size={19} /><span><b>AI 助手</b><small>总结与问答</small></span></div>
        </div>
      </section>

      <div className="section-heading">
        <div><span className="eyebrow">TOOLBOX</span><h2>选择一个转换工具</h2></div>
        <button type="button" className="text-button" onClick={() => app.navigate('history')}><History size={16} />转换记录<ChevronRight size={15} /></button>
      </div>

      <div className="converter-grid">
        {CONVERTERS.map((item) => {
          const Icon = item.icon;
          return (
            <button key={item.key} type="button" className="converter-card card" onClick={() => app.navigate(item.key, item.key === 'word' ? 'pdf2word' : item.key === 'ppt' ? 'pdf2ppt' : null)}>
              <span className={`converter-icon tone-${item.tone}`}><Icon size={25} /></span>
              <span className="converter-card-copy">
                <span className="converter-card-top"><b>{item.title}</b></span>
                <small>{item.description}</small>
              </span>
              <ArrowRight size={19} className="converter-arrow" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
