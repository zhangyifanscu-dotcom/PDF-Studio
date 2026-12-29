import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { destroyPdfDocument, extractPageText, loadPdfDocument, type ExtractedPage } from './lib/pdfEngine';
import { errorMessage, clamp } from './lib/utils';
import {
  getLaunchFile,
  isNativeRuntime,
  onLaunchFile,
  readContentUri,
  type LaunchFileInfo,
} from './lib/native';
import {
  hasCompletedOnboarding,
  markOnboardingCompleted,
} from './lib/storage';
import { fingerprintBytes } from './lib/aiHistory';

export type PageKey =
  | 'reader'
  | 'convert'
  | 'images'
  | 'word'
  | 'ppt'
  | 'long'
  | 'extract'
  | 'ai'
  | 'history'
  | 'about';

export type ToastType = 'info' | 'success' | 'warn' | 'error';

export type ReaderViewMode = 'normal' | 'collapsed' | 'fullscreen';

export interface ToastState {
  id: number;
  message: string;
  type: ToastType;
}

export interface BusyState {
  title: string;
  detail: string;
}

export interface PdfSource {
  name: string;
  bytes: Uint8Array;
  mime?: string;
}

interface OpenPdfOptions {
  goReader?: boolean;
  initialPage?: number;
}

export interface AppContextValue {
  page: PageKey;
  navHint: string | null;
  navigate: (page: PageKey, hint?: string | null) => void;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  readerPage: number;
  setReaderPage: (page: number) => void;
  jumpToReaderPage: (page: number) => void;
  readerViewMode: ReaderViewMode;
  setReaderViewMode: (mode: ReaderViewMode) => void;
  leaveReaderFullscreen: () => void;
  fileName: string | null;
  fileSize: number;
  /** 当前 PDF 的内容指纹（SHA-256 前 16 位），用作本机 AI 历史会话键。 */
  docFingerprint: string | null;
  pdfDoc: PDFDocumentProxy | null;
  numPages: number;
  pdfLoading: boolean;
  pdfError: string | null;
  openPdf: (source: PdfSource, options?: OpenPdfOptions) => Promise<boolean>;
  getAllTexts: (pages?: number[], onProgress?: (done: number, total: number, page: number) => void) => Promise<ExtractedPage[]>;
  applyTextOverrides: (pages: ExtractedPage[]) => void;
  hasTextOverride: (page: number) => boolean;
  toast: (message: string, type?: ToastType, duration?: number) => void;
  toastState: ToastState | null;
  busy: BusyState | null;
  showBusy: (title: string, detail?: string) => void;
  updateBusy: (detail: string) => void;
  hideBusy: () => void;
  onboardingOpen: boolean;
  onboardingFirstRun: boolean;
  completeOnboarding: () => void;
  reopenOnboarding: () => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp 必须在 AppProvider 内使用');
  return value;
}

export const PAGE_META: Record<PageKey, { title: string; subtitle: string }> = {
  reader: { title: 'PDF 阅读器', subtitle: '全屏阅读与搜索' },
  convert: { title: '转换工作台', subtitle: '选择转换工具' },
  images: { title: '图片合成 PDF', subtitle: '排列图片，设置纸张尺寸' },
  word: { title: 'Word 互转', subtitle: 'PDF 与 Word 互转' },
  ppt: { title: 'PPT 演示文稿', subtitle: '图片或可编辑文字' },
  long: { title: 'PDF 转长图', subtitle: '拼接长图或逐页导出' },
  extract: { title: '文字提取与 OCR', subtitle: '提取 PDF 或图片文字' },
  ai: { title: 'AI 文档助手', subtitle: '总结与问答' },
  history: { title: '转换记录', subtitle: '最近任务与导出' },
  about: { title: '关于软件', subtitle: '教程与更新' },
};

export function AppProvider({ children }: { children: ReactNode }) {
  const [page, setPage] = useState<PageKey>('reader');
  const [navHint, setNavHint] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [readerPage, setReaderPageState] = useState(1);
  const [readerViewMode, setReaderViewModeState] = useState<ReaderViewMode>('normal');
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState(0);
  const [docFingerprint, setDocFingerprint] = useState<string | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [toastState, setToastState] = useState<ToastState | null>(null);
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingFirstRun, setOnboardingFirstRun] = useState(false);

  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const openRequestRef = useRef(0);
  const pageCacheRef = useRef<Map<number, string>>(new Map());
  const overrideRef = useRef<Map<number, string>>(new Map());
  const toastIdRef = useRef(0);
  const lastLaunchRef = useRef<{ uri: string; at: number } | null>(null);
  const readerViewModeRef = useRef<ReaderViewMode>('normal');
  const readerViewBeforeFullscreenRef = useRef<ReaderViewMode>('normal');

  const applyReaderViewMode = useCallback((mode: ReaderViewMode) => {
    readerViewModeRef.current = mode;
    setReaderViewModeState(mode);
  }, []);

  const setReaderViewMode = useCallback(
    (mode: ReaderViewMode) => {
      if (mode === 'fullscreen' && readerViewModeRef.current !== 'fullscreen') {
        readerViewBeforeFullscreenRef.current = readerViewModeRef.current;
      }
      applyReaderViewMode(mode);
    },
    [applyReaderViewMode],
  );

  // 退出全屏时回到进入前的阅读状态（完整工具栏或收起菜单），而不是直接退出应用。
  const leaveReaderFullscreen = useCallback(() => {
    if (readerViewModeRef.current !== 'fullscreen') return;
    const previous = readerViewBeforeFullscreenRef.current;
    applyReaderViewMode(previous === 'collapsed' ? 'collapsed' : 'normal');
  }, [applyReaderViewMode]);

  const toast = useCallback((message: string, type: ToastType = 'info', duration = 3400) => {
    toastIdRef.current += 1;
    const id = toastIdRef.current;
    setToastState({ id, message, type });
    window.setTimeout(() => {
      setToastState((current) => (current?.id === id ? null : current));
    }, duration);
  }, []);

  useEffect(() => {
    if (!toastState) return;
    const onKey = () => setToastState(null);
    // 在捕获阶段关闭旧提示，避免触发新提示的点击冒泡到 window 后将其立即关闭。
    window.addEventListener('click', onKey, { once: true, capture: true });
    return () => window.removeEventListener('click', onKey, true);
  }, [toastState]);

  const completeOnboarding = useCallback(() => {
    setOnboardingOpen(false);
    setOnboardingFirstRun(false);
    markOnboardingCompleted().catch(() => undefined);
  }, []);

  const reopenOnboarding = useCallback(() => {
    setOnboardingFirstRun(false);
    setOnboardingOpen(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    hasCompletedOnboarding()
      .then((done) => {
        if (!cancelled && !done) {
          setOnboardingFirstRun(true);
          setOnboardingOpen(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const navigate = useCallback((next: PageKey, hint: string | null = null) => {
    // 离开阅读器或通过导航重新进入时，恢复标准阅读视图。
    applyReaderViewMode('normal');
    setPage(next);
    setNavHint(hint);
    setDrawerOpen(false);
    window.requestAnimationFrame(() => {
      document.querySelector('.app-content')?.scrollTo({ top: 0 });
    });
  }, [applyReaderViewMode]);

  const setReaderPage = useCallback((next: number) => {
    setReaderPageState((current) => {
      const max = pdfDocRef.current?.numPages || 1;
      const value = clamp(Math.round(Number.isFinite(next) ? next : current), 1, max);
      return value;
    });
  }, []);

  const jumpToReaderPage = useCallback(
    (next: number) => {
      setReaderPage(next);
      setPage('reader');
      setDrawerOpen(false);
    },
    [setReaderPage],
  );

  const openPdf = useCallback(
    async (source: PdfSource, options: OpenPdfOptions = {}): Promise<boolean> => {
      if (!source.bytes?.byteLength) {
        setPdfError('PDF 文件为空，请重新选择。');
        toast('PDF 文件为空', 'error');
        return false;
      }
      const request = ++openRequestRef.current;
      setPdfLoading(true);
      setPdfError(null);
      let nextDoc: PDFDocumentProxy | null = null;
      try {
        const [loadedDoc, fingerprint] = await Promise.all([
          loadPdfDocument(source.bytes),
          fingerprintBytes(source.bytes),
        ]);
        nextDoc = loadedDoc;
        if (request !== openRequestRef.current) {
          await destroyPdfDocument(nextDoc);
          return false;
        }
        const previous = pdfDocRef.current;
        pdfDocRef.current = nextDoc;
        pageCacheRef.current.clear();
        overrideRef.current.clear();
        setPdfDoc(nextDoc);
        setNumPages(nextDoc.numPages);
        setFileName(source.name);
        setFileSize(source.bytes.byteLength);
        setDocFingerprint(fingerprint || null);
        const initialPage = options.initialPage ?? 1;
        setReaderPageState(Number.isFinite(initialPage) ? clamp(Math.round(initialPage), 1, nextDoc.numPages) : 1);
        if (previous) void destroyPdfDocument(previous);
        if (options.goReader !== false) {
          setPage('reader');
          setDrawerOpen(false);
        }
        return true;
      } catch (error) {
        if (nextDoc) await destroyPdfDocument(nextDoc);
        if (request !== openRequestRef.current) return false;
        const raw = errorMessage(error);
        const message = /password/i.test(raw)
          ? '请先解除 PDF 密码保护。'
          : /invalid pdf/i.test(raw)
            ? 'PDF 格式无效或文件已损坏。'
            : `打开 PDF 失败：${raw}`;
        setPdfError(message);
        toast(message, 'error', 5200);
        return false;
      } finally {
        if (request === openRequestRef.current) setPdfLoading(false);
      }
    },
    [toast],
  );

  const handleLaunch = useCallback(
    async (info: LaunchFileInfo) => {
      if (!info?.uri) return;
      const now = Date.now();
      if (lastLaunchRef.current?.uri === info.uri && now - lastLaunchRef.current.at < 2500) return;
      lastLaunchRef.current = { uri: info.uri, at: now };
      setPage('reader');
      setDrawerOpen(false);
      try {
        const file = await readContentUri(info.uri);
        const name = file.name && /\.pdf$/i.test(file.name) ? file.name : info.name || '外部打开.pdf';
        await openPdf({ name, bytes: file.bytes, mime: file.mime }, { goReader: true });
      } catch (error) {
        toast(`无法读取其他应用传入的 PDF：${errorMessage(error)}`, 'error', 5200);
      }
    },
    [openPdf, toast],
  );

  useEffect(() => {
    let cancelled = false;
    let removeListener: (() => void) | null = null;
    (async () => {
      try {
        const initial = await getLaunchFile();
        if (!cancelled && initial) await handleLaunch(initial);
        if (!cancelled) {
          removeListener = await onLaunchFile((info) => {
            handleLaunch(info).catch(() => undefined);
          });
        }
      } catch {
        // 浏览器 / 非 Android 环境没有 ACTION_VIEW 入口。
      }
    })();
    return () => {
      cancelled = true;
      removeListener?.();
    };
  }, [handleLaunch]);

  useEffect(() => {
    if (!isNativeRuntime()) return;
    let remove: (() => Promise<void>) | null = null;
    CapacitorApp.addListener('backButton', () => {
      if (onboardingOpen) {
        completeOnboarding();
        return;
      }
      if (drawerOpen) {
        setDrawerOpen(false);
        return;
      }
      if (page === 'reader' && readerViewModeRef.current === 'fullscreen') {
        leaveReaderFullscreen();
        return;
      }
      if (page === 'reader' && readerViewModeRef.current === 'collapsed') {
        applyReaderViewMode('normal');
        return;
      }
      if (page !== 'reader') {
        setPage('reader');
        setNavHint(null);
        return;
      }
      CapacitorApp.exitApp().catch(() => undefined);
    })
      .then((handle) => {
        remove = () => handle.remove();
      })
      .catch(() => undefined);
    return () => {
      remove?.().catch(() => undefined);
    };
  }, [page, drawerOpen, onboardingOpen, completeOnboarding, leaveReaderFullscreen, applyReaderViewMode]);

  const getAllTexts = useCallback(
    async (pages?: number[], onProgress?: (done: number, total: number, page: number) => void): Promise<ExtractedPage[]> => {
      const doc = pdfDocRef.current;
      if (!doc) throw new Error('请先打开一个 PDF 文档');
      const max = doc.numPages;
      const numbers = pages?.length
        ? [...new Set(pages)].filter((n) => n >= 1 && n <= max).sort((a, b) => a - b)
        : Array.from({ length: max }, (_, index) => index + 1);
      if (!numbers.length) throw new Error('没有可处理的页面');
      const result: ExtractedPage[] = [];
      for (let index = 0; index < numbers.length; index += 1) {
        const pageNumber = numbers[index];
        let text = overrideRef.current.get(pageNumber) ?? pageCacheRef.current.get(pageNumber);
        if (text === undefined) {
          const page = await doc.getPage(pageNumber);
          try {
            text = await extractPageText(page);
          } finally {
            page.cleanup();
          }
          if (doc !== pdfDocRef.current) throw new Error('文档已切换');
          pageCacheRef.current.set(pageNumber, text);
        }
        result.push({ page: pageNumber, text });
        onProgress?.(index + 1, numbers.length, pageNumber);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      return result;
    },
    [],
  );

  const applyTextOverrides = useCallback((pages: ExtractedPage[]) => {
    for (const page of pages) {
      if (page.text.trim()) overrideRef.current.set(page.page, page.text);
    }
  }, []);

  const hasTextOverride = useCallback((page: number) => overrideRef.current.has(page), []);

  const showBusy = useCallback((title: string, detail = '请稍候…') => {
    setBusy({ title, detail });
  }, []);
  const updateBusy = useCallback((detail: string) => {
    setBusy((current) => (current ? { ...current, detail } : current));
  }, []);
  const hideBusy = useCallback(() => setBusy(null), []);

  const value = useMemo<AppContextValue>(
    () => ({
      page,
      navHint,
      navigate,
      drawerOpen,
      setDrawerOpen,
      readerPage,
      setReaderPage,
      jumpToReaderPage,
      readerViewMode,
      setReaderViewMode,
      leaveReaderFullscreen,
      fileName,
      fileSize,
      docFingerprint,
      pdfDoc,
      numPages,
      pdfLoading,
      pdfError,
      openPdf,
      getAllTexts,
      applyTextOverrides,
      hasTextOverride,
      toast,
      toastState,
      busy,
      showBusy,
      updateBusy,
      hideBusy,
      onboardingOpen,
      onboardingFirstRun,
      completeOnboarding,
      reopenOnboarding,
    }),
    [
      page,
      navHint,
      navigate,
      drawerOpen,
      readerPage,
      setReaderPage,
      jumpToReaderPage,
      readerViewMode,
      setReaderViewMode,
      leaveReaderFullscreen,
      fileName,
      fileSize,
      docFingerprint,
      pdfDoc,
      numPages,
      pdfLoading,
      pdfError,
      openPdf,
      getAllTexts,
      applyTextOverrides,
      hasTextOverride,
      toast,
      toastState,
      busy,
      showBusy,
      updateBusy,
      hideBusy,
      onboardingOpen,
      onboardingFirstRun,
      completeOnboarding,
      reopenOnboarding,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
