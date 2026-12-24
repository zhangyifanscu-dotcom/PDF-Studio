import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAiMarkdown,
  buildChatMessages,
  buildChunks,
  buildDirectSummaryMessages,
  getSummaryMode,
  normalizeAiBaseUrl,
  normalizeAiSettings,
  runChat,
  runSummary,
  selectRelevantPages,
  streamChatCompletion,
  SUMMARY_MODES,
  validateAiSettings,
  type AiSettings,
  type ChatMessage,
} from '../lib/ai';
import type { ExtractedPage } from '../lib/pdfEngine';

const SETTINGS: AiSettings = {
  preset: 'custom',
  baseUrl: 'https://ai.example.test/v1',
  model: 'demo-model',
  apiKey: 'test-key-not-real',
  temperature: 0.3,
  maxChunkChars: 2000,
};

function sseResponse(deltas: string[], splitEvery = 13): Response {
  const encoder = new TextEncoder();
  const payload =
    deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`).join('') +
    'data: [DONE]\n\n';
  const raw = encoder.encode(payload);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < raw.length; offset += splitEvery) {
        controller.enqueue(raw.slice(offset, offset + splitEvery));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

function jsonResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('AI 预设与设置：5 个指定服务商 + 自定义，默认 DeepSeek，归一化与校验', () => {
  for (const id of ['deepseek', 'qwen', 'zhipu', 'kimi', 'openai']) {
    const normalized = normalizeAiSettings({ ...SETTINGS, preset: id });
    assert.equal(normalized.preset, id);
  }
  const defaults = normalizeAiSettings(null);
  assert.equal(defaults.preset, 'deepseek');
  assert.equal(defaults.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(defaults.model, 'deepseek-chat');
  assert.equal(defaults.maxChunkChars, 5000);
  assert.equal(normalizeAiBaseUrl('https://api.deepseek.com/v1/chat/completions/'), 'https://api.deepseek.com/v1');
  assert.throws(() => normalizeAiBaseUrl('ftp://bad.example.com'), /仅支持/);
  assert.throws(() => normalizeAiBaseUrl(''), /不能为空/);
  const clamped = normalizeAiSettings({ ...SETTINGS, temperature: 9, maxChunkChars: 99999 });
  assert.equal(clamped.temperature, 2);
  assert.equal(clamped.maxChunkChars, 12000);
  assert.throws(() => validateAiSettings({ ...SETTINGS, preset: 'deepseek', apiKey: '' }), /API Key/);
  assert.throws(() => validateAiSettings({ ...SETTINGS, model: '' }), /模型名称/);
  assert.throws(() => validateAiSettings({ ...SETTINGS, maxChunkChars: 1000 }), /2000/);
  assert.doesNotThrow(() => validateAiSettings(SETTINGS));
});

test('4 套总结模板齐全，长文档分块保留 [第N页] 标记且长度受限', () => {
  assert.deepEqual(SUMMARY_MODES.map((mode) => mode.id), ['summary', 'outline', 'contract', 'paper']);
  assert.deepEqual(SUMMARY_MODES.map((mode) => mode.label), ['核心速览', '章节大纲', '合同审查', '论文精读']);
  assert.match(getSummaryMode('contract').instruction, /合同/);
  assert.match(getSummaryMode('unknown').id, /^summary$/);
  assert.match(buildDirectSummaryMessages('paper', '[第1页]\n论文内容')[0].content, /论文精读/);
  assert.match(buildDirectSummaryMessages('paper', 'x')[1].content, /\[第N页\]/);

  const pages: ExtractedPage[] = [
    { page: 1, text: 'A'.repeat(300) },
    { page: 2, text: 'B'.repeat(250) + ' 重点关键词' },
    { page: 3, text: '' },
    { page: 4, text: 'C'.repeat(900) },
  ];
  const chunks = buildChunks(pages, 500);
  assert.ok(chunks.length >= 4, `应分为多块，实际 ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(chunk.text.length <= 500, `chunk length ${chunk.text.length}`);
    assert.ok(chunk.pages.length >= 1);
    assert.ok(chunk.pages.every((page) => [1, 2, 4].includes(page)));
  }
  assert.deepEqual(chunks.map((chunk) => chunk.id), chunks.map((_, index) => index));
  const allText = chunks.map((chunk) => chunk.text).join('\n');
  assert.ok(allText.includes('[第1页]') && allText.includes('[第4页]'));
  assert.ok(!allText.includes('[第3页]'), '空白页不应生成空分段');
  assert.ok(chunks.some((chunk) => chunk.pages.includes(2) && chunk.text.includes('重点关键词')));
  assert.equal(buildChunks([{ page: 1, text: '   ' }], 500).length, 0);
});

test('问答上下文：按问题关键词选取相关页、控制上下文长度并带页码', () => {
  const pages: ExtractedPage[] = [
    { page: 1, text: '封面与目录 ' + 'x'.repeat(200) },
    { page: 2, text: '第一章介绍产品背景。' + 'y'.repeat(200) },
    { page: 3, text: '付款条款：签约后 30 日内支付 80% 合同款。' + 'z'.repeat(200) },
    { page: 4, text: '违约责任与争议解决条款。' + 'w'.repeat(200) },
  ];
  const selected = selectRelevantPages(pages, '付款条款和违约责任是什么？', 600);
  assert.ok(selected.some((page) => page.page === 3), '应优先选择含“付款条款”的页面');
  assert.ok(selected.some((page) => page.page === 4), '应优先选择含“违约责任”的页面');
  const total = selected.reduce((sum, page) => sum + page.text.length + 16, 0);
  assert.ok(total <= 600, `上下文超长：${total}`);
  assert.deepEqual(selected.map((page) => page.page), [...selected.map((page) => page.page)].sort((a, b) => a - b));

  const all = selectRelevantPages(pages, '', 5000);
  assert.equal(all.length, pages.length);
  assert.deepEqual(selectRelevantPages([], '问题', 500), []);

  const history = [
    { role: 'user' as const, content: '上一个问题' },
    { role: 'assistant' as const, content: '上一个回答 [第3页]' },
  ];
  const messages = buildChatMessages(pages, '那违约后怎么处理？', history, { maxChars: 700 });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /\[第N页\]/);
  assert.match(messages[0].content, /违约责任/);
  assert.equal(messages[1].content, '上一个问题');
  assert.equal(messages[2].content, '上一个回答 [第3页]');
  assert.equal(messages[messages.length - 1].content, '那违约后怎么处理？');
  assert.throws(() => buildChatMessages(pages, '   ', []), /请输入问题/);
});

test('OpenAI 兼容流式客户端：SSE 增量解析、鉴权头与请求体正确', async () => {
  let requestedUrl = '';
  let requestedAuthorization = '';
  let requestedBody: Record<string, unknown> = {};
  const deltas: string[] = [];
  const full = await streamChatCompletion(
    SETTINGS,
    [{ role: 'user', content: '你好' }],
    {
      fetcher: async (url, init) => {
        requestedUrl = String(url);
        requestedAuthorization = new Headers(init?.headers).get('authorization') || '';
        requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse(['你', '好', '，这是回答 [第2页]。']);
      },
      onDelta: (delta, all) => {
        deltas.push(delta);
        assert.ok(all.endsWith(delta));
      },
    },
  );
  assert.equal(requestedUrl, 'https://ai.example.test/v1/chat/completions');
  assert.equal(requestedAuthorization, 'Bearer test-key-not-real');
  assert.equal(requestedBody.model, 'demo-model');
  assert.equal(requestedBody.stream, true);
  assert.equal(full, '你好，这是回答 [第2页]。');
  assert.deepEqual(deltas, ['你', '好', '，这是回答 [第2页]。']);
});

test('OpenAI 兼容客户端：非 SSE 的 JSON 回退、HTTP 错误消息与缺少内容', async () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }];
  const seen: string[] = [];
  const fallback = await streamChatCompletion(SETTINGS, messages, {
    fetcher: async () => jsonResponse('整段返回内容'),
    onDelta: (delta, all) => {
      seen.push(`${delta}|${all}`);
    },
  });
  assert.equal(fallback, '整段返回内容');
  assert.deepEqual(seen, ['整段返回内容|整段返回内容']);

  await assert.rejects(
    () => streamChatCompletion(SETTINGS, messages, {
      fetcher: async () => new Response(JSON.stringify({ error: { message: '模型额度不足' } }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
    }),
    /AI 接口返回 401：模型额度不足/,
  );
  await assert.rejects(
    () => streamChatCompletion(SETTINGS, messages, {
      fetcher: async () => new Response('data: {"choices":[{"delta":{}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    }),
    /空内容/,
  );
  await assert.rejects(
    () => streamChatCompletion(SETTINGS, messages, {
      fetcher: async () => {
        throw new Error('offline');
      },
    }),
    /AI 接口连接失败/,
  );
});

test('长文档总结：按分块 Map 提炼、流式 Reduce 汇总，短文档单次流式生成', async () => {
  const longPages: ExtractedPage[] = [
    { page: 1, text: '第一页内容。'.repeat(300) },
    { page: 2, text: '第二页内容。'.repeat(300) },
    { page: 3, text: '第三页内容。'.repeat(300) },
  ];
  let mapCalls = 0;
  let reduceCalls = 0;
  const statuses: string[] = [];
  const deltaEvents: string[] = [];
  const requests: Array<Record<string, unknown>> = [];
  const fetcher: typeof fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push(body);
    if (body.stream === false) {
      mapCalls += 1;
      assert.equal(body.temperature, 0.2);
      return jsonResponse(`分段要点 ${mapCalls} [第${mapCalls}页]`);
    }
    reduceCalls += 1;
    if (reduceCalls > 1) throw new Error('Reduce 只应执行一次');
    return sseResponse(['合并总结', ' [第1页] [第3页]']);
  }) as typeof fetch;
  const result = await runSummary({
    pages: longPages,
    settings: SETTINGS,
    modeId: 'outline',
    fetcher,
    onDelta: (delta) => deltaEvents.push(delta),
    onStatus: (status) => statuses.push(status),
  });
  assert.equal(mapCalls, 3);
  assert.equal(reduceCalls, 1);
  assert.equal(result.chunks, 3);
  assert.equal(result.mapNotes.length, 3);
  assert.match(result.mapNotes[0], /分段要点 1/);
  assert.equal(result.text, '合并总结 [第1页] [第3页]');
  assert.deepEqual(deltaEvents, ['合并总结', ' [第1页] [第3页]']);
  assert.ok(statuses.some((status) => status.includes('1/3')));
  assert.ok(statuses.some((status) => status.includes('汇总 3 个分段')));
  const reduceRequest = requests[requests.length - 1];
  assert.equal(reduceRequest.stream, true);
  const reduceMessages = reduceRequest.messages as ChatMessage[];
  assert.match(reduceMessages[1].content, /分段要点 1/);
  assert.match(reduceMessages[1].content, /分段要点 3/);

  let shortCalls = 0;
  const short = await runSummary({
    pages: [{ page: 1, text: '短文档内容 [第1页]' }],
    settings: SETTINGS,
    modeId: 'summary',
    fetcher: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      shortCalls += 1;
      assert.equal(JSON.parse(String(init?.body)).stream, true);
      return sseResponse(['核心结论 [第1页]']);
    }) as typeof fetch,
  });
  assert.equal(shortCalls, 1);
  assert.equal(short.chunks, 1);
  assert.equal(short.text, '核心结论 [第1页]');
  assert.deepEqual(short.mapNotes, []);
  await assert.rejects(() => runSummary({ pages: [{ page: 1, text: '   ' }], settings: SETTINGS, modeId: 'summary' }), /没有可提取的文本/);
});

test('多轮问答请求与 Markdown 导出：传递历史、总结与引用，且不包含 API Key', async () => {
  let chatBody: Record<string, unknown> | null = null;
  const answer = await runChat({
    pages: [{ page: 3, text: '付款条款：30 日内支付。' }],
    question: '付款期限是多久？',
    history: [{ role: 'user', content: '先总结一下' }, { role: 'assistant', content: '这是摘要 [第1页]' }],
    summary: '已有总结 [第3页]',
    settings: SETTINGS,
    onStatus: () => undefined,
    fetcher: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse(['30 日内 [第3页]']);
    }) as typeof fetch,
  });
  assert.equal(answer, '30 日内 [第3页]');
  const capturedBody = chatBody as unknown as Record<string, unknown> | null;
  assert.ok(capturedBody);
  const requestMessages = capturedBody.messages as ChatMessage[];
  assert.equal(requestMessages[0].role, 'system');
  assert.match(requestMessages[0].content, /付款条款/);
  assert.match(requestMessages[0].content, /已有总结/);
  assert.ok(requestMessages.some((message) => message.content === '先总结一下'));
  assert.ok(requestMessages.some((message) => message.content === '这是摘要 [第1页]'));
  assert.equal(requestMessages[requestMessages.length - 1].content, '付款期限是多久？');

  const markdown = buildAiMarkdown({
    documentName: '年度合同.pdf',
    currentVersion: '1.0.0',
    summaries: [{ title: '合同审查 · 文档总结', modeLabel: '合同审查', content: '识别到关键付款条款 [第3页]' }],
    chats: [{ question: '付款期限是多久？', answer: '30 日内 [第3页]' }],
  });
  assert.match(markdown, /^# 年度合同 · AI 文档笔记/m);
  assert.match(markdown, /合同审查 · 文档总结/);
  assert.match(markdown, /识别到关键付款条款 \[第3页\]/);
  assert.match(markdown, /\*\*问：\*\* 付款期限是多久？/);
  assert.match(markdown, /\*\*答：\*\*/);
  assert.ok(!markdown.includes(SETTINGS.apiKey), '导出内容不得包含 API Key');
});
