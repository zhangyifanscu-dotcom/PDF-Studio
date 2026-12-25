import { useEffect, useState, type ComponentType } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CircleHelp,
  FileImage,
  FileText,
  Grid2X2,
  History,
  Image,
  Info,
  LayoutGrid,
  Menu,
  MessageCircleMore,
  Presentation,
  ScanText,
  ShieldCheck,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react';
import { PAGE_META, useApp, type PageKey } from '../state';
import { Spinner } from './ui';

interface NavDefinition {
  key: PageKey;
  label: string;
  description: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number }>;
  group: string;
}

export const PAGE_NAV: NavDefinition[] = [
  { key: 'reader', label: 'PDF 阅读器', description: '打开阅读 · 全屏专注 · 搜索', icon: BookOpen, group: '阅读' },
  { key: 'convert', label: '转换工作台', description: '图片、长图、Word、PPT', icon: Grid2X2, group: '转换' },
  { key: 'images', label: '图片合成 PDF', description: '多图排序 · 白底透明 · A4', icon: Image, group: '转换' },
  { key: 'word', label: 'Word 互转', description: 'PDF → DOCX · Word → PDF 转发', icon: FileText, group: '转换' },
  { key: 'ppt', label: 'PPT 演示文稿', description: '图片高保真 / 文本提取', icon: Presentation, group: '转换' },
  { key: 'long', label: 'PDF 转长图', description: '超长内容自动优化与分段', icon: FileImage, group: '转换' },
  { key: 'extract', label: '文字提取与 OCR', description: 'PDF 文字 · 扫描件 OCR', icon: ScanText, group: '智能' },
  { key: 'ai', label: 'AI 文档助手', description: '总结 · 长文汇总 · 多轮问答', icon: Sparkles, group: '智能' },
  { key: 'history', label: '转换记录', description: '最近任务保存在本机', icon: History, group: '更多' },
  { key: 'about', label: '关于软件', description: '作者 · 教程 · GitHub 更新', icon: Info, group: '更多' },
];

const BOTTOM_TABS: Array<{ key: PageKey; label: string; icon: ComponentType<{ size?: number }>; activeOn: PageKey[] }> = [
  { key: 'reader', label: '阅读', icon: BookOpen, activeOn: ['reader'] },
  { key: 'convert', label: '转换', icon: LayoutGrid, activeOn: ['convert', 'images', 'word', 'ppt', 'long'] },
  { key: 'extract', label: 'OCR', icon: ScanText, activeOn: ['extract'] },
  { key: 'ai', label: 'AI', icon: Sparkles, activeOn: ['ai'] },
  { key: 'about', label: '我的', icon: UserRound, activeOn: ['about', 'history'] },
];

export function TopBar() {
  const app = useApp();
  const meta = PAGE_META[app.page];
  return (
    <header className="topbar">
      <button type="button" className="brand-button" onClick={() => app.navigate('reader')} aria-label="返回 PDF 阅读器">
        <img src="./brand/pdf_studio_1024.png" alt="" className="brand-icon" width={38} height={38} />
        <span className="topbar-copy">
          <span className="topbar-title">{meta.title}</span>
          <span className="topbar-subtitle">{meta.subtitle}</span>
        </span>
      </button>
      <div className="topbar-actions">
        <button
          type="button"
          className={`icon-button topbar-ai ${app.page === 'ai' ? 'is-active' : ''}`}
          onClick={() => app.navigate('ai')}
          aria-label="打开 AI 文档助手"
        >
          <Sparkles size={20} />
        </button>
        <button type="button" className="icon-button" onClick={() => app.setDrawerOpen(true)} aria-label="打开功能导航">
          <Menu size={22} />
        </button>
      </div>
    </header>
  );
}

export function BottomNav() {
  const app = useApp();
  return (
    <nav className="bottom-nav" aria-label="底部主导航">
      {BOTTOM_TABS.map((tab) => {
        const Icon = tab.icon;
        const active = tab.activeOn.includes(app.page);
        return (
          <button
            key={tab.key}
            type="button"
            className={`bottom-tab ${active ? 'is-active' : ''}`}
            onClick={() => app.navigate(tab.key)}
            aria-current={active ? 'page' : undefined}
          >
            <span className="bottom-tab-icon"><Icon size={21} /></span>
            <span>{tab.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

export function Drawer() {
  const app = useApp();
  const groups = ['阅读', '转换', '智能', '更多'];
  return (
    <div className={`drawer-layer ${app.drawerOpen ? 'is-open' : ''}`} aria-hidden={!app.drawerOpen}>
      <button type="button" className="drawer-backdrop" onClick={() => app.setDrawerOpen(false)} aria-label="关闭导航" tabIndex={app.drawerOpen ? 0 : -1} />
      <aside className="drawer-panel" aria-label="全部功能">
        <div className="drawer-head">
          <div className="drawer-brand">
            <img src="./brand/pdf_studio_1024.png" alt="" width={44} height={44} />
            <div>
              <strong>PDF Studio</strong>
              <span>随身 PDF 工作台</span>
            </div>
          </div>
          <button type="button" className="icon-button drawer-close" onClick={() => app.setDrawerOpen(false)} aria-label="关闭导航"><X size={20} /></button>
        </div>
        <div className="drawer-scroll">
          {groups.map((group) => (
            <section key={group} className="drawer-group">
              <div className="drawer-group-title">{group}</div>
              {PAGE_NAV.filter((item) => item.group === group).map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`drawer-item ${app.page === item.key ? 'is-active' : ''}`}
                    onClick={() => app.navigate(item.key)}
                    tabIndex={app.drawerOpen ? 0 : -1}
                  >
                    <span className="drawer-item-icon"><Icon size={19} /></span>
                    <span className="drawer-item-copy"><b>{item.label}</b><small>{item.description}</small></span>
                    <ArrowRight size={16} className="drawer-item-arrow" />
                  </button>
                );
              })}
            </section>
          ))}
        </div>
        <div className="drawer-foot">v1.0.1 · by Yifan Zhang &amp; Gemini Neon</div>
      </aside>
    </div>
  );
}

interface OnboardingStep {
  eyebrow: string;
  title: string;
  description: string;
  points: string[];
  icon: ComponentType<{ size?: number }>;
  tone: string;
}

const ONBOARDING_STEPS: OnboardingStep[] = [
  {
    eyebrow: '欢迎来到 PDF Studio',
    title: '你的随身本地 PDF 工作台',
    description: '由 Yifan Zhang 与 Gemini Neon 打造。阅读、转换与 OCR 都在手机上完成，不需要上传文档。',
    points: ['文件仅在本机处理', '支持从其他 App“打开方式”接收 PDF', '首次教程只自动出现这一次'],
    icon: ShieldCheck,
    tone: 'blue',
  },
  {
    eyebrow: '第 2 步 · 阅读',
    title: '打开 PDF，专注阅读',
    description: '点击“选择 PDF”浏览本机文件。缩放、适应宽度或整页、旋转、主题、缩略图、目录大纲与全文搜索都在阅读页完成。还可以进入全屏阅读，或一键收起菜单，把屏幕留给页面。',
    points: ['全屏阅读与一键收起菜单', '白纸 / 护眼 / 暗色三种主题', '搜索命中页会高亮关键词'],
    icon: BookOpen,
    tone: 'teal',
  },
  {
    eyebrow: '第 3 步 · 转换',
    title: '图片、长图与 Office 文档',
    description: '多张图片合成 PDF、PDF 转长图、PDF 转 Word/PPT 都可以在手机上生成。扫描件可用 OCR 识别文字。',
    points: ['超长内容会自动优化清晰度或分段导出', 'Word/PPT 生成后保存到 Download/PDFStudio', 'Office 转 PDF 可选局域网电脑端协助'],
    icon: Grid2X2,
    tone: 'amber',
  },
  {
    eyebrow: '第 4 步 · AI 与更新',
    title: '带页码引用的文档助手',
    description: '在 AI 设置中填入自己的兼容 API Key，即可使用 4 套总结模板与多轮问答。点击 [第N页] 直接回到原文。',
    points: ['长文档自动分段提炼再汇总', '多轮问答与 Markdown 导出', '关于页可检查 GitHub 上的新版本 APK'],
    icon: Sparkles,
    tone: 'violet',
  },
];

export function Onboarding() {
  const app = useApp();
  const [step, setStep] = useState(0);
  const open = app.onboardingOpen;
  const current = ONBOARDING_STEPS[step];
  const Icon = current.icon;

  useEffect(() => {
    if (open) setStep(0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') app.completeOnboarding();
      if (event.key === 'ArrowRight') setStep((value) => Math.min(ONBOARDING_STEPS.length - 1, value + 1));
      if (event.key === 'ArrowLeft') setStep((value) => Math.max(0, value - 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, app]);

  if (!open) return null;
  const last = step === ONBOARDING_STEPS.length - 1;
  return (
    <div className="onboarding-backdrop" role="dialog" aria-modal="true" aria-label="PDF Studio 四步入门教程">
      <section className="onboarding-card">
        <button type="button" className="onboarding-skip" onClick={app.completeOnboarding}>跳过教程</button>
        <div className={`onboarding-illustration tone-${current.tone}`}>
          <div className="onboarding-orbit orbit-one" />
          <div className="onboarding-orbit orbit-two" />
          <div className="onboarding-icon"><Icon size={54} /></div>
          <div className="onboarding-float-chip chip-a">{step === 0 ? '本机处理' : step === 1 ? '全屏阅读' : step === 2 ? 'OCR 识别' : '[第N页] 可点击'}</div>
          <div className="onboarding-float-chip chip-b">{step === 0 ? 'v1.0.1' : step === 1 ? '搜索高亮' : step === 2 ? '一键导出' : '4 套总结模板'}</div>
        </div>
        <div className="onboarding-content">
          <span className="eyebrow">{current.eyebrow}</span>
          <h2>{current.title}</h2>
          <p>{current.description}</p>
          <ul className="onboarding-points">
            {current.points.map((point) => <li key={point}><span className="check-dot">✓</span>{point}</li>)}
          </ul>
        </div>
        <div className="onboarding-dots" role="tablist" aria-label="教程步骤">
          {ONBOARDING_STEPS.map((item, index) => (
            <button
              key={item.eyebrow}
              type="button"
              role="tab"
              aria-selected={index === step}
              aria-label={`第 ${index + 1} 步`}
              className={index === step ? 'is-active' : index < step ? 'is-done' : ''}
              onClick={() => setStep(index)}
            />
          ))}
        </div>
        <div className="onboarding-actions">
          <button type="button" className="btn btn-ghost" onClick={() => setStep((value) => Math.max(0, value - 1))} disabled={step === 0}>
            <ArrowLeft size={17} />上一步
          </button>
          <span className="onboarding-count">{step + 1} / {ONBOARDING_STEPS.length}</span>
          {last ? (
            <button type="button" className="btn btn-primary" onClick={app.completeOnboarding}>
              开始使用 <ArrowRight size={17} />
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={() => setStep((value) => Math.min(ONBOARDING_STEPS.length - 1, value + 1))}>
              下一步 <ArrowRight size={17} />
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

export function FeedbackLayers() {
  const app = useApp();
  const toast = app.toastState;
  return (
    <>
      {toast ? (
        <div className={`toast toast-${toast.type}`} role="status" aria-live="polite">
          {toast.message}
        </div>
      ) : null}
      {app.busy ? (
        <div className="busy-backdrop" role="alertdialog" aria-modal="true" aria-label={app.busy.title} aria-busy="true">
          <div className="busy-card">
            <div className="busy-spinner"><Spinner size={30} /></div>
            <strong>{app.busy.title}</strong>
            <p>{app.busy.detail}</p>
            <div className="busy-sheen" aria-hidden="true" />
          </div>
        </div>
      ) : null}
    </>
  );
}

export const ShellIcons = { CircleHelp, FileImage, MessageCircleMore, Sparkles };
