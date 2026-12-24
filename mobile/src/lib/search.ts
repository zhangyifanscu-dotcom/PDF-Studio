import type { ExtractedPage } from './pdfEngine';

export interface SearchHit {
  page: number;
  /** 命中位置在页面纯文本中的字符偏移。 */
  index: number;
  /** 围绕命中的简短上下文。 */
  snippet: string;
  /** 命中文本在 snippet 中的起始位置。 */
  snippetIndex: number;
  length: number;
}

function buildSnippet(text: string, index: number, length: number): { snippet: string; snippetIndex: number } {
  const flat = text.replace(/\s+/g, ' ');
  // 在压缩空白后重新定位命中片段；如果文本被大幅压缩，仍能返回可用上下文。
  const needle = text.slice(index, index + length).replace(/\s+/g, ' ');
  const position = needle ? flat.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (position < 0) {
    return { snippet: needle.slice(0, 100), snippetIndex: 0 };
  }
  const start = Math.max(0, position - 26);
  const end = Math.min(flat.length, position + needle.length + 42);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return {
    snippet: `${prefix}${flat.slice(start, end)}${suffix}`,
    snippetIndex: prefix.length + position - start,
  };
}

/** 对已经提取的逐页文本执行不区分大小写的全文搜索。 */
export function searchTextPages(pages: ExtractedPage[], query: string, maxHits = 300): SearchHit[] {
  const keyword = query.trim();
  if (!keyword) return [];
  const needle = keyword.toLowerCase();
  const hits: SearchHit[] = [];
  for (const page of pages) {
    const haystack = (page.text || '').toLowerCase();
    if (!haystack) continue;
    let from = 0;
    while (hits.length < maxHits) {
      const position = haystack.indexOf(needle, from);
      if (position < 0) break;
      const location = buildSnippet(page.text || '', position, keyword.length);
      hits.push({
        page: page.page,
        index: position,
        snippet: location.snippet,
        snippetIndex: location.snippetIndex,
        length: keyword.length,
      });
      from = position + Math.max(1, needle.length);
    }
    if (hits.length >= maxHits) break;
  }
  return hits;
}

export function countHitsOnPage(hits: SearchHit[], page: number): number {
  return hits.reduce((count, hit) => count + (hit.page === page ? 1 : 0), 0);
}
