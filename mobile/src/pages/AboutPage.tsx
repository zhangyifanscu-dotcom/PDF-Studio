import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ClipboardCopy,
  Download,
  ExternalLink,
  Github,
  GraduationCap,
  HeartHandshake,
  Info,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  UserRound,
} from 'lucide-react';
import { useApp } from '../state';
import { InlineNotice, Pill, Spinner, Toggle } from '../components/ui';
import { MarkdownView } from '../components/MarkdownView';
import { copyToClipboard, githubFetch, installUpdateAsset, openExternalUrl } from '../lib/native';
import {
  APP_VERSION,
  GITHUB_REPOSITORY,
  checkForUpdate,
  type UpdateCheckResult,
} from '../lib/updater';
import { loadUpdateSettings, saveUpdateSettings } from '../lib/storage';
import { errorMessage, formatBytes } from '../lib/utils';

function versionLabel(version: string): string {
  return version.replace(/^v/i, '');
}

function publishedLabel(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}

export default function AboutPage() {
  const app = useApp();
  const [autoCheck, setAutoCheck] = useState(false);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState('');
  const [lastCheckedAt, setLastCheckedAt] = useState<Date | null>(null);
  const autoRunRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function runUpdateCheck(silent = false) {
    if (checking) return;
    setChecking(true);
    setUpdateError('');
    try {
      const checked = await checkForUpdate({ currentVersion: APP_VERSION, fetcher: githubFetch });
      if (!mountedRef.current) return;
      setResult(checked);
      setLastCheckedAt(new Date());
      if (!silent) {
        app.toast(checked.hasUpdate ? `发现新版本 v${checked.latestVersion}` : `当前已是最新版本 v${versionLabel(APP_VERSION)}`, checked.hasUpdate ? 'success' : 'info', 2800);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const message = errorMessage(error);
      setUpdateError(message);
      if (!silent) app.toast(message, 'error', 5200);
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    loadUpdateSettings()
      .then((value) => {
        if (cancelled) return;
        setAutoCheck(value.autoCheck);
        setSettingsLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setSettingsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!settingsLoaded || !autoCheck || autoRunRef.current) return;
    autoRunRef.current = true;
    void runUpdateCheck(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCheck, settingsLoaded]);

  const changeAutoCheck = async (next: boolean) => {
    setAutoCheck(next);
    try {
      await saveUpdateSettings({ autoCheck: next });
      app.toast(next ? '已开启启动时自动检查更新（仅查询 GitHub 发布页）' : '已关闭自动检查更新', 'info', 2800);
    } catch (error) {
      setAutoCheck(!next);
      app.toast(`保存更新设置失败：${errorMessage(error)}`, 'error', 3600);
    }
  };

  const copyWechat = async () => {
    try {
      await copyToClipboard('zhangyifan5045');
      app.toast('微信号 zhangyifan5045 已复制到系统剪贴板', 'success', 2600);
    } catch (error) {
      app.toast(`复制失败：${errorMessage(error)}`, 'error', 3600);
    }
  };

  const downloadUpdate = async () => {
    if (!result?.asset || installing) return;
    setInstalling(true);
    app.showBusy('正在下载更新 APK…', '从 GitHub Releases 直接下载，完成后会打开 Android 系统安装界面');
    try {
      const outcome = await installUpdateAsset(result.asset);
      if (outcome.mode === 'browser') app.toast('已在新标签页打开 APK 下载链接', 'info', 3000);
      else app.toast('下载任务已发出；若出现系统安装界面，请按提示确认更新', 'success', 4200);
    } catch (error) {
      app.toast(`下载或启动安装失败：${errorMessage(error)}`, 'error', 5600);
    } finally {
      app.hideBusy();
      setInstalling(false);
    }
  };

  const openRelease = async () => {
    if (!result) return;
    try {
      await openExternalUrl(result.release.htmlUrl);
    } catch (error) {
      app.toast(`无法打开浏览器：${errorMessage(error)}`, 'error', 3600);
    }
  };

  const openGitHub = async () => {
    try {
      await openExternalUrl(`https://github.com/${GITHUB_REPOSITORY}`);
    } catch (error) {
      app.toast(`无法打开浏览器：${errorMessage(error)}`, 'error', 3600);
    }
  };

  return (
    <div className="tool-page about-page">
      <section className="about-hero">
        <div className="about-logo-glow" />
        <img src="./brand/pdf_studio_1024.png" alt="PDF Studio 应用图标" className="about-logo" width={104} height={104} />
        <span className="eyebrow light">PDF STUDIO · ANDROID</span>
        <h1>PDF Studio</h1>
        <p>全能 PDF 转换与阅读器</p>
        <div className="about-version-row">
          <Pill tone="blue">v{APP_VERSION}</Pill>
          <Pill tone="teal">Android 版</Pill>
        </div>
      </section>

      <section className="about-card card">
        <div className="about-section-head">
          <span className="about-section-icon tone-blue"><UserRound size={21} /></span>
          <div><span className="eyebrow">THE TEAM</span><h2>作者与创作伙伴</h2></div>
        </div>
        <div className="author-list">
          <div className="author-row">
            <span className="author-avatar">YZ</span>
            <div><b>Yifan Zhang</b><span>作者 · 产品与设计</span></div>
            <Pill tone="blue">Creator</Pill>
          </div>
          <div className="author-row">
            <span className="author-avatar teal"><Sparkles size={21} /></span>
            <div><b>Gemini Neon</b><span>联合创作者 · 工程与体验协作</span></div>
            <Pill tone="teal">Co-creator</Pill>
          </div>
        </div>
        <div className="wechat-row">
          <span className="wechat-icon"><HeartHandshake size={21} /></span>
          <div className="wechat-copy"><span>联系作者 · 微信</span><b>zhangyifan5045</b></div>
          <button type="button" className="btn btn-primary btn-sm" onClick={copyWechat}><ClipboardCopy size={16} />一键复制</button>
        </div>
        <p className="about-small-note">遇到问题或有建议？欢迎通过微信交流。微信号只会复制到系统剪贴板，应用不会自动添加或发送任何消息。</p>
      </section>

      <section className="about-card card">
        <div className="about-section-head">
          <span className="about-section-icon tone-teal"><GraduationCap size={21} /></span>
          <div><span className="eyebrow">GET STARTED</span><h2>4 步入门教程</h2></div>
        </div>
        <p className="about-section-desc">第一次启动时会自动展示，之后可随时在这里重新查看。</p>
        <div className="onboarding-recap">
          {['欢迎与基本介绍', '阅读 / 缩放 / 搜索', '转换与导出', 'AI 总结与更新'].map((label, index) => (
            <span key={label}><b>{index + 1}</b>{label}</span>
          ))}
        </div>
        <button type="button" className="btn btn-soft btn-block" onClick={app.reopenOnboarding}><BookOpen size={18} />重新查看入门教程</button>
      </section>

      <section className="about-card card" id="update-card">
        <div className="about-section-head">
          <span className="about-section-icon tone-violet"><RefreshCw size={21} /></span>
          <div><span className="eyebrow">CHECK FOR UPDATES</span><h2>检查更新</h2></div>
          <Pill tone="neutral">v{APP_VERSION}</Pill>
        </div>
        <p className="about-section-desc">从 GitHub Releases 检查新版 Android 安装包。</p>
        <Toggle
          checked={autoCheck}
          onChange={(value) => void changeAutoCheck(value)}
          label="启动时自动检查更新"
          hint="默认关闭。开启后仅在启动时检查是否有新版本。"
          disabled={!settingsLoaded || checking || installing}
        />
        <div className="update-check-row">
          <button type="button" className="btn btn-primary" onClick={() => void runUpdateCheck(false)} disabled={checking || installing}>
            {checking ? <Spinner size={17} /> : <RefreshCw size={17} className={checking ? 'spin' : ''} />}
            {checking ? '正在检查…' : '检查更新'}
          </button>
          <span className="update-last-checked">
            {lastCheckedAt ? `上次检查：${lastCheckedAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '尚未检查'}
          </span>
        </div>

        {updateError ? (
          <InlineNotice tone="error" icon={<Info size={18} />}>
            <b>检查更新没有完成</b>
            <p>{updateError}。请确认手机已联网并可访问 GitHub，稍后再试。</p>
          </InlineNotice>
        ) : null}

        {result?.rateLimitedFallback ? (
          <div className="update-fallback-note"><ShieldCheck size={15} /><span>已通过 GitHub 公开页面获取版本信息。</span></div>
        ) : null}

        {result ? (
          result.hasUpdate ? (
            <div className="update-result-card">
              <div className="update-result-head">
                <span className="update-new-icon"><Sparkles size={22} /></span>
                <div>
                  <span className="eyebrow">NEW VERSION AVAILABLE</span>
                  <b>发现新版本 v{result.latestVersion}</b>
                  <span>{result.release.tagName}{result.release.publishedAt ? ` · ${publishedLabel(result.release.publishedAt)}` : ''} · 当前 v{versionLabel(APP_VERSION)}</span>
                </div>
              </div>
              {result.asset ? (
                <div className="update-asset-row">
                  <span className="file-badge apk">APK</span>
                  <div><b title={result.asset.name}>{result.asset.name}</b><span>{result.asset.size ? formatBytes(result.asset.size) : 'Android 安装包'}</span></div>
                </div>
              ) : (
                <InlineNotice tone="warn" icon={<Info size={17} />}><b>Release 中暂未找到 Android APK 资产</b><p>可以打开发布页查看是否仍在构建或上传。</p></InlineNotice>
              )}
              <div className="update-actions">
                {result.asset ? (
                  <button type="button" className="btn btn-primary" onClick={() => void downloadUpdate()} disabled={installing}>
                    {installing ? <Spinner size={17} /> : <Download size={18} />}{installing ? '正在下载…' : '下载并安装 APK'}
                  </button>
                ) : null}
                <button type="button" className="btn btn-soft" onClick={() => void openRelease()}><ExternalLink size={17} />前往 Release 页面</button>
              </div>
              {result.release.notes ? (
                <details className="release-notes">
                  <summary>查看更新说明</summary>
                  <MarkdownView content={result.release.notes} />
                </details>
              ) : null}
              <p className="update-install-tip"><Smartphone size={14} /><span>Android 会在下载完成后打开系统安装器，请按提示确认安装。</span></p>
            </div>
          ) : (
            <div className="update-result-card is-uptodate">
              <span className="update-ok-icon"><CheckCircle2 size={26} /></span>
              <div>
                <b>当前已是最新版本</b>
                <span>最新 Release：v{result.latestVersion} · 当前安装：v{versionLabel(APP_VERSION)}</span>
              </div>
            </div>
          )
        ) : null}

        <div className="update-repo-row">
          <button type="button" className="text-button" onClick={() => void openGitHub()}><Github size={16} />在 GitHub 查看 PDF Studio<ArrowRight size={15} /></button>
          <span>在 GitHub 上查看项目与发布说明。</span>
        </div>
      </section>

      <footer className="about-footer">
        <span>Made with care by Yifan Zhang &amp; Gemini Neon</span>
        <span>PDF Studio v{APP_VERSION} · Android 版</span>
      </footer>
    </div>
  );
}
