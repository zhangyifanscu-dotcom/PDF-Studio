export const APP_VERSION = '1.0.1';
export const GITHUB_OWNER = 'zhangyifanscu-dotcom';
export const GITHUB_REPO = 'PDF-Studio';
export const GITHUB_REPOSITORY = `${GITHUB_OWNER}/${GITHUB_REPO}`;
export const GITHUB_API_LATEST = `https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/latest`;
export const GITHUB_WEB_LATEST = `https://github.com/${GITHUB_REPOSITORY}/releases/latest`;

export interface GithubAsset {
  name: string;
  url: string;
  size: number;
}

export interface GithubRelease {
  tagName: string;
  version: string;
  name: string;
  htmlUrl: string;
  publishedAt: string;
  notes: string;
  assets: GithubAsset[];
}

export interface UpdateAsset extends GithubAsset {
  version: string;
  recommendedName: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  release: GithubRelease;
  asset: UpdateAsset | null;
  source: 'api' | 'web';
  rateLimitedFallback: boolean;
}

export interface FetchResponseLike {
  status: number;
  text: string;
  /** 跟随重定向后的最终 URL（原生 HttpURLConnection 与浏览器 fetch 均可提供）。 */
  url?: string;
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<FetchResponseLike>;

interface ParsedVersion {
  release: number[];
  prerelease: (number | string)[] | null;
}

const VERSION_RE = /(?:^|[^0-9a-z])v?(\d+(?:\.\d+)*)(?:-([0-9a-z][0-9a-z.-]*))?(?:\+[0-9a-z.-]+)?/i;

export function parseVersion(value: unknown): ParsedVersion | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const match = VERSION_RE.exec(text);
  if (!match) return null;
  const release = match[1].split('.').map(Number);
  const preText = (match[2] || '').replace(/\.+$/, '');
  const prerelease = preText
    ? preText.split('.').filter(Boolean).map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()))
    : null;
  return { release, prerelease: prerelease?.length ? prerelease : null };
}

/** 语义化版本比较：left > right 返回 1，相等 0，小于 -1。 */
export function compareVersions(left: unknown, right: unknown): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error(`无法比较版本号：${String(left)} 与 ${String(right)}`);
  for (let index = 0; index < Math.max(a.release.length, b.release.length); index += 1) {
    const av = a.release[index] ?? 0;
    const bv = b.release[index] ?? 0;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    if (index >= a.prerelease.length) return -1;
    if (index >= b.prerelease.length) return 1;
    const av = a.prerelease[index];
    const bv = b.prerelease[index];
    if (av === bv) continue;
    const aNum = typeof av === 'number';
    const bNum = typeof bv === 'number';
    if (aNum && bNum) return av > bv ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return String(av) > String(bv) ? 1 : -1;
  }
  return 0;
}

export function recommendedApkName(version: string): string {
  return `PDFStudio-${version}-android.apk`;
}

/** 优先精确匹配当前版本的 Android APK，其次支持 android 的 APK，最后退回任意 Release APK。 */
export function pickAndroidAsset(assets: GithubAsset[], version: string): GithubAsset | null {
  const normalizedVersion = version.replace(/^v/i, '');
  const apkAssets = assets
    .filter((asset) => typeof asset?.name === 'string' && /\.apk$/i.test(asset.name) && typeof asset.url === 'string')
    .map((asset) => ({ ...asset, url: asset.url.trim(), name: asset.name.trim() }));
  if (!apkAssets.length) return null;
  const exact = `${recommendedApkName(normalizedVersion)}`.toLowerCase();
  const exactMatch = apkAssets.find((asset) => asset.name.toLowerCase() === exact);
  if (exactMatch) return exactMatch;
  const versioned = apkAssets.find(
    (asset) => asset.name.toLowerCase().includes(normalizedVersion.toLowerCase()) && /android/i.test(asset.name),
  );
  if (versioned) return versioned;
  const android = apkAssets.find((asset) => /android/i.test(asset.name));
  return android || apkAssets[0];
}

export function makeUpdateAsset(asset: GithubAsset, version: string): UpdateAsset {
  return { ...asset, version, recommendedName: recommendedApkName(version) };
}

function versionFromTag(tagName: string): string | null {
  const parsed = parseVersion(tagName);
  if (!parsed) return null;
  const match = VERSION_RE.exec(tagName);
  return match ? match[1] + (match[2] ? `-${match[2].replace(/\.+$/, '')}` : '') : null;
}

interface ApiReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  body?: unknown;
  assets?: Array<{ name?: unknown; browser_download_url?: unknown; size?: unknown }>;
}

export function parseApiRelease(payload: unknown, currentVersion: string): UpdateCheckResult {
  if (!payload || typeof payload !== 'object') throw new Error('GitHub Release 返回格式无法识别');
  const data = payload as ApiReleasePayload;
  const tagName = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
  const latestVersion = versionFromTag(tagName);
  if (!tagName || !latestVersion) throw new Error('GitHub Release 缺少合法的 tag_name');
  const assets: GithubAsset[] = (data.assets || [])
    .map((asset) => ({
      name: typeof asset.name === 'string' ? asset.name : '',
      url: typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '',
      size: typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : 0,
    }))
    .filter((asset) => asset.name && asset.url);
  const selected = pickAndroidAsset(assets, latestVersion);
  const release: GithubRelease = {
    tagName,
    version: latestVersion,
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : tagName,
    htmlUrl: typeof data.html_url === 'string' && data.html_url ? data.html_url : `https://github.com/${GITHUB_REPOSITORY}/releases/tag/${encodeURIComponent(tagName)}`,
    publishedAt: typeof data.published_at === 'string' ? data.published_at : '',
    notes: typeof data.body === 'string' ? data.body : '',
    assets,
  };
  return {
    currentVersion,
    latestVersion,
    hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
    release,
    asset: selected ? makeUpdateAsset(selected, latestVersion) : null,
    source: 'api',
    rateLimitedFallback: false,
  };
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** 从 GitHub 发布页或重定向后的最终 URL 中解析 tag。 */
export function parseLatestTag(source: { url?: string; html: string }): string | null {
  if (source.url) {
    const match = /\/releases\/tag\/([^/?#]+)/i.exec(source.url);
    if (match) return decodeURIComponent(match[1]);
  }
  const canonical = /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']*\/releases\/tag\/([^"'/?#]+))["']/i.exec(source.html || '');
  if (canonical) return decodeURIComponent(canonical[2]);
  const ogUrl = /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']*\/releases\/tag\/([^"'/?#]+))["']/i.exec(source.html || '');
  if (ogUrl) return decodeURIComponent(ogUrl[2]);
  const generic = /\/releases\/tag\/([A-Za-z0-9._+-]+)/.exec(source.html || '');
  return generic ? decodeURIComponent(generic[1]) : null;
}

/** 解析 GitHub 公开 expanded_assets HTML 片段中的下载链接。 */
export function parseExpandedAssetsHtml(html: string): GithubAsset[] {
  const assets: GithubAsset[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html || ''))) {
    const href = decodeHtmlEntities(match[1]);
    if (!/\/releases\/download\/[^"']+\.apk(?:[?#].*)?$/i.test(href)) continue;
    let absolute: string;
    try {
      absolute = new URL(href, 'https://github.com').href;
    } catch {
      continue;
    }
    const path = decodeURIComponent(new URL(absolute).pathname);
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (!name.toLowerCase().endsWith('.apk') || seen.has(absolute)) continue;
    seen.add(absolute);
    assets.push({ name, url: absolute, size: 0 });
  }
  return assets;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 检查更新：优先 GitHub REST API；遇到 403/429 限流时自动改走 github.com 公开 Release 页面。
 * 公开通道同样会优先匹配 Android .apk 资产。
 */
export async function checkForUpdate(options: {
  currentVersion: string;
  fetcher: FetchLike;
  apiUrl?: string;
  webLatestUrl?: string;
  repo?: string;
}): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion;
  parseVersion(currentVersion) || (() => { throw new Error('当前应用版本号无效'); })();
  const apiUrl = options.apiUrl || GITHUB_API_LATEST;
  const webLatestUrl = options.webLatestUrl || GITHUB_WEB_LATEST;
  const repo = options.repo || GITHUB_REPOSITORY;
  const commonHeaders = {
    Accept: 'application/vnd.github+json, application/json;q=0.9, */*;q=0.1',
    'User-Agent': 'PDF-Studio-Android',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  let apiResponse: FetchResponseLike;
  try {
    apiResponse = await options.fetcher(apiUrl, { headers: commonHeaders });
  } catch (error) {
    throw new Error(`无法连接 GitHub 检查更新：${errorText(error)}`);
  }

  if (apiResponse.status === 200) {
    let payload: unknown;
    try {
      payload = JSON.parse(apiResponse.text);
    } catch {
      throw new Error('GitHub Release 返回的 JSON 无法解析');
    }
    return parseApiRelease(payload, currentVersion);
  }

  const rateLimited = apiResponse.status === 403 || apiResponse.status === 429;
  if (!rateLimited) {
    if (apiResponse.status === 404) throw new Error('未找到 GitHub Release（请确认仓库已发布正式版本）');
    throw new Error(`GitHub API 返回 HTTP ${apiResponse.status}，请稍后再试`);
  }

  // API 限流：公开 Release 页面不要求身份验证，作为回退通道。
  let webResponse: FetchResponseLike;
  try {
    webResponse = await options.fetcher(webLatestUrl, { headers: { Accept: 'text/html', 'User-Agent': 'PDF-Studio-Android' } });
  } catch (error) {
    throw new Error(`GitHub API 已限流，公开通道也无法连接：${errorText(error)}`);
  }
  if (webResponse.status < 200 || webResponse.status >= 400) {
    throw new Error(`GitHub API 已限流，公开通道返回 HTTP ${webResponse.status}`);
  }
  const tagName = parseLatestTag({ url: webResponse.url, html: webResponse.text });
  const latestVersion = tagName ? versionFromTag(tagName) : null;
  if (!tagName || !latestVersion) throw new Error('GitHub API 已限流，公开通道未能解析最新版本标签');
  const htmlUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;

  let assets: GithubAsset[] = [];
  try {
    const expanded = await options.fetcher(`https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(tagName)}`, {
      headers: { Accept: 'text/html', 'User-Agent': 'PDF-Studio-Android' },
    });
    if (expanded.status >= 200 && expanded.status < 400) assets = parseExpandedAssetsHtml(expanded.text);
    if (!assets.length) assets = parseExpandedAssetsHtml(webResponse.text);
  } catch {
    // 资产片段失败时仍尝试按发布约定构造 APK 地址。
  }

  let selected = pickAndroidAsset(assets, latestVersion);
  if (!selected) {
    const fallbackUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tagName)}/${recommendedApkName(latestVersion)}`;
    selected = { name: recommendedApkName(latestVersion), url: fallbackUrl, size: 0 };
  }
  const release: GithubRelease = {
    tagName,
    version: latestVersion,
    name: tagName,
    htmlUrl,
    publishedAt: '',
    notes: 'GitHub API 当前限流，已通过公开 Release 页面获取版本信息。更新说明请前往发布页查看。',
    assets: assets.length ? assets : [selected],
  };
  return {
    currentVersion,
    latestVersion,
    hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
    release,
    asset: makeUpdateAsset(selected, latestVersion),
    source: 'web',
    rateLimitedFallback: true,
  };
}
