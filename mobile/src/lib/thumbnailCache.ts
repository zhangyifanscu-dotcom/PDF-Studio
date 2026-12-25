/**
 * 大页数 PDF 缩略图内存管理：
 *
 * * ThumbnailCache：LRU 上限缓存（默认最多 36 张），淘汰时主动调用 URL.revokeObjectURL 释放内存；
 *   传入当前视口锚点页时，优先淘汰离锚点最远的条目，避免用户正在浏览的区域被回收。
 * * ThumbnailQueue：单并发串行队列，同一时刻只渲染 1 页；支持按 key 取消排队中/渲染中的旧任务。
 */

export const THUMBNAIL_MAX_ENTRIES = 36;
export const THUMBNAIL_TARGET_WIDTH = 160;
export const THUMBNAIL_JPEG_QUALITY = 0.68;
export const THUMBNAIL_ROOT_MARGIN = '240px 0px';

export interface ThumbnailEntry {
  key: string;
  page: number;
  url: string;
  width?: number;
  height?: number;
}

export type ObjectUrlRevoker = (url: string) => void;

export const defaultRevokeObjectUrl: ObjectUrlRevoker = (url) => {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
};

export interface ThumbnailCacheOptions {
  maxEntries?: number;
  revokeObjectUrl?: ObjectUrlRevoker;
}

export class ThumbnailCache {
  private readonly entries = new Map<string, ThumbnailEntry>();
  private readonly maxEntries: number;
  private readonly revoke: ObjectUrlRevoker;

  constructor(options: ThumbnailCacheOptions = {}) {
    const configured = Math.floor(Number(options.maxEntries ?? THUMBNAIL_MAX_ENTRIES));
    this.maxEntries = Number.isFinite(configured) && configured > 0 ? configured : THUMBNAIL_MAX_ENTRIES;
    this.revoke = options.revokeObjectUrl || defaultRevokeObjectUrl;
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): ThumbnailEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // LRU：访问后移动到最新位置。
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  values(): ThumbnailEntry[] {
    return [...this.entries.values()];
  }

  /**
   * 写入条目并触发淘汰。anchorPage 为当前视口附近页码时优先淘汰离它最远的条目；
   * 否则按 LRU（最久未访问）淘汰。刚写入的 entry.key 在淘汰时受保护。
   */
  set(entry: ThumbnailEntry, anchorPage?: number): ThumbnailEntry {
    const existing = this.entries.get(entry.key);
    if (existing && existing.url !== entry.url) this.revoke(existing.url);
    if (existing) this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
    while (this.entries.size > this.maxEntries) {
      const victim = this.pickVictim(anchorPage, entry.key);
      if (!victim) break;
      this.entries.delete(victim.key);
      this.revoke(victim.url);
    }
    return entry;
  }

  private pickVictim(anchorPage: number | undefined, protectedKey: string): ThumbnailEntry | undefined {
    const candidates = [...this.entries.values()].filter((item) => item.key !== protectedKey);
    if (!candidates.length) return undefined;
    if (anchorPage != null && Number.isFinite(anchorPage)) {
      let victim = candidates[0];
      let farthest = Math.abs(victim.page - anchorPage);
      for (const candidate of candidates.slice(1)) {
        const distance = Math.abs(candidate.page - anchorPage);
        // Map 迭代顺序即插入/访问顺序；距离相同时优先淘汰更久未访问的条目。
        if (distance > farthest) {
          victim = candidate;
          farthest = distance;
        }
      }
      return victim;
    }
    return candidates[0];
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.revoke(entry.url);
    return true;
  }

  /** 切换文档、关闭缩略图面板或旋转页面时全部清空并释放所有 ObjectURL。 */
  clear(): void {
    const urls = [...this.entries.values()].map((entry) => entry.url);
    this.entries.clear();
    for (const url of urls) this.revoke(url);
  }
}

export interface ThumbnailQueueTask<T = unknown> {
  key: string;
  page: number;
  run: (signal: AbortSignal) => Promise<T>;
}

interface PendingTask {
  key: string;
  page: number;
  controller: AbortController;
  run: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  cancelled: boolean;
}

function abortError(message = '缩略图任务已取消'): Error {
  if (typeof DOMException !== 'undefined') return new DOMException(message, 'AbortError');
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/** 单并发串行队列：同一时刻最多渲染 1 张缩略图；支持立即取消不可见/旧文档任务。 */
export class ThumbnailQueue {
  private pending: PendingTask[] = [];
  private active: PendingTask | null = null;
  private draining = false;

  get pendingCount(): number {
    return this.pending.length;
  }

  get activeCount(): number {
    return this.active ? 1 : 0;
  }

  get activeKey(): string | null {
    return this.active ? this.active.key : null;
  }

  isPendingOrActive(key: string): boolean {
    if (this.active && this.active.key === key && !this.active.cancelled) return true;
    return this.pending.some((task) => task.key === key && !task.cancelled);
  }

  enqueue<T>(task: ThumbnailQueueTask<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const pending: PendingTask = {
        key: task.key,
        page: task.page,
        controller: new AbortController(),
        run: task.run as (signal: AbortSignal) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        cancelled: false,
      };
      this.pending.push(pending);
      void this.drain();
    });
  }

  cancel(key: string): boolean {
    return this.cancelWhere((taskKey) => taskKey === key);
  }

  cancelWhere(predicate: (key: string, page: number) => boolean): boolean {
    let cancelled = false;
    const remaining: PendingTask[] = [];
    for (const task of this.pending) {
      if (!task.cancelled && predicate(task.key, task.page)) {
        this.cancelTask(task);
        cancelled = true;
      } else if (!task.cancelled) {
        remaining.push(task);
      }
    }
    this.pending = remaining;
    if (this.active && !this.active.cancelled && predicate(this.active.key, this.active.page)) {
      this.cancelTask(this.active);
      cancelled = true;
    }
    return cancelled;
  }

  cancelAll(): boolean {
    return this.cancelWhere(() => true);
  }

  /** 仅保留 keys 中的任务，其余（已离开视口）立即取消。 */
  retainOnly(keys: Iterable<string>): boolean {
    const keep = new Set(keys);
    return this.cancelWhere((key) => !keep.has(key));
  }

  private cancelTask(task: PendingTask): void {
    task.cancelled = true;
    try {
      task.controller.abort();
    } catch {
      // 忽略 abort 异常。
    }
    task.reject(abortError());
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.length) {
        const task = this.pending.shift() as PendingTask;
        if (task.cancelled) continue;
        this.active = task;
        try {
          const result = await task.run(task.controller.signal);
          if (!task.cancelled) task.resolve(result);
        } catch (error) {
          if (!task.cancelled) task.reject(error);
        } finally {
          if (this.active === task) this.active = null;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
