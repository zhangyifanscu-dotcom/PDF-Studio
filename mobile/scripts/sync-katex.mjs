import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 将 mobile/node_modules/katex 的离线运行资产复制到桌面端 frontend/vendor/katex/：
 * katex.min.js、katex.min.css 与 fonts/*.woff2。桌面端只通过本地 /static/vendor/katex/ 加载，
 * 不依赖任何外网 CDN。
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const repoRoot = resolve(root, '..');
const katexDist = join(root, 'node_modules', 'katex', 'dist');
const targetRoot = join(repoRoot, 'frontend', 'vendor', 'katex');
const targetFonts = join(targetRoot, 'fonts');

if (!existsSync(join(katexDist, 'katex.min.js')) || !existsSync(join(katexDist, 'katex.min.css'))) {
  console.error('未找到 katex/dist 资源，请先在 mobile/ 中执行 npm install。');
  process.exit(1);
}

mkdirSync(targetFonts, { recursive: true });
copyFileSync(join(katexDist, 'katex.min.js'), join(targetRoot, 'katex.min.js'));
copyFileSync(join(katexDist, 'katex.min.css'), join(targetRoot, 'katex.min.css'));

const sourceFonts = readdirSync(join(katexDist, 'fonts')).filter((name) => name.endsWith('.woff2'));
// 清理已不存在于新版 KaTeX 的旧字体，保证目录内容与依赖版本一致。
for (const existing of readdirSync(targetFonts)) {
  if (!sourceFonts.includes(existing)) rmSync(join(targetFonts, existing), { force: true });
}
for (const name of sourceFonts) {
  copyFileSync(join(katexDist, 'fonts', name), join(targetFonts, name));
}
console.log(`已同步 KaTeX 离线资源到 frontend/vendor/katex/：katex.min.js、katex.min.css、${sourceFonts.length} 个 woff2 字体。`);
