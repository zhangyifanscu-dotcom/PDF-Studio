import { Util } from 'pdfjs-dist';

export interface TextLayerViewport {
  scale: number;
  width: number;
  height: number;
  transform: number[];
}

interface TextLayerItem {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  fontName?: string;
  hasEOL?: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 自绘轻量 PDF 文本层：透明文字覆盖在 Canvas 上，支持长按选区和关键词 <mark> 高亮。
 * 不依赖 pdf.js viewer 的 CSS，在手机 WebView 中保持较小体积。
 */
export function buildTextLayer(
  container: HTMLElement,
  viewport: TextLayerViewport,
  items: unknown[],
  highlight = '',
): number {
  container.replaceChildren();
  const fragment = document.createDocumentFragment();
  const keyword = highlight.trim();
  const pattern = keyword ? new RegExp(escapeRegExp(keyword), 'gi') : null;
  let marks = 0;

  for (const raw of items) {
    const item = raw as TextLayerItem;
    if (typeof item.str !== 'string' || !item.str || !item.transform) continue;
    const tx = Util.transform(viewport.transform, item.transform);
    const fontHeight = Math.hypot(tx[2], tx[3]);
    if (!Number.isFinite(fontHeight) || fontHeight <= 0) continue;
    const angle = Math.atan2(tx[1], tx[0]);
    const span = document.createElement('span');
    span.className = 'pdf-text-span';
    span.style.left = `${tx[4]}px`;
    span.style.top = `${tx[5] - fontHeight}px`;
    span.style.fontSize = `${fontHeight}px`;
    span.style.transformOrigin = '0% 0%';
    if (Math.abs(angle) > 0.001) span.style.transform = `rotate(${angle}rad)`;

    if (pattern) {
      pattern.lastIndex = 0;
      let lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(item.str))) {
        if (!match[0]) {
          pattern.lastIndex += 1;
          continue;
        }
        if (match.index > lastIndex) {
          span.appendChild(document.createTextNode(item.str.slice(lastIndex, match.index)));
        }
        const mark = document.createElement('mark');
        mark.className = 'pdf-search-hit';
        mark.textContent = match[0];
        span.appendChild(mark);
        marks += 1;
        lastIndex = match.index + match[0].length;
        if (!pattern.global) break;
      }
      if (lastIndex < item.str.length) span.appendChild(document.createTextNode(item.str.slice(lastIndex)));
      if (!span.childNodes.length) span.textContent = item.str;
    } else {
      span.textContent = item.str;
    }
    fragment.appendChild(span);
  }
  container.appendChild(fragment);
  return marks;
}
