import './lib/polyfills';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { StatusBar, Style } from '@capacitor/status-bar';
import App from './App';
import { initPdfWorker } from './lib/pdfEngine';
import 'katex/dist/katex.min.css';
import './styles/app.css';

async function configureNativeChrome() {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await StatusBar.setOverlaysWebView({ overlay: false });
    await StatusBar.setStyle({ style: Style.Light });
    await StatusBar.setBackgroundColor({ color: '#0e192c' });
  } catch {
    // 状态栏样式因 Android 版本/主题有所差异；失败不影响应用功能。
  }
}

const workerReady = initPdfWorker().catch((error) => {
  console.error('PDF.js worker 初始化失败', error);
});
const chromeReady = configureNativeChrome();

function Startup() {
  useEffect(() => {
    const launch = document.getElementById('launch');
    if (!launch) return;
    void Promise.all([workerReady, chromeReady]).then(() => {
      requestAnimationFrame(() => {
        const start = performance.getEntriesByName('launch-frame')[0]?.startTime ?? performance.now();
        window.setTimeout(() => {
          launch.classList.add('leaving');
          window.setTimeout(() => launch.remove(), 320);
        }, Math.max(0, 860 - (performance.now() - start)));
      });
    });
  }, []);
  return <App />;
}

createRoot(document.getElementById('root')!).render(<Startup />);
