const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// 在初始化页面前导出闭包内函数，避免测试依赖完整 DOM。
const source = fs.readFileSync(require.resolve('../frontend/app.js'), 'utf8');
function setup(api) {
  const picker = { click() { this.clicked = true; } };
  const context = {
    window: { pywebview: { api }, isSecureContext: true },
    document: { getElementById: () => picker },
    navigator: { clipboard: {} },
    File, picker,
    fetch: async (url) => new Response(url),
  };
  vm.runInNewContext(source.replace(/  if \(document.readyState === 'loading'\)[\s\S]*$/, `
    toast = () => {};
    Object.assign(globalThis, { pickFile, desktopFileTypes, copyTextToClipboard,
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
