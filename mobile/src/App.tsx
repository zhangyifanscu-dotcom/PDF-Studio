import { useApp, AppProvider, type PageKey } from './state';
import { BottomNav, Drawer, FeedbackLayers, Onboarding, TopBar } from './components/Shell';
import ReaderPage from './pages/ReaderPage';
import ConvertHomePage from './pages/ConvertHomePage';
import ImagesToPdfPage from './pages/ImagesToPdfPage';
import WordPage from './pages/WordPage';
import PptPage from './pages/PptPage';
import LongImagePage from './pages/LongImagePage';
import ExtractPage from './pages/ExtractPage';
import AiPage from './pages/AiPage';
import HistoryPage from './pages/HistoryPage';
import AboutPage from './pages/AboutPage';

function PageView({ page }: { page: PageKey }) {
  switch (page) {
    case 'reader':
      return <ReaderPage />;
    case 'convert':
      return <ConvertHomePage />;
    case 'images':
      return <ImagesToPdfPage />;
    case 'word':
      return <WordPage />;
    case 'ppt':
      return <PptPage />;
    case 'long':
      return <LongImagePage />;
    case 'extract':
      return <ExtractPage />;
    case 'ai':
      return <AiPage />;
    case 'history':
      return <HistoryPage />;
    case 'about':
      return <AboutPage />;
    default:
      return <ReaderPage />;
  }
}

function Shell() {
  const app = useApp();
  const readerFocus = app.page === 'reader' && app.readerViewMode !== 'normal';
  const readerFullscreen = readerFocus && app.readerViewMode === 'fullscreen';
  const readerCollapsed = readerFocus && app.readerViewMode === 'collapsed';
  return (
    <div
      className={`app-shell page-${app.page}${readerFocus ? ' reader-focus' : ''}${readerFullscreen ? ' reader-immersive' : ''}${readerCollapsed ? ' reader-menu-collapsed' : ''}`}
    >
      <div className={`chrome-collapse ${readerFocus ? 'is-collapsed' : ''}`} aria-hidden={readerFocus || undefined} inert={readerFocus || undefined}>
        <TopBar />
      </div>
      <main className={`app-content page-${app.page}`} id="main-content">
        <div className="page-container">
          <PageView page={app.page} />
        </div>
      </main>
      <div className={`chrome-collapse chrome-collapse-bottom ${readerFocus ? 'is-collapsed' : ''}`} aria-hidden={readerFocus || undefined} inert={readerFocus || undefined}>
        <BottomNav />
      </div>
      <Drawer />
      <Onboarding />
      <FeedbackLayers />
    </div>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
