import test from 'node:test';
import assert from 'node:assert/strict';
import {
  THUMBNAIL_JPEG_QUALITY,
  THUMBNAIL_MAX_ENTRIES,
  THUMBNAIL_ROOT_MARGIN,
  THUMBNAIL_TARGET_WIDTH,
  ThumbnailCache,
  ThumbnailQueue,
} from '../lib/thumbnailCache';

function entry(page: number, url = `blob:thumb-${page}`) {
  return { key: `k-${page}`, page, url };
}

test('缩略图 LRU 缓存：超过上限淘汰最久未使用条目并 revokeObjectURL', () => {
  const revoked: string[] = [];
  const cache = new ThumbnailCache({ maxEntries: 3, revokeObjectUrl: (url) => revoked.push(url) });
  cache.set(entry(1));
  cache.set(entry(2));
  cache.set(entry(3));
  assert.equal(cache.size, 3);
  assert.deepEqual(revoked, []);

  // 访问第 1 页使其成为最近使用，再写入第 4 页应淘汰第 2 页。
  assert.ok(cache.get('k-1'));
  cache.set(entry(4));
  assert.equal(cache.size, 3);
  assert.equal(cache.has('k-2'), false);
  assert.equal(cache.has('k-1'), true);
  assert.deepEqual(revoked, ['blob:thumb-2']);

  // 再访问第 3 页后写入第 5 页，应淘汰最久未使用的第 1 页。
  assert.ok(cache.get('k-3'));
  cache.set(entry(5));
  assert.equal(cache.has('k-1'), false);
  assert.deepEqual(revoked, ['blob:thumb-2', 'blob:thumb-1']);
});

test('缩略图缓存：传入当前锚点页时优先淘汰离视口最远的条目', () => {
  const revoked: string[] = [];
  const cache = new ThumbnailCache({ maxEntries: 4, revokeObjectUrl: (url) => revoked.push(url) });
  cache.set(entry(1));
  cache.set(entry(2));
  cache.set(entry(80));
  cache.set(entry(5));

  // 当前阅读区域在第 3 页附近：应淘汰最远的第 80 页，而不是最旧的第 1 页。
  cache.set(entry(4), 3);
  assert.equal(cache.size, 4);
  assert.equal(cache.has('k-80'), false);
  assert.equal(cache.has('k-1'), true);
  assert.deepEqual(revoked, ['blob:thumb-80']);

  // 刚写入的条目不会被自己触发淘汰。
  const newest = entry(200);
  cache.set(newest, 1);
  assert.equal(cache.has('k-200'), true);
  assert.equal(cache.size, 4);
  // 锚点在第 1 页，最远的是第 200 页之外当前缓存中的最远页（第 5 页）。
  assert.equal(cache.has('k-5'), false);
});

test('缩略图缓存：覆盖、删除、清空与切换文档时释放全部 ObjectURL', () => {
  const revoked: string[] = [];
  const cache = new ThumbnailCache({ maxEntries: 2, revokeObjectUrl: (url) => revoked.push(url) });
  cache.set({ key: 'k-1', page: 1, url: 'blob:old' });
  cache.set({ key: 'k-1', page: 1, url: 'blob:new' });
  assert.deepEqual(revoked, ['blob:old']);
  assert.equal(cache.get('k-1')?.url, 'blob:new');

  cache.set({ key: 'k-2', page: 2, url: 'blob:two' });
  cache.delete('k-2');
  assert.equal(cache.has('k-2'), false);
  assert.deepEqual(revoked, ['blob:old', 'blob:two']);

  cache.set({ key: 'k-3', page: 3, url: 'blob:three' });
  cache.clear();
  assert.equal(cache.size, 0);
  assert.deepEqual(revoked, ['blob:old', 'blob:two', 'blob:new', 'blob:three']);
  assert.equal(cache.delete('k-1'), false);
  assert.equal(cache.get('k-1'), undefined);
});

test('缩略图单并发串行队列：同一时刻最多渲染 1 页，按顺序完成', async () => {
  const queue = new ThumbnailQueue();
  assert.equal(queue.pendingCount, 0);
  assert.equal(queue.activeCount, 0);
  let running = 0;
  let maxRunning = 0;
  const started: number[] = [];
  const finished: number[] = [];

  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const task = (page: number, delay: number) => queue.enqueue({
    key: `k-${page}`,
    page,
    run: async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      started.push(page);
      await wait(delay);
      running -= 1;
      finished.push(page);
      return page;
    },
  });

  const promises = [task(1, 12), task(2, 2), task(3, 1)];
  assert.equal(queue.activeCount, 1);
  assert.equal(queue.pendingCount, 2);
  assert.equal(queue.activeKey, 'k-1');
  const results = await Promise.all(promises);
  assert.deepEqual(results, [1, 2, 3]);
  assert.deepEqual(started, [1, 2, 3]);
  assert.deepEqual(finished, [1, 2, 3]);
  assert.equal(maxRunning, 1);
  assert.equal(queue.activeCount, 0);
  assert.equal(queue.pendingCount, 0);
});

test('缩略图队列取消：离开视口的排队任务立即取消，不再执行；取消不存在的 key 返回 false', async () => {
  const queue = new ThumbnailQueue();
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  let releaseFirst: () => void = () => undefined;
  const executed: number[] = [];
  const signals: Record<number, AbortSignal> = {};

  const first = queue.enqueue({
    key: 'k-1',
    page: 1,
    run: async (signal) => {
      signals[1] = signal;
      executed.push(1);
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      return 1;
    },
  });
  const second = queue.enqueue({
    key: 'k-2',
    page: 2,
    run: async () => {
      executed.push(2);
      await wait(1);
      return 2;
    },
  });
  const third = queue.enqueue({
    key: 'k-3',
    page: 3,
    run: async (signal) => {
      signals[3] = signal;
      executed.push(3);
      return 3;
    },
  });

  assert.equal(queue.isPendingOrActive('k-2'), true);
  assert.equal(queue.isPendingOrActive('k-9'), false);
  assert.equal(queue.cancel('k-9'), false);
  assert.equal(queue.cancel('k-2'), true);
  assert.equal(queue.isPendingOrActive('k-2'), false);
  await assert.rejects(second, (error: Error) => error.name === 'AbortError');

  // 取消正在渲染的不可见任务：signal 被 abort，后续排队任务仍继续执行。
  assert.equal(queue.cancel('k-1'), true);
  assert.equal(signals[1].aborted, true);
  await assert.rejects(first, (error: Error) => error.name === 'AbortError');
  releaseFirst();
  assert.equal(await third, 3);
  assert.equal(signals[3].aborted, false);
  assert.deepEqual(executed, [1, 3]);
  assert.equal(queue.isPendingOrActive('k-3'), false);
});

test('缩略图队列：retainOnly / cancelAll 清空不可见或切文档的旧任务', async () => {
  const queue = new ThumbnailQueue();
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const executed: number[] = [];
  const blocking = queue.enqueue({
    key: 'doc1:p1',
    page: 1,
    run: async () => {
      executed.push(1);
      await wait(15);
      return 1;
    },
  });
  const keep = queue.enqueue({ key: 'doc1:p2', page: 2, run: async () => { executed.push(2); return 2; } });
  const drop = queue.enqueue({ key: 'old:p3', page: 3, run: async () => { executed.push(3); return 3; } });
  const dropActive = queue.retainOnly(['doc1:p1', 'doc1:p2']);
  assert.equal(dropActive, true);
  await assert.rejects(drop, (error: Error) => error.name === 'AbortError');
  assert.equal(await keep, 2);
  assert.equal(await blocking, 1);
  assert.deepEqual(executed, [1, 2]);

  const cancelled1 = queue.enqueue({ key: 'a', page: 10, run: async () => { await wait(20); return 10; } });
  const cancelled2 = queue.enqueue({ key: 'b', page: 11, run: async () => 11 });
  assert.equal(queue.cancelAll(), true);
  await assert.rejects(cancelled1, (error: Error) => error.name === 'AbortError');
  await assert.rejects(cancelled2, (error: Error) => error.name === 'AbortError');
  assert.equal(queue.cancelAll(), false);
});

test('缩略图参数：约 160px 宽、JPEG 0.68、LRU 上限 36、视口缓冲 240px', () => {
  assert.equal(THUMBNAIL_MAX_ENTRIES, 36);
  assert.ok(THUMBNAIL_TARGET_WIDTH >= 140 && THUMBNAIL_TARGET_WIDTH <= 180);
  assert.equal(THUMBNAIL_JPEG_QUALITY, 0.68);
  assert.match(THUMBNAIL_ROOT_MARGIN, /240px/);
});
