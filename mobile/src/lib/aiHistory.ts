/**
 * AI 文档总结与多轮问答的本机历史存储。
 *
 * * 主存储使用 IndexedDB（避免 localStorage 的 5MB 容量限制，适合保存多份长篇总结与问答）；
 * * 以文档内容 SHA-256 前 16 位作为稳定的 sessionKey（文档重命名或重新打开仍可恢复）；
 * * 最多保留最近 60 个文档会话，超出时按 updatedAt 淘汰最旧会话。
 */

export const AI_HISTORY_MAX_SESSIONS = 60;
export const AI_HISTORY_DB_NAME = 'pdfstudio-ai-history';
export const AI_HISTORY_STORE_NAME = 'sessions';
const DOCUMENTS = 'documents';
export const MAX_CACHED_PDF_BYTES = 25 * 1024 * 1024;
const MAX_CACHED_PDFS = 8;

interface CachedPdf {
  sessionKey: string;
  bytes: Uint8Array;
  updatedAt: number;
}

export interface AiStoredSummary {
  mode: string;
  modeLabel: string;
  pageRange: string;
  content: string;
  meta: Record<string, unknown>;
  updatedAt: string;
}

export interface AiStoredChatMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string;
}

export interface AiStoredSession {
  sessionKey: string;
  docName: string;
  pageCount: number;
  lastPage?: number;
  updatedAt: string;
  summary: AiStoredSummary | null;
  chats: AiStoredChatMessage[];
}

export interface AiSessionListItem {
  sessionKey: string;
  docName: string;
  pageCount: number;
  updatedAt: string;
  hasSummary: boolean;
  summaryMode: string | null;
  summaryModeLabel: string | null;
  summaryChars: number;
  chatCount: number;
  preview: string;
}

export interface AiHistoryBackend {
  getAll(): Promise<AiStoredSession[]>;
  put(session: AiStoredSession): Promise<void>;
  delete(sessionKey: string): Promise<void>;
  clear(): Promise<void>;
}

export interface AiHistoryStore {
  list(): Promise<AiSessionListItem[]>;
  get(sessionKey: string): Promise<AiStoredSession | null>;
  save(session: AiStoredSession): Promise<AiStoredSession>;
  remove(sessionKey: string): Promise<void>;
  clear(): Promise<void>;
}

const MAX_TEXT_LENGTH = 500_000;
const MAX_CHAT_MESSAGES = 500;

function cleanText(value: unknown, limit = MAX_TEXT_LENGTH): string {
  if (value == null) return '';
  const text = typeof value === 'string' ? value : String(value);
  return text.length > limit ? text.slice(0, limit) : text;
}

function normalizeSummary(raw: AiStoredSummary | null | undefined): AiStoredSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const mode = cleanText(raw.mode, 40).trim().toLowerCase() || 'summary';
  const content = cleanText(raw.content, MAX_TEXT_LENGTH);
  const updatedAt = cleanText(raw.updatedAt, 80).trim() || new Date().toISOString();
  return {
    mode,
    modeLabel: cleanText(raw.modeLabel, 80).trim() || mode,
    pageRange: cleanText(raw.pageRange, 200).trim(),
    content,
    meta: raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {},
    updatedAt,
  };
}

function normalizeChats(raw: AiStoredChatMessage[] | null | undefined): AiStoredChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const chats: AiStoredChatMessage[] = [];
  for (const item of raw.slice(0, MAX_CHAT_MESSAGES)) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
    const content = cleanText(item.content, 100_000);
    if (!content.trim()) continue;
    const message: AiStoredChatMessage = { role: item.role, content };
    if (item.createdAt) message.createdAt = cleanText(item.createdAt, 80);
    chats.push(message);
  }
  return chats;
}

export function normalizeAiStoredSession(input: AiStoredSession): AiStoredSession {
  const sessionKey = cleanText(input?.sessionKey, 128).trim();
  if (!sessionKey) throw new Error('会话标识不能为空');
  const pageCount = Number(input?.pageCount);
  const updatedAt = cleanText(input?.updatedAt, 80).trim() || new Date().toISOString();
  return {
    sessionKey,
    docName: cleanText(input?.docName, 260).trim() || '未命名.pdf',
    pageCount: Number.isFinite(pageCount) ? Math.max(0, Math.round(pageCount)) : 0,
    ...(input.lastPage !== undefined && Number.isInteger(input.lastPage) && input.lastPage > 0 && input.lastPage <= pageCount
      ? { lastPage: input.lastPage }
      : {}),
    updatedAt,
    summary: normalizeSummary(input?.summary),
    chats: normalizeChats(input?.chats),
  };
}

function sessionTimestamp(session: AiStoredSession): number {
  const parsed = Date.parse(session.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortSessions(sessions: AiStoredSession[]): AiStoredSession[] {
  return [...sessions].sort((left, right) => {
    const delta = sessionTimestamp(right) - sessionTimestamp(left);
    if (delta !== 0) return delta;
    return right.updatedAt.localeCompare(left.updatedAt);
  });
}

export function toAiSessionListItem(session: AiStoredSession): AiSessionListItem {
  const summaryContent = session.summary?.content?.trim() || '';
  const preview = summaryContent
    ? summaryContent.slice(0, 160)
    : (session.chats[session.chats.length - 1]?.content || '').trim().slice(0, 160);
  return {
    sessionKey: session.sessionKey,
    docName: session.docName,
    pageCount: session.pageCount,
    updatedAt: session.updatedAt,
    hasSummary: Boolean(summaryContent),
    summaryMode: session.summary?.mode || null,
    summaryModeLabel: session.summary?.modeLabel || null,
    summaryChars: summaryContent.length,
    chatCount: session.chats.length,
    preview,
  };
}

export function createAiHistoryStore(
  backend: AiHistoryBackend,
  options: { maxSessions?: number } = {},
): AiHistoryStore {
  const maxSessions = Math.max(1, Math.round(options.maxSessions ?? AI_HISTORY_MAX_SESSIONS));
  // 串行化写入，避免连续保存总结/问答时出现读-改-写竞争。
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  return {
    async list(): Promise<AiSessionListItem[]> {
      const all = await backend.getAll();
      return sortSessions(all.filter((item) => item && typeof item.sessionKey === 'string')).map(toAiSessionListItem);
    },

    async get(sessionKey: string): Promise<AiStoredSession | null> {
      const key = String(sessionKey || '').trim();
      if (!key) return null;
      const all = await backend.getAll();
      const found = all.find((item) => item && item.sessionKey === key);
      return found ? normalizeAiStoredSession(found) : null;
    },

    save(input: AiStoredSession): Promise<AiStoredSession> {
      return serial(async () => {
        const session = normalizeAiStoredSession(input);
        const all = await backend.getAll();
        const merged = sortSessions([
          session,
          ...all.filter((item) => item && item.sessionKey && item.sessionKey !== session.sessionKey),
        ]);
        const kept = merged.slice(0, maxSessions);
        const keptKeys = new Set(kept.map((item) => item.sessionKey));
        await backend.put(session);
        for (const item of merged.slice(maxSessions)) {
          if (!keptKeys.has(item.sessionKey) && item.sessionKey !== session.sessionKey) {
            await backend.delete(item.sessionKey);
          }
        }
        // 极端情况下（传入很旧的 updatedAt）新保存的会话仍排在保留列表之外时，删除最旧的其他会话以保留当前写入。
        if (!keptKeys.has(session.sessionKey)) {
          while (kept.length >= maxSessions && kept.length) {
            const candidate = kept.pop();
            if (candidate && candidate.sessionKey !== session.sessionKey) await backend.delete(candidate.sessionKey);
          }
        }
        return session;
      });
    },

    remove(sessionKey: string): Promise<void> {
      return serial(async () => {
        const key = String(sessionKey || '').trim();
        if (key) await backend.delete(key);
      });
    },

    clear(): Promise<void> {
      return serial(() => backend.clear());
    },
  };
}

/** 测试与离线环境使用：纯内存后端，不触碰浏览器 IndexedDB。 */
export function createMemoryAiHistoryBackend(
  initial: AiStoredSession[] = [],
  documents = new Map<string, CachedPdf>(),
): AiHistoryBackend {
  const map = new Map<string, AiStoredSession>();
  for (const item of initial) {
    if (item && item.sessionKey) map.set(item.sessionKey, item);
  }
  return {
    async getAll() {
      return [...map.values()].map((item) => ({ ...item, chats: [...item.chats] }));
    },
    async put(session) {
      map.set(session.sessionKey, session);
    },
    async delete(sessionKey) {
      map.delete(sessionKey);
      documents.delete(sessionKey);
    },
    async clear() {
      map.clear();
      documents.clear();
    },
  };
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB 请求失败'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB 事务失败'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB 事务已中止'));
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openAiHistoryDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('当前环境不支持 IndexedDB'));
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(AI_HISTORY_DB_NAME, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(AI_HISTORY_STORE_NAME)) {
          db.createObjectStore(AI_HISTORY_STORE_NAME, { keyPath: 'sessionKey' });
        }
        if (!db.objectStoreNames.contains(DOCUMENTS)) {
          const documents = db.createObjectStore(DOCUMENTS, { keyPath: 'sessionKey' });
          documents.createIndex('updatedAt', 'updatedAt');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error || new Error('无法打开 IndexedDB'));
      };
    });
  }
  return dbPromise;
}

export function createIndexedDbAiHistoryBackend(): AiHistoryBackend {
  return {
    async getAll() {
      const db = await openAiHistoryDb();
      const tx = db.transaction(AI_HISTORY_STORE_NAME, 'readonly');
      const store = tx.objectStore(AI_HISTORY_STORE_NAME);
      const result = await requestToPromise<AiStoredSession[]>(store.getAll());
      return Array.isArray(result) ? result : [];
    },
    async put(session) {
      const db = await openAiHistoryDb();
      const tx = db.transaction(AI_HISTORY_STORE_NAME, 'readwrite');
      tx.objectStore(AI_HISTORY_STORE_NAME).put(session);
      await transactionDone(tx);
    },
    async delete(sessionKey) {
      const db = await openAiHistoryDb();
      const tx = db.transaction([AI_HISTORY_STORE_NAME, DOCUMENTS], 'readwrite');
      tx.objectStore(DOCUMENTS).delete(sessionKey);
      tx.objectStore(AI_HISTORY_STORE_NAME).delete(sessionKey);
      await transactionDone(tx);
    },
    async clear() {
      const db = await openAiHistoryDb();
      const tx = db.transaction([AI_HISTORY_STORE_NAME, DOCUMENTS], 'readwrite');
      tx.objectStore(DOCUMENTS).clear();
      tx.objectStore(AI_HISTORY_STORE_NAME).clear();
      await transactionDone(tx);
    },
  };
}

const memoryDocuments = new Map<string, CachedPdf>();
const useMemory = typeof indexedDB === 'undefined';
const defaultStore = createAiHistoryStore(useMemory
  ? createMemoryAiHistoryBackend([], memoryDocuments)
  : createIndexedDbAiHistoryBackend());

// 同一毫秒内的连续访问也要有确定的淘汰顺序。
let lastAccess = 0;
function nextAccess(): number {
  lastAccess = Math.max(Date.now(), lastAccess + 1);
  return lastAccess;
}

export async function saveCachedSessionPdf(sessionKey: string, bytes: Uint8Array, requireSession = false): Promise<void> {
  const key = sessionKey.trim();
  if (!key || !bytes?.byteLength || bytes.byteLength > MAX_CACHED_PDF_BYTES) return;
  try {
    if (useMemory) {
      if (requireSession && !await defaultStore.get(key)) return;
      memoryDocuments.set(key, { sessionKey: key, bytes: bytes.slice(), updatedAt: nextAccess() });
      if (memoryDocuments.size > MAX_CACHED_PDFS) {
        const oldest = [...memoryDocuments.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
        memoryDocuments.delete(oldest.sessionKey);
      }
      return;
    }

    const db = await openAiHistoryDb();
    const tx = db.transaction(requireSession ? [DOCUMENTS, AI_HISTORY_STORE_NAME] : DOCUMENTS, 'readwrite');
    const docs = tx.objectStore(DOCUMENTS);
    const write = () => {
      docs.put({ sessionKey: key, bytes, updatedAt: nextAccess() });
      // 只取按时间排序的主键，不将其他 PDF 读入内存。
      const keys = docs.index('updatedAt').getAllKeys();
      keys.onsuccess = () => {
        for (const oldKey of keys.result.slice(0, -MAX_CACHED_PDFS)) docs.delete(oldKey);
      };
    };
    if (requireSession) {
      // getData() 可能晚于删除操作完成，检查与写入必须在同一个事务中。
      const exists = tx.objectStore(AI_HISTORY_STORE_NAME).count(key);
      exists.onsuccess = () => { if (exists.result) write(); };
    } else {
      write();
    }
    await transactionDone(tx);
  } catch {
    // 配额不足等缓存错误不影响已经保存的会话。
  }
}

export async function getCachedSessionPdf(sessionKey: string): Promise<Uint8Array | null> {
  const key = sessionKey.trim();
  if (!key) return null;
  let bytes: Uint8Array | null = null;
  try {
    if (useMemory) {
      const doc = memoryDocuments.get(key);
      if (!doc) return null;
      doc.updatedAt = nextAccess();
      return doc.bytes.slice();
    }
    const db = await openAiHistoryDb();
    const tx = db.transaction(DOCUMENTS, 'readwrite');
    const docs = tx.objectStore(DOCUMENTS);
    const request = docs.get(key);
    request.onsuccess = () => {
      const doc: CachedPdf | undefined = request.result;
      if (!doc?.bytes?.byteLength || doc.bytes.byteLength > MAX_CACHED_PDF_BYTES) return;
      bytes = doc.bytes;
      docs.put({ ...doc, updatedAt: nextAccess() });
    };
    await transactionDone(tx);
  } catch {
    // 刷新访问时间失败时仍可使用已读出的文档。
  }
  return bytes;
}

async function removeCachedPdfs(key?: string): Promise<void> {
  try {
    if (useMemory) {
      if (key === undefined) memoryDocuments.clear();
      else memoryDocuments.delete(key);
      return;
    }
    const db = await openAiHistoryDb();
    const tx = db.transaction(DOCUMENTS, 'readwrite');
    const docs = tx.objectStore(DOCUMENTS);
    if (key === undefined) docs.clear();
    else docs.delete(key);
    await transactionDone(tx);
  } catch {
    // 缓存不可用。
  }
}

export function deleteCachedSessionPdf(sessionKey: string): Promise<void> {
  return removeCachedPdfs(sessionKey.trim());
}

export function clearCachedSessionPdfs(): Promise<void> {
  return removeCachedPdfs();
}

export async function listAiSessions(): Promise<AiSessionListItem[]> {
  return defaultStore.list();
}

export async function getAiSession(sessionKey: string): Promise<AiStoredSession | null> {
  return defaultStore.get(sessionKey);
}

export async function saveAiSession(session: AiStoredSession): Promise<AiStoredSession> {
  return defaultStore.save(session);
}

export async function deleteAiSession(sessionKey: string): Promise<void> {
  return defaultStore.remove(sessionKey);
}

export async function clearAiSessions(): Promise<void> {
  return defaultStore.clear();
}

function bytesToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let index = 0; index < bytes.length; index += 1) {
    hex += bytes[index].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * 计算文档内容指纹：SHA-256 前 16 位十六进制。
 * 在缺少 WebCrypto 的环境（极旧 WebView / 非安全上下文）回退到确定性 64 位哈希，仍保证同一 PDF 得到同一键。
 */
export async function fingerprintBytes(bytes: Uint8Array): Promise<string> {
  if (!bytes || !bytes.length) return '';
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const digest = await subtle.digest('SHA-256', data);
      return bytesToHex(digest).slice(0, 16);
    } catch {
      // 回退到下面的纯 JS 哈希。
    }
  }
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < bytes.length; index += 1) {
    const value = bytes[index];
    first ^= value;
    first = Math.imul(first, 0x01000193) >>> 0;
    second ^= (value + (index & 0xff)) & 0xff;
    second = Math.imul(second ^ (second >>> 13), 0x5bd1e995) >>> 0;
  }
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, '0');
  return `${hex(first)}${hex(second)}`;
}
