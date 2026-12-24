import { Preferences } from '@capacitor/preferences';
import { defaultAiSettings, normalizeAiSettings, type AiSettings } from './ai';
import { errorMessage } from './utils';

const KEYS = {
  onboarding: 'pdfstudio.onboarding.v1',
  aiSettings: 'pdfstudio.ai.settings.v1',
  updateSettings: 'pdfstudio.update.settings.v1',
  lanUrl: 'pdfstudio.lan.url.v1',
  history: 'pdfstudio.history.v1',
} as const;

export type HistoryOperation =
  | 'images-to-pdf'
  | 'pdf-to-word'
  | 'pdf-to-pptx'
  | 'pdf-to-long-image'
  | 'pdf-to-page-images'
  | 'pdf-to-text'
  | 'pdf-ocr'
  | 'office-to-pdf-lan'
  | 'ai-summary'
  | 'ai-export';

export interface HistoryRecord {
  id: string;
  operation: HistoryOperation;
  label: string;
  sourceNames: string[];
  outputNames: string[];
  outputCount: number;
  sizeBytes?: number;
  detail?: string;
  params?: Record<string, string | number | boolean>;
  status: 'success' | 'failed';
  createdAt: string;
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const { value } = await Preferences.get({ key });
    if (!value) return fallback;
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  await Preferences.set({ key, value: JSON.stringify(value) });
}

export async function hasCompletedOnboarding(): Promise<boolean> {
  try {
    const { value } = await Preferences.get({ key: KEYS.onboarding });
    return value === '1';
  } catch {
    return false;
  }
}

export async function markOnboardingCompleted(): Promise<void> {
  await Preferences.set({ key: KEYS.onboarding, value: '1' });
}

export async function loadAiSettings(): Promise<AiSettings> {
  const raw = await readJson<Partial<AiSettings> | null>(KEYS.aiSettings, null);
  return raw ? normalizeAiSettings(raw) : defaultAiSettings();
}

export async function saveAiSettings(settings: AiSettings): Promise<void> {
  await writeJson(KEYS.aiSettings, settings);
}

export interface UpdateSettings {
  autoCheck: boolean;
}

export async function loadUpdateSettings(): Promise<UpdateSettings> {
  const raw = await readJson<Partial<UpdateSettings> | null>(KEYS.updateSettings, null);
  return { autoCheck: raw?.autoCheck === true };
}

export async function saveUpdateSettings(settings: UpdateSettings): Promise<void> {
  await writeJson(KEYS.updateSettings, { autoCheck: !!settings.autoCheck });
}

export async function loadLanUrl(): Promise<string> {
  try {
    const { value } = await Preferences.get({ key: KEYS.lanUrl });
    return value || '';
  } catch {
    return '';
  }
}

export async function saveLanUrl(url: string): Promise<void> {
  await Preferences.set({ key: KEYS.lanUrl, value: url || '' });
}

const HISTORY_LIMIT = 80;

export async function loadHistory(): Promise<HistoryRecord[]> {
  const items = await readJson<HistoryRecord[]>(KEYS.history, []);
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && typeof item.id === 'string' && typeof item.createdAt === 'string')
    .slice(0, HISTORY_LIMIT);
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }
}

export async function addHistoryRecord(input: Omit<HistoryRecord, 'id' | 'createdAt'>): Promise<HistoryRecord> {
  const record: HistoryRecord = { ...input, id: newId(), createdAt: new Date().toISOString() };
  const existing = await loadHistory();
  await writeJson(KEYS.history, [record, ...existing].slice(0, HISTORY_LIMIT));
  return record;
}

export async function deleteHistoryRecord(id: string): Promise<HistoryRecord[]> {
  const existing = await loadHistory();
  const next = existing.filter((item) => item.id !== id);
  await writeJson(KEYS.history, next);
  return next;
}

export async function clearHistoryRecords(): Promise<void> {
  await writeJson(KEYS.history, []);
}

export function historyOperationLabel(operation: HistoryOperation): string {
  const labels: Record<HistoryOperation, string> = {
    'images-to-pdf': '图片合成 PDF',
    'pdf-to-word': 'PDF 转 Word',
    'pdf-to-pptx': 'PDF 转 PPT',
    'pdf-to-long-image': 'PDF 转长图',
    'pdf-to-page-images': 'PDF 逐页转图片',
    'pdf-to-text': 'PDF 文字提取',
    'pdf-ocr': 'OCR 识别',
    'office-to-pdf-lan': '局域网 Office 转 PDF',
    'ai-summary': 'AI 文档总结',
    'ai-export': 'AI 笔记导出',
  };
  return labels[operation] || operation;
}

export async function safeAddHistory(input: Omit<HistoryRecord, 'id' | 'createdAt'>): Promise<HistoryRecord | null> {
  try {
    return await addHistoryRecord(input);
  } catch (error) {
    console.warn('记录本地历史失败：', errorMessage(error));
    return null;
  }
}

/** 测试与排障使用：只清理 PDF Studio 自身键，不触碰其他存储。 */
export async function clearMobileAppStorage(): Promise<void> {
  await Promise.all(Object.values(KEYS).map((key) => Preferences.remove({ key })));
}
