import katex from 'katex';
import { Fragment, type ReactNode } from 'react';

type InlineToken =
  | { type: 'text'; content: string }
  | { type: 'code'; content: string }
  | { type: 'math'; expression: string; display: boolean; original: string };

export interface RenderedMath {
  html: string;
  failed: boolean;
}

/** 本地 KaTeX 渲染（零外网 CDN）；异常公式回退原始文本而不抛错。 */
export function renderMath(expression: string, displayMode: boolean, originalText?: string): RenderedMath {
  const source = String(expression || '').trim();
  const fallback = originalText != null ? originalText : source;
  if (!source) return { html: fallback, failed: true };
  try {
    const html = katex.renderToString(source, {
      displayMode: Boolean(displayMode),
      throwOnError: false,
      strict: 'ignore',
    });
    if (!html || html.includes('katex-error')) return { html: fallback, failed: true };
    return { html, failed: false };
  } catch {
    return { html: fallback, failed: true };
  }
}

function findDollarMathClose(text: string, start: number): number {
  // 在同一行内寻找合法闭合 $，合理避开普通货币金额（如 $100）与“$100 和 $200”。
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char !== '$') continue;
    const inner = text.slice(start + 1, index);
    if (!inner || /^\s|\s$/.test(inner)) return -1;
    if (/\d/.test(text[index + 1] || '')) return -1;
    if (/^\d[\d,]*(?:\.\d+)?$/.test(inner.trim())) return -1;
    return index;
  }
  return -1;
}

function tokenizeMath(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let buffer = '';
  let index = 0;
  const flush = () => {
    if (buffer) {
      tokens.push({ type: 'text', content: buffer });
      buffer = '';
    }
  };
  while (index < text.length) {
    const char = text[index];
    if (char === '\\' && text[index + 1] === '$') {
      buffer += '$';
      index += 2;
      continue;
    }
    if (char === '\\' && text[index + 1] === '(') {
      const end = text.indexOf('\\)', index + 2);
      if (end > index + 2 && text.slice(index + 2, end).trim()) {
        flush();
        tokens.push({
          type: 'math',
          expression: text.slice(index + 2, end),
          display: false,
          original: text.slice(index, end + 2),
        });
        index = end + 2;
        continue;
      }
    }
    if (char === '$') {
      if (text[index + 1] === '$') {
        const end = text.indexOf('$$', index + 2);
        if (end > index + 2 && text.slice(index + 2, end).trim()) {
          flush();
          tokens.push({
            type: 'math',
            expression: text.slice(index + 2, end),
            display: true,
            original: text.slice(index, end + 2),
          });
          index = end + 2;
          continue;
        }
      } else if (text[index + 1] && !/\s/.test(text[index + 1])) {
        const end = findDollarMathClose(text, index);
        if (end > index + 1) {
          flush();
          tokens.push({
            type: 'math',
            expression: text.slice(index + 1, end),
            display: false,
            original: text.slice(index, end + 1),
          });
          index = end + 1;
          continue;
        }
      }
    }
    buffer += char;
    index += 1;
  }
  flush();
  return tokens;
}

/** 先保护行内代码，再提取 $...$ / \\(...\\) / $$...$$ 公式，避免误解析代码中的 $。 */
export function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const codePattern = /`([^`\n]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = codePattern.exec(text))) {
    if (match.index > last) tokens.push(...tokenizeMath(text.slice(last, match.index)));
    tokens.push({ type: 'code', content: match[1] });
    last = match.index + match[0].length;
  }
  if (last < text.length) tokens.push(...tokenizeMath(text.slice(last)));
  return tokens;
}

function renderTextWithCitations(
  text: string,
  onCitation: ((page: number) => void) | undefined,
  keyPrefix: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\[第\s*(\d+)\s*页\]|\*\*([^*\n]+)\*\*)/g;
  let last = 0;
  let index = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > last) {
      nodes.push(<Fragment key={`${keyPrefix}-t-${index++}`}>{text.slice(last, match.index)}</Fragment>);
    }
    if (match[2]) {
      const page = Number(match[2]);
      nodes.push(
        <button
          key={`${keyPrefix}-c-${index++}`}
          type="button"
          className="citation-link"
          onClick={() => onCitation?.(page)}
          title={`跳转到第 ${page} 页`}
        >
          {`[第${page}页]`}
        </button>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${index++}`}>
          {renderTextWithCitations(match[3], onCitation, `${keyPrefix}-b-${index}`)}
        </strong>,
      );
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    nodes.push(<Fragment key={`${keyPrefix}-t-${index++}`}>{text.slice(last)}</Fragment>);
  }
  return nodes;
}

function renderInlineTokens(
  tokens: InlineToken[],
  onCitation: ((page: number) => void) | undefined,
  keyPrefix: string,
): ReactNode[] {
  return tokens.map((token, index) => {
    if (token.type === 'code') {
      return <code key={`${keyPrefix}-code-${index}`}>{token.content}</code>;
    }
    if (token.type === 'math') {
      const rendered = renderMath(token.expression, token.display, token.original);
      if (rendered.failed) {
        return (
          <span key={`${keyPrefix}-math-${index}`} className={token.display ? 'math-fallback math-block' : 'math-fallback'}>
            {rendered.html}
          </span>
        );
      }
      return (
        <span
          key={`${keyPrefix}-math-${index}`}
          className={token.display ? 'math-block math-block-inline' : 'math-inline'}
          dangerouslySetInnerHTML={{ __html: rendered.html }}
        />
      );
    }
    return (
      <Fragment key={`${keyPrefix}-text-${index}`}>
        {renderTextWithCitations(token.content, onCitation, `${keyPrefix}-${index}`)}
      </Fragment>
    );
  });
}

function renderInline(text: string, onCitation: ((page: number) => void) | undefined, keyPrefix = ''): ReactNode[] {
  return renderInlineTokens(tokenizeInline(text), onCitation, keyPrefix);
}

interface BlockMath {
  endIndex: number;
  inner: string;
  trailing: string;
  original: string;
}

function collectBlockMath(lines: string[], startIndex: number): BlockMath | null {
  const trimmed = (lines[startIndex] || '').trim();
  let open = '';
  let close = '';
  if (trimmed.startsWith('$$')) {
    open = '$$';
    close = '$$';
  } else if (trimmed.startsWith('\\[')) {
    open = '\\[';
    close = '\\]';
  } else {
    return null;
  }
  const rest = trimmed.slice(open.length);
  const sameLineClose = rest.indexOf(close);
  if (sameLineClose >= 0) {
    return {
      endIndex: startIndex,
      inner: rest.slice(0, sameLineClose),
      trailing: rest.slice(sameLineClose + close.length),
      original: trimmed.slice(0, open.length + sameLineClose + close.length),
    };
  }
  const collected = [rest];
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const closeAt = line.indexOf(close);
    if (closeAt >= 0) {
      collected.push(line.slice(0, closeAt));
      return {
        endIndex: index,
        inner: collected.join('\n'),
        trailing: line.slice(closeAt + close.length),
        original: [...lines.slice(startIndex, index), line.slice(0, closeAt + close.length)].join('\n'),
      };
    }
    collected.push(line);
  }
  return null;
}

function isBlockStart(line: string): boolean {
  return /^\s*(#{1,4}\s+|[-*]\s+|\d+[.)]\s+|>\s?|```|\$\$|\\\[|[-*_]{3,}\s*$)/.test(line);
}

/** 轻量、无 HTML 注入的 Markdown 渲染：支持标题、列表、引用、代码块、加粗、本地 KaTeX 公式与可点击 [第N页] 引用。 */
export function MarkdownView({ content, onCitation }: { content: string; onCitation?: (page: number) => void }) {
  const lines = (content || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let index = 0;
  let key = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      blocks.push(<pre key={`k-${key++}`} className="md-code"><code>{code.join('\n')}</code></pre>);
      continue;
    }
    // 块级公式：$$...$$ 或 \[...\]，独立居中并支持横向滚动，避免撑破手机竖屏。
    if (/^\s*(\$\$|\\\[)/.test(line)) {
      const block = collectBlockMath(lines, index);
      if (block) {
        if (block.inner.trim()) {
          const rendered = renderMath(block.inner, true, block.original);
          blocks.push(
            rendered.failed
              ? <div key={`k-${key++}`} className="math-block math-fallback">{rendered.html}</div>
              : <div key={`k-${key++}`} className="math-block" dangerouslySetInnerHTML={{ __html: rendered.html }} />,
          );
        }
        index = block.endIndex + 1;
        if (block.trailing.trim()) {
          blocks.push(<p key={`k-${key++}`}>{renderInline(block.trailing.trim(), onCitation, `p-${key}`)}</p>);
        }
        continue;
      }
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(4, heading[1].length + 1);
      const children = inline(heading[2], onCitation, `h-${key}`);
      blocks.push(
        level === 2 ? <h2 key={`k-${key++}`}>{children}</h2>
          : level === 3 ? <h3 key={`k-${key++}`}>{children}</h3>
            : level === 4 ? <h4 key={`k-${key++}`}>{children}</h4>
              : <h5 key={`k-${key++}`}>{children}</h5>,
      );
      index += 1;
      continue;
    }
    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      blocks.push(<hr key={`k-${key++}`} />);
      index += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ''));
        index += 1;
      }
      blocks.push(<blockquote key={`k-${key++}`}>{inline(quote.join(' '), onCitation, `q-${key}`)}</blockquote>);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
        const item = lines[index].replace(/^\s*[-*]\s+/, '');
        items.push(<li key={`li-${key++}`}>{inline(item, onCitation, `ul-${key}`)}</li>);
        index += 1;
      }
      blocks.push(<ul key={`k-${key++}`}>{items}</ul>);
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
        const item = lines[index].replace(/^\s*\d+[.)]\s+/, '');
        items.push(<li key={`li-${key++}`}>{inline(item, onCitation, `ol-${key}`)}</li>);
        index += 1;
      }
      blocks.push(<ol key={`k-${key++}`}>{items}</ol>);
      continue;
    }
    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
      paragraph.push(lines[index]);
      index += 1;
    }
    blocks.push(<p key={`k-${key++}`}>{inline(paragraph.join(' '), onCitation, `p-${key}`)}</p>);
  }
  return <div className="markdown-view">{blocks.length ? blocks : <p className="markdown-placeholder">（暂无内容）</p>}</div>;
}

// 兼容旧引用：inline 仍然供本文件内部使用。
function inline(text: string, onCitation?: (page: number) => void, keyPrefix = ''): ReactNode[] {
  return renderInline(text, onCitation, keyPrefix);
}
