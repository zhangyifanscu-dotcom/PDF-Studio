import { cpSync, existsSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const repoRoot = resolve(root, '..');
const pdfjsRoot = join(root, 'node_modules', 'pdfjs-dist');
const publicRoot = join(root, 'public');

function copyDir(source, target) {
  if (!existsSync(source)) return false;
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { recursive: true });
  return true;
}

if (!existsSync(pdfjsRoot)) {
  console.error('未找到 pdfjs-dist，请先在 mobile/ 中执行 npm install。');
  process.exit(1);
}

const copied = [];
for (const [from, to] of [
  ['cmaps', 'pdfjs/cmaps'],
  ['standard_fonts', 'pdfjs/standard_fonts'],
  ['wasm', 'pdfjs/wasm'],
]) {
  if (copyDir(join(pdfjsRoot, from), join(publicRoot, to))) copied.push(to);
}

mkdirSync(join(publicRoot, 'brand'), { recursive: true });
const brandSource = join(repoRoot, 'assets', 'pdf_studio_1024.png');
if (!existsSync(brandSource)) {
  console.error('未找到品牌图标 assets/pdf_studio_1024.png');
  process.exit(1);
}
copyFileSync(brandSource, join(publicRoot, 'brand', 'pdf_studio_1024.png'));

// 同步桌面端离线 KaTeX 资产（fontend/vendor/katex），移动端构建与桌面端共用同一份 katex 版本。
if (existsSync(join(root, 'node_modules', 'katex', 'dist', 'katex.min.js'))) {
  execFileSync(process.execPath, [join(here, 'sync-katex.mjs')], { stdio: 'inherit' });
}

console.log(`已准备离线资产: ${copied.join(', ')}；品牌图标已复制。`);
