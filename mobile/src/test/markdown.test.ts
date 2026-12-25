import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownView, renderMath, tokenizeInline } from '../components/MarkdownView';

function renderMarkdown(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownView, { content }));
}

test('Markdown + KaTeX：行内 $...$ 与 \\(...\\) 渲染为公式', () => {
  const dollar = renderMarkdown('质能方程 $E=mc^2$ 很著名。');
  assert.match(dollar, /class="math-inline"/);
  assert.match(dollar, /class="katex"/);
  assert.ok(!dollar.includes('$E=mc^2$'), '行内公式不应保留原始 $ 定界符');

  const paren = renderMarkdown('平方和 \\(a^2+b^2=c^2\\) 成立。');
  assert.match(paren, /class="math-inline"/);
  assert.match(paren, /class="katex"/);
  assert.ok(!paren.includes('\\(a^2+b^2=c^2\\)'));

  // 同一行多个公式都能渲染。
  const multi = renderMarkdown('若 $x>0$ 且 $y<0$，则 $xy<0$。');
  assert.equal((multi.match(/class="math-inline"/g) || []).length, 3);
  assert.ok(!multi.includes('$x>0$'));
});

test('Markdown + KaTeX：块级 $$...$$ 与 \\[...\\]（含多行）独立居中并可横向滚动', () => {
  const doubleDollar = renderMarkdown('前面的文字\n\n$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$\n\n后面的文字');
  assert.match(doubleDollar, /class="math-block"/);
  assert.match(doubleDollar, /katex-display/);
  assert.ok(!doubleDollar.includes('$$'));
  assert.match(doubleDollar, /前面的文字/);
  assert.match(doubleDollar, /后面的文字/);

  const bracket = renderMarkdown('\\[\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n\\]');
  assert.match(bracket, /class="math-block"/);
  assert.match(bracket, /katex-display/);
  assert.ok(!bracket.includes('\\['));

  const singleLine = renderMarkdown('$$a^2 + b^2 = c^2$$');
  assert.match(singleLine, /class="math-block"/);
  assert.match(singleLine, /class="katex"/);
  assert.ok(!singleLine.includes('$$'));

  // 样式保证块级公式可横向滚动、不撑破手机竖屏。
  const css = readFileSync(fileURLToPath(new URL('../styles/app.css', import.meta.url)), 'utf8');
  assert.match(css, /\.markdown-view \.math-block\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /\.markdown-view \.math-inline\s*\{[^}]*max-width:\s*100%/s);
});

test('Markdown + KaTeX：代码块与行内代码中的 $ 和反斜杠不会被误解析', () => {
  const fenced = renderMarkdown('```latex\n$$E=mc^2$$\n$100\n\\[x^2\\]\n```');
  assert.match(fenced, /class="md-code"/);
  assert.ok(fenced.includes('$$E=mc^2$$'));
  assert.ok(fenced.includes('$100'));
  assert.ok(fenced.includes('\\[x^2\\]'));
  assert.ok(!fenced.includes('class="katex"'), '围栏代码块内不得渲染公式');
  assert.ok(!fenced.includes('math-block'));

  const inlineCode = renderMarkdown('代码 `$x+y$` 与 `\\(z\\)` 保持原样，公式 $a+b$ 正常渲染。');
  assert.ok(inlineCode.includes('<code>$x+y$</code>'));
  assert.ok(inlineCode.includes('<code>\\(z\\)</code>'));
  assert.equal((inlineCode.match(/class="katex"/g) || []).length, 1);
  assert.equal((inlineCode.match(/class="math-inline"/g) || []).length, 1);

  const tokens = tokenizeInline('`$a$` 和 $b$');
  assert.equal(tokens.filter((token) => token.type === 'code').length, 1);
  assert.equal(tokens.filter((token) => token.type === 'math').length, 1);
});

test('Markdown + KaTeX：普通货币金额 $100 不被误判为公式', () => {
  for (const content of [
    '价格是 $100，非常划算。',
    '总价 $100 与单价 $200 不同。',
    '预算 $5,000.50 已批准。',
    '从 $100 到$200 的区间。',
  ]) {
    const html = renderMarkdown(content);
    assert.ok(!html.includes('class="katex"'), `不应渲染公式：${content}`);
    assert.ok(!html.includes('math-inline'));
    assert.ok(html.includes('$'), `金额符号应保留：${content}`);
  }
  const mixed = renderMarkdown('成本 $100，但公式 $x^2$ 仍应渲染。');
  assert.ok(mixed.includes('$100'));
  assert.equal((mixed.match(/class="math-inline"/g) || []).length, 1);
});

test('Markdown + KaTeX：异常公式优雅回退原始文本而不崩溃', () => {
  const malformed = renderMarkdown('异常公式 \\(\\frac{1}{\\) 结束。');
  assert.ok(malformed.includes('\\frac{1}{'), '异常公式应回退为原文本');
  assert.ok(!malformed.includes('class="katex"'));
  const block = renderMarkdown('$$\n\\begin{cases}\n$$');
  assert.ok(block.includes('\\begin{cases}'));
  assert.ok(block.includes('math-fallback'));

  const failedInline = renderMath('\\frac{1}{', false, '$\\frac{1}{$');
  assert.equal(failedInline.failed, true);
  assert.equal(failedInline.html, '$\\frac{1}{$');
  const ok = renderMath('E=mc^2', false);
  assert.equal(ok.failed, false);
  assert.match(ok.html, /katex/);
});

test('Markdown + KaTeX：[第N页] 可点击页码跳转徽章与公式、代码共存', () => {
  const html = renderMarkdown('由公式 $a^2+b^2=c^2$ 可得结论 [第3页]，代码 `$100` 不解析，另见 [第 12 页]。');
  assert.match(html, /class="math-inline"/);
  assert.match(html, /class="katex"/);
  const citations = html.match(/class="citation-link"/g) || [];
  assert.equal(citations.length, 2);
  assert.ok(html.includes('[第3页]'));
  assert.ok(html.includes('[第12页]'));
  assert.ok(html.includes('<code>$100</code>'));
  // 列表与标题中的公式和引用同样保留。
  const list = renderMarkdown('- 第一条 $x_1$ 见 [第1页]\n- 第二条 **重点** [第2页]');
  assert.match(list, /<ul>/);
  assert.equal((list.match(/class="citation-link"/g) || []).length, 2);
  assert.equal((list.match(/class="math-inline"/g) || []).length, 1);
  const heading = renderMarkdown('## 公式 $\\alpha$ [第4页]');
  assert.match(heading, /<h3>/);
  assert.match(heading, /class="math-inline"/);
  assert.match(heading, /class="citation-link"/);
});
