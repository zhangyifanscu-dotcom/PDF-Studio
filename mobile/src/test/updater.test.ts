import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkForUpdate,
  compareVersions,
  parseApiRelease,
  parseExpandedAssetsHtml,
  parseLatestTag,
  parseVersion,
  pickAndroidAsset,
  type FetchLike,
  type FetchResponseLike,
} from '../lib/updater';

const CURRENT = '1.0.0';
const API_URL = 'https://api.github.com/repos/example/repo/releases/latest';
const WEB_URL = 'https://github.com/example/repo/releases/latest';
const EXPANDED_URL = 'https://github.com/example/repo/releases/expanded_assets/v1.4.0';

function releasePayload(tag = 'v1.4.0') {
  const version = tag.replace(/^v/, '');
  return {
    tag_name: tag,
    name: `PDF Studio ${version}`,
    html_url: `https://github.com/example/repo/releases/tag/${tag}`,
    published_at: '2026-12-20T10:00:00Z',
    body: '## 更新\n- 离线 OCR 优化\n- 修复长图问题',
    assets: [
      { name: `PDFStudio-Setup-${version}.exe`, browser_download_url: `https://github.com/example/repo/releases/download/${tag}/PDFStudio-Setup-${version}.exe`, size: 88_000_000 },
      { name: `PDFStudio-${version}-macOS-arm64.dmg`, browser_download_url: `https://github.com/example/repo/releases/download/${tag}/PDFStudio-${version}-macOS-arm64.dmg`, size: 90_000_000 },
      { name: 'pdfstudio-lite-debug.apk', browser_download_url: `https://github.com/example/repo/releases/download/${tag}/pdfstudio-lite-debug.apk`, size: 1 },
      { name: `PDFStudio-${version}-android.apk`, browser_download_url: `https://github.com/example/repo/releases/download/${tag}/PDFStudio-${version}-android.apk`, size: 55_000_000 },
    ],
  };
}

test('语义化版本比较：主/次/修订号、v 前缀、预发布版本与非法输入', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('v1.2.0', '1.10.0'), -1);
  assert.equal(compareVersions('2.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.10'), -1);
  assert.equal(compareVersions('1.0.0-beta', '1.0.0-alpha'), 1);
  assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
  assert.deepEqual(parseVersion('PDFStudio-v2.3.4-beta.2+sha1'), { release: [2, 3, 4], prerelease: ['beta', 2] });
  assert.equal(parseVersion('没有版本号'), null);
  assert.throws(() => compareVersions('abc', '1.0.0'), /无法比较/);
});

test('APK 资产匹配：优先精确的 PDFStudio-<version>-android.apk，其次 android，最后任意 APK', () => {
  const assets = [
    { name: 'app-release.apk', url: 'https://example.com/a.apk', size: 2 },
    { name: 'PDFStudio-1.4.0-android.apk', url: 'https://example.com/exact.apk', size: 3 },
    { name: 'PDFStudio-1.4.0-android-extra.apk', url: 'https://example.com/extra.apk', size: 4 },
  ];
  assert.equal(pickAndroidAsset(assets, '1.4.0')?.url, 'https://example.com/exact.apk');
  assert.equal(pickAndroidAsset([assets[2], assets[0]], '1.4.0')?.url, 'https://example.com/extra.apk');
  assert.equal(pickAndroidAsset([assets[0]], '1.4.0')?.url, 'https://example.com/a.apk');
  assert.equal(pickAndroidAsset([{ name: 'Setup.exe', url: 'https://example.com/setup.exe', size: 1 }], '1.4.0'), null);
  assert.equal(pickAndroidAsset([], '1.4.0'), null);
});

test('GitHub API 正常通道：解析新版本、更新日志与精确 APK 资产', async () => {
  const calls: string[] = [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push(url);
    assert.match(init?.headers?.Accept || '', /application\/vnd\.github\+json/);
    assert.equal(init?.headers?.['User-Agent'], 'PDF-Studio-Android');
    return { status: 200, text: JSON.stringify(releasePayload()), url };
  };
  const checked = await checkForUpdate({ currentVersion: CURRENT, fetcher, apiUrl: API_URL, webLatestUrl: WEB_URL, repo: 'example/repo' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0], API_URL);
  assert.equal(checked.source, 'api');
  assert.equal(checked.rateLimitedFallback, false);
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.latestVersion, '1.4.0');
  assert.equal(checked.release.tagName, 'v1.4.0');
  assert.equal(checked.release.htmlUrl, 'https://github.com/example/repo/releases/tag/v1.4.0');
  assert.match(checked.release.notes, /离线 OCR 优化/);
  assert.equal(checked.asset?.name, 'PDFStudio-1.4.0-android.apk');
  assert.equal(checked.asset?.size, 55_000_000);
  assert.equal(checked.asset?.recommendedName, 'PDFStudio-1.4.0-android.apk');
  assert.equal(checked.release.assets.length, 4);
});

test('GitHub API 正常通道：同版本 / 较旧版本提示无需更新，缺 APK 时 asset 为 null', () => {
  const same = parseApiRelease(releasePayload('v1.0.0'), CURRENT);
  assert.equal(same.hasUpdate, false);
  assert.equal(same.latestVersion, '1.0.0');
  const older = parseApiRelease(releasePayload('v0.9.9'), CURRENT);
  assert.equal(older.hasUpdate, false);
  const noApkPayload = { ...releasePayload(), assets: [{ name: 'PDFStudio-Setup-1.4.0.exe', browser_download_url: 'https://example.com/setup.exe', size: 100 }] };
  const noApk = parseApiRelease(noApkPayload, CURRENT);
  assert.equal(noApk.asset, null);
  assert.equal(noApk.hasUpdate, true);
  assert.throws(() => parseApiRelease({}, CURRENT), /tag_name/);
  assert.throws(() => parseApiRelease(null, CURRENT), /格式无法识别/);
});

test('GitHub API 403 限流：自动回退公开 Release 网页与 expanded_assets，仍优先 APK', async () => {
  const calls: string[] = [];
  const webHtml = `<!doctype html><html><head><link rel="canonical" href="https://github.com/example/repo/releases/tag/v1.4.0"></head><body></body></html>`;
  const assetsHtml = `
    <div>
      <a href="/example/repo/releases/download/v1.4.0/PDFStudio-Setup-1.4.0.exe">Windows Setup</a>
      <a href="/example/repo/releases/download/v1.4.0/PDFStudio-1.4.0-macOS-arm64.dmg">macOS</a>
      <a href="/example/repo/releases/download/v1.4.0/PDFStudio-1.4.0-android.apk?download=1&amp;source=release">PDF Studio Android APK</a>
    </div>`;
  const fetcher: FetchLike = async (url) => {
    calls.push(url);
    let response: FetchResponseLike;
    if (url === API_URL) response = { status: 403, text: '{"message":"API rate limit exceeded"}', url };
    else if (url === WEB_URL) response = { status: 200, text: webHtml, url: 'https://github.com/example/repo/releases/tag/v1.4.0' };
    else if (url === EXPANDED_URL) response = { status: 200, text: assetsHtml, url };
    else throw new Error(`unexpected URL ${url}`);
    return response;
  };
  const checked = await checkForUpdate({ currentVersion: CURRENT, fetcher, apiUrl: API_URL, webLatestUrl: WEB_URL, repo: 'example/repo' });
  assert.deepEqual(calls, [API_URL, WEB_URL, EXPANDED_URL]);
  assert.equal(checked.source, 'web');
  assert.equal(checked.rateLimitedFallback, true);
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.latestVersion, '1.4.0');
  assert.equal(checked.asset?.name, 'PDFStudio-1.4.0-android.apk');
  assert.equal(checked.asset?.url, 'https://github.com/example/repo/releases/download/v1.4.0/PDFStudio-1.4.0-android.apk?download=1&source=release');
  assert.equal(checked.release.htmlUrl, 'https://github.com/example/repo/releases/tag/v1.4.0');
  assert.match(checked.release.notes, /公开 Release 页面/);
});

test('GitHub API 429 限流：网页最终 URL 可解析 tag，资产片段失败时按发布约定构造 APK 地址', async () => {
  const calls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    calls.push(url);
    if (url === API_URL) return { status: 429, text: 'Too Many Requests', url };
    if (url === WEB_URL) return { status: 200, text: '<html></html>', url: 'https://github.com/example/repo/releases/tag/v1.5.0' };
    if (url.startsWith('https://github.com/example/repo/releases/expanded_assets/')) throw new Error('expanded assets temporarily unavailable');
    throw new Error(`unexpected URL ${url}`);
  };
  const checked = await checkForUpdate({ currentVersion: CURRENT, fetcher, apiUrl: API_URL, webLatestUrl: WEB_URL, repo: 'example/repo' });
  assert.equal(checked.source, 'web');
  assert.equal(checked.latestVersion, '1.5.0');
  assert.equal(checked.asset?.name, 'PDFStudio-1.5.0-android.apk');
  assert.equal(checked.asset?.url, 'https://github.com/example/repo/releases/download/v1.5.0/PDFStudio-1.5.0-android.apk');
  assert.equal(calls.length, 3);
});

test('公开通道 HTML 解析：相对/绝对链接、HTML 实体、重复项与非 APK 过滤', () => {
  const html = `
    <a href="https://github.com/example/repo/releases/download/v2.0.0/PDFStudio-2.0.0-android.apk">A</a>
    <a href="/example/repo/releases/download/v2.0.0/PDFStudio-2.0.0-android.apk">Duplicate</a>
    <a href="/example/repo/releases/download/v2.0.0/PDFStudio-2.0.0-extra.apk?token=a&amp;b=c">Extra</a>
    <a href="/example/repo/releases/download/v2.0.0/PDFStudio-2.0.0.dmg">Not APK</a>
    <a href="/example/repo/archive/refs/tags/v2.0.0.zip">Source</a>`;
  const assets = parseExpandedAssetsHtml(html);
  assert.equal(assets.length, 2);
  assert.equal(assets[0].name, 'PDFStudio-2.0.0-android.apk');
  assert.equal(assets[0].url, 'https://github.com/example/repo/releases/download/v2.0.0/PDFStudio-2.0.0-android.apk');
  assert.equal(assets[1].url, 'https://github.com/example/repo/releases/download/v2.0.0/PDFStudio-2.0.0-extra.apk?token=a&b=c');
  assert.equal(parseLatestTag({ url: 'https://github.com/o/r/releases/tag/v3.2.1', html: '' }), 'v3.2.1');
  assert.equal(parseLatestTag({ html: '<link rel="canonical" href="https://github.com/o/r/releases/tag/v3.2.1">' }), 'v3.2.1');
  assert.equal(parseLatestTag({ html: '<meta property="og:url" content="https://github.com/o/r/releases/tag/v3.3.0">' }), 'v3.3.0');
  assert.equal(parseLatestTag({ html: '<p>no link</p>' }), null);
  assert.equal(parseExpandedAssetsHtml('<a href="/not-a-release.zip">x</a>').length, 0);
});

test('更新检查错误：非限流 HTTP 错误不回退、网络异常清晰提示、网页缺 tag 提示', async () => {
  const serverError = await checkForUpdate({
    currentVersion: CURRENT,
    apiUrl: API_URL,
    fetcher: async () => ({ status: 500, text: 'oops', url: API_URL }),
  }).then(() => null, (error: unknown) => error as Error);
  assert.match(serverError?.message || '', /HTTP 500/);
  assert.doesNotMatch(serverError?.message || '', /公开通道/);

  const notFound = await checkForUpdate({
    currentVersion: CURRENT,
    apiUrl: API_URL,
    fetcher: async () => ({ status: 404, text: '{}', url: API_URL }),
  }).then(() => null, (error: unknown) => error as Error);
  assert.match(notFound?.message || '', /未找到 GitHub Release/);

  const offline = await checkForUpdate({
    currentVersion: CURRENT,
    apiUrl: API_URL,
    fetcher: async () => {
      throw new Error('network down');
    },
  }).then(() => null, (error: unknown) => error as Error);
  assert.match(offline?.message || '', /无法连接 GitHub.*network down/);

  const missingTag = await checkForUpdate({
    currentVersion: CURRENT,
    apiUrl: API_URL,
    webLatestUrl: WEB_URL,
    fetcher: async (url) => {
      if (url === API_URL) return { status: 403, text: 'rate limit', url };
      return { status: 200, text: '<html>changed markup</html>', url: 'https://github.com/example/repo/releases' };
    },
  }).then(() => null, (error: unknown) => error as Error);
  assert.match(missingTag?.message || '', /未能解析最新版本标签/);
});
