import type { ExtractedPage } from './pdfEngine';

export interface AiSettings {
  preset: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  maxChunkChars: number;
}

export interface AiPreset {
  id: string;
  name: string;
  baseUrl: string;
  defaultModel: string;
  requiresApiKey: boolean;
  description: string;
}

export const AI_PRESETS: AiPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    requiresApiKey: true,
    description: 'DeepSeek 官方 API，中文总结与问答性价比高',
  },
  {
    id: 'qwen',
    name: '通义千问 Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    requiresApiKey: true,
    description: '阿里云百炼 OpenAI 兼容模式',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    requiresApiKey: true,
    description: '智谱开放平台 GLM-4 系列',
  },
  {
    id: 'kimi',
    name: 'Kimi（月之暗面）',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    requiresApiKey: true,
    description: 'Moonshot Kimi 开放平台',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    requiresApiKey: true,
    description: 'OpenAI 官方 API',
  },
  {
    id: 'custom',
    name: '自定义（OpenAI 兼容）',
    baseUrl: '',
    defaultModel: '',
    requiresApiKey: false,
    description: '任何兼容 /chat/completions 的服务或本地网关',
  },
];

export function defaultAiSettings(): AiSettings {
  const preset = AI_PRESETS[0];
  return {
    preset: preset.id,
    baseUrl: preset.baseUrl,
    model: preset.defaultModel,
    apiKey: '',
    temperature: 0.3,
    maxChunkChars: 5000,
  };
}

export function getAiPreset(id: string): AiPreset {
  return AI_PRESETS.find((preset) => preset.id === id) || AI_PRESETS[AI_PRESETS.length - 1];
}

export function normalizeAiBaseUrl(input: string): string {
  let url = (input || '').trim().replace(/\/+$/, '');
  if (!url) throw new Error('Base URL 不能为空');
  if (url.endsWith('/chat/completions')) url = url.slice(0, -'/chat/completions'.length).replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Base URL 格式不正确，应类似 https://api.deepseek.com/v1');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Base URL 仅支持 http:// 或 https://');
  if (url.length > 500) throw new Error('Base URL 过长');
  return url;
}

export function chatCompletionsUrl(baseUrl: string): string {
  return `${normalizeAiBaseUrl(baseUrl)}/chat/completions`;
}

export function normalizeAiSettings(raw: Partial<AiSettings> | null | undefined): AiSettings {
  const defaults = defaultAiSettings();
  const merged = { ...defaults, ...(raw || {}) };
  const preset = getAiPreset(String(merged.preset || 'deepseek'));
  merged.preset = preset.id;
  merged.baseUrl = String(merged.baseUrl || '').trim();
  merged.model = String(merged.model || '').trim().slice(0, 200);
  merged.apiKey = String(merged.apiKey || '').trim().slice(0, 2000);
  const temperature = Number(merged.temperature);
  merged.temperature = Number.isFinite(temperature) ? Math.min(2, Math.max(0, Math.round(temperature * 100) / 100)) : 0.3;
  const chunk = Math.round(Number(merged.maxChunkChars));
  merged.maxChunkChars = Number.isFinite(chunk) ? Math.min(12000, Math.max(2000, chunk)) : 5000;
  return merged;
}

export function validateAiSettings(settings: AiSettings): void {
  normalizeAiBaseUrl(settings.baseUrl);
  if (!settings.model.trim()) throw new Error('请填写模型名称，例如 deepseek-chat');
  const preset = getAiPreset(settings.preset);
  if (preset.requiresApiKey && !settings.apiKey.trim()) throw new Error(`请填写 ${preset.name} 的 API Key`);
  if (!Number.isFinite(settings.temperature) || settings.temperature < 0 || settings.temperature > 2) throw new Error('温度应在 0–2 之间');
  if (!Number.isFinite(settings.maxChunkChars) || settings.maxChunkChars < 2000 || settings.maxChunkChars > 12000) {
    throw new Error('长文档分段长度应在 2000–12000 字符之间');
  }
}

export interface SummaryMode {
  id: string;
  label: string;
  shortLabel: string;
  instruction: string;
}

/** 与桌面端四种模式保持一致的指令。 */
export const SUMMARY_MODES: SummaryMode[] = [
  {
    id: 'summary',
    label: '核心速览',
    shortLabel: '速览',
    instruction:
      '请先给出文档主题与 2–4 句总体概述，再用要点列出最重要的信息、关键数字、结论与行动建议（如有）。适合快速了解全文。',
  },
  {
    id: 'outline',
    label: '章节大纲',
    shortLabel: '大纲',
    instruction:
      '请按文档原有逻辑生成分层级的 Markdown 章节大纲（标题 / 子项），概括每个章节的核心内容，并为每个章节标注来源页码。',
  },
  {
    id: 'contract',
    label: '合同审查',
    shortLabel: '合同',
    instruction:
      '请从合同与条款审查角度输出：1）文档性质、当事方与标的；2）核心权利义务及关键条款（付款、交付、期限、违约、解除、争议解决、保密等，以实际出现为准）；3）潜在风险、表述不明确或缺失之处；4）建议重点关注或核实的条款。仅做信息提炼，不构成法律意见。',
  },
  {
    id: 'paper',
    label: '论文精读',
    shortLabel: '论文',
    instruction:
      '请按以下结构输出论文精读：研究问题与背景、数据与方法、主要发现、创新与贡献、局限与未来方向。重点保留方法名称、样本、指标与结论，并附来源页码。',
  },
];

export const CITATION_RULE =
  '引用来源时请使用页码标记，统一写成 [第N页]（例如 [第3页]），不要添加空格、斜杠或其他格式。只标注文档中实际出现的页码，不得编造来源。';

export const MAP_SYSTEM_PROMPT =
  '你是 PDF Studio 的文档分段精读助手。请仅依据该分段内容，提炼出 4–8 条高信息密度的 Markdown 列表，保留关键数字、定义、结论与风险。每条要点对应标注来源页码，格式为 [第N页]。不要编造内容。';

export interface DocChunk {
  id: number;
  text: string;
  pages: number[];
}

/**
 * 按页边界把长文档切分为适合上下文窗口的分段；超长单页再按字符拆分并保留页码标记。
 * 不产生跨页混杂的引用页码，便于 Map-Reduce 汇总时保留来源。
 */
export function buildChunks(pages: ExtractedPage[], maxChars: number): DocChunk[] {
  const limit = Math.max(200, Math.floor(maxChars));
  const chunks: DocChunk[] = [];
  let current = '';
  let currentPages: number[] = [];

  const flush = () => {
    if (current.trim()) chunks.push({ id: chunks.length, text: current.trim(), pages: [...new Set(currentPages)] });
    current = '';
    currentPages = [];
  };

  for (const page of pages) {
    const text = (page.text || '').replace(/\r\n?/g, '\n').trim();
    if (!text) continue;
    const prefix = `[第${page.page}页]\n`;
    const marker = prefix;
    const budget = Math.max(80, limit - prefix.length);
    if (text.length + prefix.length > limit) {
      flush();
      for (let offset = 0; offset < text.length; offset += budget) {
        const slice = text.slice(offset, offset + budget);
        if (slice.trim()) chunks.push({ id: chunks.length, text: `${marker}${slice}`, pages: [page.page] });
      }
      continue;
    }
    const block = `${prefix}${text}`;
    if (current && current.length + block.length + 2 > limit) flush();
    if (current) current += '\n\n';
    current += block;
    currentPages.push(page.page);
  }
  flush();
  return chunks;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export function getSummaryMode(modeId: string): SummaryMode {
  return SUMMARY_MODES.find((mode) => mode.id === modeId) || SUMMARY_MODES[0];
}

export function summarySystemPrompt(modeId: string): string {
  const mode = getSummaryMode(modeId);
  return [
    '你是 PDF Studio 的严谨文档分析助手。',
    '只根据用户提供的文档内容作答；信息不足时明确说明，不要猜测或引入文档外事实。',
    CITATION_RULE,
    `本次总结模板：${mode.label}。\n${mode.instruction}`,
    '请使用结构清晰的 Markdown，中文输出。',
  ].join('\n\n');
}

export function buildDirectSummaryMessages(modeId: string, documentText: string): ChatMessage[] {
  const mode = getSummaryMode(modeId);
  return [
    { role: 'system', content: summarySystemPrompt(modeId) },
    {
      role: 'user',
      content: `请阅读下面的文档，并按照“${mode.label}”模板生成总结。每个要点标注实际来源页码，格式为 [第N页]。\n\n<document>\n${documentText}\n</document>`,
    },
  ];
}

export function buildMapMessages(chunk: DocChunk, totalChunks: number): ChatMessage[] {
  return [
    { role: 'system', content: MAP_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `这是长文档的第 ${chunk.id + 1}/${totalChunks} 个分段，请提炼要点并保留 [第N页] 来源标记。\n\n<分段内容>\n${chunk.text}\n</分段内容>`,
    },
  ];
}

export function buildReduceMessages(modeId: string, notes: string[]): ChatMessage[] {
  const mode = getSummaryMode(modeId);
  return [
    { role: 'system', content: summarySystemPrompt(modeId) },
    {
      role: 'user',
      content: `下面是对长文档各分段按页序提炼的要点笔记。请合并并去除重复，生成一份完整、连贯的“${mode.label}”总结，按模板要求组织。关键结论保留对应的 [第N页] 引用，不要提及“分段”“Map”“Reduce”等处理过程，也不要编造页码。\n\n<分段笔记>\n${notes.join('\n\n')}\n</分段笔记>`,
    },
  ];
}

function searchTerms(query: string): string[] {
  const terms = new Set<string>();
  const text = (query || '').toLowerCase();
  for (const match of text.matchAll(/[a-z0-9][a-z0-9_.-]{1,}/g)) {
    if (match[0].length >= 2) terms.add(match[0]);
  }
  for (const run of text.match(/[\u3400-\u9fff]+/g) || []) {
    if (run.length <= 2) {
      if (run.length === 2) terms.add(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) terms.add(run.slice(index, index + 2));
    if (run.length <= 8) terms.add(run);
  }
  return [...terms];
}

/** 根据问题关键词给页面打分，返回最多 maxChars 字符的相关页（保持页码升序）。 */
export function selectRelevantPages(pages: ExtractedPage[], query: string, maxChars: number): ExtractedPage[] {
  const nonEmpty = pages.filter((page) => page.text.trim());
  if (!nonEmpty.length) return [];
  const total = nonEmpty.reduce((sum, page) => sum + page.text.length + 16, 0);
  if (total <= maxChars) return nonEmpty;
  const terms = searchTerms(query);
  const scored = nonEmpty.map((page) => {
    const haystack = page.text.toLowerCase();
    let score = 0;
    for (const term of terms) {
      let index = 0;
      let count = 0;
      while ((index = haystack.indexOf(term, index)) >= 0 && count < 8) {
        count += 1;
        index += term.length;
      }
      score += count * (term.length >= 3 ? 2 : 1);
    }
    return { page, score, order: page.page };
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const selected: ExtractedPage[] = [];
  let used = 0;
  for (const item of scored) {
    const block = item.page.text.length + 16;
    if (used + block > maxChars) continue;
    selected.push(item.page);
    used += block;
    if (used >= maxChars * 0.94) break;
  }
  if (!selected.length) {
    const first = nonEmpty[0];
    selected.push({ page: first.page, text: first.text.slice(0, Math.max(0, maxChars - 16)) });
  }
  return selected.sort((a, b) => a.page - b.page);
}

export function formatPageContext(pages: ExtractedPage[], maxChars = 9000): string {
  const selected = selectRelevantPages(pages, '', maxChars);
  return selected.map((page) => `[第${page.page}页]\n${page.text}`).join('\n\n');
}

export function buildChatMessages(
  pages: ExtractedPage[],
  question: string,
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  options: { maxChars?: number; summary?: string } = {},
): ChatMessage[] {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) throw new Error('请输入问题');
  const maxContext = options.maxChars ?? 7500;
  const recentUserText = history
    .filter((message) => message.role === 'user')
    .slice(-1)
    .map((message) => message.content)
    .join(' ');
  const selected = selectRelevantPages(pages, `${recentUserText} ${cleanQuestion}`, maxContext);
  const context = selected.map((page) => `[第${page.page}页]\n${page.text}`).join('\n\n');
  const system = [
    '你是 PDF Studio 的文档问答助手。请回答用户关于当前文档的问题。',
    '仅依据下面提供的文档内容作答；若提供的内容不足以回答，请明确说明，不要编造。',
    CITATION_RULE,
    '回答应直接、清晰，可使用简洁 Markdown 列表；不要输出与问题无关的内容。',
    options.summary ? `\n<已生成的总结>\n${options.summary.slice(0, 5000)}\n</已生成的总结>` : '',
    `\n<当前文档相关内容>\n${context || '（没有可用文本）'}\n</当前文档相关内容>`,
  ]
    .filter(Boolean)
    .join('\n');
  const messages: ChatMessage[] = [{ role: 'system', content: system }];
  for (const item of history.slice(-8)) {
    if ((item.role === 'user' || item.role === 'assistant') && item.content.trim()) {
      messages.push({ role: item.role, content: item.content.slice(0, 8000) });
    }
  }
  messages.push({ role: 'user', content: cleanQuestion });
  return messages;
}

export function aiHeaders(settings: AiSettings): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (settings.apiKey.trim()) headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
  return headers;
}

function responseErrorMessage(text: string, status: number): string {
  try {
    const payload = JSON.parse(text) as { error?: { message?: string } | string; message?: string; detail?: string };
    const message =
      typeof payload.error === 'string' ? payload.error : payload.error?.message || payload.message || payload.detail;
    if (message) return message.slice(0, 600);
  } catch {
    // 返回非 JSON 错误页时只展示少量原文。
  }
  return (text || '').replace(/\s+/g, ' ').slice(0, 300) || `HTTP ${status}`;
}

function contentFromCompletion(payload: unknown): string {
  const data = payload as { choices?: Array<{ message?: { content?: unknown }; delta?: { content?: unknown } }> };
  const content = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.delta?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('');
  }
  return '';
}

export interface StreamHandlers {
  onDelta?: (delta: string, fullText: string) => void;
  signal?: AbortSignal;
}

export interface ChatRequestOptions extends StreamHandlers {
  fetcher?: typeof fetch;
}

/** 非流式请求，供长文档 Map 阶段使用。 */
export async function chatCompletion(
  settings: AiSettings,
  messages: ChatMessage[],
  options: ChatRequestOptions & { maxTokens?: number } = {},
): Promise<string> {
  validateAiSettings(settings);
  const fetcher = options.fetcher || fetch;
  let response: Response;
  try {
    response = await fetcher(chatCompletionsUrl(settings.baseUrl), {
      method: 'POST',
      headers: aiHeaders(settings),
      body: JSON.stringify({
        model: settings.model,
        messages,
        temperature: settings.temperature,
        stream: false,
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      }),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new Error('AI 接口连接失败，请检查网络、Base URL 与 API Key');
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`AI 接口返回 ${response.status}：${responseErrorMessage(text, response.status)}`);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('AI 接口返回的不是合法 JSON');
  }
  const content = contentFromCompletion(payload);
  if (!content) throw new Error('AI 接口未返回文本内容');
  return content;
}

/** 流式 OpenAI 兼容 Chat Completions，解析 SSE data 增量并回调。 */
export async function streamChatCompletion(
  settings: AiSettings,
  messages: ChatMessage[],
  options: ChatRequestOptions = {},
): Promise<string> {
  validateAiSettings(settings);
  const fetcher = options.fetcher || fetch;
  let response: Response;
  try {
    response = await fetcher(chatCompletionsUrl(settings.baseUrl), {
      method: 'POST',
      headers: aiHeaders(settings),
      body: JSON.stringify({
        model: settings.model,
        messages,
        temperature: settings.temperature,
        stream: true,
      }),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new Error('AI 接口连接失败，请检查网络、Base URL 与 API Key');
  }
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`AI 接口返回 ${response.status}：${responseErrorMessage(text, response.status)}`);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const payload = await response.json();
    const content = contentFromCompletion(payload);
    if (!content) throw new Error('AI 接口未返回文本内容');
    options.onDelta?.(content, content);
    return content;
  }
  if (!response.body) {
    const text = await response.text();
    let content = '';
    try {
      content = contentFromCompletion(JSON.parse(text));
    } catch {
      content = text;
    }
    if (!content) throw new Error('AI 流式响应没有可读取的内容');
    options.onDelta?.(content, content);
    return content;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let full = '';
  let sawData = false;

  const processLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') return;
    sawData = true;
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return;
    }
    const error = (payload as { error?: { message?: string } | string }).error;
    if (error) {
      const message = typeof error === 'string' ? error : error.message || '未知错误';
      throw new Error(`AI 流式响应错误：${message}`);
    }
    const delta = contentFromCompletion(payload);
    if (delta) {
      full += delta;
      options.onDelta?.(delta, full);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        processLine(line);
        newline = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) processLine(buffer);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    if (error instanceof Error && error.message.startsWith('AI ')) throw error;
    throw new Error('AI 流式输出中断，请重试');
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 忽略释放失败。
    }
  }
  if (!full.trim()) {
    throw new Error(sawData ? 'AI 返回了空内容，请更换模型或稍后重试' : 'AI 未返回可解析的流式内容');
  }
  return full;
}

export interface SummaryResult {
  text: string;
  chunks: number;
  mapNotes: string[];
}

export async function runSummary(options: {
  pages: ExtractedPage[];
  settings: AiSettings;
  modeId: string;
  onDelta?: (delta: string, fullText: string) => void;
  onStatus?: (status: string) => void;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<SummaryResult> {
  validateAiSettings(options.settings);
  if (!options.pages.some((page) => page.text.trim())) {
    throw new Error('当前文档没有可提取的文本。请先对扫描版 PDF 运行 OCR 识别，再生成总结。');
  }
  const chunks = buildChunks(options.pages, options.settings.maxChunkChars);
  if (!chunks.length) throw new Error('当前文档没有可总结的文本');
  const mapNotes: string[] = [];
  if (chunks.length === 1) {
    options.onStatus?.('正在生成文档总结…');
    const text = await streamChatCompletion(
      { ...options.settings, temperature: options.settings.temperature },
      buildDirectSummaryMessages(options.modeId, chunks[0].text),
      { onDelta: options.onDelta, signal: options.signal, fetcher: options.fetcher },
    );
    return { text, chunks: 1, mapNotes };
  }
  for (let index = 0; index < chunks.length; index += 1) {
    options.onStatus?.(`长文档分段提炼 ${index + 1}/${chunks.length}…`);
    const note = await chatCompletion(
      { ...options.settings, temperature: 0.2 },
      buildMapMessages(chunks[index], chunks.length),
      { signal: options.signal, fetcher: options.fetcher },
    );
    mapNotes.push(`### 分段 ${index + 1}\n${note}`);
  }
  options.onStatus?.(`正在汇总 ${chunks.length} 个分段…`);
  const text = await streamChatCompletion(
    options.settings,
    buildReduceMessages(options.modeId, mapNotes),
    { onDelta: options.onDelta, signal: options.signal, fetcher: options.fetcher },
  );
  return { text, chunks: chunks.length, mapNotes };
}

export async function runChat(options: {
  pages: ExtractedPage[];
  question: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  settings: AiSettings;
  summary?: string;
  onDelta?: (delta: string, fullText: string) => void;
  onStatus?: (status: string) => void;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<string> {
  validateAiSettings(options.settings);
  if (!options.pages.some((page) => page.text.trim())) {
    throw new Error('当前文档没有可问答的文本。请先运行 OCR 识别，或打开带文本层的 PDF。');
  }
  const messages = buildChatMessages(options.pages, options.question, options.history, { summary: options.summary });
  options.onStatus?.('正在结合文档内容回答…');
  return streamChatCompletion(options.settings, messages, {
    onDelta: options.onDelta,
    signal: options.signal,
    fetcher: options.fetcher,
  });
}

export interface SummaryExportSection {
  title?: string;
  modeLabel?: string;
  content: string;
}

/** 导出本地 Markdown：汇总总结与多轮问答，不包含 API Key。 */
export function buildAiMarkdown(options: {
  documentName: string;
  currentVersion?: string;
  summaries: SummaryExportSection[];
  chats: Array<{ question: string; answer: string; createdAt?: string }>;
}): string {
  const lines: string[] = [];
  lines.push(`# ${options.documentName.replace(/\.[^.]+$/, '')} · AI 文档笔记`, '');
  lines.push(`- 来源：${options.documentName}`);
  lines.push(`- 生成时间：${new Date().toLocaleString('zh-CN')}`);
  if (options.currentVersion) lines.push(`- 工具：PDF Studio ${options.currentVersion}（Android）`);
  lines.push('', '> 本笔记由用户本机配置的 AI 接口生成；请核对重要信息与页码引用。', '');
  if (options.summaries.length) {
    lines.push('## 文档总结', '');
    for (const summary of options.summaries) {
      if (!summary.content.trim()) continue;
      lines.push(`### ${summary.title || summary.modeLabel || '总结'}`, '', summary.content.trim(), '');
    }
  }
  if (options.chats.length) {
    lines.push('## 多轮问答', '');
    options.chats.forEach((chat, index) => {
      lines.push(`### 问答 ${index + 1}`, '', `**问：** ${chat.question.trim()}`, '', `**答：**`, '', chat.answer.trim(), '');
    });
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
