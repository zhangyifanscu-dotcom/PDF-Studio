const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// 在初始化页面前导出闭包内函数，避免测试依赖完整 DOM。
const source = fs.readFileSync(require.resolve('../frontend/app.js'), 'utf8');
function setup(api, { search = '', fetchImpl = async (url) => new Response(url) } = {}) {
  const picker = { click() { this.clicked = true; } };
  const memory = new Map();
  const localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)); },
  };
  const context = {
    window: {
      pywebview: { api },
      isSecureContext: true,
      location: { search, href: 'http://127.0.0.1:12345/' + search },
    },
    document: { getElementById: (id) => (id === 'onboardingBackdrop'
      ? { classList: { contains: () => true } }
      : picker) },
    navigator: { clipboard: {} },
    File, picker, localStorage, URLSearchParams,
    fetch: fetchImpl,
    __onboardingOpens: 0,
  };
  vm.runInNewContext(source.replace(/  if \(document.readyState === 'loading'\)[\s\S]*$/, `
    toast = () => {};
    onboardingIsOpen = () => false;
    openOnboarding = () => { globalThis.__onboardingOpens += 1; };
    Object.assign(globalThis, { pickFile, desktopFileTypes, copyTextToClipboard,
      startupStagedIdFromLocation, startupFileNameFromResponse,
      maybeOpenOnboarding, persistOnboardingCompleted,
      change: files => filePickerCallback(files) });
  })();`), context);
  return context;
}

test('filters', () => {
  const { desktopFileTypes } = setup();
  for (const [accept, pattern] of [
    ['.pdf,application/pdf', '*.pdf'], ['.doc,.docx', '*.doc;*.docx'],
    ['.ppt,.pptx', '*.ppt;*.pptx'], ['.jpg,.png', '*.jpg;*.png'],
    ['.pdf,.jpg,.png', '*.pdf;*.jpg;*.png'], ['', '*.*'],
  ]) {
    const filters = desktopFileTypes(accept);
    assert.ok(filters[0].endsWith('(' + pattern + ')'));
    assert.equal(filters.at(-1), '所有文件 (*.*)');
  }
});

test('native selection preserves order, MIME and callback shape', async () => {
  for (const [multiple, count] of [[false, 1], [true, 1], [true, 2]]) {
    const files = ['甲.png', '乙.png'].slice(0, count).map((name, i) =>
      ({ staged_id: 'id/' + i, name, mime: 'image/png' }));
    let flag, picked;
    const { pickFile } = setup({ pick_files: (filters, multi) => {
      flag = multi;
      return { ok: true, files };
    } });
    await pickFile({ accept: '.png', multiple, onPick: result => { picked = result; } });
    assert.equal(flag, multiple);
    assert.equal(Array.isArray(picked), multiple);
    const list = multiple ? picked : [picked];
    assert.equal(list.length, count);
    for (const [i, file] of list.entries()) {
      assert.ok(file instanceof File);
      assert.equal(file.name, files[i].name);
      assert.equal(file.type, files[i].mime);
      assert.equal(await file.text(), '/api/desktop/staged/id%2F' + i);
    }
  }
});

test('cancel stays silent and web mode opens input synchronously', async () => {
  let picked;
  const onPick = value => { picked = value; };
  const desktop = setup({ pick_files: () => ({ ok: false, canceled: true }) });
  await desktop.pickFile({ onPick });
  assert.equal(picked, undefined);
  assert.equal(desktop.picker.clicked, undefined);
  const web = setup();
  web.pickFile({ multiple: true, onPick });
  assert.ok(web.picker.clicked);
  const files = [new File([], '图.png')];
  web.change(files);
  assert.equal(picked, files);
});

test('native clipboard first, browser fallback on failure', async () => {
  for (const ok of [true, false]) {
    const calls = [];
    const ctx = setup({ copy_text(value) { calls.push(value); return { ok }; } });
    ctx.navigator.clipboard.writeText = value => calls.push('web' + value);
    assert.ok(await ctx.copyTextToClipboard('文字'));
    assert.deepEqual(calls, ok ? ['文字'] : ['文字', 'web文字']);
  }
});

test('startup_file query accepts only an opaque staged id', () => {
  const id = 'a1'.repeat(16);
  assert.equal(setup(undefined, { search: '?startup_file=' + id }).startupStagedIdFromLocation(), id);
  for (const search of ['', '?startup_file=', '?startup_file=../../secret.pdf', '?startup_file=' + 'g'.repeat(32)]) {
    assert.equal(setup(undefined, { search }).startupStagedIdFromLocation(), '');
  }
});

test('staged download filename is restored from Content-Disposition', () => {
  const ctx = setup();
  const header = "attachment; filename*=utf-8''%E6%B5%8B%E8%AF%95%20%E6%96%87%E6%A1%A3.pdf";
  const response = { headers: { get: (name) => (name === 'content-disposition' ? header : null) } };
  assert.equal(ctx.startupFileNameFromResponse(response), '测试 文档.pdf');
  assert.equal(ctx.startupFileNameFromResponse({ headers: { get: () => null } }), 'startup.pdf');
});

test('onboarding auto-opens only when backend says incomplete and no PDF was passed', async () => {
  const json = (value) => new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json' },
  });
  async function load({ completed, stored = '', startupFile = false, fail = false }) {
    const urls = [];
    const ctx = setup(undefined, {
      fetchImpl: async (url) => {
        urls.push(url);
        if (fail) throw new Error('offline');
        return json({ onboarding_completed: completed });
      },
    });
    if (stored) ctx.localStorage.setItem('pdf_studio_onboarding_v1', stored);
    await ctx.maybeOpenOnboarding({ startupFile });
    return { opens: ctx.__onboardingOpens, urls };
  }
  assert.deepEqual(await load({ completed: false }), { opens: 1, urls: ['/api/ui/settings'] });
  assert.equal((await load({ completed: true })).opens, 0);
  // 后端为准：即使本机 localStorage 残留旧标记，只要未完成仍应弹出一次。
  assert.equal((await load({ completed: false, stored: '1' })).opens, 1);
  assert.equal((await load({ completed: false, startupFile: true })).opens, 0);
  // 后端不可用时回退 localStorage。
  assert.equal((await load({ fail: true })).opens, 1);
  assert.equal((await load({ fail: true, stored: '1' })).opens, 0);
});

test('closing onboarding writes localStorage and PUTs the backend setting', async () => {
  const calls = [];
  const ctx = setup(undefined, {
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ onboarding_completed: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  ctx.persistOnboardingCompleted();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ctx.localStorage.getItem('pdf_studio_onboarding_v1'), '1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/ui/settings');
  assert.equal(calls[0].options.method, 'PUT');
  assert.deepEqual(JSON.parse(calls[0].options.body), { onboarding_completed: true });
});
