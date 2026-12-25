import { ExportNameField } from '../components/ExportNameField';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  BookOpen,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  LoaderCircle,
  MessageCircle,
  RefreshCw,
  Save,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  TriangleAlert,
} from 'lucide-react';
import { useApp } from '../state';
import { PdfSourceCard } from '../components/PdfSourceCard';
import { MarkdownView } from '../components/MarkdownView';
import { InlineNotice, Modal, Pill, Spinner } from '../components/ui';
import {
  AI_PRESETS,
  SUMMARY_MODES,
  buildAiMarkdown,
  getAiPreset,
  getSummaryMode,
  normalizeAiSettings,
  runChat,
  runSummary,
  validateAiSettings,
  type AiSettings,
  type ChatMessage,
} from '../lib/ai';
import type { ExtractedPage } from '../lib/pdfEngine';
import { copyToClipboard, saveToDevice } from '../lib/native';
import { APP_VERSION } from '../lib/updater';
import { errorMessage, resolveExportFilename, stripExtension } from '../lib/utils';
import { loadAiSettings, safeAddHistory, saveAiSettings } from '../lib/storage';

interface ChatItem {
  role: 'user' | 'assistant';
  content: string;
  failed?: boolean;
}

function completedChatPairs(chats: ChatItem[]): Array<{ question: string; answer: string }> {
  const pairs: Array<{ question: string; answer: string }> = [];
  for (let index = 0; index < chats.length - 1; index += 1) {
    const current = chats[index];
    const next = chats[index + 1];
    if (current.role === 'user' && next.role === 'assistant' && !next.failed && next.content.trim()) {
      pairs.push({ question: current.content, answer: next.content });
    }
  }
  return pairs;
}

const SHORT_DESCRIPTIONS: Record<string, string> = {
  summary: '主题概述 · 关键要点 · 结论建议',
  outline: '分层章节大纲 · 章节来源页码',
  contract: '主体标的 · 权责条款 · 风险缺失',
  paper: '研究问题 · 方法 · 发现 · 局限',
};

export default function AiPage() {
  const app = useApp();
  const [outputName, setOutputName] = useState('');
  const { pdfDoc, getAllTexts, hasTextOverride } = app;

  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [draft, setDraft] = useState<AiSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [settingsSaving, setSettingsSaving] = useState(false);

  const [textPages, setTextPages] = useState<ExtractedPage[] | null>(null);
  const [loadingText, setLoadingText] = useState(false);
  const [textProgress, setTextProgress] = useState({ done: 0, total: 0 });
  const [hasOcrText, setHasOcrText] = useState(false);
  const [summaryMode, setSummaryMode] = useState('summary');
  const [summaryText, setSummaryText] = useState('');
  const [summaryStatus, setSummaryStatus] = useState('');
  const [summaryChunks, setSummaryChunks] = useState(0);
  const [summaryRunning, setSummaryRunning] = useState(false);
  const summaryAbortRef = useRef<AbortController | null>(null);

  const [chats, setChats] = useState<ChatItem[]>([]);
  const [question, setQuestion] = useState('');
  const [chatStatus, setChatStatus] = useState('');
  const [chatRunning, setChatRunning] = useState(false);
  const chatAbortRef = useRef<AbortController | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadAiSettings()
      .then((value) => {
        if (!cancelled) setSettings(value);
      })
      .catch(() => {
        if (!cancelled) setSettings(normalizeAiSettings(null));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      summaryAbortRef.current?.abort();
      chatAbortRef.current?.abort();
    };
  }, []);

  // 打开文档或在 OCR 后回到本页时，重新读取当前文本（包含离线 OCR 覆盖）。
  useEffect(() => {
    summaryAbortRef.current?.abort();
    chatAbortRef.current?.abort();
    setSummaryRunning(false);
    setChatRunning(false);
    setSummaryText('');
    setSummaryStatus('');
    setSummaryChunks(0);
    setChats([]);
    setQuestion('');
    setChatStatus('');
    setHasOcrText(false);
    setTextPages(null);
    if (!pdfDoc) {
      setLoadingText(false);
      return;
    }
    let cancelled = false;
    setLoadingText(true);
    setTextProgress({ done: 0, total: pdfDoc.numPages });
    getAllTexts(undefined, (done, total) => {
      if (!cancelled) setTextProgress({ done, total });
    })
      .then((pages) => {
        if (cancelled) return;
        setTextPages(pages);
        setHasOcrText(pages.some((page) => page.text.trim() && hasTextOverride(page.page)));
      })
      .catch((error) => {
        if (cancelled) return;
        app.toast(`读取文档文本失败：${errorMessage(error)}`, 'error', 4800);
        setTextPages([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingText(false);
      });
    return () => {
      cancelled = true;
    };
  }, [getAllTexts, hasTextOverride, pdfDoc, app.toast]);

  useEffect(() => {
    const node = chatScrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [chats, chatRunning]);

  const hasText = Boolean(textPages?.some((page) => page.text.trim()));
  const textChars = useMemo(() => (textPages || []).reduce((sum, page) => sum + page.text.length, 0), [textPages]);
  const currentMode = getSummaryMode(summaryMode);
  const preset = settings ? getAiPreset(settings.preset) : null;
  const missingKey = Boolean(settings && preset?.requiresApiKey && !settings.apiKey.trim());
  const chatPairs = useMemo(() => completedChatPairs(chats), [chats]);
  const hasExportable = Boolean(summaryText.trim() || chatPairs.length);

  const openSettings = () => {
    if (!settings) return;
    setDraft({ ...settings });
    setSettingsError('');
    setShowKey(false);
    setSettingsOpen(true);
  };

  const patchDraft = (patch: Partial<AiSettings>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };

  const changePreset = (presetId: string) => {
    const next = getAiPreset(presetId);
    setDraft((current) => {
      if (!current) return current;
      if (presetId === 'custom') return { ...current, preset: 'custom' };
      return { ...current, preset: presetId, baseUrl: next.baseUrl, model: next.defaultModel };
    });
    setSettingsError('');
  };

  const saveSettings = async () => {
    if (!draft || settingsSaving) return;
    setSettingsError('');
    const normalized = normalizeAiSettings(draft);
    try {
      validateAiSettings(normalized);
    } catch (error) {
      setSettingsError(errorMessage(error));
      return;
    }
    setSettingsSaving(true);
    try {
      await saveAiSettings(normalized);
      setSettings(normalized);
      setSettingsOpen(false);
      app.toast('AI 设置已保存到本机', 'success', 2600);
    } catch (error) {
      setSettingsError(`保存设置失败：${errorMessage(error)}`);
    } finally {
      setSettingsSaving(false);
    }
  };

  const ensureBusinessReady = (): boolean => {
    if (!settings) {
      app.toast('AI 设置仍在读取，请稍等', 'info');
      return false;
    }
    try {
      validateAiSettings(settings);
      return true;
    } catch (error) {
      const message = errorMessage(error);
      app.toast(message, 'warn', 3800);
      setDraft({ ...settings });
      setSettingsError(message);
      setSettingsOpen(true);
      return false;
    }
  };

  const startSummary = async () => {
    if (!hasText || !textPages) {
      app.toast('当前 PDF 没有可总结的文本。请先到“文字提取与 OCR”运行 OCR 识别。', 'warn', 4600);
      return;
    }
    if (summaryRunning || chatRunning) return;
    if (!ensureBusinessReady() || !settings) return;
    const controller = new AbortController();
    summaryAbortRef.current = controller;
    setSummaryRunning(true);
    setSummaryText('');
    setSummaryChunks(0);
    setSummaryStatus('正在准备文档总结…');
    let finalText = '';
    try {
      const result = await runSummary({
        pages: textPages,
        settings,
        modeId: summaryMode,
        onDelta: (_delta, fullText) => {
          finalText = fullText;
          setSummaryText(fullText);
        },
        onStatus: setSummaryStatus,
        signal: controller.signal,
      });
      finalText = result.text;
      setSummaryText(result.text);
      setSummaryChunks(result.chunks);
      setSummaryStatus(result.chunks > 1 ? `已完成 · 长文档 ${result.chunks} 段分段提炼并汇总` : '已完成 · 单段总结');
      app.toast(`${currentMode.label}总结已生成`, 'success', 2600);
      safeAddHistory({
        operation: 'ai-summary',
        label: `AI 文档总结 · ${currentMode.label}`,
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: [],
        outputCount: 0,
        detail: `${textPages.length} 页 · ${textChars.toLocaleString()} 字符 · ${result.chunks > 1 ? `${result.chunks} 段汇总` : '单段生成'} · ${preset?.name || settings.preset} / ${settings.model}`,
        params: { mode: summaryMode, chunks: result.chunks, chars: textChars, provider: settings.preset, model: settings.model },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        if (!finalText) setSummaryStatus('已停止生成');
        else setSummaryStatus('已停止生成 · 已保留已输出内容');
      } else {
        const message = errorMessage(error);
        setSummaryStatus(`生成失败：${message}`);
        app.toast(message, 'error', 5200);
      }
    } finally {
      setSummaryRunning(false);
      summaryAbortRef.current = null;
    }
  };

  const stopSummary = () => {
    summaryAbortRef.current?.abort();
  };

  const sendQuestion = async () => {
    const clean = question.trim();
    if (!clean) return;
    if (!hasText || !textPages) {
      app.toast('当前 PDF 没有可用于问答的文本。请先到“文字提取与 OCR”运行 OCR 识别。', 'warn', 4600);
      return;
    }
    if (chatRunning || summaryRunning) return;
    if (!ensureBusinessReady() || !settings) return;
    const requestHistory: Array<{ role: 'user' | 'assistant'; content: string }> = chats
      .filter((item) => !item.failed && item.content.trim())
      .map((item) => ({ role: item.role, content: item.content }));
    const controller = new AbortController();
    chatAbortRef.current = controller;
    setChatRunning(true);
    setChatStatus('正在结合文档内容回答…');
    setQuestion('');
    setChats((current) => [...current, { role: 'user', content: clean }, { role: 'assistant', content: '' }]);
    let finalText = '';
    try {
      const answer = await runChat({
        pages: textPages,
        question: clean,
        history: requestHistory,
        settings,
        summary: summaryText || undefined,
        onDelta: (_delta, fullText) => {
          finalText = fullText;
          setChats((current) => {
            const next = [...current];
            for (let index = next.length - 1; index >= 0; index -= 1) {
              if (next[index].role === 'assistant') {
                next[index] = { ...next[index], content: fullText };
                break;
              }
            }
            return next;
          });
        },
        onStatus: setChatStatus,
        signal: controller.signal,
      });
      finalText = answer;
      setChats((current) => {
        const next = [...current];
        for (let index = next.length - 1; index >= 0; index -= 1) {
          if (next[index].role === 'assistant') {
            next[index] = { ...next[index], content: answer };
            break;
          }
        }
        return next;
      });
      setChatStatus('');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        const kept = finalText || '（已停止生成）';
        setChats((current) => {
          const next = [...current];
          for (let index = next.length - 1; index >= 0; index -= 1) {
            if (next[index].role === 'assistant') {
              next[index] = { ...next[index], content: kept, failed: !finalText };
              break;
            }
          }
          return next;
        });
        setChatStatus('已停止生成');
      } else {
        const message = errorMessage(error);
        setChats((current) => {
          const next = [...current];
          for (let index = next.length - 1; index >= 0; index -= 1) {
            if (next[index].role === 'assistant') {
              next[index] = { ...next[index], content: `回答失败：${message}`, failed: true };
              break;
            }
          }
          return next;
        });
        setChatStatus(`回答失败：${message}`);
        app.toast(message, 'error', 5200);
      }
    } finally {
      setChatRunning(false);
      chatAbortRef.current = null;
    }
  };

  const stopChat = () => {
    chatAbortRef.current?.abort();
  };

  const submitQuestion = (event: FormEvent) => {
    event.preventDefault();
    void sendQuestion();
  };

  const copySummary = async () => {
    if (!summaryText.trim()) return;
    try {
      await copyToClipboard(summaryText);
      app.toast('已复制总结到系统剪贴板', 'success', 2400);
    } catch (error) {
      app.toast(`复制失败：${errorMessage(error)}`, 'error', 3600);
    }
  };

  const exportNotes = async () => {
    if (!hasExportable) return;
    const markdown = buildAiMarkdown({
      documentName: app.fileName || 'document.pdf',
      currentVersion: APP_VERSION,
      summaries: summaryText.trim() ? [{ title: `${currentMode.label} · 文档总结`, modeLabel: currentMode.label, content: summaryText }] : [],
      chats: chatPairs,
    });
    const name = resolveExportFilename(outputName, `${stripExtension(app.fileName || 'document')}-AI笔记`, 'md');
    const bytes = new TextEncoder().encode(markdown);
    app.showBusy('正在导出 AI 笔记…', `保存 Markdown 到 Download/PDFStudio/（不包含 API Key）`);
    try {
      const saved = await saveToDevice(name, bytes, 'text/markdown');
      app.toast(`已导出 ${name} → ${saved.locationLabel}`, 'success', 3600);
      safeAddHistory({
        operation: 'ai-export',
        label: 'AI 文档笔记导出',
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: [name],
        outputCount: 1,
        sizeBytes: bytes.byteLength,
        detail: `Markdown · 总结 ${summaryText.trim() ? 1 : 0} 份 · 问答 ${chatPairs.length} 轮`,
        params: { summaries: summaryText.trim() ? 1 : 0, chats: chatPairs.length },
        status: 'success',
      }).catch(() => undefined);
    } catch (error) {
      app.toast(`导出失败：${errorMessage(error)}`, 'error', 4600);
    } finally {
      app.hideBusy();
    }
  };

  return (
    <div className="tool-page ai-page">
      <section className="ai-provider-card card">
        <span className="ai-provider-icon"><Sparkles size={23} /></span>
        <div className="ai-provider-copy">
          <b>{settings ? getAiPreset(settings.preset).name : '正在读取 AI 设置…'}</b>
          <span>
            {settings ? (
              <>{settings.model || '未设置模型'} · {missingKey ? '尚未填写 API Key' : 'OpenAI 兼容协议 · 本机保存设置'}</>
            ) : '请稍候'}
          </span>
        </div>
        <button type="button" className="btn btn-soft btn-sm" onClick={openSettings} disabled={!settings}><Settings size={16} />AI 设置</button>
      </section>

      {missingKey ? (
        <InlineNotice tone="warn" icon={<KeyRound size={18} />}>
          <b>还差一步：填写自己的 API Key</b>
          <p>PDF Studio 不内置任何共享 Key。请点右上角“AI 设置”选择 DeepSeek / 通义千问 / 智谱 / Kimi / OpenAI 或自定义兼容接口。<button type="button" className="text-button inline-link" onClick={openSettings}>去配置</button></p>
        </InlineNotice>
      ) : null}

      <PdfSourceCard
        neededLabel="AI 文档助手 · 由你配置的模型提供"
        emptyTitle="选择 PDF，开始总结与问答"
        emptyDescription="AI 只读取当前 PDF 的文本（或你运行 OCR 后写入的文本）。只有点击“生成总结 / 提问”后，才会把必要片段发送给你配置的 API。"
      />

      {pdfDoc ? (
        <section className="ai-doc-status card">
          <span className="file-badge pdf">PDF</span>
          <div className="ai-doc-status-copy">
            <b>{loadingText ? `正在读取第 ${textProgress.done}/${textProgress.total} 页文本…` : `${app.fileName || '当前 PDF'} · ${app.numPages} 页`}</b>
            <span>
              {loadingText
                ? '正在读取 PDF 文本…'
                : `${textChars.toLocaleString()} 个字符 · ${hasOcrText ? '已合并 OCR 文本' : '来自 PDF 文本层'}`}
              {!loadingText && hasOcrText ? <Pill tone="teal">OCR 已写入</Pill> : null}
            </span>
          </div>
          {loadingText ? <Spinner size={20} /> : <CheckCircle2 size={20} className={hasText ? 'text-success' : 'text-muted'} />}
        </section>
      ) : null}

      {pdfDoc && !loadingText && !hasText ? (
        <InlineNotice tone="warn" icon={<TriangleAlert size={18} />}>
          <b>没有读到可用文本，AI 暂时无法总结</b>
          <p>这份 PDF 可能是扫描版。请先到“文字提取与 OCR”运行 OCR 识别；识别结果会自动写入当前文档并用于这里。 <button type="button" className="text-button inline-link" onClick={() => app.navigate('extract')}>去运行 OCR 识别</button></p>
        </InlineNotice>
      ) : null}

      {pdfDoc && textPages ? (
        <div className="ai-workspace">
          <section className="ai-panel card summary-panel">
            <div className="ai-panel-head">
              <div><span className="eyebrow">SUMMARY</span><h2>AI 文档总结</h2></div>
              {summaryChunks > 1 ? <Pill tone="blue">{summaryChunks} 段汇总</Pill> : <Pill tone="neutral">4 套模板</Pill>}
            </div>
            <div className="template-grid" role="group" aria-label="总结模板">
              {SUMMARY_MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  className={`template-card ${summaryMode === mode.id ? 'is-active' : ''}`}
                  onClick={() => setSummaryMode(mode.id)}
                  disabled={summaryRunning}
                  aria-pressed={summaryMode === mode.id}
                >
                  <b>{mode.label}</b>
                  <small>{SHORT_DESCRIPTIONS[mode.id] || mode.shortLabel}</small>
                </button>
              ))}
            </div>
            <p className="template-description"><b>{currentMode.label}：</b>{currentMode.instruction}</p>
            <ExportNameField value={outputName} onChange={setOutputName} />
            <div className="ai-button-row">
              {summaryRunning ? (
                <button type="button" className="btn btn-danger-soft" onClick={stopSummary}><Square size={16} />停止生成</button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void startSummary()}
                  disabled={!hasText || loadingText || chatRunning || !settings}
                >
                  <Sparkles size={18} />{summaryText.trim() ? '重新生成总结' : '生成文档总结'}
                </button>
              )}
              {summaryText.trim() && !summaryRunning ? (
                <>
                  <button type="button" className="btn btn-soft" onClick={() => void copySummary()}><Copy size={17} />复制</button>
                  <button type="button" className="btn btn-soft" onClick={() => void exportNotes()}><Save size={17} />导出笔记</button>
                </>
              ) : null}
            </div>
            {summaryStatus ? (
              <div className={`ai-run-status ${summaryRunning ? 'is-running' : ''}`}>
                {summaryRunning ? <LoaderCircle size={15} className="spin" /> : null}
                <span>{summaryStatus}</span>
              </div>
            ) : null}
            {summaryText.trim() ? (
              <div className="ai-output" aria-live="polite">
                <MarkdownView content={summaryText} onCitation={app.jumpToReaderPage} />
              </div>
            ) : !summaryRunning ? (
              <div className="ai-empty-state">
                <MessageCircle size={28} />
                <b>选择模板，然后生成总结</b>
                <p>长文档会自动分块提炼再汇总；总结里的 <span className="citation-demo">[第N页]</span> 可以直接点击，跳回阅读器对应页面。</p>
              </div>
            ) : null}
            {summaryText.trim() && !summaryRunning ? <p className="ai-output-tip"><BookOpen size={14} />点击任意 [第N页] 可直接跳转到阅读器对应页面。</p> : null}
          </section>

          <section className="ai-panel card chat-panel">
            <div className="ai-panel-head">
              <div><span className="eyebrow">ASK YOUR DOCUMENT</span><h2>多轮文档问答</h2></div>
              <Pill tone="teal">带页码引用</Pill>
            </div>
            <div className="chat-messages" ref={chatScrollRef} aria-live="polite">
              {!chats.length ? (
                <div className="ai-empty-state chat-empty">
                  <MessageCircle size={28} />
                  <b>就这份文档提问</b>
                  <p>支持多轮对话，助手会结合上文与文档相关页面回答。试试：</p>
                  <div className="suggestion-chips">
                    {['这份文档的核心结论是什么？', '有哪些关键数字和日期？', '有哪些风险或待办事项？'].map((text) => (
                      <button key={text} type="button" className="suggestion-chip" onClick={() => setQuestion(text)}>{text}</button>
                    ))}
                  </div>
                </div>
              ) : (
                chats.map((message, index) => (
                  <div key={`${message.role}-${index}`} className={`chat-message ${message.role} ${message.failed ? 'is-failed' : ''}`}>
                    <span className="chat-role">{message.role === 'user' ? '你' : 'PDF Studio AI'}</span>
                    <div className="chat-bubble">
                      {message.content ? <MarkdownView content={message.content} onCitation={app.jumpToReaderPage} /> : <span className="chat-typing"><LoaderCircle size={16} className="spin" />正在思考…</span>}
                    </div>
                  </div>
                ))
              )}
            </div>
            {chatStatus && !chatRunning && chatStatus.startsWith('回答失败') ? (
              <div className="ai-run-status is-error"><TriangleAlert size={15} /><span>{chatStatus}</span></div>
            ) : null}
            <form className="chat-form" onSubmit={submitQuestion}>
              <textarea
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void sendQuestion();
                  }
                }}
                placeholder={hasText ? '输入问题，例如：第 3 页的主要结论是什么？' : '当前文档没有可用文本，请先去 OCR'}
                rows={2}
                disabled={!hasText || loadingText || chatRunning || summaryRunning}
                aria-label="向当前文档提问"
                enterKeyHint="send"
              />
              {chatRunning ? (
                <button type="button" className="btn btn-danger-soft chat-send" onClick={stopChat}><Square size={16} />停止</button>
              ) : (
                <button type="submit" className="btn btn-primary chat-send" disabled={!question.trim() || !hasText || loadingText || summaryRunning || !settings}>
                  <Send size={17} />提问
                </button>
              )}
            </form>
            {chatPairs.length ? <ExportNameField value={outputName} onChange={setOutputName} /> : null}
            <div className="chat-footnote">
              <span>{chatRunning && chatStatus ? <><LoaderCircle size={13} className="spin" />{chatStatus}</> : '仅检索与问题相关的页面片段；完整对话保存在本机内存中，离开页面即清空。'}</span>
              {chatPairs.length ? <button type="button" className="text-button" onClick={() => void exportNotes()}><Download size={14} />导出问答</button> : null}
            </div>
          </section>
        </div>
      ) : null}

      {!pdfDoc ? (
        <section className="ai-explainer card">
          <span className="ai-explainer-icon"><ShieldCheck size={24} /></span>
          <div>
            <b>隐私说明</b>
            <p>文档提取、OCR 与总结前处理都在手机本地完成。只有你点击“生成总结”或“提问”时，所选文档片段才会发送到你在“AI 设置”中填写的服务商。API Key 仅保存在本机 Preferences 中，不写入转换记录或导出文件。</p>
          </div>
        </section>
      ) : null}

      <Modal
        open={settingsOpen && draft !== null}
        title="AI 服务设置"
        subtitle="使用 OpenAI 兼容的 /chat/completions 协议；设置只保存在本机"
        onClose={() => !settingsSaving && setSettingsOpen(false)}
        size="lg"
        footer={(
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setSettingsOpen(false)} disabled={settingsSaving}>取消</button>
            <button type="button" className="btn btn-primary" onClick={() => void saveSettings()} disabled={settingsSaving}>
              {settingsSaving ? <Spinner size={17} /> : <Save size={17} />}保存设置
            </button>
          </>
        )}
      >
        {draft ? (
          <div className="settings-form">
            {settingsError ? <InlineNotice tone="error" icon={<TriangleAlert size={17} />}><b>设置未保存</b><p>{settingsError}</p></InlineNotice> : null}
            <div className="form-field">
              <label htmlFor="ai-preset">服务商预设</label>
              <select id="ai-preset" className="select-input" value={draft.preset} onChange={(event) => changePreset(event.target.value)}>
                {AI_PRESETS.map((item) => <option key={item.id} value={item.id}>{item.name}{item.requiresApiKey ? '' : ' · 可选 Key'}</option>)}
              </select>
              <p className="field-help">{getAiPreset(draft.preset).description}。切换预设会填入对应的默认 Base URL 和模型（自定义除外）。</p>
            </div>
            <div className="form-field">
              <label htmlFor="ai-base-url">Base URL</label>
              <input
                id="ai-base-url"
                className="text-input"
                type="url"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                value={draft.baseUrl}
                onChange={(event) => patchDraft({ baseUrl: event.target.value })}
                placeholder="https://api.deepseek.com/v1"
              />
            </div>
            <div className="form-grid-two">
              <div className="form-field">
                <label htmlFor="ai-model">模型</label>
                <input id="ai-model" className="text-input" value={draft.model} onChange={(event) => patchDraft({ model: event.target.value })} placeholder="deepseek-chat" autoCapitalize="off" autoCorrect="off" />
              </div>
              <div className="form-field">
                <label htmlFor="ai-temperature">温度（0–2）</label>
                <input id="ai-temperature" className="text-input" type="number" min={0} max={2} step={0.1} inputMode="decimal" value={draft.temperature} onChange={(event) => patchDraft({ temperature: Number(event.target.value) })} />
              </div>
            </div>
            <div className="form-field">
              <label htmlFor="ai-key">API Key</label>
              <div className="secret-input-wrap">
                <input
                  id="ai-key"
                  className="text-input"
                  type={showKey ? 'text' : 'password'}
                  value={draft.apiKey}
                  onChange={(event) => patchDraft({ apiKey: event.target.value })}
                  placeholder={getAiPreset(draft.preset).requiresApiKey ? 'sk-...' : '自定义服务可留空'}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="button" className="icon-button secret-toggle" onClick={() => setShowKey((value) => !value)} aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}>{showKey ? <EyeOff size={19} /> : <Eye size={19} />}</button>
              </div>
              <p className="field-help">Key 仅保存在本机，不会出现在转换记录、总结或导出的 Markdown 里。使用公共设备时请及时清除。</p>
            </div>
            <div className="form-field">
              <label htmlFor="ai-chunk">长文档分段长度（字符）</label>
              <input id="ai-chunk" className="text-input" type="number" min={2000} max={12000} step={500} inputMode="numeric" value={draft.maxChunkChars} onChange={(event) => patchDraft({ maxChunkChars: Number(event.target.value) })} />
              <p className="field-help">2000–12000 字符。文档超过该长度时，会按页边界分段提炼要点再进行汇总；默认 5000。</p>
            </div>
            <div className="settings-privacy"><KeyRound size={16} /><span>提示：不同的 OpenAI 兼容服务需要各自有效的 Key。AI 功能需要联网访问你填写的接口；阅读、转换与 OCR 不需要此设置。</span></div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
