import { useCallback, useState } from 'react';
import { useApp } from '../state';
import { pickPdfAsLocalFile } from '../lib/native';
import { errorMessage } from '../lib/utils';

/** 通过 Android 系统文件选择器选择 PDF 并加载到当前工作区。 */
export function usePdfPicker(goReader = false): { pick: () => Promise<void>; picking: boolean } {
  const app = useApp();
  const [picking, setPicking] = useState(false);
  const pick = useCallback(async () => {
    if (picking) return;
    setPicking(true);
    let picked = null;
    try {
      picked = await pickPdfAsLocalFile();
    } catch (error) {
      app.toast(errorMessage(error), 'error', 4200);
      setPicking(false);
      return;
    }
    if (!picked) {
      setPicking(false);
      return;
    }
    app.showBusy('正在打开 PDF…', '加载本地文档与中文 CMap 资源');
    try {
      await app.openPdf(picked, { goReader });
    } finally {
      app.hideBusy();
      setPicking(false);
    }
  }, [app, goReader, picking]);
  return { pick, picking };
}
