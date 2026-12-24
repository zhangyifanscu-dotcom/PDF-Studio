import { Fragment, type ReactNode } from 'react';

function inline(text: string, onCitation?: (page: number) => void, keyPrefix = ''): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\[第(\d+)页\]|\*\*([^*]+)\*\*|`([^`]+)`)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) nodes.push(<Fragment key={`${keyPrefix}-t-${index++}`}>{text.slice(last, match.index)}</Fragment>);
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
          {match[0]}
        </button>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(<strong key={`${keyPrefix}-b-${index++}`}>{match[3]}</strong>);
    } else if (match[4] !== undefined) {
      nodes.push(<code key={`${keyPrefix}-code-${index++}`}>{match[4]}</code>);
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) nodes.push(<Fragment key={`${keyPrefix}-t-${index++}`}>{text.slice(last)}</Fragment>);
  return nodes;
}

function isBlockStart(line: string): boolean {
  return /^\s*(#{1,4}\s+|[-*]\s+|\d+[.)]\s+|>\s?|```|[-*_]{3,}\s*$)/.test(line);
}

/** 轻量、无 HTML 注入的 Markdown 渲染：支持标题、列表、引用、代码块、加粗与可点击 [第N页] 引用。 */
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
