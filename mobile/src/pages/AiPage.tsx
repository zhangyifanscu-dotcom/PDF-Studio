import { ExportNameField } from '../components/ExportNameField';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  BookOpen,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  FileText,
  History,
  KeyRound,
  LoaderCircle,
  MessageCircle,
  RefreshCw,
  Save,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useApp } from '../state';
import { usePdfPicker } from '../hooks/usePdfPicker';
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
} from '../lib/ai';
import type { ExtractedPage } from '../lib/pdfEngine';
import { copyToClipboard, saveToDevice } from '../lib/native';
import { APP_VERSION } from '../lib/updater';
import { errorMessage, resolveExportFilename, stripExtension } from '../lib/utils';
import { loadAiSettings, safeAddHistory, saveAiSettings } from '../lib/storage';
import {
  AI_HISTORY_MAX_SESSIONS,
  MAX_CACHED_PDF_BYTES,
  getCachedSessionPdf,
  saveCachedSessionPdf,
  deleteAiSession,
  getAiSession,
  listAiSessions,
  saveAiSession,
  type AiSessionListItem,
  type AiStoredSession,
  type AiStoredSummary,
} from '../lib/aiHistory';

interface ChatItem {
  role: 'user' | 'assistant';
  content: string;
  failed?: boolean;
}

interface SummaryMeta {
  chunks?: number;
  pages?: number;
  provider?: string;
  model?: string;
  [key: string]: unknown;
}

interface DocIdentity {
  fingerprint: string;
  docName: string;
  pageCount: number;
}

function normalizeSummaryModeId(modeId: string): string {
  return SUMMARY_MODES.some((mode) => mode.id === modeId) ? modeId : 'summary';
}

function formatSessionTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function chatsForHistory(chats: ChatItem[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  const cleaned: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let index = 0; index < chats.length; index += 1) {
    const current = chats[index];
    if (current.role !== 'user' || !current.content.trim()) continue;
    const next = chats[index + 1];
    if (next && next.role === 'assistant' && !next.failed && next.content.trim()) {
      cleaned.push({ role: 'user', content: current.content }, { role: 'assistant', content: next.content });
      index += 1;
    }
  }
  return cleaned;
}

function buildSessionRecord(
  doc: DocIdentity,
  snapshot: {
    summaryText: string;
    summaryMode: string;
    summaryMeta: SummaryMeta | null;
    chats: ChatItem[];
  },
): AiStoredSession | null {
  if (!doc.fingerprint) return null;
  const updatedAt = new Date().toISOString();
  const summaryContent = snapshot.summaryText.trim() ? snapshot.summaryText : '';
  const mode = normalizeSummaryModeId(snapshot.summaryMode);
  const modeInfo = getSummaryMode(mode);
  const summary: AiStoredSummary | null = summaryContent
    ? {
        mode,
        modeLabel: modeInfo.label,
        pageRange: '',
        content: summaryContent,
        meta: snapshot.summaryMeta ? { ...snapshot.summaryMeta } : {},
        updatedAt,
      }
    : null;
  const chats = chatsForHistory(snapshot.chats);
  if (!summary && !chats.length) return null;
  return {
    sessionKey: doc.fingerprint,
    docName: doc.docName,
    pageCount: doc.pageCount,
    updatedAt,
    summary,
    chats,
  };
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

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySessions, setHistorySessions] = useState<AiSessionListItem[]>([]);
  const [viewedSession, setViewedSession] = useState<AiStoredSession | null>(null);
  const { pick, picking } = usePdfPicker(false);
  const pendingRestore = useRef<AiStoredSession | null>(null);
  const historyRequest = useRef(0);
  const [restoring, setRestoring] = useState(false);
  const summaryPanel = useRef<HTMLElement>(null);
  const chatPanel = useRef<HTMLElement>(null);
  const [scrollTarget, setScrollTarget] = useState<AiStoredSession | null>(null);

  // 以 ref 保存最新值，确保异步流式回复结束后保存的总是完整内容。
  const summaryTextRef = useRef('');
  const summaryModeRef = useRef('summary');
  const summaryMetaRef = useRef<SummaryMeta | null>(null);
  const chatsRef = useRef<ChatItem[]>([]);
  // 每次重置/加载历史/删除/切换文档时递增，阻止已取消的旧请求回写并“复活”旧会话。
  const sessionGenerationRef = useRef(0);
  const docIdentityRef = useRef<DocIdentity>({ fingerprint: '', docName: 'document.pdf', pageCount: 0 });
  docIdentityRef.current = {
    fingerprint: app.docFingerprint || '',
    docName: app.fileName || 'document.pdf',
    pageCount: app.numPages || pdfDoc?.numPages || textPages?.length || 0,
  };

  const setSummaryTextNow = (value: string) => {
    summaryTextRef.current = value;
    setSummaryText(value);
  };

  const setChatsNow = (next: ChatItem[]) => {
    chatsRef.current = next;
    setChats(next);
  };

  const updateChatsNow = (updater: (current: ChatItem[]) => ChatItem[]) => {
    const next = updater(chatsRef.current);
    chatsRef.current = next;
    setChats(next);
  };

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
      historyRequest.current += 1;
      summaryAbortRef.current?.abort();
      chatAbortRef.current?.abort();
    };
  }, []);

  // 打开文档或在 OCR 后回到本页时，重新读取当前文本（包含离线 OCR 覆盖）。
  useEffect(() => {
    historyRequest.current += 1;
    setRestoring(false);
    setViewedSession(null);
    setScrollTarget(null);
    setOutputName('');
    resetSession();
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

  // 缓存恢复交给文档切换后的这一次 effect，避免重置工作区后重复读取和提示。
  useEffect(() => {
    const fingerprint = app.docFingerprint;
    const pending = pendingRestore.current;
    pendingRestore.current = null;
    if (pending && pending.sessionKey === fingerprint) {
      applyHistorySession(pending);
      setScrollTarget(pending);
      app.toast('已恢复原文档与会话', 'success', 2400);
      return;
    }
    if (!fingerprint) return;
    const generation = sessionGenerationRef.current;
    const request = historyRequest.current;
    let cancelled = false;
    getAiSession(fingerprint)
      .then((session) => {
        if (cancelled || !session || request !== historyRequest.current) return;
        if (generation !== sessionGenerationRef.current) return;
        if (docIdentityRef.current.fingerprint !== fingerprint) return;
        applyHistorySession(session);
        app.toast('已恢复历史会话', 'info', 2400);
      })
      .catch((error) => {
        console.warn('读取 AI 历史会话失败：', errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [app.docFingerprint, app.toast, pdfDoc]);

  useEffect(() => {
    const node = chatScrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [chats, chatRunning]);

  useEffect(() => {
    if (!scrollTarget || historyOpen) return;
    const frame = requestAnimationFrame(() => {
      const section = scrollTarget.summary?.content.trim() ? summaryPanel.current : chatPanel.current;
      const output = section?.querySelector('.ai-output');
      if (output) output.scrollTop = 0;
      const target = viewedSession ? section : output ?? section;
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setScrollTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollTarget, historyOpen, viewedSession]);

  const hasText = !viewedSession && !restoring && Boolean(textPages?.some((page) => page.text.trim()));
  const textChars = useMemo(() => (textPages || []).reduce((sum, page) => sum + page.text.length, 0), [textPages]);
  const currentMode = getSummaryMode(summaryMode);
  const preset = settings ? getAiPreset(settings.preset) : null;
  const missingKey = Boolean(settings && preset?.requiresApiKey && !settings.apiKey.trim());
  const chatPairs = useMemo(() => completedChatPairs(chats), [chats]);
  const hasExportable = Boolean(summaryText.trim() || chatPairs.length);

  const saveRecordSafely = async (record: AiStoredSession | null) => {
    if (!record) return;
    try {
      await saveAiSession({ ...record, lastPage: app.readerPage });
      if (pdfDoc && app.fileSize <= MAX_CACHED_PDF_BYTES) {
        void pdfDoc.getData()
          .then((bytes) => saveCachedSessionPdf(record.sessionKey, bytes, true))
          .catch(() => undefined);
      }
    } catch (error) {
      // 自动静默保存失败不影响正常对话与总结。
      console.warn('自动保存 AI 历史会话失败：', errorMessage(error));
    }
  };

  const refreshHistorySessions = async () => {
    setHistoryLoading(true);
    try {
      setHistorySessions(await listAiSessions());
    } catch (error) {
      app.toast(`读取历史会话失败：${errorMessage(error)}`, 'error', 3600);
    } finally {
      setHistoryLoading(false);
    }
  };

  const openHistory = () => {
    setHistoryOpen(true);
    void refreshHistorySessions();
  };

  function resetSession() {
    sessionGenerationRef.current += 1;
    summaryAbortRef.current?.abort();
    chatAbortRef.current?.abort();
    setSummaryRunning(false);
    setChatRunning(false);
    summaryModeRef.current = 'summary';
    summaryMetaRef.current = null;
    setSummaryMode('summary');
    setSummaryTextNow('');
    setSummaryChunks(0);
    setSummaryStatus('');
    setChatsNow([]);
    setChatStatus('');
    setQuestion('');
  }

  function applyHistorySession(session: AiStoredSession) {
    resetSession();
    const rawSummary = session.summary;
    if (rawSummary && rawSummary.content.trim()) {
      const mode = normalizeSummaryModeId(rawSummary.mode);
      summaryModeRef.current = mode;
      summaryMetaRef.current = (rawSummary.meta || null) as SummaryMeta | null;
      setSummaryMode(mode);
      setSummaryTextNow(rawSummary.content);
      const chunks = Number((rawSummary.meta as SummaryMeta | undefined)?.chunks);
      setSummaryChunks(Number.isFinite(chunks) ? chunks : 0);
      setSummaryStatus(`历史总结 · ${formatSessionTime(rawSummary.updatedAt)}`);
    }
    setChatsNow(session.chats.map((item) => ({ role: item.role, content: item.content })));
  }

  const loadHistorySession = async (sessionKey: string) => {
    if (restoring || app.pdfLoading) return;
    const request = ++historyRequest.current;
    setRestoring(true);
    try {
      const session = await getAiSession(sessionKey);
      if (request !== historyRequest.current) return;
      if (!session) {
        app.toast('未找到该历史会话', 'warn', 2600);
        return;
      }
      setHistoryOpen(false);
      setOutputName('');
      if (pdfDoc && sessionKey === app.docFingerprint) {
        setViewedSession(null);
        if (session.lastPage) app.setReaderPage(session.lastPage);
        app.toast('已加载历史会话', 'success', 2400);
      } else {
        const bytes = await getCachedSessionPdf(sessionKey);
        if (request !== historyRequest.current) return;
        if (bytes) {
          pendingRestore.current = session;
          const opened = await app.openPdf(
            { name: session.docName, bytes },
            { goReader: false, initialPage: session.lastPage },
          );
          if (opened || request !== historyRequest.current) return;
          pendingRestore.current = null;
        }
        setViewedSession(session);
      }
      applyHistorySession(session);
      setScrollTarget(session);
    } catch (error) {
      if (request === historyRequest.current) app.toast(`加载历史会话失败：${errorMessage(error)}`, 'error', 3600);
    } finally {
      if (request === historyRequest.current) setRestoring(false);
    }
  };

  const handleCitation = (page: number) => {
    if (pdfDoc && !viewedSession) app.jumpToReaderPage(page);
    else app.toast('请先打开对应 PDF 后再跳转页码', 'warn');
  };

  const deleteHistorySession = async (sessionKey: string) => {
    const item = historySessions.find((entry) => entry.sessionKey === sessionKey);
    if (!window.confirm(`删除「${item?.docName || '该文档'}」的会话和缓存？原文件保留。`)) return;
    try {
      await deleteAiSession(sessionKey);
      setHistorySessions((current) => current.filter((entry) => entry.sessionKey !== sessionKey));
      if (sessionKey === (viewedSession?.sessionKey ?? docIdentityRef.current.fingerprint)) {
        resetSession();
        setViewedSession(null);
        setScrollTarget(null);
      }
      app.toast('会话已删除', 'info', 2400);
    } catch (error) {
      app.toast(`删除历史会话失败：${errorMessage(error)}`, 'error', 3600);
    }
  };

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
      app.toast('AI 设置已保存', 'success', 2600);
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
      app.toast('未找到文字，请先运行 OCR。', 'warn', 4600);
      return;
    }
    if (summaryRunning || chatRunning) return;
    if (!ensureBusinessReady() || !settings) return;
    const capturedDoc: DocIdentity = { ...docIdentityRef.current };
    const modeId = summaryMode;
    const modeInfo = getSummaryMode(modeId);
    const generation = ++sessionGenerationRef.current;
    const controller = new AbortController();
    summaryAbortRef.current = controller;
    summaryModeRef.current = modeId;
    summaryMetaRef.current = null;
    setSummaryRunning(true);
    setSummaryTextNow('');
    setSummaryChunks(0);
    setSummaryStatus('正在准备文档总结…');
    let finalText = '';
    try {
      const result = await runSummary({
        pages: textPages,
        settings,
        modeId,
        onDelta: (_delta, fullText) => {
          if (generation !== sessionGenerationRef.current) return;
          finalText = fullText;
          setSummaryTextNow(fullText);
        },
        onStatus: (status) => { if (generation === sessionGenerationRef.current) setSummaryStatus(status); },
        signal: controller.signal,
      });
      if (generation !== sessionGenerationRef.current) return;
      finalText = result.text;
      const meta: SummaryMeta = {
        chunks: result.chunks,
        pages: textPages.length,
        provider: settings.preset,
        model: settings.model,
      };
      summaryMetaRef.current = meta;
      setSummaryTextNow(result.text);
      setSummaryChunks(result.chunks);
      setSummaryStatus(result.chunks > 1 ? `已汇总 ${result.chunks} 段` : '总结完成');
      app.toast(`${modeInfo.label}总结已生成`, 'success', 2600);
      safeAddHistory({
        operation: 'ai-summary',
        label: `AI 文档总结 · ${modeInfo.label}`,
        sourceNames: [app.fileName || 'document.pdf'],
        outputNames: [],
        outputCount: 0,
        detail: `${textPages.length} 页 · ${textChars.toLocaleString()} 字符 · ${result.chunks > 1 ? `${result.chunks} 段汇总` : '单段生成'} · ${preset?.name || settings.preset} / ${settings.model}`,
        params: { mode: modeId, chunks: result.chunks, chars: textChars, provider: settings.preset, model: settings.model },
        status: 'success',
      }).catch(() => undefined);
      // 总结完成后自动静默保存到本机 IndexedDB。
      if (generation === sessionGenerationRef.current) {
        await saveRecordSafely(buildSessionRecord(capturedDoc, {
          summaryText: result.text,
          summaryMode: modeId,
          summaryMeta: meta,
          chats: chatsRef.current,
        }));
      }
    } catch (error) {
      if (generation !== sessionGenerationRef.current) return;
      if (error instanceof DOMException && error.name === 'AbortError') {
        if (!finalText) setSummaryStatus('已停止生成');
        else setSummaryStatus('已停止，已保留生成内容');
      } else {
        const message = errorMessage(error);
        setSummaryStatus(`生成失败：${message}`);
        app.toast(message, 'error', 5200);
      }
      if (finalText.trim()
        && generation === sessionGenerationRef.current
        && capturedDoc.fingerprint === docIdentityRef.current.fingerprint) {
        await saveRecordSafely(buildSessionRecord(capturedDoc, {
          summaryText: finalText,
          summaryMode: modeId,
          summaryMeta: summaryMetaRef.current,
          chats: chatsRef.current,
        }));
      }
    } finally {
      if (generation === sessionGenerationRef.current) {
        setSummaryRunning(false);
        summaryAbortRef.current = null;
      }
    }
  };

  const stopSummary = () => {
    summaryAbortRef.current?.abort();
  };

  const sendQuestion = async () => {
    const clean = question.trim();
    if (!clean) return;
    if (!hasText || !textPages) {
      app.toast('未找到文字，请先运行 OCR。', 'warn', 4600);
      return;
    }
    if (chatRunning || summaryRunning) return;
    if (!ensureBusinessReady() || !settings) return;
    const capturedDoc: DocIdentity = { ...docIdentityRef.current };
    const generation = ++sessionGenerationRef.current;
    const requestHistory: Array<{ role: 'user' | 'assistant'; content: string }> = chats
      .filter((item) => !item.failed && item.content.trim())
      .map((item) => ({ role: item.role, content: item.content }));
    const controller = new AbortController();
    chatAbortRef.current = controller;
    setChatRunning(true);
    setChatStatus('正在结合文档内容回答…');
    setQuestion('');
    updateChatsNow((current) => [...current, { role: 'user', content: clean }, { role: 'assistant', content: '' }]);
    let finalText = '';
    try {
      const answer = await runChat({
        pages: textPages,
        question: clean,
        history: requestHistory,
        settings,
        summary: summaryText || undefined,
        onDelta: (_delta, fullText) => {
          if (generation !== sessionGenerationRef.current) return;
          finalText = fullText;
          updateChatsNow((current) => {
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
        onStatus: (status) => { if (generation === sessionGenerationRef.current) setChatStatus(status); },
        signal: controller.signal,
      });
      if (generation !== sessionGenerationRef.current) return;
      finalText = answer;
      updateChatsNow((current) => {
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
      if (generation !== sessionGenerationRef.current) return;
      if (error instanceof DOMException && error.name === 'AbortError') {
        const kept = finalText || '（已停止生成）';
        updateChatsNow((current) => {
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
        updateChatsNow((current) => {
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
      if (generation === sessionGenerationRef.current) {
        setChatRunning(false);
        chatAbortRef.current = null;
      }
      // 每轮问答回复结束后自动静默保存完整多轮记录。
      if (capturedDoc.fingerprint
        && generation === sessionGenerationRef.current
        && capturedDoc.fingerprint === docIdentityRef.current.fingerprint) {
        const record = buildSessionRecord(capturedDoc, {
          summaryText: summaryTextRef.current,
          summaryMode: summaryModeRef.current,
          summaryMeta: summaryMetaRef.current,
          chats: chatsRef.current,
        });
        if (record && record.chats.length) await saveRecordSafely(record);
      }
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
      app.toast('已复制总结', 'success', 2400);
    } catch (error) {
      app.toast(`复制失败：${errorMessage(error)}`, 'error', 3600);
    }
  };

  const copyChat = async () => {
    const text = chats.map((item) => `${item.role === 'user' ? '问' : '答'}：${item.content}`).join('\n\n');
    try {
      await copyToClipboard(text);
      app.toast('已复制问答', 'success');
    } catch (error) {
      app.toast(`复制失败：${errorMessage(error)}`, 'error');
    }
  };

  const exportNotes = async () => {
    if (!hasExportable) return;
    const documentName = viewedSession?.docName || app.fileName || 'document.pdf';
    const markdown = buildAiMarkdown({
      documentName,
      currentVersion: APP_VERSION,
      summaries: summaryText.trim() ? [{ title: `${currentMode.label} · 文档总结`, modeLabel: currentMode.label, content: summaryText }] : [],
      chats: chatPairs,
    });
    const name = resolveExportFilename(outputName, `${stripExtension(documentName)}-AI笔记`, 'md');
    const bytes = new TextEncoder().encode(markdown);
    app.showBusy('正在导出 AI 笔记…', `正在保存 Markdown…`);
    try {
      const saved = await saveToDevice(name, bytes, 'text/markdown');
      app.toast(`已导出 ${name} → ${saved.locationLabel}`, 'success', 3600);
      safeAddHistory({
        operation: 'ai-export',
        label: 'AI 文档笔记导出',
        sourceNames: [documentName],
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
              <>{settings.model || '未设置模型'}{missingKey ? ' · 未填写 API Key' : ''}</>
            ) : '请稍候'}
          </span>
        </div>
        <div className="ai-provider-actions">
          <button type="button" className="btn btn-soft btn-sm" onClick={openHistory} disabled={restoring || app.pdfLoading} title={`历史会话（最多保留 ${AI_HISTORY_MAX_SESSIONS} 份）`}><History size={15} />历史会话</button>
          <button type="button" className="btn btn-soft btn-sm" onClick={openSettings} disabled={!settings}><Settings size={16} />AI 设置</button>
        </div>
      </section>

      {missingKey && !viewedSession ? (
        <InlineNotice tone="warn" icon={<KeyRound size={18} />}>
          <b>请先填写 API Key</b>
          <p>在 AI 设置中选择服务商。<button type="button" className="text-button inline-link" onClick={openSettings}>去配置</button></p>
        </InlineNotice>
      ) : null}

      {!viewedSession && !restoring ? (
        <PdfSourceCard
          neededLabel="文档助手"
          emptyTitle="选择 PDF，开始总结与问答"
          emptyDescription="也可从历史会话继续。"
        />
      ) : null}
      {restoring ? <div className="panel-loading"><Spinner size={20} />正在恢复会话…</div> : null}

      {pdfDoc && !viewedSession ? (
        <section className="ai-doc-status card">
          <span className="file-badge pdf">PDF</span>
          <div className="ai-doc-status-copy">
            <b>{loadingText ? `正在读取文字…` : `${app.fileName || '当前 PDF'} · ${app.numPages} 页`}</b>
            <span>
              {loadingText
                ? `第 ${textProgress.done}/${textProgress.total} 页`
                : `${textChars.toLocaleString()} 个字符`}
              {!loadingText && hasOcrText ? <Pill tone="teal">OCR 已写入</Pill> : null}
            </span>
          </div>
          {loadingText ? <Spinner size={20} /> : <CheckCircle2 size={20} className={hasText ? 'text-success' : 'text-muted'} />}
        </section>
      ) : null}

      {pdfDoc && !viewedSession && !restoring && !loadingText && !hasText ? (
        <InlineNotice tone="warn" icon={<TriangleAlert size={18} />}>
          <b>未找到可用文字</b>
          <p>扫描件请先识别文字。<button type="button" className="text-button inline-link" onClick={() => app.navigate('extract')}>去识别</button></p>
        </InlineNotice>
      ) : null}

      {viewedSession || hasExportable || (pdfDoc && textPages) ? (
        <div className="ai-workspace">
          {viewedSession ? (
            <div className="ai-history-source card">
              <FileText size={18} />
              <div><b>{viewedSession.docName}</b><span>{viewedSession.pageCount} 页 · 选择原 PDF 可继续提问</span></div>
              <button type="button" className="btn btn-soft btn-sm" onClick={pick} disabled={picking || app.pdfLoading}>选择原 PDF</button>
            </div>
          ) : null}
          {!viewedSession || summaryText.trim() ? (
            <section ref={summaryPanel} className="ai-panel card summary-panel">
              <div className="ai-panel-head">
                <div><span className="eyebrow">SUMMARY</span><h2>AI 文档总结</h2></div>
                {summaryChunks > 1 ? <Pill tone="blue">{summaryChunks} 段汇总</Pill> : <Pill tone="neutral">{viewedSession ? currentMode.label : '4 套模板'}</Pill>}
              </div>
              {!viewedSession ? (
                <div className="template-grid" role="group" aria-label="总结模板">
                  {SUMMARY_MODES.map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      className={`template-card ${summaryMode === mode.id ? 'is-active' : ''}`}
                      onClick={() => {
                        summaryModeRef.current = mode.id;
                        setSummaryMode(mode.id);
                      }}
                      disabled={summaryRunning}
                      aria-pressed={summaryMode === mode.id}
                    >
                      <b>{mode.label}</b>
                      <small>{SHORT_DESCRIPTIONS[mode.id] || mode.shortLabel}</small>
                    </button>
                  ))}
                </div>
              ) : null}
              <ExportNameField value={outputName} onChange={setOutputName} />
              <div className="ai-button-row">
                {summaryRunning ? (
                  <button type="button" className="btn btn-danger-soft" onClick={stopSummary}><Square size={16} />停止生成</button>
                ) : !viewedSession ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void startSummary()}
                    disabled={!hasText || loadingText || chatRunning || !settings}
                  >
                    <Sparkles size={18} />{summaryText.trim() ? '重新生成总结' : '生成文档总结'}
                  </button>
                ) : null}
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
                  <MarkdownView content={summaryText} onCitation={handleCitation} />
                </div>
              ) : !summaryRunning ? (
                <div className="ai-empty-state">
                  <MessageCircle size={28} />
                  <b>选择模板，然后生成总结</b>
                </div>
              ) : null}
              {summaryText.trim() && !summaryRunning && !viewedSession ? <p className="ai-output-tip"><BookOpen size={14} />点击 [第N页] 查看原文。</p> : null}
            </section>
          ) : null}

          {!viewedSession || chats.length ? (
            <section ref={chatPanel} className="ai-panel card chat-panel">
              <div className="ai-panel-head">
                <div><span className="eyebrow">ASK YOUR DOCUMENT</span><h2>多轮文档问答</h2></div>
                <Pill tone="teal">带页码引用</Pill>
              </div>
              <div className="chat-messages" ref={chatScrollRef} aria-live="polite">
                {!chats.length ? (
                  <div className="ai-empty-state chat-empty">
                    <MessageCircle size={28} />
                    <b>就这份文档提问</b>
                    <p>试试这些问题</p>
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
                        {message.content ? <MarkdownView content={message.content} onCitation={handleCitation} /> : <span className="chat-typing"><LoaderCircle size={16} className="spin" />正在思考…</span>}
                      </div>
                    </div>
                  ))
                )}
              </div>
              {chatStatus && !chatRunning && chatStatus.startsWith('回答失败') ? (
                <div className="ai-run-status is-error"><TriangleAlert size={15} /><span>{chatStatus}</span></div>
              ) : null}
              {!viewedSession ? (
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
                    placeholder={loadingText ? '正在读取文字…' : hasText ? '输入问题…' : '请先运行 OCR'}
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
              ) : null}
              {chatPairs.length ? <ExportNameField value={outputName} onChange={setOutputName} /> : null}
              <div className="chat-footnote">
                {chatRunning && chatStatus ? <span><LoaderCircle size={13} className="spin" />{chatStatus}</span> : null}
                {chatPairs.length ? <button type="button" className="text-button" onClick={() => void copyChat()}><Copy size={14} />复制问答</button> : null}
                {chatPairs.length ? <button type="button" className="text-button" onClick={() => void exportNotes()}><Download size={14} />导出问答</button> : null}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      <Modal
        open={historyOpen}
        title="历史会话"
        subtitle={`保留最近 ${AI_HISTORY_MAX_SESSIONS} 份文档的会话`}
        onClose={() => setHistoryOpen(false)}
        size="lg"
        footer={(
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setHistoryOpen(false)}>关闭</button>
            <button type="button" className="btn btn-soft" onClick={() => void refreshHistorySessions()} disabled={historyLoading}>
              {historyLoading ? <Spinner size={16} /> : <RefreshCw size={16} />}刷新
            </button>
          </>
        )}
      >
        {historyLoading && !historySessions.length ? (
          <div className="panel-loading"><Spinner size={22} /><span>正在读取会话…</span></div>
        ) : !historySessions.length ? (
          <div className="history-empty">
            <span className="history-empty-icon"><History size={32} /></span>
            <b>还没有历史会话</b>
            <p>生成总结或提问后，会话会自动保存。</p>
          </div>
        ) : (
          <div className="ai-history-modal-list">
            {historySessions.map((item) => {
              const current = item.sessionKey === app.docFingerprint;
              const bits = [`${item.pageCount || app.numPages || 0} 页`];
              if (item.hasSummary) bits.push(item.summaryModeLabel || '总结');
              if (item.chatCount) bits.push(`${item.chatCount} 条问答`);
              bits.push(formatSessionTime(item.updatedAt));
              return (
                <article key={item.sessionKey} className={`ai-history-modal-item ${current ? 'is-current' : ''}`}>
                  <div className="ai-history-modal-copy">
                    <div className="ai-history-modal-title">
                      <b title={item.docName}>{item.docName}</b>
                      {current ? <span className="ai-history-badge">当前文档</span> : null}
                    </div>
                    <small>{bits.join(' · ')}</small>
                    <p>{item.preview || '（暂无内容）'}</p>
                  </div>
                  <div className="ai-history-modal-actions">
                    <button type="button" className="btn btn-soft btn-sm" disabled={restoring || app.pdfLoading} onClick={() => void loadHistorySession(item.sessionKey)}><FolderOpen size={14} />加载</button>
                    <button type="button" className="btn btn-ghost btn-sm ai-history-delete" disabled={restoring || app.pdfLoading} onClick={() => void deleteHistorySession(item.sessionKey)}><Trash2 size={14} />删除</button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Modal>

      <Modal
        open={settingsOpen && draft !== null}
        title="AI 服务设置"
        subtitle="选择兼容 OpenAI 的服务"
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
              <p className="field-help">选择预设后自动填入地址和模型。</p>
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
            </div>
            <div className="form-field">
              <label htmlFor="ai-chunk">长文档分段长度（字符）</label>
              <input id="ai-chunk" className="text-input" type="number" min={2000} max={12000} step={500} inputMode="numeric" value={draft.maxChunkChars} onChange={(event) => patchDraft({ maxChunkChars: Number(event.target.value) })} />
              <p className="field-help">每段 2000–12000 字符，默认 5000。</p>
            </div>
            <div className="settings-privacy"><KeyRound size={16} /><span>总结和提问时，相关文本会发送给所选服务商。</span></div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
