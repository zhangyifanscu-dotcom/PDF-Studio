import { pageSwipe } from '../lib/pageSwipe';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Expand,
  FileImage,
  FileText,
  FolderOpen,
  Grid2X2,
  List,
  ListTree,
  Maximize2,
  Minimize2,
  Moon,
  PanelTopClose,
  PanelTopOpen,
  Presentation,
  RotateCcw,
  RotateCw,
  ScanText,
  Search,
  Shrink,
  Sparkles,
  Sun,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useApp } from '../state';
import { combinedRotation, getDocumentOutline, renderPageToCanvas, renderThumbnailBlob, type OutlineNode } from '../lib/pdfEngine';
import { pickPdfAsLocalFile, setReaderImmersive } from '../lib/native';
import { buildTextLayer } from '../lib/textLayer';
import { searchTextPages, type SearchHit } from '../lib/search';
import {
  THUMBNAIL_JPEG_QUALITY,
  THUMBNAIL_MAX_ENTRIES,
  THUMBNAIL_ROOT_MARGIN,
  THUMBNAIL_TARGET_WIDTH,
  ThumbnailCache,
  ThumbnailQueue,
} from '../lib/thumbnailCache';
import { clamp, errorMessage, formatBytes } from '../lib/utils';
import { InlineNotice, Modal, ProgressBar, Segmented, Spinner } from '../components/ui';

type ReaderTheme = 'white' | 'sepia' | 'dark';
type ZoomMode = 'fit-width' | 'fit-page' | 'custom';
type PanelKey = 'thumbs' | 'outline' | 'search';

const THEME_OPTIONS: Array<{ value: ReaderTheme; label: string; icon: ReactNode }> = [
  { value: 'white', label: '白纸', icon: <Sun size={14} /> },
  { value: 'sepia', label: '护眼', icon: <BookOpen size={14} /> },
  { value: 'dark', label: '暗色', icon: <Moon size={14} /> },
];

function EmptyReader({ onPick, loading }: { onPick: () => void; loading: boolean }) {
  return (
    <section className="reader-empty">
      <div className="reader-hero-card">
        <div className="hero-visual" aria-hidden="true">
          <div className="hero-glow" />
          <div className="hero-doc hero-doc-back" />
          <div className="hero-doc hero-doc-mid" />
          <div className="hero-doc hero-doc-front">
            <span className="hero-pdf-chip">PDF</span>
            <div className="hero-doc-lines"><i /><i /><i className="short" /></div>
            <div className="hero-doc-figure"><Sparkles size={18} /></div>
            <div className="hero-doc-pill">全屏阅读</div>
          </div>
          <div className="hero-float-chip chip-top"><Search size={14} /><span>全文搜索</span></div>
          <div className="hero-float-chip chip-bottom"><ScanText size={14} /><span>本地 OCR</span></div>
          <div className="hero-page-chip"><b>1</b><span>/ 24</span></div>
        </div>
        <span className="eyebrow">READ · FOCUS · SEARCH</span>
        <h1>把 PDF 工作台装进口袋</h1>
        <p className="reader-hero-desc">
          打开本机 PDF，高清渲染、缩略图、目录与全文搜索一步到位。支持全屏阅读与一键收起菜单，把屏幕留给每一页内容。
        </p>
        <button type="button" className="btn btn-primary btn-lg hero-open-button" onClick={onPick} disabled={loading}>
          <FolderOpen size={20} />
          <span>{loading ? '正在准备…' : '选择 PDF 文件'}</span>
        </button>
        <p className="hero-hint">也可以在文件管理器 / 微信中对 PDF 选择“用其他应用打开” → PDF Studio</p>
      </div>
      <div className="reader-feature-grid">
        <div className="feature-card"><span className="feature-icon tone-blue"><Grid2X2 size={19} /></span><div><b>缩略图导航</b><small>长文档快速定位</small></div></div>
        <div className="feature-card"><span className="feature-icon tone-teal"><ListTree size={19} /></span><div><b>目录大纲</b><small>章节结构一目了然</small></div></div>
        <div className="feature-card"><span className="feature-icon tone-amber"><Search size={19} /></span><div><b>全文搜索高亮</b><small>命中位置黄色标记</small></div></div>
        <div className="feature-card"><span className="feature-icon tone-violet"><Expand size={19} /></span><div><b>全屏沉浸阅读</b><small>一键收起菜单，视野更大</small></div></div>
      </div>
    </section>
  );
}

interface ThumbState {
  url?: string;
  failed?: boolean;
  loading?: boolean;
}

/**
 * 大页数 PDF 的缩略图浏览器：
 * * 只为所有页创建轻量占位卡片（页码 + 骨架动画），绝不一次性渲染全部缩略图；
 * * 单个 IntersectionObserver + 240px 缓冲按需触发渲染，点击任意占位卡片立即跳页；
 * * 单并发串行队列 + 离屏 canvas 0×0 即时释放 + JPEG ObjectURL 进 LRU 缓存（最多 36 张），
 *   离开视口立即取消未完成任务，关闭面板/切换文档/卸载时清空并 revokeObjectURL。
 */
function ThumbnailBrowser({
  doc,
  numPages,
  activePage,
  rotation,
  onSelect,
}: {
  doc: PDFDocumentProxy;
  numPages: number;
  activePage: number;
  rotation: number;
  onSelect: (page: number) => void;
}) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const cacheRef = useRef<ThumbnailCache | null>(null);
  if (!cacheRef.current) cacheRef.current = new ThumbnailCache({ maxEntries: THUMBNAIL_MAX_ENTRIES });
  const queueRef = useRef<ThumbnailQueue | null>(null);
  if (!queueRef.current) queueRef.current = new ThumbnailQueue();
  const versionRef = useRef(0);
  const visibleRef = useRef<Set<number>>(new Set());
  const activePageRef = useRef(activePage);
  activePageRef.current = activePage;
  const anchorRef = useRef(activePage);
  const [thumbs, setThumbs] = useState<Record<number, ThumbState>>({});

  const recomputeAnchor = () => {
    const visible = [...visibleRef.current].sort((left, right) => left - right);
    if (!visible.length) {
      anchorRef.current = activePageRef.current;
      return;
    }
    anchorRef.current = visible.includes(activePageRef.current)
      ? activePageRef.current
      : visible[Math.floor(visible.length / 2)];
  };

  useEffect(() => {
    const cache = cacheRef.current as ThumbnailCache;
    const queue = queueRef.current as ThumbnailQueue;
    const version = ++versionRef.current;
    cache.clear();
    queue.cancelAll();
    visibleRef.current = new Set();
    setThumbs({});
    const grid = gridRef.current;
    if (!grid) {
      return () => {
        queue.cancelAll();
        cache.clear();
      };
    }

    const requestPage = (pageNumber: number) => {
      const key = `v${version}:r${rotation}:p${pageNumber}`;
      const cached = cache.get(key);
      if (cached) {
        setThumbs((current) => (
          current[pageNumber] && current[pageNumber].url === cached.url
            ? current
            : { ...current, [pageNumber]: { url: cached.url } }
        ));
        return;
      }
      if (queue.isPendingOrActive(key)) return;
      setThumbs((current) => (
        current[pageNumber] && current[pageNumber].loading
          ? current
          : { ...current, [pageNumber]: { loading: true } }
      ));
      queue.enqueue({
        key,
        page: pageNumber,
        run: async (signal) => {
          let objectUrl = '';
          try {
            const page = await doc.getPage(pageNumber);
            let rendered;
            try {
              rendered = await renderThumbnailBlob(page, {
                targetWidth: THUMBNAIL_TARGET_WIDTH,
                rotation,
                quality: THUMBNAIL_JPEG_QUALITY,
                signal,
              });
            } finally {
              try {
                page.cleanup();
              } catch {
                // 页面代理可能已随文档切换释放。
              }
            }
            if (signal.aborted || versionRef.current !== version) {
              throw new DOMException('渲染已取消', 'AbortError');
            }
            objectUrl = URL.createObjectURL(rendered.blob);
            cache.set({
              key,
              page: pageNumber,
              url: objectUrl,
              width: rendered.pixelWidth,
              height: rendered.pixelHeight,
            }, anchorRef.current);
            if (versionRef.current === version && !signal.aborted) {
              setThumbs((current) => ({ ...current, [pageNumber]: { url: objectUrl } }));
            }
            return objectUrl;
          } catch (error) {
            if (objectUrl) {
              try {
                URL.revokeObjectURL(objectUrl);
              } catch {
                // 忽略重复释放。
              }
            }
            if (versionRef.current === version && !(error instanceof Error && error.name === 'AbortError')) {
              setThumbs((current) => ({ ...current, [pageNumber]: { failed: true } }));
            }
            throw error;
          }
        },
      }).catch(() => undefined);
    };

    const observer = typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver((entries) => {
        const newlyVisible: number[] = [];
        for (const entry of entries) {
          const pageNumber = Number((entry.target as HTMLElement).dataset.thumbPage);
          if (!Number.isFinite(pageNumber) || pageNumber < 1) continue;
          if (entry.isIntersecting) {
            const wasVisible = visibleRef.current.has(pageNumber);
            visibleRef.current.add(pageNumber);
            if (!wasVisible) newlyVisible.push(pageNumber);
          } else {
            visibleRef.current.delete(pageNumber);
            // 快速滑动离开视口：立即取消该页尚未完成/排队的旧任务。
            queue.cancel(`v${version}:r${rotation}:p${pageNumber}`);
          }
        }
        recomputeAnchor();
        const anchor = anchorRef.current;
        newlyVisible.sort((left, right) => Math.abs(left - anchor) - Math.abs(right - anchor));
        for (const pageNumber of newlyVisible) requestPage(pageNumber);
      }, { root: null, rootMargin: THUMBNAIL_ROOT_MARGIN, threshold: 0.01 });

    const elements = Array.from(grid.querySelectorAll<HTMLButtonElement>('[data-thumb-page]'));
    if (observer) {
      for (const element of elements) observer.observe(element);
    } else {
      // 极旧 WebView 缺少 IntersectionObserver 时只渲染当前页附近的小窗口，避免全量渲染。
      const start = Math.max(1, activePageRef.current - 6);
      const end = Math.min(numPages, activePageRef.current + 18);
      for (let pageNumber = start; pageNumber <= end; pageNumber += 1) {
        visibleRef.current.add(pageNumber);
        requestPage(pageNumber);
      }
    }

    return () => {
      observer?.disconnect();
      versionRef.current += 1;
      queue.cancelAll();
      cache.clear();
      visibleRef.current = new Set();
    };
  }, [doc, numPages, rotation]);

  useEffect(() => {
    recomputeAnchor();
  }, [activePage]);

  return (
    <div className="thumbnail-browser">
      <div className="thumb-lazy-hint">
        <Grid2X2 size={14} />
        <span>共 {numPages} 页 · 滑动按需加载缩略图，点击任意页面直接跳转</span>
      </div>
      <div className="thumbnail-grid" ref={gridRef}>
        {Array.from({ length: numPages }, (_, index) => index + 1).map((pageNumber) => {
          const state = thumbs[pageNumber];
          return (
            <button
              key={pageNumber}
              type="button"
              className={`thumbnail-card ${pageNumber === activePage ? 'is-active' : ''}`}
              data-thumb-page={pageNumber}
              onClick={() => onSelect(pageNumber)}
              aria-label={`跳转到第 ${pageNumber} 页`}
            >
              <div className="thumbnail-frame">
                {state?.url ? (
                  <img
                    className="thumb-image"
                    src={state.url}
                    alt={`第 ${pageNumber} 页缩略图`}
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                  />
                ) : state?.failed ? (
                  <span className="thumb-error">无法预览</span>
                ) : (
                  <span className="thumb-placeholder" aria-hidden="true">
                    <span className="thumb-skeleton" />
                  </span>
                )}
              </div>
              <span className="thumbnail-number">{pageNumber}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function OutlineList({ nodes, onSelect, depth = 0 }: { nodes: OutlineNode[]; onSelect: (page: number) => void; depth?: number }) {
  return (
    <div className="outline-list" style={{ '--outline-depth': depth } as CSSProperties}>
      {nodes.map((node, index) => (
        <div key={`${depth}-${index}-${node.title}`} className="outline-entry">
          <button
            type="button"
            className="outline-button"
            style={{ paddingLeft: `${14 + depth * 17}px` }}
            disabled={!node.page}
            onClick={() => node.page && onSelect(node.page)}
          >
            <span className="outline-dot" />
            <span className="outline-title">{node.title}</span>
            {node.page ? <span className="outline-page">{node.page}</span> : null}
          </button>
          {node.children.length ? <OutlineList nodes={node.children} onSelect={onSelect} depth={depth + 1} /> : null}
        </div>
      ))}
    </div>
  );
}

function HighlightedSnippet({ hit }: { hit: SearchHit }) {
  const before = hit.snippet.slice(0, hit.snippetIndex);
  const match = hit.snippet.slice(hit.snippetIndex, hit.snippetIndex + hit.length);
  const after = hit.snippet.slice(hit.snippetIndex + hit.length);
  return (
    <span className="search-snippet">
      {before}
      <mark>{match}</mark>
      {after}
    </span>
  );
}

export default function ReaderPage() {
  const app = useApp();
  const {
    pdfDoc,
    numPages,
    fileName,
    fileSize,
    readerPage,
    pdfError,
    pdfLoading,
    readerViewMode,
    setReaderViewMode,
    leaveReaderFullscreen,
    setDrawerOpen,
  } = app;
  const isFullscreen = readerViewMode === 'fullscreen';
  const isMenuCollapsed = readerViewMode === 'collapsed';
  const readerFocus = readerViewMode !== 'normal';

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const pageInputRef = useRef<HTMLInputElement | null>(null);
  const fullscreenTapRef = useRef<{ x: number; y: number; at: number } | null>(null);

  const swipe = useRef<{
    x: number; y: number; id: number; scrollLeft: number; scrollWidth: number; clientWidth: number;
  } | null>(null);
  const displayedPage = useRef<number | null>(null);
  const [hint, setHint] = useState<{ text: string; key: number } | null>(null);
  useEffect(() => {
    if (!hint) return;
    const timer = window.setTimeout(() => setHint(null), 1400);
    return () => clearTimeout(timer);
  }, [hint]);

  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [baseSize, setBaseSize] = useState<{ page: number; width: number; height: number } | null>(null);
  const [zoomMode, setZoomMode] = useState<ZoomMode>('fit-width');
  const [customZoom, setCustomZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [theme, setTheme] = useState<ReaderTheme>('white');
  const [renderLoading, setRenderLoading] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [panel, setPanel] = useState<PanelKey | null>(null);
  const [outline, setOutline] = useState<OutlineNode[]>([]);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineLoaded, setOutlineLoaded] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [highlightQuery, setHighlightQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchProgress, setSearchProgress] = useState({ done: 0, total: 0 });
  const [pageInput, setPageInput] = useState(String(readerPage));
  const [picking, setPicking] = useState(false);
  const [fullscreenControlsVisible, setFullscreenControlsVisible] = useState(true);

  const busyOpening = pdfLoading || picking;

  const handlePick = useCallback(async () => {
    if (picking) return;
    setPicking(true);
    try {
      const picked = await pickPdfAsLocalFile();
      if (!picked) return;
      app.showBusy('正在打开 PDF…', '正在准备高清渲染资源');
      await app.openPdf(picked, { goReader: true });
    } catch (error) {
      app.toast(errorMessage(error), 'error', 4600);
    } finally {
      app.hideBusy();
      setPicking(false);
    }
  }, [app, picking]);

  // 文档切换时清理阅读状态。
  useEffect(() => {
    setPanel(null);
    displayedPage.current = null;
    swipe.current = null;
    setHint(null);
    setZoomMode('fit-width');
    setRotation(0);
    setRenderError(null);
    setBaseSize(null);
    setOutline([]);
    setOutlineLoaded(false);
    setOutlineLoading(false);
    setSearchHits([]);
    setSearchInput('');
    setHighlightQuery('');
    setSearchLoading(false);
    if (pdfDoc) setRenderLoading(true);
    else setRenderLoading(false);
  }, [pdfDoc]);

  // 新文档总是从标准阅读视图开始；离开阅读页时也退出全屏 / 收起状态。
  useEffect(() => {
    setReaderViewMode('normal');
  }, [pdfDoc, setReaderViewMode]);

  useEffect(
    () => () => {
      setReaderViewMode('normal');
    },
    [setReaderViewMode],
  );

  // 全屏阅读时调用 Android 原生沉浸模式：隐藏系统状态栏与导航栏，退出时恢复。
  useEffect(() => {
    if (!isFullscreen) return;
    void setReaderImmersive(true).catch((error) => console.warn('进入全屏沉浸模式失败', error));
    return () => {
      void setReaderImmersive(false).catch((error) => console.warn('退出全屏沉浸模式失败', error));
    };
  }, [isFullscreen]);

  useEffect(() => {
    if (!isFullscreen) return;
    setPanel(null);
    setFullscreenControlsVisible(true);
    fullscreenTapRef.current = null;
    setDrawerOpen(false);
  }, [isFullscreen, setDrawerOpen]);

  // 浏览器预览可用 Esc 退出；Android 系统返回键由 AppProvider 的 backButton 监听优先处理。
  useEffect(() => {
    if (!readerFocus) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isFullscreen) leaveReaderFullscreen();
      else setReaderViewMode('normal');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFullscreen, leaveReaderFullscreen, readerFocus, setReaderViewMode]);

  useEffect(() => {
    setPageInput(String(readerPage));
  }, [readerPage]);

  // 测量阅读舞台可用区域，驱动适应宽度 / 适应整页。
  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = element.getBoundingClientRect();
        setStageSize((current) => {
          const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
          return Math.abs(current.width - next.width) < 1 && Math.abs(current.height - next.height) < 1 ? current : next;
        });
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener('orientationchange', measure);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('orientationchange', measure);
    };
  }, [pdfDoc]);

  useEffect(() => {
    if (!pdfDoc) {
      setBaseSize(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const page = await pdfDoc.getPage(readerPage);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: 1, rotation: combinedRotation(page, rotation) });
        setBaseSize({ page: readerPage, width: viewport.width, height: viewport.height });
      } catch (error) {
        if (!cancelled) setRenderError(`无法读取第 ${readerPage} 页：${errorMessage(error)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, readerPage, rotation]);

  const zoom = useMemo(() => {
    if (!baseSize) return 1;
    if (zoomMode === 'custom') return clamp(customZoom, 0.25, 4);
    // 收起菜单 / 全屏时阅读舞台边框与内边距会缩小，这里使用对应模式下的实际可用尺寸。
    const horizontalPadding = isFullscreen ? 0 : isMenuCollapsed ? 16 : 30;
    const verticalPadding = isMenuCollapsed ? 64 : isFullscreen ? 0 : 30;
    const availableWidth = Math.max(120, stageSize.width - horizontalPadding);
    const availableHeight = Math.max(90, stageSize.height - verticalPadding);
    if (zoomMode === 'fit-width') return clamp(availableWidth / baseSize.width, 0.25, 4);
    return clamp(Math.min(availableWidth / baseSize.width, availableHeight / baseSize.height), 0.2, 4);
  }, [baseSize, customZoom, isFullscreen, isMenuCollapsed, readerFocus, stageSize.height, stageSize.width, zoomMode]);

  const applyCustomZoom = useCallback(
    (value: number) => {
      setCustomZoom(clamp(value, 0.25, 4));
      setZoomMode('custom');
    },
    [],
  );

  // 高清渲染当前页并构建可选中 / 可高亮的文本层。每次渲染使用独立 Canvas，旧任务被取消。
  useEffect(() => {
    if (!pdfDoc || !baseSize || baseSize.page !== readerPage) return;
    let cancelled = false;
    const controller = new AbortController();
    setRenderLoading(true);
    setRenderError(null);
    textLayerRef.current?.replaceChildren();
    (async () => {
      try {
        const page = await pdfDoc.getPage(readerPage);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: zoom, rotation: combinedRotation(page, rotation) });
        const devicePixelRatio = window.devicePixelRatio || 1;
        const ratio = Math.max(1, Math.min(devicePixelRatio, 2.25, 3600 / Math.max(1, viewport.width)));
        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-canvas';
        await renderPageToCanvas(page, {
          scale: zoom,
          rotation,
          pixelRatio: ratio,
          canvas,
          signal: controller.signal,
          background: '#ffffff',
        });
        if (cancelled) return;
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        canvasHostRef.current?.replaceChildren(canvas);
        const previous = displayedPage.current;
        displayedPage.current = readerPage;
        if (previous !== null && previous !== readerPage) {
          stageRef.current?.scrollTo(0, 0);
          setHint({ key: performance.now(), text: `第 ${readerPage} / ${pdfDoc.numPages} 页` });
          if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            canvasHostRef.current?.parentElement?.animate?.([
              { transform: `translateX(${readerPage > previous ? 26 : -26}px)`, opacity: 0.72 },
              { transform: 'translateX(0)', opacity: 1 },
            ], { duration: 180, easing: 'cubic-bezier(.2,.75,.25,1)' });
          }
        }
        try {
          const textContent = await page.getTextContent();
          if (!cancelled && textLayerRef.current) {
            buildTextLayer(textLayerRef.current, viewport, textContent.items as unknown[], highlightQuery);
          }
        } catch {
          // 文本层失败不影响 PDF 页面显示。
        }
        if (!cancelled) setRenderLoading(false);
      } catch (error) {
        if (
          cancelled ||
          controller.signal.aborted ||
          (error instanceof Error && error.name === 'RenderingCancelledException')
        ) {
          return;
        }
        setRenderError(`第 ${readerPage} 页渲染失败：${errorMessage(error)}`);
        setRenderLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [baseSize, highlightQuery, pdfDoc, readerPage, rotation, zoom]);

  // 打开目录面板时按需加载大纲。
  useEffect(() => {
    if (panel !== 'outline' || !pdfDoc || outlineLoaded) return;
    let cancelled = false;
    setOutlineLoading(true);
    getDocumentOutline(pdfDoc)
      .then((nodes) => {
        if (cancelled) return;
        setOutline(nodes);
        setOutlineLoaded(true);
      })
      .catch((error) => {
        if (!cancelled) app.toast(`读取目录失败：${errorMessage(error)}`, 'error');
      })
      .finally(() => {
        if (!cancelled) setOutlineLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [app, outlineLoaded, panel, pdfDoc]);

  const goToPage = useCallback(
    (next: number) => {
      if (!pdfDoc) return;
      const target = clamp(Math.round(Number.isFinite(next) ? next : 1), 1, pdfDoc.numPages);
      app.setReaderPage(target);
    },
    [app, pdfDoc],
  );

  const submitPageInput = (event: FormEvent) => {
    event.preventDefault();
    const value = Number(pageInput);
    if (!Number.isInteger(value) || value < 1 || value > numPages) {
      app.toast(`请输入 1–${numPages} 之间的页码`, 'warn');
      setPageInput(String(readerPage));
      return;
    }
    goToPage(value);
    pageInputRef.current?.blur();
  };

  const runSearch = useCallback(async () => {
    const keyword = searchInput.trim();
    if (!pdfDoc) return;
    if (!keyword) {
      setSearchHits([]);
      setHighlightQuery('');
      app.toast('请输入要搜索的关键词', 'info', 2000);
      return;
    }
    setSearchLoading(true);
    setSearchProgress({ done: 0, total: numPages });
    try {
      const pages = await app.getAllTexts(undefined, (done, total) => setSearchProgress({ done, total }));
      const hits = searchTextPages(pages, keyword);
      setSearchHits(hits);
      setHighlightQuery(keyword);
      if (hits.length) {
        app.toast(`找到 ${hits.length} 处匹配，已在页面中高亮`, 'success', 2600);
      } else {
        app.toast(`没有找到“${keyword}”。扫描版 PDF 可先到 OCR 页面识别文字。`, 'info', 4800);
      }
    } catch (error) {
      app.toast(`全文搜索失败：${errorMessage(error)}`, 'error', 4500);
    } finally {
      setSearchLoading(false);
    }
  }, [app, numPages, pdfDoc, searchInput]);

  const clearSearch = () => {
    setSearchInput('');
    setHighlightQuery('');
    setSearchHits([]);
  };

  const jumpToPanel = (key: PanelKey) => setPanel(key);

  const enterFullscreen = useCallback(() => {
    setFullscreenControlsVisible(true);
    setReaderViewMode('fullscreen');
    // 浏览器预览需要在点击手势内请求 Fullscreen API；Android 由原生沉浸插件负责。
    void setReaderImmersive(true).catch(() => undefined);
  }, [setReaderViewMode]);

  const exitFullscreen = useCallback(() => {
    leaveReaderFullscreen();
    void setReaderImmersive(false).catch(() => undefined);
  }, [leaveReaderFullscreen]);

  const collapseMenu = useCallback(() => {
    setPanel(null);
    setReaderViewMode('collapsed');
  }, [setReaderViewMode]);

  const expandMenu = useCallback(() => {
    setReaderViewMode('normal');
  }, [setReaderViewMode]);

  // 全屏阅读：轻触页面中央区域切换悬浮控制条（拖动滚动或选择文字时不触发）。
  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isFullscreen) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    fullscreenTapRef.current = { x: event.clientX, y: event.clientY, at: Date.now() };
  };

  const handleStagePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isFullscreen) return;
    const start = fullscreenTapRef.current;
    fullscreenTapRef.current = null;
    if (!start) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12) return;
    if (Date.now() - start.at > 650) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, select, [role="button"]')) return;
    if (window.getSelection()?.toString()) return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (x < 0.18 || x > 0.82 || y < 0.18 || y > 0.82) return;
    setFullscreenControlsVisible((visible) => !visible);
  };

  const handleStagePointerCancel = () => {
    fullscreenTapRef.current = null;
  };

  if (!pdfDoc) {
    if (pdfLoading) {
      return (
        <div className="reader-loading-full">
          <Spinner size={30} />
          <strong>正在打开 PDF…</strong>
          <span>正在准备高清渲染资源</span>
        </div>
      );
    }
    return (
      <div className="reader-page">
        {pdfError ? (
          <InlineNotice tone="error" icon={<FileText size={18} />}>
            <b>打开失败</b>
            <p>{pdfError}</p>
          </InlineNotice>
        ) : null}
        <EmptyReader onPick={handlePick} loading={busyOpening} />
      </div>
    );
  }

  const stageClass = `reader-stage theme-${theme}`;
  const pageStyle: CSSProperties | undefined = baseSize
    ? { width: `${baseSize.width * zoom}px`, height: `${baseSize.height * zoom}px` }
    : undefined;
  const currentPageHits = searchHits.filter((hit) => hit.page === readerPage).length;
  const modalTitle = panel === 'thumbs' ? '页面缩略图' : panel === 'outline' ? '目录大纲' : '全文搜索';
  const modalSubtitle =
    panel === 'thumbs'
      ? `共 ${numPages} 页 · 滑动按需加载 · 点击任意页面直接跳转`
      : panel === 'outline'
        ? '点击章节跳转到对应页面'
        : '在本地文本层中搜索，命中关键词已在页面上黄色高亮';

  return (
    <div className={`reader-page reader-page-loaded ${isFullscreen ? 'is-reader-immersive' : isMenuCollapsed ? 'is-reader-collapsed' : ''}`}>
      <div className={`reader-top-chrome ${readerFocus ? 'is-collapsed' : ''}`} aria-hidden={readerFocus || undefined} inert={readerFocus || undefined}>
        <div className="reader-chrome-inner">
          <div className="reader-docbar card">
            <div className="reader-doc-identity">
              <span className="file-badge pdf">PDF</span>
              <div className="reader-doc-copy">
                <b title={fileName || '未命名.pdf'}>{fileName || '未命名.pdf'}</b>
                <span>{numPages} 页 · {formatBytes(fileSize)}</span>
              </div>
            </div>
            <div className="reader-docbar-actions">
              <button type="button" className="reader-view-button" onClick={enterFullscreen} aria-label="全屏阅读" title="全屏阅读">
                <Expand size={15} /><span>全屏</span>
              </button>
              <button type="button" className="reader-view-button" onClick={collapseMenu} aria-label="收起菜单" title="收起菜单">
                <PanelTopClose size={15} /><span>收起菜单</span>
              </button>
              <button type="button" className="icon-button reader-open-button" onClick={handlePick} disabled={busyOpening} aria-label="打开其他 PDF" title="打开其他 PDF">
                <FolderOpen size={18} />
              </button>
            </div>
          </div>

          <div className="reader-toolbar card" role="toolbar" aria-label="阅读器工具栏">
            <div className="reader-tool-row">
              <div className="tool-cluster">
                <button type="button" className="icon-button" onClick={() => applyCustomZoom((baseSize ? zoom : 1) - 0.2)} aria-label="缩小"><ZoomOut size={19} /></button>
                <button type="button" className="zoom-readout" onClick={() => applyCustomZoom(1)} aria-label="恢复 100% 缩放">{Math.round(zoom * 100)}%</button>
                <button type="button" className="icon-button" onClick={() => applyCustomZoom((baseSize ? zoom : 1) + 0.2)} aria-label="放大"><ZoomIn size={19} /></button>
              </div>
              <div className="tool-cluster">
                <button type="button" className={`chip-button ${zoomMode === 'fit-width' ? 'is-active' : ''}`} onClick={() => setZoomMode('fit-width')} title="适应宽度" aria-label="适应宽度"><Minimize2 size={15} /><span>适宽</span></button>
                <button type="button" className={`chip-button ${zoomMode === 'fit-page' ? 'is-active' : ''}`} onClick={() => setZoomMode('fit-page')} title="适应整页" aria-label="适应整页"><Maximize2 size={15} /><span>整页</span></button>
              </div>
              <div className="tool-cluster">
                <button type="button" className="icon-button" onClick={() => setRotation((value) => (value + 270) % 360)} aria-label="向左旋转 90 度"><RotateCcw size={18} /></button>
                <button type="button" className="icon-button" onClick={() => setRotation((value) => (value + 90) % 360)} aria-label="向右旋转 90 度"><RotateCw size={18} /></button>
              </div>
            </div>
            <div className="reader-tool-row reader-tool-row-second">
              <div className="tool-cluster page-controls">
                <button type="button" className="chip-button" onClick={() => goToPage(readerPage - 1)} disabled={readerPage <= 1}><ChevronLeft size={17} /><span>上页</span></button>
                <form className="page-jump-form" onSubmit={submitPageInput}>
                  <input
                    ref={pageInputRef}
                    aria-label="跳转到页码"
                    type="number"
                    min={1}
                    max={numPages}
                    inputMode="numeric"
                    value={pageInput}
                    onChange={(event) => setPageInput(event.target.value)}
                  />
                  <span>/ {numPages}</span>
                </form>
                <button type="button" className="chip-button" onClick={() => goToPage(readerPage + 1)} disabled={readerPage >= numPages}><span>下页</span><ChevronRight size={17} /></button>
              </div>
              <div className="theme-inline" aria-label="页面阅读主题">
                <Segmented value={theme} options={THEME_OPTIONS} onChange={setTheme} ariaLabel="阅读主题" />
              </div>
            </div>
            <div className="reader-quick-convert">
              <span className="quick-label"><Sparkles size={14} />快捷转换</span>
              <button type="button" className="quick-pill" onClick={() => app.navigate('word', 'pdf2word')}><FileText size={15} />转 Word</button>
              <button type="button" className="quick-pill" onClick={() => app.navigate('ppt', 'pdf2ppt')}><Presentation size={15} />转 PPT</button>
              <button type="button" className="quick-pill" onClick={() => app.navigate('long')}><FileImage size={15} />转长图</button>
              <button type="button" className="quick-pill" onClick={() => app.navigate('extract')}><ScanText size={15} />提取 / OCR</button>
              <button type="button" className="quick-pill quick-ai" onClick={() => app.navigate('ai')}><Sparkles size={15} />AI 助手</button>
            </div>
          </div>
        </div>
      </div>

      <div
        className={stageClass}
        ref={stageRef}
        onTouchStart={({ touches, currentTarget }) => {
          swipe.current = null;
          if (touches.length !== 1) {
            fullscreenTapRef.current = null;
            return;
          }
          const { clientX: x, clientY: y, identifier: id } = touches[0];
          const { scrollLeft, scrollWidth, clientWidth } = currentTarget;
          swipe.current = { x, y, id, scrollLeft, scrollWidth, clientWidth };
        }}
        onTouchMove={({ touches }) => {
          if (touches.length !== 1) swipe.current = null;
        }}
        onTouchCancel={() => { swipe.current = null; }}
        onTouchEnd={({ touches, changedTouches, currentTarget }) => {
          const start = swipe.current;
          swipe.current = null;
          const end = changedTouches[0];
          if (!start || touches.length || end?.identifier !== start.id || window.getSelection()?.toString()) return;
          const dx = end.clientX - start.x;
          const dy = end.clientY - start.y;
          const step = pageSwipe(dx, dy, start);
          if (!step || pageSwipe(dx, dy, currentTarget) !== step) return;
          if (readerPage + step < 1 || readerPage + step > numPages) {
            setHint({ key: performance.now(), text: step < 0 ? '已是第一页' : '已是最后一页' });
          } else {
            goToPage(readerPage + step);
          }
        }}
        onPointerDown={handleStagePointerDown}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerCancel}
      >
        {renderError ? (
          <div className="reader-stage-message">
            <InlineNotice tone="error" icon={<FileText size={18} />}>
              <b>页面渲染遇到问题</b><p>{renderError}</p>
            </InlineNotice>
          </div>
        ) : null}
        {!renderError && baseSize ? (
          <div className="pdf-page-shell" style={pageStyle}>
            <div className="pdf-canvas-host" ref={canvasHostRef} />
            <div className="pdf-text-layer" ref={textLayerRef} />
          </div>
        ) : null}
        {renderLoading && !renderError ? (
          <div className="reader-render-loading"><Spinner size={24} /><span>高清渲染第 {readerPage} 页…</span></div>
        ) : null}
        {!baseSize && !renderError ? (
          <div className="reader-render-loading"><Spinner size={24} /><span>读取页面尺寸…</span></div>
        ) : null}
      </div>

      {hint && (
        <div className="reader-page-hint" role="status" key={hint.key}>
          {hint.text}
        </div>
      )}

      <div className={`reader-bottom-chrome ${readerFocus ? 'is-collapsed' : ''}`} aria-hidden={readerFocus || undefined} inert={readerFocus || undefined}>
        <div className="reader-chrome-inner">
          <div className="reader-bottom-strip card">
            <button type="button" className="reader-strip-button" onClick={() => jumpToPanel('thumbs')}><Grid2X2 size={18} /><span>缩略图</span></button>
            <button type="button" className="reader-strip-button" onClick={() => jumpToPanel('outline')}><List size={18} /><span>目录</span></button>
            <button type="button" className="reader-strip-button" onClick={() => jumpToPanel('search')}>
              <Search size={18} /><span>搜索</span>
              {searchHits.length ? <em>{searchHits.length}</em> : null}
            </button>
            <span className="reader-strip-spacer" />
            <button type="button" className="reader-strip-button rotation-hint" onClick={() => setRotation((value) => (value + 90) % 360)} aria-label="旋转当前页面">
              <RotateCw size={18} /><span>旋转</span>
            </button>
          </div>
        </div>
      </div>

      {isMenuCollapsed ? (
        <div className="reader-collapsed-bar" role="toolbar" aria-label="收起菜单后的阅读控制">
          <button type="button" className="reader-collapsed-nav" onClick={() => goToPage(readerPage - 1)} disabled={readerPage <= 1} aria-label="上一页"><ChevronLeft size={18} /></button>
          <span className="reader-collapsed-page">第 {readerPage} / {numPages} 页</span>
          <button type="button" className="reader-collapsed-nav" onClick={() => goToPage(readerPage + 1)} disabled={readerPage >= numPages} aria-label="下一页"><ChevronRight size={18} /></button>
          <span className="reader-overlay-divider" aria-hidden="true" />
          <button type="button" className="reader-collapsed-nav" onClick={enterFullscreen} aria-label="全屏阅读" title="全屏阅读"><Expand size={16} /></button>
          <button type="button" className="reader-collapsed-expand" onClick={expandMenu}><PanelTopOpen size={16} /><span>展开菜单</span></button>
        </div>
      ) : null}

      {isFullscreen ? (
        <>
          <button type="button" className="reader-fs-exit" onClick={exitFullscreen} aria-label="退出全屏">
            <Shrink size={16} /><span>退出全屏</span>
          </button>
          <div
            className={`reader-fs-bar ${fullscreenControlsVisible ? 'is-visible' : ''}`}
            role="toolbar"
            aria-label="全屏阅读控制"
            aria-hidden={!fullscreenControlsVisible}
            inert={!fullscreenControlsVisible}
          >
            <button type="button" className="reader-fs-button" onClick={() => goToPage(readerPage - 1)} disabled={readerPage <= 1}><ChevronLeft size={18} /><span>上一页</span></button>
            <span className="reader-fs-page">第 {readerPage} / {numPages} 页</span>
            <button type="button" className="reader-fs-button" onClick={() => goToPage(readerPage + 1)} disabled={readerPage >= numPages}><span>下一页</span><ChevronRight size={18} /></button>
            <span className="reader-overlay-divider" aria-hidden="true" />
            <button type="button" className="reader-fs-button" onClick={exitFullscreen}><Shrink size={15} /><span>退出全屏</span></button>
          </div>
        </>
      ) : null}

      <Modal open={panel !== null} title={modalTitle} subtitle={panel ? modalSubtitle : undefined} onClose={() => setPanel(null)} size="lg">
        {panel === 'thumbs' ? (
          <ThumbnailBrowser
            doc={pdfDoc}
            numPages={numPages}
            activePage={readerPage}
            rotation={rotation}
            onSelect={(page) => {
              goToPage(page);
              setPanel(null);
            }}
          />
        ) : null}

        {panel === 'outline' ? (
          outlineLoading ? (
            <div className="panel-loading"><Spinner size={22} /><span>正在读取目录大纲…</span></div>
          ) : outline.length ? (
            <OutlineList
              nodes={outline}
              onSelect={(page) => {
                goToPage(page);
                setPanel(null);
              }}
            />
          ) : (
            <div className="panel-empty">
              <ListTree size={42} />
              <b>这份 PDF 没有目录大纲</b>
              <p>可以改用“缩略图”或“全文搜索”定位内容。</p>
            </div>
          )
        ) : null}

        {panel === 'search' ? (
          <div className="search-panel">
            <form className="search-form" onSubmit={(event) => { event.preventDefault(); runSearch(); }}>
              <div className="search-input-wrap">
                <Search size={18} />
                <input
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder="输入关键词，搜索全文…"
                  aria-label="全文搜索关键词"
                  autoCapitalize="off"
                  autoCorrect="off"
                  enterKeyHint="search"
                />
                {searchInput ? <button type="button" className="search-clear" onClick={clearSearch}>清除</button> : null}
              </div>
              <button type="submit" className="btn btn-primary" disabled={searchLoading}>{searchLoading ? '搜索中…' : '搜索'}</button>
            </form>
            {searchLoading ? (
              <div className="search-progress">
                <ProgressBar percent={searchProgress.total ? (searchProgress.done / searchProgress.total) * 100 : 0} />
                <span>正在提取文本并搜索：{searchProgress.done} / {searchProgress.total} 页</span>
              </div>
            ) : null}
            {!searchLoading && highlightQuery ? (
              <div className="search-summary">
                <span>关键词“<b>{highlightQuery}</b>”共 <b>{searchHits.length}</b> 处匹配{currentPageHits ? `，当前第 ${readerPage} 页 ${currentPageHits} 处` : ''}。</span>
                <button type="button" className="text-button" onClick={clearSearch}>清除高亮</button>
              </div>
            ) : null}
            {!searchLoading && searchHits.length ? (
              <div className="search-results">
                {searchHits.map((hit, index) => (
                  <button
                    key={`${hit.page}-${hit.index}-${index}`}
                    type="button"
                    className={`search-result ${hit.page === readerPage ? 'is-current' : ''}`}
                    onClick={() => {
                      goToPage(hit.page);
                      setPanel(null);
                    }}
                  >
                    <span className="search-page-badge">第 {hit.page} 页</span>
                    <HighlightedSnippet hit={hit} />
                    <ArrowRight size={16} />
                  </button>
                ))}
              </div>
            ) : null}
            {!searchLoading && highlightQuery && !searchHits.length ? (
              <div className="panel-empty compact">
                <Search size={36} />
                <b>没有找到匹配文字</b>
                <p>可能是扫描版 PDF，文字在图片里。请到“文字提取与 OCR”页运行 OCR 识别。</p>
              </div>
            ) : null}
            {!searchLoading && !highlightQuery ? (
              <div className="search-tips">
                <b>搜索提示</b>
                <p>电子版 PDF 可直接全文匹配并高亮；扫描版 PDF 请先运行 OCR 识别。长文档首次搜索会花几秒提取文本，之后会更快。</p>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
