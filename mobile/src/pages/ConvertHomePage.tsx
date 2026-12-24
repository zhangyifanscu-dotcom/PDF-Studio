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
    description: '多选 JPG / PNG / WebP / BMP / GIF，排序、透明铺白、A4 或原图尺寸。',
    icon: Image,
    tone: 'blue',
  },
  {
    key: 'long' as const,
    title: 'PDF → 长图 JPG',
    description: '单张拼接或逐页导出，超长内容自动优化清晰度与分段。',
    icon: FileImage,
    tone: 'teal',
  },
  {
    key: 'word' as const,
    title: 'PDF ⇄ Word',
    description: 'PDF 生成带页面快照的 DOCX；DOCX 转 PDF 可选局域网电脑端协助。',
    icon: FileText,
    tone: 'violet',
  },
  {
    key: 'ppt' as const,
    title: 'PDF ⇄ PPT',
    description: '高保真图片或可编辑文字模式生成 PPTX；PPT 转 PDF 可选局域网转发。',
    icon: Presentation,
    tone: 'amber',
  },
  {
    key: 'extract' as const,
    title: '文字提取与 OCR',
    description: '电子版 PDF 一键取全文；扫描件与图片支持中文 OCR 识别。',
    icon: ScanText,
    tone: 'rose',
  },
  {
    key: 'ai' as const,
    title: 'AI 总结与问答',
    description: '4 套模板、长文分段汇总、带 [第N页] 引用的多轮问答，由你配置的 API 提供。',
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
          <h1>一个 App，搞定 PDF 的阅读与转换</h1>
          <p>阅读、转换、OCR 与 AI 助手一个 App 全部搞定。常用工具都在手边，处理 PDF 更轻松。</p>
          <div className="convert-hero-actions">
            <button type="button" className="btn btn-white" onClick={() => app.navigate('reader')}><BookOpen size={18} />打开 PDF 阅读</button>
            {app.pdfDoc ? (
              <button type="button" className="btn btn-glass" onClick={() => app.navigate('long')}><FileImage size={18} />把当前 PDF 转长图</button>
            ) : (
              <button type="button" className="btn btn-glass" onClick={() => app.navigate('images')}><Image size={18} />从图片合成 PDF</button>
            )}
          </div>
        </div>
        <div className="convert-hero-badges" aria-hidden="true">
          <div className="hero-badge-card"><BookOpen size={19} /><span><b>沉浸阅读</b><small>全屏模式 · 一键收起菜单</small></span></div>
          <div className="hero-badge-card"><FileImage size={19} /><span><b>常用转换</b><small>图片 / 长图 / Word / PPT</small></span></div>
          <div className="hero-badge-card"><Sparkles size={19} /><span><b>AI 助手</b><small>总结与问答，可随时不用</small></span></div>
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
