import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_HISTORY_MAX_SESSIONS,
  MAX_CACHED_PDF_BYTES,
  clearAiSessions,
  clearCachedSessionPdfs,
  deleteAiSession,
  deleteCachedSessionPdf,
  getAiSession,
  getCachedSessionPdf,
  saveAiSession,
  saveCachedSessionPdf,
  createAiHistoryStore,
  createMemoryAiHistoryBackend,
  fingerprintBytes,
  type AiStoredSession,
} from '../lib/aiHistory';

function makeSession(key: string, updatedAt: string, content = `总结 ${key}`): AiStoredSession {
  return {
    sessionKey: key,
    docName: `${key}.pdf`,
    pageCount: 3,
    updatedAt,
    summary: {
      mode: 'summary',
      modeLabel: '核心速览',
      pageRange: '',
      content,
      meta: { chunks: 1 },
      updatedAt,
    },
    chats: [
      { role: 'user', content: `问题 ${key}` },
      { role: 'assistant', content: `回答 ${key} [第1页]` },
    ],
  };
}

test('文档指纹：SHA-256 前 16 位、同一内容稳定、不同内容不同', async () => {
  const bytes = new TextEncoder().encode('%PDF-1.7 demo document content');
  const first = await fingerprintBytes(bytes);
  const second = await fingerprintBytes(bytes);
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{16}$/);
  const other = await fingerprintBytes(new TextEncoder().encode('%PDF-1.7 another document'));
  assert.notEqual(first, other);
  assert.equal(await fingerprintBytes(new Uint8Array()), '');
});

test('AI 历史会话：自动保存、重新加载恢复、更新覆盖同一文档', async () => {
  const backend = createMemoryAiHistoryBackend();
  const store = createAiHistoryStore(backend, { maxSessions: AI_HISTORY_MAX_SESSIONS });
  const session = makeSession('fingerprint-a', '2026-01-01T10:00:00.000Z');
  await store.save(session);

  // 模拟重启应用：新的 store 实例读取同一后端持久化内容。
  const reopened = createAiHistoryStore(backend, { maxSessions: AI_HISTORY_MAX_SESSIONS });
  const restored = await reopened.get('fingerprint-a');
  assert.ok(restored);
  assert.equal(restored.docName, 'fingerprint-a.pdf');
  assert.equal(restored.summary?.content, '总结 fingerprint-a');
  assert.equal(restored.summary?.modeLabel, '核心速览');
  assert.deepEqual(restored.chats, session.chats);
  assert.equal(restored.updatedAt, '2026-01-01T10:00:00.000Z');

  // 同一文档再次保存（新增一轮问答 + 新总结）会覆盖而不是新增条目。
  const updated = makeSession('fingerprint-a', '2026-01-02T10:00:00.000Z', '更新后的总结 [第2页]');
  updated.chats = [
    ...updated.chats,
    { role: 'user', content: '第二轮问题' },
    { role: 'assistant', content: '第二轮回答 [第2页]' },
  ];
  await reopened.save(updated);
  const list = await reopened.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].updatedAt, '2026-01-02T10:00:00.000Z');
  assert.equal(list[0].chatCount, 4);
  assert.equal(list[0].hasSummary, true);
  assert.match(list[0].preview, /更新后的总结/);
  assert.equal((await reopened.get('fingerprint-a'))?.chats.length, 4);
});

test('AI 历史会话：按最近更新时间倒序、超过上限淘汰最旧会话、删除与清空', async () => {
  const backend = createMemoryAiHistoryBackend();
  const store = createAiHistoryStore(backend, { maxSessions: 3 });
  await store.save(makeSession('s1', '2026-01-01T08:00:00.000Z'));
  await store.save(makeSession('s2', '2026-01-02T08:00:00.000Z'));
  await store.save(makeSession('s3', '2026-01-03T08:00:00.000Z'));
  let list = await store.list();
  assert.deepEqual(list.map((item) => item.sessionKey), ['s3', 's2', 's1']);

  // 第 4 个会话写入后淘汰最旧的 s1。
  await store.save(makeSession('s4', '2026-01-04T08:00:00.000Z'));
  list = await store.list();
  assert.deepEqual(list.map((item) => item.sessionKey), ['s4', 's3', 's2']);
  assert.equal(await store.get('s1'), null);
  assert.ok(await store.get('s4'));

  // 删除指定会话后不再出现在列表与详情中。
  await store.remove('s3');
  list = await store.list();
  assert.deepEqual(list.map((item) => item.sessionKey), ['s4', 's2']);
  assert.equal(await store.get('s3'), null);
  await store.remove('not-exist');

  // 清空全部。
  await store.clear();
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.get('s4'), null);
});

test('AI 历史会话：默认上限 60；非法消息被清理；并发保存串行不丢失', async () => {
  assert.equal(AI_HISTORY_MAX_SESSIONS, 60);
  const backend = createMemoryAiHistoryBackend();
  const store = createAiHistoryStore(backend);

  const raw: AiStoredSession = {
    sessionKey: 'cleaned',
    docName: '   ',
    pageCount: -5,
    updatedAt: '',
    summary: {
      mode: '',
      modeLabel: '',
      pageRange: ' 1-3 ',
      content: '有效总结 [第1页]',
      meta: null as unknown as Record<string, unknown>,
      updatedAt: '',
    },
    chats: [
      { role: 'user', content: '有效问题' },
      { role: 'assistant', content: '   ' },
      { role: 'system' as unknown as 'user', content: '不应保留' },
      { role: 'assistant', content: '有效回答 [第1页]' },
    ],
  };
  const saved = await store.save(raw);
  assert.equal(saved.docName, '未命名.pdf');
  assert.equal(saved.pageCount, 0);
  assert.equal(saved.summary?.mode, 'summary');
  assert.equal(saved.summary?.pageRange, '1-3');
  assert.equal(saved.chats.length, 2);
  assert.equal(saved.chats[0].content, '有效问题');
  assert.ok(saved.updatedAt);

  // 并发写入 20 个会话：串行队列保证全部保留且列表按时间倒序。
  await Promise.all(Array.from({ length: 20 }, (_, index) => {
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
    return store.save(makeSession(`concurrent-${index}`, stamp));
  }));
  const list = await store.list();
  assert.equal(list.length, 21);
  for (let index = 0; index < 20; index += 1) {
    assert.ok(await store.get(`concurrent-${index}`));
  }
  const concurrentKeys = list
    .filter((item) => item.sessionKey.startsWith('concurrent-'))
    .map((item) => item.sessionKey);
  assert.deepEqual(concurrentKeys.slice(0, 3), ['concurrent-19', 'concurrent-18', 'concurrent-17']);
  assert.equal(list.length, new Set(list.map((item) => item.sessionKey)).size);
});

test('AI 历史会话：上限 60 时连续保存 65 个只保留最新 60 个', async () => {
  const backend = createMemoryAiHistoryBackend();
  const store = createAiHistoryStore(backend);
  for (let index = 0; index < 65; index += 1) {
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
    await store.save(makeSession(`doc-${String(index).padStart(2, '0')}`, stamp));
  }
  const list = await store.list();
  assert.equal(list.length, 60);
  assert.equal(list[0].sessionKey, 'doc-64');
  assert.equal(list[list.length - 1].sessionKey, 'doc-05');
  assert.equal(await store.get('doc-00'), null);
  assert.equal(await store.get('doc-04'), null);
  assert.ok(await store.get('doc-05'));
});

test('阅读页码跨实例保留，兼容无页码的旧会话，忽略无效页码', async () => {
  const legacy = makeSession('legacy', '2026-01-01');
  const backend = createMemoryAiHistoryBackend([legacy]);
  const store = createAiHistoryStore(backend);
  assert.equal((await store.get('legacy'))?.lastPage, undefined);
  await store.save({ ...legacy, lastPage: 3 });
  assert.equal((await createAiHistoryStore(backend).get('legacy'))?.lastPage, 3);
  for (const lastPage of [0, -1, 1.5, 4, NaN]) {
    assert.equal((await store.save({ ...legacy, lastPage })).lastPage, undefined);
  }
});

test('PDF 缓存独立复制字节，跳过空文件和超过 25 MB 的文件', async () => {
  await clearAiSessions();
  const bytes = Uint8Array.of(1, 2, 3);
  await saveCachedSessionPdf('a', bytes);
  bytes[0] = 0;
  const copy = await getCachedSessionPdf('a');
  assert.deepEqual(copy, Uint8Array.of(1, 2, 3));
  copy[1] = 0;
  assert.deepEqual(await getCachedSessionPdf('a'), Uint8Array.of(1, 2, 3));
  await saveCachedSessionPdf('empty', new Uint8Array());
  assert.equal(await getCachedSessionPdf('empty'), null);
  assert.equal(MAX_CACHED_PDF_BYTES, 25 * 1024 * 1024);
  await saveAiSession(makeSession('large', '2026-01-02'));
  await saveCachedSessionPdf('large', new Uint8Array(MAX_CACHED_PDF_BYTES + 1));
  assert.equal(await getCachedSessionPdf('large'), null);
  assert.ok(await getAiSession('large'));
  await deleteCachedSessionPdf('a');
  assert.equal(await getCachedSessionPdf('a'), null);
});

test('PDF 缓存最多 8 份，读取和覆盖都会刷新最近访问时间', async () => {
  await clearCachedSessionPdfs();
  for (let i = 0; i < 8; i++) await saveCachedSessionPdf(String(i), Uint8Array.of(i));
  assert.ok(await getCachedSessionPdf('0'));
  await saveCachedSessionPdf('1', Uint8Array.of(11));
  await saveCachedSessionPdf('8', Uint8Array.of(8));
  assert.equal(await getCachedSessionPdf('2'), null);
  assert.deepEqual(await getCachedSessionPdf('1'), Uint8Array.of(11));
  for (const i of [0, 3, 4, 5, 6, 7, 8]) assert.ok(await getCachedSessionPdf(String(i)));
  await clearCachedSessionPdfs();
  assert.equal(await getCachedSessionPdf('8'), null);
});

test('删除和清空会话会移除对应 PDF，延迟完成的缓存不会恢复已删除的文件', async () => {
  await clearAiSessions();
  for (const key of ['a', 'b']) {
    await saveAiSession(makeSession(key, '2026-01-01'));
    await saveCachedSessionPdf(key, Uint8Array.of(42), true);
    assert.ok(await getCachedSessionPdf(key));
  }
  await deleteAiSession('a');
  assert.equal(await getCachedSessionPdf('a'), null);
  await saveCachedSessionPdf('a', Uint8Array.of(43), true);
  assert.equal(await getCachedSessionPdf('a'), null);
  assert.ok(await getCachedSessionPdf('b'));
  await clearAiSessions();
  assert.equal(await getCachedSessionPdf('b'), null);
});
