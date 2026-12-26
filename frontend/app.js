/* ==========================================================================
   PDF Studio — 前端交互（原生 ES6，无任何构建或外部依赖）
   ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------------------
     基础工具与状态
     ------------------------------------------------------------------------ */

  const byId = (id) => document.getElementById(id);
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const setHidden = (element, hidden) => {
    if (element) element.classList.toggle('hidden', Boolean(hidden));
  };
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  const icon = (name, extraClass = '') =>
    `<svg class="icon ${extraClass}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

  const escapeHtml = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const escapeAttr = escapeHtml;
  const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const PAGES = ['reader', 'word', 'ppt', 'images', 'long', 'ocr', 'history', 'about'];
  const PAGE_META = {
    reader: {
      title: 'PDF 阅读器',
      subtitle: '离线高清渲染 · 阅读、搜索与快捷转换一步到位',
    },
    word: {
      title: 'Word 互转',
      subtitle: 'Word 与 PDF 双向转换，保留内容，随时编辑',
    },
    ppt: {
      title: 'PPT 互转',
      subtitle: '演示文稿与 PDF 双向转换，高保真与可编辑任选',
    },
    images: {
      title: '图片合 PDF',
      subtitle: '多张图片按顺序合成 PDF，自动排版，支持多种格式',
    },
    long: {
      title: 'PDF 转长图',
      subtitle: '把 PDF 拼接为高清长图，或逐页打包 ZIP',
    },
    ocr: {
      title: 'OCR 识别',
      subtitle: '本地离线 RapidOCR · 扫描 PDF 与图片转可搜索文本 / 双层 PDF',
    },
    history: {
      title: '转换记录',
      subtitle: '本机转换记录，随时重新下载或定位输出文件',
    },
    about: {
      title: '关于软件',
      subtitle: '作者信息、联系方式、入门教程与软件更新',
    },
  };

  const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tiff', 'tif', 'gif'];
  const IMAGE_EXT_SET = new Set(IMAGE_EXTS);
  const OP_LABELS = {
    'word-to-pdf': 'Word → PDF',
    'pdf-to-word': 'PDF → Word',
    'ppt-to-pdf': 'PPT → PDF',
    'pdf-to-ppt': 'PDF → PPT',
    'images-to-pdf': '图片合 PDF',
    'pdf-to-long-image': 'PDF 转长图',
    'ocr-export': 'OCR 文本导出',
    'ocr-searchable-pdf': '可搜索双层 PDF',
    'ai-export': 'AI 内容导出',
  };
  const OP_ICONS = {
    'word-to-pdf': 'word',
    'pdf-to-word': 'word',
    'ppt-to-pdf': 'slides',
    'pdf-to-ppt': 'slides',
    'images-to-pdf': 'image',
    'pdf-to-long-image': 'long',
    'ocr-export': 'file',
    'ocr-searchable-pdf': 'reader',
    'ai-export': 'sparkles',
  };
  const KIND_ICONS = {
    pdf: 'reader',
    docx: 'word',
    pptx: 'slides',
    image: 'image',
    zip: 'file',
    other: 'file',
  };

  function getExtension(name) {
    const text = String(name || '').toLowerCase();
    const index = text.lastIndexOf('.');
    return index >= 0 ? text.slice(index + 1) : '';
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
    return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatDate(isoString) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return String(isoString || '—');
    const pad = (part) => String(part).padStart(2, '0');
    const now = new Date();
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (date.getFullYear() === now.getFullYear()) {
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
    }
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
  }

  function newReaderState(theme = 'paper') {
    return {
      doc: null,
      page: 1,
      zoom: 1.2,
      fitMode: 'width',
      rotation: 0,
      theme,
      sideTab: 'thumbs',
      renderToken: 0,
      searchToken: 0,
      retryCount: 0,
      dragDepth: 0,
      resizeTimer: null,
      search: {
        query: '',
        results: [],
        total: 0,
        truncated: false,
        loading: false,
        activeIndex: -1,
        error: '',
      },
    };
  }

  function loadStoredTheme() {
    try {
      const saved = localStorage.getItem('pdfstudio.reader.theme');
      if (['paper', 'eye', 'dark'].includes(saved)) return saved;
    } catch (error) {
      /* 忽略本地存储不可用的情况 */
    }
    return 'paper';
  }

  function storeTheme(theme) {
    try {
      localStorage.setItem('pdfstudio.reader.theme', theme);
    } catch (error) {
      /* 忽略本地存储不可用的情况 */
    }
  }

  const state = {
    page: null,
    engines: null,
    reader: newReaderState(loadStoredTheme()),
    word: { dir: 'word2pdf', file: null, result: null },
    ppt: { dir: 'ppt2pdf', file: null, result: null },
    images: { items: [], counter: 0, dragKey: null, mode: 'original', orientation: 'portrait', result: null },
    long: { file: null, result: null },
    ocr: { files: [], mode: 'text', job: null, busy: false, pdfResult: null },
    ai: null,
    history: { items: [], total: 0, loaded: false, loading: false },
    update: {
      settings: null,
      lastResult: null,
      lastError: '',
      checking: false,
      applying: false,
      saving: false,
      autoCheckStarted: false,
    },
  };

  const AI_SUMMARY_MODES = {
    summary: '核心速览',
    outline: '章节大纲',
    contract: '合同审查',
    paper: '论文精读',
  };

  state.ai = {
    settings: null,
    open: false,
    tab: 'summary',
    summary: { content: '', mode: 'summary', modeLabel: '核心速览', busy: false, controller: null, meta: null, error: '' },
    chat: { messages: [], busy: false, controller: null },
    ocr: { job: null, busy: false, controller: null },
    sessions: [],
    sessionsLoaded: false,
    sessionsLoading: false,
  };

  const fileRegistry = new Map();
  let filePickerCallback = null;
  let lastFocusBeforeModal = null;
  let onboardingStep = 0;
  let onboardingLastFocus = null;
  let onboardingCompletedThisSession = false;

  function rememberFile(file) {
    if (!file || !file.file_id) return file;
    if (!fileRegistry.has(file.file_id)) {
      fileRegistry.set(file.file_id, {
        ...file,
        download_url: file.download_url || `/api/files/${file.file_id}/download`,
        preview_url: file.preview_url || `/api/files/${file.file_id}/preview`,
      });
    } else if (file.operation || file.notice || file.width) {
      fileRegistry.set(file.file_id, { ...fileRegistry.get(file.file_id), ...file });
    }
    return fileRegistry.get(file.file_id);
  }

  function rememberHistoryFile(item) {
    if (!item || !item.file_id || fileRegistry.has(item.file_id)) return;
    rememberFile({
      file_id: item.file_id,
      name: item.output_name,
      kind: item.output_kind,
      mime: item.mime,
      size_bytes: item.size_bytes,
      previewable: ['pdf', 'image'].includes(item.output_kind),
      download_url: `/api/files/${item.file_id}/download`,
      preview_url: `/api/files/${item.file_id}/preview`,
    });
  }

  function hasFileDrag(event) {
    const types = event.dataTransfer && event.dataTransfer.types;
    if (!types) return false;
    return Array.from(types).includes('Files');
  }

  async function api(url, options = {}) {
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      throw new Error('无法连接本地服务，请确认 PDF Studio 仍在运行');
    }
    const contentType = response.headers.get('content-type') || '';
    let payload = null;
    try {
      if (contentType.includes('application/json')) payload = await response.json();
      else payload = await response.text();
    } catch (error) {
      payload = null;
    }
    if (!response.ok) {
      let message = '';
      if (payload && typeof payload === 'object') {
        if (typeof payload.detail === 'string') message = payload.detail;
        else if (Array.isArray(payload.detail)) {
          message = payload.detail.map((item) => item.msg || String(item)).join('；');
        } else if (typeof payload.message === 'string') message = payload.message;
      } else if (typeof payload === 'string' && payload.trim() && payload.length < 500) {
        message = payload.trim();
      }
      if (!message) message = `请求失败（HTTP ${response.status}）`;
      const error = new Error(message);
      error.status = response.status;
      error.code = payload && typeof payload === 'object' ? payload.code : undefined;
      throw error;
    }
    return payload;
  }

  function toast(message, type = 'success', duration = 3800) {
    const stack = byId('toastStack');
    if (!stack) return;
    const element = document.createElement('div');
    element.className = `toast${type === 'error' ? ' is-error' : type === 'warn' ? ' is-warn' : ''}`;
    element.setAttribute('role', type === 'error' ? 'alert' : 'status');
    element.innerHTML = icon(type === 'error' || type === 'warn' ? 'alert' : 'check');
    const text = document.createElement('span');
    text.textContent = String(message || '');
    element.appendChild(text);
    stack.appendChild(element);
    while (stack.children.length > 4) stack.firstElementChild.remove();
    window.setTimeout(() => {
      element.classList.add('is-leaving');
      window.setTimeout(() => element.remove(), 240);
    }, Math.max(1200, duration));
  }

  function setBusy(show, title, text) {
    const overlay = byId('busyOverlay');
    if (show) {
      if (title) byId('busyTitle').textContent = title;
      if (text) byId('busyText').textContent = text;
      setHidden(overlay, false);
      document.body.setAttribute('aria-busy', 'true');
    } else {
      setHidden(overlay, true);
      document.body.removeAttribute('aria-busy');
    }
  }

  function beginButtonBusy(button, label) {
    if (!button) return;
    button.dataset.previousHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span><span>${escapeHtml(label)}</span>`;
  }

  function endButtonBusy(button, enabled = true) {
    if (!button) return;
    if (button.dataset.previousHtml) {
      button.innerHTML = button.dataset.previousHtml;
      delete button.dataset.previousHtml;
    }
    button.disabled = !enabled;
  }

  function desktopFileTypes(accept) {
    const types = new Set(accept.toLowerCase().split(',').map((type) => type.trim()));
    const pdf = types.has('.pdf') || types.has('application/pdf');
    const images = IMAGE_EXTS.filter((ext) => types.has('.' + ext) || types.has('image/*'));
    const filters = [];
    if (images.length) {
      const patterns = images.map((ext) => '*.' + ext).join(';');
      if (pdf) filters.push(`PDF 和图片 (*.pdf;${patterns})`);
      filters.push(`图片文件 (${patterns})`);
    }
    if (pdf) filters.push('PDF 文档 (*.pdf)');
    if (types.has('.doc') || types.has('.docx')) filters.push('Word 文档 (*.doc;*.docx)');
    if (types.has('.ppt') || types.has('.pptx')) filters.push('PowerPoint 演示文稿 (*.ppt;*.pptx)');
    return [...filters, '所有文件 (*.*)'];
  }

  async function pickFile({ accept = '', multiple = false, onPick }) {
    const deliver = (files) => onPick(multiple ? files : files[0]);
    const desktopApi = window.pywebview?.api;
    if (typeof desktopApi?.pick_files === 'function') {
      try {
        const result = await desktopApi.pick_files(desktopFileTypes(accept), Boolean(multiple));
        if (result?.canceled) return;
        if (!result?.ok || !result.files?.length) throw new Error(result?.message || '选择文件失败');
        const files = [];
        for (const item of result.files) {
          const response = await fetch('/api/desktop/staged/' + encodeURIComponent(item.staged_id));
          if (!response.ok) throw new Error(`无法读取 ${item.name}，请重新选择`);
          const blob = await response.blob();
          files.push(new File([blob], item.name, { type: item.mime || blob.type }));
        }
        await deliver(files);
      } catch (error) {
        toast(error.message || '读取文件失败，请重新选择', 'error', 4000);
      }
      return;
    }
    const picker = byId('globalFilePicker');
    picker.value = '';
    picker.accept = accept;
    picker.multiple = Boolean(multiple);
    filePickerCallback = deliver;
    picker.click();
  }

  // 通用文件拖放区域：点击/键盘选择 + 从资源管理器拖入。
  function bindDropzone(zone, { onChoose, onFiles }) {
    if (!zone) return;
    zone.addEventListener('click', () => onChoose());
    zone.addEventListener('keydown', (event) => {
      if (event.target !== zone) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onChoose();
      }
    });
    let depth = 0;
    zone.addEventListener('dragenter', (event) => {
      if (!hasFileDrag(event)) return;
      event.preventDefault();
      depth += 1;
      zone.classList.add('dragover');
    });
    zone.addEventListener('dragover', (event) => {
      if (!hasFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    zone.addEventListener('dragleave', (event) => {
      if (!hasFileDrag(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) zone.classList.remove('dragover');
    });
    zone.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      depth = 0;
      zone.classList.remove('dragover');
      const files = Array.from(event.dataTransfer?.files || []);
      if (files.length) onFiles(files);
    });
  }

  /* ------------------------------------------------------------------------
     弹窗
     ------------------------------------------------------------------------ */

  function openModal({ kicker = 'PDF Studio', title = '', bodyHtml = '', actionsHtml = '', wide = false }) {
    lastFocusBeforeModal = document.activeElement;
    byId('modalKicker').textContent = kicker;
    byId('modalTitle').textContent = title;
    byId('modalBody').innerHTML = bodyHtml;
    byId('modalActions').innerHTML = actionsHtml;
    $('.modal').classList.toggle('modal-wide', Boolean(wide));
    setHidden(byId('modalBackdrop'), false);
    window.setTimeout(() => {
      if (byId('modalBackdrop').classList.contains('hidden')) return;
      byId('modalCloseBtn').focus({ preventScroll: true });
    }, 0);
  }

  function closeModal() {
    const backdrop = byId('modalBackdrop');
    if (!backdrop || backdrop.classList.contains('hidden')) return;
    backdrop.classList.add('hidden');
    byId('modalBody').innerHTML = '';
    byId('modalActions').innerHTML = '';
    if (lastFocusBeforeModal && typeof lastFocusBeforeModal.focus === 'function') {
      try {
        lastFocusBeforeModal.focus({ preventScroll: true });
      } catch (error) {
        /* 忽略 */
      }
    }
    lastFocusBeforeModal = null;
  }

  /* ------------------------------------------------------------------------
     结果与文件操作
     ------------------------------------------------------------------------ */

  function resultMeta(result) {
    const parts = [];
    if (result.size_bytes != null) parts.push(formatBytes(result.size_bytes));
    const operation = result.operation || '';
    if (operation === 'word-to-pdf' || operation === 'ppt-to-pdf') {
      if (result.page_count) parts.push(`${result.page_count} 页`);
      if (result.engine) parts.push(`引擎：${result.engine}`);
      if (result.fallback) parts.push('已自动回退');
    } else if (operation === 'pdf-to-word') {
      if (result.page_count) parts.push(`${result.page_count} 页`);
      parts.push('可编辑 DOCX');
    } else if (operation === 'pdf-to-ppt') {
      if (result.page_count) parts.push(`${result.page_count} 页`);
      parts.push(result.mode === 'editable' ? '可编辑模式' : '高保真模式');
    } else if (operation === 'images-to-pdf') {
      if (result.page_count) parts.push(`${result.page_count} 页`);
      if (result.page_mode === 'a4') {
        parts.push(`A4 ${result.orientation === 'landscape' ? '横版' : '竖版'}`);
        if (result.margin != null) parts.push(`边距 ${result.margin} ${result.margin_unit}`);
      } else {
        parts.push('原图尺寸');
      }
    } else if (operation === 'pdf-to-long-image') {
      if (result.page_count) parts.push(`${result.page_count} 页`);
      if (result.mode === 'pages') parts.push('逐页 ZIP');
      else if (result.zip) parts.push(`分段 ZIP · ${result.segments} 张`);
      else parts.push('单张长图 JPG');
      const dpi = result.effective_dpi || result.dpi;
      if (dpi) parts.push(`DPI ${dpi}`);
    } else if (operation === 'ocr-export') {
      parts.push((result.format || 'txt').toUpperCase());
      parts.push('RapidOCR 本地识别');
      if (result.avg_confidence != null) parts.push(`平均置信度 ${Math.round(Number(result.avg_confidence) * 1000) / 10}%`);
    } else if (operation === 'ocr-searchable-pdf') {
      if (result.page_count) parts.push(`${result.page_count} 页`);
      parts.push('可搜索双层 PDF');
      if (result.layer_pages != null) parts.push(`文字层 ${result.layer_pages} 页`);
    } else if (operation === 'ai-export') {
      parts.push(result.format === 'docx' ? 'Word 文档' : 'Markdown');
      parts.push(result.content_kind === 'chat' ? 'AI 问答记录' : 'AI 总结');
    } else {
      if (result.page_count) parts.push(`${result.page_count} 页`);
      if (result.engine) parts.push(`引擎：${result.engine}`);
      if (result.mode) parts.push(result.mode === 'editable' ? '可编辑模式' : '高保真模式');
    }
    return parts.join(' · ');
  }

  function resultActionsMarkup(result, sizeClass = 'btn-sm', includeQuick = true) {
    const id = escapeAttr(result.file_id);
    const size = sizeClass ? ` ${sizeClass}` : '';
    let html = `<button class="btn btn-primary${size}" type="button" data-action="save" data-file-id="${id}">${icon('download')}<span>下载 / 另存为</span></button>`;
    if (includeQuick && result.kind === 'pdf') {
      html += `<button class="btn btn-white${size}" type="button" data-action="reader" data-file-id="${id}">${icon('reader')}<span>在阅读器中打开</span></button>`;
    }
    if (includeQuick && result.kind === 'image') {
      html += `<button class="btn btn-white${size}" type="button" data-action="preview" data-file-id="${id}">${icon('eye')}<span>预览</span></button>`;
    }
    html += `<button class="btn btn-ghost${size}" type="button" data-action="folder" data-file-id="${id}">${icon('folder')}<span>打开所在文件夹</span></button>`;
    return html;
  }

  function resultCardMarkup(result) {
    rememberFile(result);
    const notice = result.notice
      ? `<div class="result-notice">${icon('info')}<span>${escapeHtml(result.notice)}</span></div>`
      : '';
    return `
      <div class="result-card" data-result-file="${escapeAttr(result.file_id)}">
        <span class="result-success-icon">${icon('check')}</span>
        <div class="result-info">
          <div class="result-name">${escapeHtml(result.name)}</div>
          <div class="result-meta">${escapeHtml(resultMeta(result))}</div>
        </div>
        <div class="result-actions">${resultActionsMarkup(result, 'btn-sm')}</div>
        ${notice}
      </div>`;
  }

  function resultErrorMarkup(message) {
    return `
      <div class="result-card result-card-error" role="alert">
        <span class="result-success-icon result-error-icon">${icon('alert')}</span>
        <div class="result-info">
          <div class="result-name">转换未完成</div>
          <div class="result-meta">${escapeHtml(message)}</div>
        </div>
      </div>`;
  }

  function renderResult(containerId, result) {
    const container = byId(containerId);
    if (!container) return;
    container.innerHTML = resultCardMarkup(result);
  }

  function rememberResult(result, extra = {}) {
    const enriched = { ...result, ...extra };
    rememberFile(enriched);
    return enriched;
  }

  async function saveFile(file) {
    const desktopApi = window.pywebview && window.pywebview.api;
    if (desktopApi && typeof desktopApi.save_as === 'function') {
      try {
        const response = await desktopApi.save_as(file.file_id, file.name || 'download');
        if (response && response.ok) {
          toast(`已保存到：${response.path}`, 'success', 5000);
        } else if (!(response && response.canceled)) {
          toast((response && response.message) || '保存文件失败', 'error', 5500);
        }
      } catch (error) {
        toast(`另存为失败：${error.message || error}`, 'error', 5500);
      }
      return;
    }
    const link = document.createElement('a');
    link.href = `/api/files/${encodeURIComponent(file.file_id)}/download`;
    if (file.name) link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    toast('已开始下载，请查看浏览器的下载目录', 'success', 3000);
  }

  async function revealOutput(fileId) {
    const desktopApi = window.pywebview && window.pywebview.api;
    try {
      if (desktopApi && typeof desktopApi.reveal_output === 'function') {
        const response = await desktopApi.reveal_output(fileId);
        if (!response || !response.ok) throw new Error((response && response.message) || '无法打开所在文件夹');
      } else {
        await api(`/api/files/${encodeURIComponent(fileId)}/reveal`, { method: 'POST' });
      }
      toast('已在资源管理器中定位输出文件', 'success', 2600);
    } catch (error) {
      toast(error.message || '无法打开所在文件夹', 'error', 5000);
    }
  }

  async function openOutputDirectory() {
    const desktopApi = window.pywebview && window.pywebview.api;
    try {
      if (desktopApi && typeof desktopApi.open_output_folder === 'function') {
        const response = await desktopApi.open_output_folder();
        if (!response || !response.ok) throw new Error((response && response.message) || '无法打开输出目录');
      } else {
        await api('/api/open-output-dir', { method: 'POST' });
      }
      toast('已打开输出目录', 'success', 2400);
    } catch (error) {
      toast(error.message || '无法打开输出目录', 'error', 5000);
    }
  }

  function openPreview(file) {
    const previewUrl = `${file.preview_url || `/api/files/${file.file_id}/preview`}?t=${Date.now()}`;
    if (file.kind === 'image') {
      openModal({
        kicker: '文件预览',
        title: file.name || '图片预览',
        bodyHtml: `<img class="modal-preview" src="${escapeAttr(previewUrl)}" alt="${escapeAttr(file.name || '输出图片')}">`,
        actionsHtml: `${resultActionsMarkup({ ...file, kind: 'image' }, '', false)}<button class="btn btn-ghost" type="button" data-modal-close>关闭</button>`,
        wide: false,
      });
    } else if (file.kind === 'pdf') {
      openModal({
        kicker: '文件预览',
        title: file.name || 'PDF 预览',
        bodyHtml: `<iframe class="modal-preview is-pdf" src="${escapeAttr(previewUrl)}" title="${escapeAttr(file.name || 'PDF 预览')}"></iframe>`,
        actionsHtml: `${resultActionsMarkup({ ...file, kind: 'pdf' }, '', false)}<button class="btn btn-ghost" type="button" data-modal-close>关闭</button>`,
        wide: true,
      });
    } else {
      toast('这种文件类型暂不支持内嵌预览，请下载后使用对应软件打开', 'warn', 4200);
    }
  }

  async function openPdfFromOutput(file) {
    if (!file || file.kind !== 'pdf') return;
    setBusy(true, '正在阅读器中打开', '正在载入转换后的 PDF 文档…');
    try {
      const response = await fetch(file.download_url || `/api/files/${file.file_id}/download`);
      if (!response.ok) throw new Error('无法读取输出的 PDF 文件');
      const blob = await response.blob();
      const pdfFile = new File([blob], file.name || 'document.pdf', { type: 'application/pdf' });
      await openReaderFile(pdfFile, { skipBusy: true });
    } catch (error) {
      toast(error.message || '无法在阅读器中打开该 PDF', 'error', 5500);
    } finally {
      setBusy(false);
    }
  }

  function showResultModal(result) {
    rememberFile(result);
    let bodyHtml = `
      <div class="modal-result">
        <span class="modal-result-icon">${icon('check')}</span>
        <div>
          <b>${escapeHtml(result.name)}</b>
          <small>${escapeHtml(resultMeta(result))}</small>
        </div>
      </div>`;
    if (result.notice) {
      bodyHtml += `<div class="notice-box">${icon('info')}<span>${escapeHtml(result.notice)}</span></div>`;
    }
    if (result.kind === 'image') {
      const previewUrl = result.preview_url || `/api/files/${result.file_id}/preview`;
      bodyHtml += `<img class="modal-preview" style="margin-top:12px;max-height:38vh" src="${escapeAttr(previewUrl)}?t=${Date.now()}" alt="输出预览">`;
    }
    const actionsHtml = `${resultActionsMarkup(result, '')}<button class="btn btn-ghost" type="button" data-modal-close>关闭</button>`;
    const modalTitles = {
      'word-to-pdf': 'Word 已转换为 PDF',
      'ppt-to-pdf': 'PPT 已转换为 PDF',
      'pdf-to-long-image': '长图已生成',
      'ocr-export': 'OCR 文本已导出',
      'ocr-searchable-pdf': '可搜索双层 PDF 已生成',
      'ai-export': 'AI 内容已导出',
    };
    openModal({
      kicker: '转换完成',
      title: modalTitles[result.operation] || '文件已生成',
      bodyHtml,
      actionsHtml,
      wide: false,
    });
  }

  async function handleFileAction(action, file) {
    if (!file) return;
    if (action === 'save') await saveFile(file);
    else if (action === 'folder') await revealOutput(file.file_id);
    else if (action === 'preview') openPreview(file);
    else if (action === 'reader') await openPdfFromOutput(file);
  }

  /* ------------------------------------------------------------------------
     导航 / 引擎状态
     ------------------------------------------------------------------------ */

  function closeMobileNav() {
    byId('sidebar').classList.remove('mobile-open');
  }

  function showPage(page, { skipReaderRefit = false } = {}) {
    const target = PAGES.includes(page) ? page : 'reader';
    state.page = target;
    $$('.nav-item').forEach((item) => {
      const active = item.dataset.page === target;
      item.classList.toggle('active', active);
      if (active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    $$('.page').forEach((section) => section.classList.toggle('active', section.dataset.page === target));
    const meta = PAGE_META[target];
    byId('pageTitle').textContent = meta.title;
    byId('pageSubtitle').textContent = meta.subtitle;
    const content = byId('content');
    content.classList.toggle('reader-mode', target === 'reader');
    content.scrollTop = 0;
    closeMobileNav();
    if (history.replaceState) {
      try {
        history.replaceState(null, '', `#${target}`);
      } catch (error) {
        /* hash 更新失败不影响功能 */
      }
    }
    if (target === 'history') loadHistory({ silent: true });
    if (target === 'about') syncUpdateAboutView();
    if (target === 'reader' && state.reader.doc && !skipReaderRefit) {
      window.requestAnimationFrame(() => {
        if (state.page !== 'reader' || !state.reader.doc) return;
        if (state.reader.fitMode) {
          const nextZoom = computeFitZoom(state.reader.fitMode);
          if (Math.abs(nextZoom - state.reader.zoom) > 0.004) {
            state.reader.zoom = nextZoom;
            updateZoomUI();
            renderCurrentPage(false);
          }
        }
      });
    }
  }

  function engineSummaryEntry(entry) {
    return {
      id: entry.id,
      name: entry.name,
      available: Boolean(entry.available),
      detail: entry.detail || '',
    };
  }

  function renderEngines() {
    const list = byId('engineList');
    const note = byId('engineNote');
    if (!state.engines) return;
    const summary = Array.isArray(state.engines.summary) ? state.engines.summary : [];
    list.innerHTML = summary.map((entry) => {
      const item = engineSummaryEntry(entry);
      const stateText = item.available ? '可用' : '未检测';
      return `
        <div class="engine-row ${item.available ? 'is-available' : 'is-unavailable'}" title="${escapeAttr(item.detail)}">
          <span class="engine-dot" aria-hidden="true"></span>
          <span class="engine-name">${escapeHtml(item.name)}</span>
          <span class="engine-state">${stateText}</span>
        </div>`;
    }).join('');
    const word = state.engines.word && state.engines.word.preferred;
    const ppt = state.engines.powerpoint && state.engines.powerpoint.preferred;
    if (word || ppt) {
      note.textContent = `文字：${word ? word.name : '未检测到'} · 演示：${ppt ? ppt.name : '未检测到'}`;
      note.title = state.engines.notes?.probe || '';
      note.classList.remove('is-error');
    } else {
      note.textContent = '未检测到办公引擎，Word / PPT 转 PDF 暂不可用。';
      note.classList.add('is-error');
    }
  }

  function renderRoute(section, container, help, adjective) {
    if (!container || !help) return;
    if (!section) {
      help.textContent = '正在读取本机引擎状态…';
      help.classList.remove('is-warning');
      return;
    }
    const engines = Array.isArray(section.engines) ? section.engines : [];
    const preferredIndex = engines.findIndex((engine) => engine.available);
    container.innerHTML = engines.map((engine, index) => {
      let rowClass = 'is-unavailable';
      let statusText = '未检测到';
      if (engine.available && index === preferredIndex) {
        rowClass = engine.kind === 'cli' ? 'is-fallback' : 'is-active';
        statusText = engine.kind === 'cli' ? '回退引擎' : '首选引擎';
      } else if (engine.available) {
        rowClass = 'is-fallback';
        statusText = '可用回退';
      }
      return `
        <div class="route-step ${rowClass}" title="${escapeAttr(engine.detail || '')}">
          <span class="route-index">${index + 1}</span>
          <b>${escapeHtml(engine.name)}</b>
          <small>${statusText}</small>
        </div>`;
    }).join('');
    const available = engines.filter((engine) => engine.available);
    if (!available.length) {
      help.textContent = `未检测到可用引擎，请安装 Microsoft Office、WPS 或 LibreOffice 后重试（${adjective}）。`;
      help.classList.add('is-warning');
    } else if (available.length === 1) {
      help.textContent = `将优先使用 ${available[0].name}${available[0].kind === 'com' ? '（COM 原生转换）' : '（headless 回退）'}。`;
      help.classList.remove('is-warning');
    } else {
      help.textContent = `将优先使用 ${available[0].name}；若转换失败，自动回退至 ${available.slice(1).map((engine) => engine.name).join(' / ')}。`;
      help.classList.remove('is-warning');
    }
  }

  function renderEngineRoutes() {
    renderRoute(state.engines?.word, byId('wordEngineRoute'), byId('wordEngineHelp'), 'Word 互转');
    renderRoute(state.engines?.powerpoint, byId('pptEngineRoute'), byId('pptEngineHelp'), 'PPT 互转');
  }

  async function loadEngines(manual = false) {
    const button = byId('engineRefreshBtn');
    const note = byId('engineNote');
    button.classList.add('is-spinning');
    note.classList.remove('is-error');
    note.textContent = '正在检测本机 Word / PPT 转换能力…';
    try {
      const data = await api('/api/engines');
      state.engines = data;
      renderEngines();
      renderEngineRoutes();
      if (manual) toast('已重新检测本机办公引擎', 'success', 2400);
    } catch (error) {
      note.textContent = `引擎检测失败：${error.message}`;
      note.classList.add('is-error');
      if (manual) toast(error.message, 'error', 4500);
    } finally {
      button.classList.remove('is-spinning');
    }
  }

  /* ------------------------------------------------------------------------
     PDF 阅读器
     ------------------------------------------------------------------------ */

  function readerRotatedSize() {
    const reader = state.reader;
    const page = reader.doc.pages[reader.page - 1];
    if (reader.rotation % 180 === 0) return { width: page.width, height: page.height };
    return { width: page.height, height: page.width };
  }

  function computeFitZoom(mode) {
    const reader = state.reader;
    if (!reader.doc) return 1;
    const viewport = byId('readerViewport');
    const wrapStyle = window.getComputedStyle(byId('stageWrap'));
    const paddingX = (parseFloat(wrapStyle.paddingLeft) || 0) + (parseFloat(wrapStyle.paddingRight) || 0);
    const paddingY = (parseFloat(wrapStyle.paddingTop) || 0) + (parseFloat(wrapStyle.paddingBottom) || 0);
    const availableWidth = Math.max(120, viewport.clientWidth - paddingX - 12);
    const availableHeight = Math.max(120, viewport.clientHeight - paddingY - 4);
    const size = readerRotatedSize();
    const zoom = mode === 'width'
      ? availableWidth / Math.max(size.width, 1)
      : Math.min(availableWidth / Math.max(size.width, 1), availableHeight / Math.max(size.height, 1));
    return clamp(zoom, 0.2, 4);
  }

  function scrollReaderTop() {
    const viewport = byId('readerViewport');
    viewport.scrollTop = 0;
    viewport.scrollLeft = 0;
  }

  function updateZoomUI() {
    const reader = state.reader;
    const button = byId('zoomValueBtn');
    button.textContent = `${Math.round(reader.zoom * 100)}%`;
    button.title = reader.fitMode
      ? `当前为${reader.fitMode === 'width' ? '适应宽度' : '适应整页'}，点击恢复 100%`
      : '当前缩放，点击恢复 100%';
  }

  function updatePageControls() {
    const reader = state.reader;
    if (!reader.doc) return;
    const total = reader.doc.page_count;
    byId('pageInput').value = String(reader.page);
    byId('pageInput').max = String(total);
    byId('pageTotal').textContent = String(total);
    byId('prevPageBtn').disabled = reader.page <= 1;
    byId('nextPageBtn').disabled = reader.page >= total;
    byId('readerDocName').textContent = reader.doc.filename;
    byId('readerDocName').title = reader.doc.filename;
    byId('readerDocStats').textContent = `${total} 页 · ${formatBytes(reader.doc.size_bytes)} · ${Math.round(reader.doc.width)} × ${Math.round(reader.doc.height)} pt`;
    byId('readerEngineHint').textContent = `PyMuPDF 离线渲染引擎 · 第 ${reader.page} / ${total} 页${reader.rotation ? ` · 旋转 ${reader.rotation}°` : ''}`;
  }

  function updateThumbActive(scrollIntoView = false) {
    const reader = state.reader;
    if (!reader.doc) return;
    let activeElement = null;
    $$('.thumb-item', byId('thumbList')).forEach((item) => {
      const active = Number(item.dataset.thumbPage) === reader.page;
      item.classList.toggle('active', active);
      item.setAttribute('aria-current', active ? 'page' : 'false');
      if (active) activeElement = item;
    });
    if (scrollIntoView && activeElement) {
      activeElement.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function updateOutlineActive(scrollIntoView = false) {
    const reader = state.reader;
    if (!reader.doc) return;
    const items = $$('.outline-item', byId('outlineList'));
    if (!items.length) return;
    const toc = reader.doc.toc || [];
    let bestIndex = -1;
    toc.forEach((entry, index) => {
      if (entry.page && entry.page <= reader.page) bestIndex = index;
    });
    if (bestIndex < 0) {
      const exactIndex = toc.findIndex((entry) => entry.page === reader.page);
      if (exactIndex >= 0) bestIndex = exactIndex;
    }
    let activeElement = null;
    items.forEach((button, index) => {
      const active = index === bestIndex;
      button.classList.toggle('is-current', active);
      if (active) activeElement = button;
    });
    if (scrollIntoView && activeElement) {
      activeElement.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function sideEmptyMarkup(iconName, text) {
    return `<div class="side-empty"><span class="side-empty-icon">${icon(iconName)}</span><span>${escapeHtml(text)}</span></div>`;
  }

  function buildThumbs() {
    const reader = state.reader;
    const list = byId('thumbList');
    list.innerHTML = reader.doc.pages.map((page) => `
      <button class="thumb-item" type="button" data-thumb-page="${page.page}" title="跳转到第 ${page.page} 页" aria-label="第 ${page.page} 页">
        <span class="thumb-frame">
          <img loading="lazy" decoding="async" draggable="false" src="/api/reader/${encodeURIComponent(reader.doc.doc_id)}/thumb/${page.page}" alt="第 ${page.page} 页缩略图">
        </span>
        <span class="thumb-no">${page.page}</span>
      </button>`).join('');
    updateThumbActive(false);
  }

  function renderOutline() {
    const reader = state.reader;
    const list = byId('outlineList');
    const toc = Array.isArray(reader.doc.toc) ? reader.doc.toc : [];
    if (!toc.length) {
      list.innerHTML = sideEmptyMarkup('list', '这份文档没有内置目录大纲。可以切换到“缩略图”按页浏览。');
      return;
    }
    list.innerHTML = toc.map((entry, index) => {
      const level = clamp(Number(entry.level) || 1, 1, 6);
      const indent = Math.min(level - 1, 4) * 10;
      return `
        <button class="outline-item" type="button" data-outline-index="${index}" style="margin-left:${indent}px" title="${escapeAttr(entry.title)}">
          <span class="outline-level">${level}</span>
          <span class="outline-title">${escapeHtml(entry.title)}</span>
          <span class="outline-page">${entry.page ? `P${entry.page}` : '—'}</span>
        </button>`;
    }).join('');
    updateOutlineActive(false);
  }

  function updateSearchClear() {
    setHidden(byId('searchClearBtn'), !byId('searchInput').value);
  }

  function markSnippet(snippet, query) {
    const safeSnippet = escapeHtml(snippet || '');
    const safeQuery = escapeHtml(query || '');
    if (!safeQuery) return safeSnippet;
    try {
      return safeSnippet.replace(new RegExp(escapeRegExp(safeQuery), 'gi'), (match) => `<mark>${match}</mark>`);
    } catch (error) {
      return safeSnippet;
    }
  }

  function renderSearchState() {
    const reader = state.reader;
    const search = reader.search;
    const summary = byId('searchSummary');
    const results = byId('searchResults');
    const badge = byId('searchCountBadge');
    summary.classList.remove('is-error');
    if (search.loading) {
      summary.textContent = `正在全文搜索“${search.query}”…`;
      results.innerHTML = '';
      setHidden(badge, true);
      return;
    }
    if (search.error) {
      summary.textContent = `搜索失败：${search.error}`;
      summary.classList.add('is-error');
      results.innerHTML = '';
      setHidden(badge, true);
      return;
    }
    if (!search.query) {
      summary.textContent = '输入关键词并按回车，开始全文搜索。';
      results.innerHTML = '';
      setHidden(badge, true);
      return;
    }
    if (!search.total || !search.results.length) {
      summary.textContent = `没有找到“${search.query}”。可以尝试更短的关键词，或检查是否有错别字。`;
      results.innerHTML = '';
      setHidden(badge, true);
      return;
    }
    setHidden(badge, false);
    badge.textContent = search.total > 99 ? '99+' : String(search.total);
    summary.textContent = `共找到 ${search.total} 处“${search.query}”${search.truncated ? `（仅显示前 ${search.results.length} 处）` : ''}，点击结果即可跳转。`;
    results.innerHTML = search.results.map((hit) => `
      <button class="search-result${hit.index === search.activeIndex ? ' is-active' : ''}" type="button" data-search-index="${hit.index}" title="跳转到第 ${hit.page} 页">
        <span class="search-result-page">第 ${hit.page} 页</span>
        <span class="search-result-snippet">${markSnippet(hit.snippet, search.query)}</span>
      </button>`).join('');
  }

  function updateSearchResultsActive() {
    const activeIndex = state.reader.search.activeIndex;
    $$('.search-result', byId('searchResults')).forEach((button) => {
      button.classList.toggle('is-active', Number(button.dataset.searchIndex) === activeIndex);
    });
  }

  function updateHighlightLayer() {
    const reader = state.reader;
    const layer = byId('highlightLayer');
    layer.innerHTML = '';
    if (!reader.doc) return;
    const search = reader.search;
    if (!search.query || search.loading || search.error) return;
    const boxes = [];
    search.results.forEach((hit) => {
      if (hit.page !== reader.page) return;
      (hit.rects || []).forEach((rect) => {
        const box = document.createElement('div');
        box.className = `highlight-box${hit.index === search.activeIndex ? ' is-active' : ''}`;
        box.style.left = `${clamp(Number(rect[0]), 0, 1) * 100}%`;
        box.style.top = `${clamp(Number(rect[1]), 0, 1) * 100}%`;
        box.style.width = `${clamp(Number(rect[2]) - Number(rect[0]), 0, 1) * 100}%`;
        box.style.height = `${clamp(Number(rect[3]) - Number(rect[1]), 0, 1) * 100}%`;
        boxes.push(box);
      });
    });
    boxes.forEach((box) => layer.appendChild(box));
  }

  function renderCurrentPage(resetScroll = false) {
    const reader = state.reader;
    if (!reader.doc) return;
    const token = ++reader.renderToken;
    const size = readerRotatedSize();
    const cssWidth = Math.max(40, size.width * reader.zoom);
    const cssHeight = Math.max(40, size.height * reader.zoom);
    const stage = byId('pageStage');
    stage.style.width = `${cssWidth}px`;
    stage.style.height = `${cssHeight}px`;
    stage.classList.add('is-rendering');
    setHidden(byId('pageLoading'), false);
    setHidden(byId('pageError'), true);

    const image = byId('pageImage');
    const devicePixelRatio = clamp(window.devicePixelRatio || 1, 1, 2);
    const renderZoom = clamp(reader.zoom * devicePixelRatio, 0.1, 6);
    const url = `/api/reader/${encodeURIComponent(reader.doc.doc_id)}/page/${reader.page}`
      + `?zoom=${renderZoom.toFixed(3)}&rotation=${reader.rotation}&format=png`
      + `&_=${Date.now()}_${reader.retryCount}`;
    image.onload = () => {
      if (token !== state.reader.renderToken) return;
      stage.classList.remove('is-rendering');
      setHidden(byId('pageLoading'), true);
      setHidden(byId('pageError'), true);
      updateHighlightLayer();
    };
    image.onerror = () => {
      if (token !== state.reader.renderToken) return;
      stage.classList.remove('is-rendering');
      setHidden(byId('pageLoading'), true);
      byId('pageErrorText').textContent = '无法渲染这一页，可能是文档已损坏或阅读会话已过期。';
      setHidden(byId('pageError'), false);
    };
    image.alt = `${reader.doc.filename} 第 ${reader.page} 页`;
    image.src = url;

    updateHighlightLayer();
    updatePageControls();
    updateZoomUI();
    updateThumbActive(true);
    updateOutlineActive(true);
    if (resetScroll) scrollReaderTop();
  }

  function goToPage(pageNumber, { scroll = true } = {}) {
    const reader = state.reader;
    if (!reader.doc) return;
    const number = Number(pageNumber);
    if (!Number.isInteger(number) || number < 1 || number > reader.doc.page_count) {
      updatePageControls();
      return;
    }
    if (number === reader.page) {
      updatePageControls();
      updateHighlightLayer();
      return;
    }
    reader.page = number;
    if (reader.fitMode) reader.zoom = computeFitZoom(reader.fitMode);
    renderCurrentPage(scroll);
  }

  function commitPageInput() {
    const reader = state.reader;
    if (!reader.doc) return;
    const input = byId('pageInput');
    const number = Number(input.value);
    if (!Number.isInteger(number) || number < 1 || number > reader.doc.page_count) {
      toast(`请输入 1–${reader.doc.page_count} 之间的页码`, 'warn', 2600);
      input.value = String(reader.page);
      return;
    }
    goToPage(number);
    input.blur();
  }

  function zoomBy(factor) {
    const reader = state.reader;
    if (!reader.doc) return;
    reader.zoom = clamp(reader.zoom * factor, 0.2, 4);
    reader.fitMode = null;
    renderCurrentPage(false);
  }

  function resetZoom() {
    const reader = state.reader;
    if (!reader.doc) return;
    reader.zoom = 1;
    reader.fitMode = null;
    renderCurrentPage(false);
  }

  function fitReader(mode) {
    const reader = state.reader;
    if (!reader.doc) return;
    reader.fitMode = mode;
    reader.zoom = computeFitZoom(mode);
    renderCurrentPage(true);
  }

  function rotateReader(delta) {
    const reader = state.reader;
    if (!reader.doc) return;
    reader.rotation = (reader.rotation + delta + 360) % 360;
    if (reader.fitMode) reader.zoom = computeFitZoom(reader.fitMode);
    renderCurrentPage(true);
    if (reader.search.query) {
      runSearch({ query: reader.search.query, jump: false, silent: true });
    }
  }

  function applyReaderTheme(theme = state.reader.theme) {
    const validTheme = ['paper', 'eye', 'dark'].includes(theme) ? theme : 'paper';
    state.reader.theme = validTheme;
    const viewport = byId('readerViewport');
    viewport.classList.remove('reader-theme-paper', 'reader-theme-eye', 'reader-theme-dark');
    viewport.classList.add(`reader-theme-${validTheme}`);
    $$('.bg-swatch').forEach((button) => {
      const active = button.dataset.readerTheme === validTheme;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    storeTheme(validTheme);
  }

  function setReaderSideTab(tab) {
    const reader = state.reader;
    const allowed = ['thumbs', 'outline', 'search'];
    const target = allowed.includes(tab) ? tab : 'thumbs';
    reader.sideTab = target;
    $$('.side-tab').forEach((button) => {
      const active = button.dataset.sideTab === target;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('.side-panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.sidePanel === target));
    if (target === 'search') renderSearchState();
  }

  async function openReaderFile(file, { skipBusy = false } = {}) {
    if (!file) return false;
    if (getExtension(file.name) !== 'pdf') {
      toast('请选择 PDF 文件（.pdf）', 'warn', 3200);
      return false;
    }
    if (!skipBusy) setBusy(true, '正在打开 PDF', '正在载入文档并准备离线渲染引擎…');
    try {
      const formData = new FormData();
      formData.append('file', file, file.name);
      const info = await api('/api/reader/open', { method: 'POST', body: formData });
      const theme = state.reader.theme || loadStoredTheme();
      resetReaderAiForNewDoc();
      state.reader = newReaderState(theme);
      state.reader.doc = info;
      const openedDocId = info.doc_id;
      state.reader.zoom = 1.2;
      state.reader.fitMode = 'width';
      byId('searchInput').value = '';
      updateSearchClear();
      setHidden(byId('readerEmpty'), true);
      setHidden(byId('readerWork'), false);
      setHidden(byId('readerDropOverlay'), true);
      applyReaderTheme(theme);
      updatePageControls();
      updateZoomUI();
      buildThumbs();
      renderOutline();
      renderSearchState();
      setReaderSideTab('thumbs');
      showPage('reader', { skipReaderRefit: true });
      scrollReaderTop();
      fitReader('width');
      // 按文档内容指纹自动恢复上次的 AI 总结与多轮问答历史。
      restoreAiSessionForDoc(openedDocId);
      return true;
    } catch (error) {
      toast(error.message || '无法打开该 PDF 文件', 'error', 6000);
      return false;
    } finally {
      if (!skipBusy) setBusy(false);
    }
  }

  function choosePdfForReader() {
    pickFile({
      accept: '.pdf,application/pdf',
      multiple: false,
      onPick: (file) => openReaderFile(file),
    });
  }

  async function runSearch({ query = null, jump = true, silent = false } = {}) {
    const reader = state.reader;
    if (!reader.doc) return;
    const input = byId('searchInput');
    const text = String(query != null ? query : input.value).trim();
    if (!text) {
      clearSearch();
      return;
    }
    if (input.value.trim() !== text) input.value = text;
    updateSearchClear();
    const token = ++reader.searchToken;
    const docId = reader.doc.doc_id;
    const rotation = reader.rotation;
    reader.search = {
      query: text,
      results: [],
      total: 0,
      truncated: false,
      loading: true,
      activeIndex: -1,
      error: '',
    };
    setReaderSideTab('search');
    renderSearchState();
    updateHighlightLayer();
    try {
      const data = await api(
        `/api/reader/${encodeURIComponent(docId)}/search?q=${encodeURIComponent(text)}&rotation=${rotation}`
      );
      if (state.reader !== reader || token !== reader.searchToken) return;
      const results = Array.isArray(data.results) ? data.results : [];
      reader.search = {
        query: text,
        results,
        total: Number(data.total) || results.length,
        truncated: Boolean(data.truncated),
        loading: false,
        activeIndex: results.length ? 0 : -1,
        error: '',
      };
      renderSearchState();
      if (jump && results.length) {
        const first = results[0];
        if (first.page !== reader.page) goToPage(first.page);
        else {
          updateHighlightLayer();
          updateSearchResultsActive();
        }
      } else {
        updateHighlightLayer();
      }
    } catch (error) {
      if (state.reader !== reader || token !== reader.searchToken) return;
      reader.search.loading = false;
      reader.search.error = error.message || '搜索请求失败';
      renderSearchState();
      if (!silent) toast(`全文搜索失败：${error.message || '未知错误'}`, 'error', 4500);
    }
  }

  function clearSearch(focus = false) {
    const reader = state.reader;
    reader.searchToken += 1;
    reader.search = {
      query: '',
      results: [],
      total: 0,
      truncated: false,
      loading: false,
      activeIndex: -1,
      error: '',
    };
    byId('searchInput').value = '';
    updateSearchClear();
    renderSearchState();
    updateHighlightLayer();
    if (focus) byId('searchInput').focus();
  }

  function selectSearchHit(index) {
    const reader = state.reader;
    if (!reader.doc) return;
    const hit = reader.search.results.find((item) => Number(item.index) === Number(index));
    if (!hit) return;
    reader.search.activeIndex = hit.index;
    if (hit.page !== reader.page) goToPage(hit.page);
    else {
      updateHighlightLayer();
    }
    updateSearchResultsActive();
    const activeButton = $(`.search-result[data-search-index="${hit.index}"]`, byId('searchResults'));
    if (activeButton) activeButton.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  async function refreshSearchAfterRotation() {
    const reader = state.reader;
    if (!reader.doc || !reader.search.query) return;
    await runSearch({ query: reader.search.query, jump: false, silent: true });
  }

  async function quickConvert(kind) {
    const reader = state.reader;
    if (!reader.doc) return;
    const formData = new FormData();
    formData.append('doc_id', reader.doc.doc_id);
    let endpoint = '';
    let title = '';
    let text = '';
    if (kind === 'word') {
      endpoint = '/api/convert/pdf-to-word';
      title = '正在将 PDF 转换为 Word';
      text = '正在识别页面文字、段落与版面，请稍候…';
    } else if (kind === 'ppt') {
      endpoint = '/api/convert/pdf-to-ppt';
      formData.append('mode', 'visual');
      title = '正在将 PDF 转换为 PPT';
      text = '正在高清渲染每一页并生成高保真幻灯片，请稍候…';
    } else {
      endpoint = '/api/convert/pdf-to-long-image';
      formData.append('dpi', '150');
      formData.append('mode', 'long');
      formData.append('oversize_strategy', 'downscale');
      title = '正在生成 PDF 长图';
      text = '正在高清渲染并拼接页面，超长时会自动启用保护策略…';
    }
    setBusy(true, title, text);
    try {
      const result = await api(endpoint, { method: 'POST', body: formData });
      rememberResult(result);
      showResultModal(result);
      toast('转换完成，文件已生成', 'success', 3000);
    } catch (error) {
      toast(error.message || '快捷转换失败', 'error', 6500);
    } finally {
      setBusy(false);
    }
  }

  function hideReaderDropOverlay() {
    state.reader.dragDepth = 0;
    setHidden(byId('readerDropOverlay'), true);
  }

  function handleReaderDrop(event) {
    event.preventDefault();
    event.stopPropagation();
    hideReaderDropOverlay();
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    const pdfFile = files.find((file) => getExtension(file.name) === 'pdf');
    if (!pdfFile) {
      toast('请拖入 PDF 文件；其他格式请使用对应的转换页面', 'warn', 3800);
      return;
    }
    openReaderFile(pdfFile);
  }

  function initReader() {
    applyReaderTheme(state.reader.theme);
    updateSearchClear();
    renderSearchState();

    byId('readerOpenBtn').addEventListener('click', choosePdfForReader);
    byId('readerOpenAnotherBtn').addEventListener('click', choosePdfForReader);
    byId('zoomOutBtn').addEventListener('click', () => zoomBy(1 / 1.15));
    byId('zoomInBtn').addEventListener('click', () => zoomBy(1.15));
    byId('zoomValueBtn').addEventListener('click', resetZoom);
    byId('fitWidthBtn').addEventListener('click', () => fitReader('width'));
    byId('fitPageBtn').addEventListener('click', () => fitReader('page'));
    byId('prevPageBtn').addEventListener('click', () => goToPage(state.reader.page - 1));
    byId('nextPageBtn').addEventListener('click', () => goToPage(state.reader.page + 1));
    byId('rotateLeftBtn').addEventListener('click', () => rotateReader(-90));
    byId('rotateRightBtn').addEventListener('click', () => rotateReader(90));
    byId('pageRetryBtn').addEventListener('click', () => {
      state.reader.retryCount += 1;
      renderCurrentPage(false);
    });
    byId('pageInput').addEventListener('change', commitPageInput);
    byId('pageInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitPageInput();
      } else if (event.key === 'Escape') {
        byId('pageInput').value = String(state.reader.page);
        byId('pageInput').blur();
      }
    });

    $$('.bg-swatch').forEach((button) => {
      button.addEventListener('click', () => applyReaderTheme(button.dataset.readerTheme));
    });
    $$('[data-reader-theme]').forEach((button) => {
      if (button.classList.contains('bg-swatch')) return;
      button.addEventListener('click', () => applyReaderTheme(button.dataset.readerTheme));
    });

    $$('.side-tab').forEach((button) => {
      button.addEventListener('click', () => setReaderSideTab(button.dataset.sideTab));
    });
    byId('thumbList').addEventListener('click', (event) => {
      const button = event.target.closest('[data-thumb-page]');
      if (button) goToPage(Number(button.dataset.thumbPage));
    });
    byId('outlineList').addEventListener('click', (event) => {
      const button = event.target.closest('[data-outline-index]');
      if (!button) return;
      const entry = (state.reader.doc?.toc || [])[Number(button.dataset.outlineIndex)];
      if (!entry) return;
      if (entry.page) goToPage(entry.page);
      else toast('这个目录项没有对应的页码', 'warn', 2500);
    });
    byId('searchResults').addEventListener('click', (event) => {
      const button = event.target.closest('[data-search-index]');
      if (button) selectSearchHit(Number(button.dataset.searchIndex));
    });

    const searchInput = byId('searchInput');
    searchInput.addEventListener('input', () => {
      updateSearchClear();
      if (!searchInput.value.trim() && state.reader.search.query) clearSearch(false);
    });
    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        runSearch();
      } else if (event.key === 'Escape') {
        clearSearch(false);
        searchInput.blur();
      }
    });
    byId('searchGoBtn').addEventListener('click', () => runSearch());
    byId('searchClearBtn').addEventListener('click', () => clearSearch(true));

    $$('[data-quick-convert]').forEach((button) => {
      button.addEventListener('click', () => quickConvert(button.dataset.quickConvert));
    });

    const readerPage = byId('page-reader');
    readerPage.addEventListener('dragenter', (event) => {
      if (!hasFileDrag(event) || state.page !== 'reader') return;
      event.preventDefault();
      state.reader.dragDepth += 1;
      setHidden(byId('readerDropOverlay'), false);
    });
    readerPage.addEventListener('dragover', (event) => {
      if (!hasFileDrag(event) || state.page !== 'reader') return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      setHidden(byId('readerDropOverlay'), false);
    });
    readerPage.addEventListener('dragleave', (event) => {
      if (!hasFileDrag(event)) return;
      state.reader.dragDepth = Math.max(0, state.reader.dragDepth - 1);
      if (state.reader.dragDepth === 0) setHidden(byId('readerDropOverlay'), true);
    });
    readerPage.addEventListener('drop', handleReaderDrop);

    byId('readerViewport').addEventListener('click', () => {
      if (state.reader.doc) byId('readerViewport').focus({ preventScroll: true });
    });

    window.addEventListener('resize', () => {
      window.clearTimeout(state.reader.resizeTimer);
      state.reader.resizeTimer = window.setTimeout(() => {
        const reader = state.reader;
        if (state.page !== 'reader' || !reader.doc || !reader.fitMode) return;
        const nextZoom = computeFitZoom(reader.fitMode);
        if (Math.abs(nextZoom - reader.zoom) > 0.004) {
          reader.zoom = nextZoom;
          renderCurrentPage(false);
        }
      }, 140);
    });
  }

  /* ------------------------------------------------------------------------
     Word 互转
     ------------------------------------------------------------------------ */

  const WORD_DIRS = {
    word2pdf: {
      accept: '.doc,.docx',
      extensions: ['doc', 'docx'],
      label: 'Word 文档',
      uploadTitle: '选择 Word 文档',
      uploadHint: '拖入文件，或点击选择 .doc / .docx 文件',
      dropTitle: '拖拽 Word 文档到这里',
      dropSub: '支持 .doc、.docx，单个文件最大 300 MB',
      settingsTitle: '转换设置',
      settingsHint: '使用本机 Office 引擎，兼容中文路径',
      buttonLabel: '开始转换为 PDF',
      dropIcon: 'word',
      fileIcon: 'word',
    },
    pdf2word: {
      accept: '.pdf,application/pdf',
      extensions: ['pdf'],
      label: 'PDF 文档',
      uploadTitle: '选择 PDF 文档',
      uploadHint: '拖入文件，或点击选择 .pdf 文件',
      dropTitle: '拖拽 PDF 到这里',
      dropSub: '支持 .pdf，单个文件最大 300 MB',
      settingsTitle: '转换设置',
      settingsHint: '指定页码范围，还原为可编辑 Word 文档',
      buttonLabel: '开始转换为 Word',
      dropIcon: 'reader',
      fileIcon: 'reader',
    },
  };

  function setWordFile(file) {
    const config = WORD_DIRS[state.word.dir];
    if (!file) return;
    if (!config.extensions.includes(getExtension(file.name))) {
      toast(`请选择 ${config.accept.split(',').filter((part) => part.startsWith('.')).slice(0, 2).join(' / ')} 文件`, 'warn', 3600);
      return;
    }
    state.word.file = file;
    state.word.result = null;
    byId('wordResult').innerHTML = '';
    syncWordUI();
  }

  function syncWordUI() {
    const dir = state.word.dir;
    const config = WORD_DIRS[dir];
    $$('[data-word-dir]').forEach((button) => {
      const active = button.dataset.wordDir === dir;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    byId('wordUploadTitle').textContent = config.uploadTitle;
    byId('wordUploadHint').textContent = config.uploadHint;
    byId('wordDropTitle').textContent = config.dropTitle;
    byId('wordDropSub').textContent = config.dropSub;
    byId('wordSettingsTitle').textContent = config.settingsTitle;
    byId('wordSettingsHint').textContent = config.settingsHint;
    byId('wordConvertLabel').textContent = config.buttonLabel;
    const dropIcon = byId('wordDropzone').querySelector('.drop-icon');
    if (dropIcon) dropIcon.innerHTML = icon(config.dropIcon);
    byId('wordFileIcon').innerHTML = icon(config.fileIcon);
    setHidden(byId('wordEngineBlock'), dir !== 'word2pdf');
    setHidden(byId('wordRangeBlock'), dir !== 'pdf2word');
    setHidden(byId('wordEngineStatic'), true);
    syncWordFileCard();
    const result = state.word.result;
    byId('wordResult').innerHTML = result ? resultCardMarkup(result) : '';
  }

  function syncWordFileCard() {
    const file = state.word.file;
    setHidden(byId('wordFileCard'), !file);
    if (!file) return;
    byId('wordFileName').textContent = file.name;
    byId('wordFileName').title = file.name;
    byId('wordFileSize').textContent = `${formatBytes(file.size)} · ${getExtension(file.name).toUpperCase()}`;
  }

  function setWordDir(dir) {
    if (!WORD_DIRS[dir] || state.word.dir === dir) return;
    state.word.dir = dir;
    state.word.file = null;
    state.word.result = null;
    syncWordUI();
  }

  async function runWordConversion() {
    const current = state.word;
    const config = WORD_DIRS[current.dir];
    if (!current.file) {
      toast(`请先选择一个${config.label}`, 'warn', 3000);
      return;
    }
    const dir = current.dir;
    const formData = new FormData();
    formData.append('output_name', byId('wordOutputName').value);
    formData.append('file', current.file, current.file.name);
    let endpoint = '/api/convert/word-to-pdf';
    let busyTitle = '正在将 Word 转换为 PDF';
    let busyText = '正在调用本机办公引擎，首次启动可能需要 10–30 秒，请勿关闭窗口…';
    if (dir === 'pdf2word') {
      endpoint = '/api/convert/pdf-to-word';
      formData.append('page_range', byId('wordPageRange').value.trim());
      busyTitle = '正在将 PDF 转换为 Word';
      busyText = '正在识别文字、段落与表格并生成 DOCX，页数较多时需要一些时间…';
    }
    const button = byId('wordConvertBtn');
    byId('wordResult').innerHTML = '';
    beginButtonBusy(button, '正在转换，请稍候…');
    setBusy(true, busyTitle, busyText);
    try {
      const result = await api(endpoint, { method: 'POST', body: formData });
      if (state.word.dir !== dir) return;
      state.word.result = result;
      renderResult('wordResult', result);
      toast(result.kind === 'pdf' ? 'Word 已成功转换为 PDF' : 'PDF 已成功转换为 Word', 'success', 3600);
    } catch (error) {
      if (state.word.dir !== dir) return;
      byId('wordResult').innerHTML = resultErrorMarkup(error.message || '转换失败');
      toast(error.message || '转换失败', 'error', 6500);
    } finally {
      endButtonBusy(button, true);
      setBusy(false);
    }
  }

  function initWord() {
    $$('[data-word-dir]').forEach((button) => {
      button.addEventListener('click', () => setWordDir(button.dataset.wordDir));
    });
    const zone = byId('wordDropzone');
    bindDropzone(zone, {
      onChoose: () => pickFile({
        accept: WORD_DIRS[state.word.dir].accept,
        multiple: false,
        onPick: (file) => setWordFile(file),
      }),
      onFiles: (files) => {
        const config = WORD_DIRS[state.word.dir];
        const file = files.find((item) => config.extensions.includes(getExtension(item.name)));
        if (!file) {
          toast(`请选择 ${config.label} 文件`, 'warn', 3600);
          return;
        }
        setWordFile(file);
      },
    });
    byId('wordFileRemoveBtn').addEventListener('click', () => {
      state.word.file = null;
      state.word.result = null;
      syncWordUI();
    });
    byId('wordConvertBtn').addEventListener('click', runWordConversion);
    syncWordUI();
  }

  /* ------------------------------------------------------------------------
     PPT 互转
     ------------------------------------------------------------------------ */

  const PPT_DIRS = {
    ppt2pdf: {
      accept: '.ppt,.pptx',
      extensions: ['ppt', 'pptx'],
      label: 'PowerPoint 演示文稿',
      uploadTitle: '选择 PowerPoint 演示文稿',
      uploadHint: '拖入文件，或点击选择 .ppt / .pptx 文件',
      dropTitle: '拖拽 PPT 文件到这里',
      dropSub: '支持 .ppt、.pptx，单个文件最大 300 MB',
      settingsTitle: '转换设置',
      settingsHint: '使用本机 Office 引擎，兼容中文路径',
      buttonLabel: '开始转换为 PDF',
      dropIcon: 'slides',
      fileIcon: 'slides',
    },
    pdf2ppt: {
      accept: '.pdf,application/pdf',
      extensions: ['pdf'],
      label: 'PDF 文档',
      uploadTitle: '选择 PDF 文档',
      uploadHint: '拖入文件，或点击选择 .pdf 文件',
      dropTitle: '拖拽 PDF 到这里',
      dropSub: '支持 .pdf，单个文件最大 300 MB',
      settingsTitle: '转换设置',
      settingsHint: '选择高保真或可编辑模式，生成 PPTX 演示文稿',
      buttonLabel: '开始转换为 PPT',
      dropIcon: 'reader',
      fileIcon: 'reader',
    },
  };

  function setPptFile(file) {
    if (!file) return;
    const config = PPT_DIRS[state.ppt.dir];
    if (!config.extensions.includes(getExtension(file.name))) {
      toast(`请选择 ${config.label} 文件`, 'warn', 3600);
      return;
    }
    state.ppt.file = file;
    state.ppt.result = null;
    byId('pptResult').innerHTML = '';
    syncPptUI();
  }

  function syncPptFileCard() {
    const file = state.ppt.file;
    setHidden(byId('pptFileCard'), !file);
    if (!file) return;
    byId('pptFileName').textContent = file.name;
    byId('pptFileName').title = file.name;
    byId('pptFileSize').textContent = `${formatBytes(file.size)} · ${getExtension(file.name).toUpperCase()}`;
  }

  function syncPptUI() {
    const dir = state.ppt.dir;
    const config = PPT_DIRS[dir];
    $$('[data-ppt-dir]').forEach((button) => {
      const active = button.dataset.pptDir === dir;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    byId('pptUploadTitle').textContent = config.uploadTitle;
    byId('pptUploadHint').textContent = config.uploadHint;
    byId('pptDropTitle').textContent = config.dropTitle;
    byId('pptDropSub').textContent = config.dropSub;
    byId('pptSettingsTitle').textContent = config.settingsTitle;
    byId('pptSettingsHint').textContent = config.settingsHint;
    byId('pptConvertLabel').textContent = config.buttonLabel;
    const dropIcon = byId('pptDropzone').querySelector('.drop-icon');
    if (dropIcon) {
      dropIcon.classList.toggle('ppt-tone', dir === 'ppt2pdf');
      dropIcon.innerHTML = icon(config.dropIcon);
    }
    byId('pptFileIcon').innerHTML = icon(config.fileIcon);
    setHidden(byId('pptEngineBlock'), dir !== 'ppt2pdf');
    setHidden(byId('pptPdfOptions'), dir !== 'pdf2ppt');
    setHidden(byId('pptEngineStatic'), true);
    syncPptFileCard();
    const result = state.ppt.result;
    byId('pptResult').innerHTML = result ? resultCardMarkup(result) : '';
  }

  function setPptDir(dir) {
    if (!PPT_DIRS[dir] || state.ppt.dir === dir) return;
    state.ppt.dir = dir;
    state.ppt.file = null;
    state.ppt.result = null;
    syncPptUI();
  }

  async function runPptConversion() {
    const current = state.ppt;
    const config = PPT_DIRS[current.dir];
    if (!current.file) {
      toast(`请先选择一个${config.label}`, 'warn', 3000);
      return;
    }
    const dir = current.dir;
    const formData = new FormData();
    formData.append('output_name', byId('pptOutputName').value);
    formData.append('file', current.file, current.file.name);
    let endpoint = '/api/convert/ppt-to-pdf';
    let busyTitle = '正在将 PPT 转换为 PDF';
    let busyText = '正在调用本机办公引擎，首次启动可能需要 10–30 秒，请勿关闭窗口…';
    if (dir === 'pdf2ppt') {
      endpoint = '/api/convert/pdf-to-ppt';
      const modeInput = $('input[name="pptMode"]:checked');
      const mode = modeInput ? modeInput.value : 'visual';
      formData.append('mode', mode);
      formData.append('page_range', byId('pptPageRange').value.trim());
      busyTitle = mode === 'visual' ? '正在生成高保真 PPT' : '正在重建可编辑 PPT';
      busyText = mode === 'visual'
        ? '正在高清渲染每一页并精确匹配幻灯片比例，请稍候…'
        : '正在提取文本块、字号、颜色与图片并重建为 PowerPoint 对象…';
    }
    const button = byId('pptConvertBtn');
    byId('pptResult').innerHTML = '';
    beginButtonBusy(button, '正在转换，请稍候…');
    setBusy(true, busyTitle, busyText);
    try {
      const result = await api(endpoint, { method: 'POST', body: formData });
      if (state.ppt.dir !== dir) return;
      state.ppt.result = result;
      renderResult('pptResult', result);
      toast(result.kind === 'pdf' ? 'PPT 已成功转换为 PDF' : 'PDF 已成功转换为 PPT', 'success', 3600);
    } catch (error) {
      if (state.ppt.dir !== dir) return;
      byId('pptResult').innerHTML = resultErrorMarkup(error.message || '转换失败');
      toast(error.message || '转换失败', 'error', 6500);
    } finally {
      endButtonBusy(button, true);
      setBusy(false);
    }
  }

  function initPpt() {
    $$('[data-ppt-dir]').forEach((button) => {
      button.addEventListener('click', () => setPptDir(button.dataset.pptDir));
    });
    bindDropzone(byId('pptDropzone'), {
      onChoose: () => pickFile({
        accept: PPT_DIRS[state.ppt.dir].accept,
        multiple: false,
        onPick: (file) => setPptFile(file),
      }),
      onFiles: (files) => {
        const config = PPT_DIRS[state.ppt.dir];
        const file = files.find((item) => config.extensions.includes(getExtension(item.name)));
        if (!file) {
          toast(`请选择 ${config.label} 文件`, 'warn', 3600);
          return;
        }
        setPptFile(file);
      },
    });
    byId('pptFileRemoveBtn').addEventListener('click', () => {
      state.ppt.file = null;
      state.ppt.result = null;
      syncPptUI();
    });
    byId('pptConvertBtn').addEventListener('click', runPptConversion);
    syncPptUI();
  }

  /* ------------------------------------------------------------------------
     图片合 PDF
     ------------------------------------------------------------------------ */

  function imageCount() {
    return state.images.items.length;
  }

  function addImageFiles(fileList) {
    const files = Array.from(fileList || []);
    let added = 0;
    let skipped = 0;
    for (const file of files) {
      if (imageCount() >= 200) {
        toast('一次最多添加 200 张图片，请分批合成', 'warn', 4200);
        break;
      }
      if (!IMAGE_EXT_SET.has(getExtension(file.name))) {
        skipped += 1;
        continue;
      }
      state.images.counter += 1;
      state.images.items.push({
        key: state.images.counter,
        file,
        url: URL.createObjectURL(file),
        width: null,
        height: null,
      });
      added += 1;
    }
    if (skipped) toast(`已跳过 ${skipped} 个不支持的格式，请选择图片文件`, 'warn', 3800);
    if (added) {
      state.images.result = null;
      byId('imagesResult').innerHTML = '';
      renderImageGrid();
      updateImagesUI();
    }
  }

  function hydrateImageMeta(item) {
    if (item.width != null) return;
    const probe = new Image();
    probe.onload = () => {
      item.width = probe.naturalWidth;
      item.height = probe.naturalHeight;
      const meta = $(`[data-image-key="${item.key}"] [data-image-meta]`, byId('imageGrid'));
      if (meta) {
        meta.textContent = `${item.width} × ${item.height} · ${formatBytes(item.file.size)}`;
      }
    };
    probe.src = item.url;
  }

  function renderImageGrid() {
    const grid = byId('imageGrid');
    const items = state.images.items;
    grid.innerHTML = items.map((item, index) => {
      const ext = getExtension(item.file.name);
      const meta = item.width
        ? `${item.width} × ${item.height} · ${formatBytes(item.file.size)}`
        : `${ext.toUpperCase()} · ${formatBytes(item.file.size)}`;
      return `
        <article class="image-card" draggable="true" data-image-key="${item.key}" aria-label="第 ${index + 1} 张图片 ${escapeAttr(item.file.name)}">
          <div class="image-thumb">
            <span class="image-index">${String(index + 1).padStart(2, '0')}</span>
            <span class="image-format">${escapeHtml(ext)}</span>
            <img src="${escapeAttr(item.url)}" alt="${escapeAttr(item.file.name)}" draggable="false">
          </div>
          <div class="image-info">
            <div class="image-name" title="${escapeAttr(item.file.name)}">${escapeHtml(item.file.name)}</div>
            <div class="image-meta" data-image-meta>${escapeHtml(meta)}</div>
          </div>
          <div class="image-actions">
            <div class="image-move">
              <button class="icon-btn" type="button" data-image-move="up" data-key="${item.key}" title="上移" aria-label="上移第 ${index + 1} 张图片" ${index === 0 ? 'disabled' : ''}>${icon('up')}</button>
              <button class="icon-btn" type="button" data-image-move="down" data-key="${item.key}" title="下移" aria-label="下移第 ${index + 1} 张图片" ${index === items.length - 1 ? 'disabled' : ''}>${icon('down')}</button>
            </div>
            <button class="icon-btn image-remove" type="button" data-image-remove data-key="${item.key}" title="移除这张图片" aria-label="移除第 ${index + 1} 张图片">${icon('trash')}</button>
          </div>
        </article>`;
    }).join('');
    items.forEach(hydrateImageMeta);
  }

  function syncImagesModeCards() {
    $$('#imagesPageModeGroup .size-card').forEach((card) => {
      const input = card.querySelector('input');
      card.classList.toggle('active', Boolean(input && input.checked));
    });
  }

  function updateImagesUI() {
    const count = imageCount();
    const hasImages = count > 0;
    byId('imageCountBadge').textContent = `${count} 张`;
    byId('imagesClearBtn').disabled = !hasImages;
    byId('imagesConvertBtn').disabled = !hasImages;
    setHidden(byId('imageGrid'), !hasImages);
    setHidden(byId('imagesEmpty'), hasImages);
    setHidden(byId('imagesReorderHint'), !hasImages);
    const a4 = state.images.mode === 'a4';
    byId('imagesMargin').disabled = !a4;
    byId('imagesMarginUnit').disabled = !a4;
    syncImagesModeCards();
    byId('imagesSummaryCount').textContent = count ? `${count} 张` : '0 张';
    if (!a4) {
      byId('imagesSummaryMode').textContent = '原图尺寸';
    } else {
      byId('imagesSummaryMode').textContent = state.images.orientation === 'landscape' ? 'A4 横版 · 297×210mm' : 'A4 竖版 · 210×297mm';
    }
    byId('imagesSummaryOrder').textContent = count ? `按当前网格顺序（第 1–${count} 页）` : '按当前网格顺序';
  }

  function removeImageByKey(key) {
    const items = state.images.items;
    const index = items.findIndex((item) => item.key === Number(key));
    if (index < 0) return;
    URL.revokeObjectURL(items[index].url);
    items.splice(index, 1);
    state.images.dragKey = null;
    state.images.result = null;
    byId('imagesResult').innerHTML = '';
    renderImageGrid();
    updateImagesUI();
  }

  function moveImageByKey(key, direction) {
    const items = state.images.items;
    const index = items.findIndex((item) => item.key === Number(key));
    const target = index + (direction === 'up' ? -1 : 1);
    if (index < 0 || target < 0 || target >= items.length) return;
    [items[index], items[target]] = [items[target], items[index]];
    state.images.result = null;
    byId('imagesResult').innerHTML = '';
    renderImageGrid();
    updateImagesUI();
  }

  function clearImageItems() {
    if (!imageCount()) return;
    if (!window.confirm(`确定清空已添加的 ${imageCount()} 张图片吗？`)) return;
    state.images.items.forEach((item) => URL.revokeObjectURL(item.url));
    state.images.items = [];
    state.images.dragKey = null;
    state.images.result = null;
    byId('imagesResult').innerHTML = '';
    renderImageGrid();
    updateImagesUI();
  }

  function clearImageDragClasses() {
    $$('.image-card', byId('imageGrid')).forEach((card) => card.classList.remove('dragging', 'drag-over'));
  }

  async function runImagesConversion() {
    const items = state.images.items;
    if (!items.length) {
      toast('请先添加至少一张图片', 'warn', 3000);
      return;
    }
    const mode = state.images.mode;
    const formData = new FormData();
    formData.append('output_name', byId('imagesOutputName').value);
    items.forEach((item) => formData.append('files', item.file, item.file.name));
    formData.append('page_mode', mode);
    let marginValue = 0;
    let marginUnit = 'mm';
    if (mode === 'a4') {
      marginValue = Number(byId('imagesMargin').value);
      if (!Number.isFinite(marginValue) || marginValue < 0) {
        toast('请输入有效的页边距（不小于 0）', 'warn', 3200);
        byId('imagesMargin').focus();
        return;
      }
      marginUnit = byId('imagesMarginUnit').value;
      formData.append('orientation', state.images.orientation);
      formData.append('margin', String(marginValue));
      formData.append('margin_unit', marginUnit);
    }
    const button = byId('imagesConvertBtn');
    byId('imagesResult').innerHTML = '';
    beginButtonBusy(button, '正在合成 PDF…');
    setBusy(true, '正在合成 PDF', `正在按当前顺序排版 ${items.length} 张图片，请稍候…`);
    try {
      const result = await api('/api/convert/images-to-pdf', { method: 'POST', body: formData });
      state.images.result = result;
      renderResult('imagesResult', result);
      toast('PDF 已生成，可直接阅读或下载', 'success', 3600);
      window.setTimeout(() => {
        byId('imagesResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 60);
    } catch (error) {
      byId('imagesResult').innerHTML = resultErrorMarkup(error.message || '图片合成失败');
      toast(error.message || '图片合成失败', 'error', 6500);
    } finally {
      endButtonBusy(button, true);
      updateImagesUI();
      setBusy(false);
    }
  }

  function initImages() {
    const pickImages = () => pickFile({
      accept: IMAGE_EXTS.map((ext) => `.${ext}`).join(','),
      multiple: true,
      onPick: (files) => addImageFiles(files),
    });
    bindDropzone(byId('imagesDropzone'), {
      onChoose: pickImages,
      onFiles: (files) => addImageFiles(files),
    });
    byId('imagesClearBtn').addEventListener('click', clearImageItems);
    byId('imagesConvertBtn').addEventListener('click', runImagesConversion);
    $$('#imagesPageModeGroup .size-card').forEach((card) => {
      card.addEventListener('click', () => {
        const input = card.querySelector('input');
        if (!input) return;
        input.checked = true;
        state.images.mode = input.value === 'a4' ? 'a4' : 'original';
        state.images.orientation = input.dataset.orientation || 'portrait';
        updateImagesUI();
      });
    });
    byId('imagesPageModeGroup').addEventListener('change', (event) => {
      const input = event.target;
      if (!input || input.name !== 'imagesPageMode') return;
      state.images.mode = input.value === 'a4' ? 'a4' : 'original';
      state.images.orientation = input.dataset.orientation || 'portrait';
      updateImagesUI();
    });

    const grid = byId('imageGrid');
    grid.addEventListener('click', (event) => {
      const removeButton = event.target.closest('[data-image-remove]');
      if (removeButton) {
        event.preventDefault();
        removeImageByKey(removeButton.dataset.key);
        return;
      }
      const moveButton = event.target.closest('[data-image-move]');
      if (moveButton) {
        event.preventDefault();
        moveImageByKey(moveButton.dataset.key, moveButton.dataset.imageMove);
      }
    });
    grid.addEventListener('dragstart', (event) => {
      const card = event.target.closest('.image-card');
      if (!card) return;
      state.images.dragKey = Number(card.dataset.imageKey);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(state.images.dragKey));
      }
      window.requestAnimationFrame(() => card.classList.add('dragging'));
    });
    grid.addEventListener('dragover', (event) => {
      if (hasFileDrag(event)) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        return;
      }
      if (state.images.dragKey == null) return;
      const card = event.target.closest('.image-card');
      if (!card) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      const overKey = Number(card.dataset.imageKey);
      $$('.image-card', grid).forEach((item) => {
        item.classList.toggle('drag-over', item === card && overKey !== state.images.dragKey);
      });
    });
    grid.addEventListener('dragleave', (event) => {
      const card = event.target.closest('.image-card');
      if (card) card.classList.remove('drag-over');
    });
    grid.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const droppedFiles = Array.from(event.dataTransfer?.files || []);
      if (droppedFiles.length) {
        state.images.dragKey = null;
        clearImageDragClasses();
        addImageFiles(droppedFiles);
        return;
      }
      const fromKey = state.images.dragKey;
      const card = event.target.closest('.image-card');
      const toKey = card ? Number(card.dataset.imageKey) : null;
      state.images.dragKey = null;
      clearImageDragClasses();
      if (fromKey == null || toKey == null || fromKey === toKey) return;
      const items = state.images.items;
      const fromIndex = items.findIndex((item) => item.key === fromKey);
      const toIndex = items.findIndex((item) => item.key === toKey);
      if (fromIndex < 0 || toIndex < 0) return;
      const [moved] = items.splice(fromIndex, 1);
      items.splice(toIndex, 0, moved);
      state.images.result = null;
      byId('imagesResult').innerHTML = '';
      renderImageGrid();
      updateImagesUI();
      toast(`已将“${moved.file.name}”移动到第 ${toIndex + 1} 位`, 'success', 2300);
    });
    grid.addEventListener('dragend', () => {
      state.images.dragKey = null;
      clearImageDragClasses();
    });
    window.addEventListener('beforeunload', () => {
      state.images.items.forEach((item) => URL.revokeObjectURL(item.url));
    });
    updateImagesUI();
  }

  /* ------------------------------------------------------------------------
     PDF 转长图
     ------------------------------------------------------------------------ */

  function resetLongResult() {
    state.long.result = null;
    setHidden(byId('longPreviewEmpty'), false);
    setHidden(byId('longPreviewResult'), true);
    byId('longPreviewResult').innerHTML = '';
  }

  function setLongFile(file) {
    if (!file) return;
    if (getExtension(file.name) !== 'pdf') {
      toast('请选择 PDF 文件（.pdf）', 'warn', 3400);
      return;
    }
    state.long.file = file;
    resetLongResult();
    setHidden(byId('longFileCard'), false);
    byId('longFileName').textContent = file.name;
    byId('longFileName').title = file.name;
    byId('longFileSize').textContent = `${formatBytes(file.size)} · PDF`;
    byId('longConvertBtn').disabled = false;
  }

  function syncLongModeUI() {
    const modeInput = $('input[name="longMode"]:checked');
    const mode = modeInput ? modeInput.value : 'long';
    const pagesMode = mode === 'pages';
    setHidden(byId('longStrategyBlock'), pagesMode);
    $$('input[name="longStrategy"]').forEach((input) => {
      input.disabled = pagesMode;
    });
    $$('input[name="longDpi"], input[name="longMode"], input[name="longStrategy"]').forEach((input) => {
      const label = input.closest('label');
      if (label && input.closest('.mode-options')) label.classList.toggle('active', input.checked);
    });
    if (state.long.result) {
      /* 切换输出模式后，旧结果仍可下载；不强制清空，避免误触丢失预览。 */
    }
  }

  function bindColorPair(colorInput, hexInput) {
    colorInput.addEventListener('input', () => {
      hexInput.value = colorInput.value.toUpperCase();
    });
    hexInput.addEventListener('input', () => {
      const value = hexInput.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(value)) colorInput.value = value.toLowerCase();
    });
    hexInput.addEventListener('blur', () => {
      const value = hexInput.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(value)) hexInput.value = value.toUpperCase();
      else {
        hexInput.value = colorInput.value.toUpperCase();
        toast('颜色格式应为 #RRGGBB，已恢复为当前选择的颜色', 'warn', 3200);
      }
    });
  }

  function normalizeHex(value, fallback) {
    const text = String(value || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toUpperCase();
    return fallback;
  }

  function renderLongPreview(result) {
    const container = byId('longPreviewResult');
    setHidden(byId('longPreviewEmpty'), true);
    setHidden(container, false);
    const isZip = result.kind === 'zip';
    const isPages = result.mode === 'pages';
    let mediaHtml = '';
    if (isZip) {
      const desc = isPages
        ? `压缩包内包含 ${result.page_count || 0} 张独立 JPG 图片，文件名按页码排列。`
        : `压缩包内包含 ${result.segments || 0} 张分段长图，按页面顺序依次编号。`;
      mediaHtml = `
        <div class="zip-preview">
          <span class="zip-preview-icon">${icon('file')}</span>
          <div><b>ZIP 打包文件已生成</b><small>${escapeHtml(desc)}</small></div>
        </div>`;
    } else {
      const previewUrl = result.preview_url || `/api/files/${result.file_id}/preview`;
      mediaHtml = `
        <div class="long-preview-frame">
          <img src="${escapeAttr(previewUrl)}?t=${Date.now()}" alt="${escapeAttr(result.name)}" title="点击查看原图" data-action="preview" data-file-id="${escapeAttr(result.file_id)}">
        </div>`;
    }
    const stats = [];
    if (isPages) {
      stats.push(`单页最大 ${result.width} × ${result.height} px`);
      stats.push(`${result.page_count || 0} 张 JPG`);
    } else if (isZip) {
      stats.push(`${result.segments || 0} 张分段长图`);
      if (result.height) stats.push(`单张最高 ${result.height} px`);
      stats.push(`${result.page_count || 0} 页`);
    } else {
      stats.push(`尺寸 ${result.width} × ${result.height} px`);
      stats.push(`等效 ${result.effective_dpi || result.dpi || 150} DPI`);
      stats.push(`${result.page_count || 0} 页`);
    }
    if (result.downscaled) stats.push('已启用保护');
    if (result.original_height && result.downscaled && !isZip) {
      stats.push(`原始高度 ${result.original_height} px`);
    }
    const noticeHtml = result.notice
      ? `<div class="notice-box">${icon('info')}<span>${escapeHtml(result.notice)}</span></div>`
      : '';
    container.innerHTML = `
      ${mediaHtml}
      <div class="preview-file-row">
        <span class="preview-file-icon ${isZip ? 'is-zip' : ''}">${icon(isZip ? 'file' : 'image')}</span>
        <div><b>${escapeHtml(result.name)}</b><small>${formatBytes(result.size_bytes)} · 已保存到本地输出目录</small></div>
      </div>
      <div class="preview-stats">${stats.map((text) => `<span class="stat-pill">${escapeHtml(text)}</span>`).join('')}</div>
      ${noticeHtml}
      <div class="preview-actions">
        <button class="btn btn-primary btn-sm" type="button" data-action="save" data-file-id="${escapeAttr(result.file_id)}">${icon('download')}<span>下载 / 另存为</span></button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="folder" data-file-id="${escapeAttr(result.file_id)}">${icon('folder')}<span>打开所在文件夹</span></button>
      </div>`;
    rememberFile(result);
  }

  function failLongInput(message, input) {
    toast(message, 'warn', 3600);
    if (input) {
      input.focus();
      if (typeof input.select === 'function') input.select();
    }
  }

  async function runLongConversion() {
    const file = state.long.file;
    if (!file) {
      toast('请先选择一个 PDF 文件', 'warn', 3000);
      return;
    }
    const dpiInput = $('input[name="longDpi"]:checked');
    const modeInput = $('input[name="longMode"]:checked');
    const strategyInput = $('input[name="longStrategy"]:checked');
    const dpi = dpiInput ? Number(dpiInput.value) : 150;
    const mode = modeInput ? modeInput.value : 'long';
    const strategy = strategyInput ? strategyInput.value : 'downscale';
    const gapValue = byId('longGap').value.trim();
    const gap = Number(gapValue);
    if (!Number.isInteger(gap) || gap < 0 || gap > 200) {
      failLongInput('页间距应为 0–200 的整数（像素）', byId('longGap'));
      return;
    }
    const quality = Number(byId('longQuality').value);
    const bgInput = byId('longBgHex');
    const sepInput = byId('longSepHex');
    if (!/^#[0-9a-fA-F]{6}$/.test(bgInput.value.trim())) {
      failLongInput('背景色格式应为 #RRGGBB，例如 #FFFFFF', bgInput);
      return;
    }
    if (!/^#[0-9a-fA-F]{6}$/.test(sepInput.value.trim())) {
      failLongInput('分隔线颜色格式应为 #RRGGBB，例如 #D9DEE8', sepInput);
      return;
    }
    const background = normalizeHex(bgInput.value, '#FFFFFF');
    const separatorColor = normalizeHex(sepInput.value, '#D9DEE8');
    bgInput.value = background;
    sepInput.value = separatorColor;

    const formData = new FormData();
    formData.append('output_name', byId('longOutputName').value);
    formData.append('file', file, file.name);
    formData.append('dpi', String(dpi));
    formData.append('page_range', byId('longPageRange').value.trim());
    formData.append('mode', mode);
    formData.append('page_gap', String(gap));
    formData.append('background', background);
    formData.append('separator_color', separatorColor);
    formData.append('jpg_quality', String(quality));
    formData.append('oversize_strategy', mode === 'pages' ? 'downscale' : strategy);

    const button = byId('longConvertBtn');
    beginButtonBusy(button, '正在生成，请稍候…');
    setBusy(
      true,
      mode === 'pages' ? '正在导出逐页 JPG' : '正在生成长图',
      mode === 'pages'
        ? '正在高清渲染每一页并打包 ZIP，页数较多时需要一些时间…'
        : '正在高清渲染并拼接页面，超长时会按所选策略自动保护…'
    );
    try {
      const result = await api('/api/convert/pdf-to-long-image', { method: 'POST', body: formData });
      const enriched = { ...result, dpi };
      state.long.result = enriched;
      rememberFile(enriched);
      renderLongPreview(enriched);
      toast(result.notice ? '长图已生成，已启用超长图保护，请查看提示' : '长图已生成，可以预览或下载', 'success', 3800);
    } catch (error) {
      toast(error.message || '长图导出失败', 'error', 6500);
    } finally {
      endButtonBusy(button, true);
      setBusy(false);
    }
  }

  function initLong() {
    bindDropzone(byId('longDropzone'), {
      onChoose: () => pickFile({
        accept: '.pdf,application/pdf',
        multiple: false,
        onPick: (file) => setLongFile(file),
      }),
      onFiles: (files) => {
        const file = files.find((item) => getExtension(item.name) === 'pdf');
        if (!file) {
          toast('请拖入 PDF 文件（.pdf）', 'warn', 3400);
          return;
        }
        setLongFile(file);
      },
    });
    byId('longFileRemoveBtn').addEventListener('click', () => {
      state.long.file = null;
      setHidden(byId('longFileCard'), true);
      byId('longConvertBtn').disabled = true;
      resetLongResult();
    });
    byId('longConvertBtn').addEventListener('click', runLongConversion);
    byId('longQuality').addEventListener('input', () => {
      byId('longQualityValue').textContent = byId('longQuality').value;
    });
    bindColorPair(byId('longBg'), byId('longBgHex'));
    bindColorPair(byId('longSep'), byId('longSepHex'));
    $$('input[name="longMode"]').forEach((input) => {
      input.addEventListener('change', syncLongModeUI);
    });
    $$('input[name="longStrategy"], input[name="longDpi"]').forEach((input) => {
      input.addEventListener('change', () => {
        $$('input[name="longStrategy"], input[name="longDpi"]').forEach((item) => {
          const label = item.closest('label');
          if (label && item.closest('.mode-options')) label.classList.toggle('active', item.checked);
        });
      });
    });
    syncLongModeUI();
  }

  /* ------------------------------------------------------------------------
     转换记录
     ------------------------------------------------------------------------ */

  function setHistoryEmptyState({ title, text, action, label, iconName = 'history' }) {
    byId('historyEmptyTitle').textContent = title;
    byId('historyEmptyText').textContent = text;
    const button = byId('historyEmptyBtn');
    button.dataset.emptyAction = action;
    button.innerHTML = `${icon(iconName)}<span>${escapeHtml(label)}</span>`;
  }

  function historyItemMarkup(item) {
    rememberHistoryFile(item);
    const kind = item.output_kind || 'other';
    const iconName = OP_ICONS[item.operation] || KIND_ICONS[kind] || 'file';
    const operationLabel = OP_LABELS[item.operation] || item.operation || '文件转换';
    const sources = Array.isArray(item.source_names) ? item.source_names : [];
    const sourceText = sources.length ? sources.join('、') : '未知来源';
    const previewButton = kind === 'pdf'
      ? `<button class="icon-btn" type="button" data-action="reader" data-file-id="${escapeAttr(item.file_id)}" title="在阅读器中打开" aria-label="在阅读器中打开">${icon('reader')}</button>`
      : kind === 'image'
        ? `<button class="icon-btn" type="button" data-action="preview" data-file-id="${escapeAttr(item.file_id)}" title="预览图片" aria-label="预览图片">${icon('eye')}</button>`
        : '';
    return `
      <article class="history-item" data-history-id="${escapeAttr(item.id)}">
        <span class="history-file-icon kind-${escapeAttr(kind)}">${icon(iconName)}</span>
        <div class="history-main">
          <div class="history-name" title="${escapeAttr(item.output_name)}">${escapeHtml(item.output_name)}</div>
          <div class="history-meta">
            <span class="op-chip">${escapeHtml(operationLabel)}</span>
            <span class="history-source" title="${escapeAttr(sourceText)}">${escapeHtml(sourceText)}</span>
          </div>
        </div>
        <div class="history-side">
          <span class="history-size">${formatBytes(item.size_bytes)}</span>
          <span class="history-date">${escapeHtml(formatDate(item.created_at))}</span>
        </div>
        <div class="history-actions">
          ${previewButton}
          <button class="icon-btn" type="button" data-action="save" data-file-id="${escapeAttr(item.file_id)}" title="下载 / 另存为" aria-label="下载或另存为">${icon('download')}</button>
          <button class="icon-btn" type="button" data-action="folder" data-file-id="${escapeAttr(item.file_id)}" title="打开所在文件夹" aria-label="打开所在文件夹">${icon('folder')}</button>
          <button class="icon-btn history-delete" type="button" data-history-delete="${escapeAttr(item.id)}" title="移除记录" aria-label="移除记录">${icon('trash')}</button>
        </div>
      </article>`;
  }

  function renderHistory() {
    const filter = byId('historyFilter').value;
    const all = state.history.items;
    const filtered = filter === 'all' ? all : all.filter((item) => item.operation === filter);
    const list = byId('historyList');
    const empty = byId('historyEmpty');
    if (!all.length) {
      list.innerHTML = '';
      setHidden(list, true);
      setHidden(empty, false);
      setHistoryEmptyState({
        title: '还没有转换记录',
        text: '完成第一次转换后，输出文件与参数会出现在这里，随时可以再次下载或打开所在文件夹。',
        action: 'reader',
        label: '去开始第一次转换',
        iconName: 'sparkles',
      });
      return;
    }
    if (!filtered.length) {
      list.innerHTML = '';
      setHidden(list, true);
      setHidden(empty, false);
      setHistoryEmptyState({
        title: '该类型还没有记录',
        text: '切换回“全部类型”查看其他转换记录，或去完成一次新的转换。',
        action: 'reset',
        label: '查看全部记录',
        iconName: 'history',
      });
      return;
    }
    setHidden(empty, true);
    setHidden(list, false);
    list.innerHTML = filtered.map(historyItemMarkup).join('');
  }

  async function loadHistory({ silent = false } = {}) {
    if (state.history.loading) return;
    state.history.loading = true;
    const button = byId('historyRefreshBtn');
    if (button) {
      button.disabled = true;
      button.classList.add('is-loading');
    }
    try {
      const data = await api('/api/history');
      state.history.items = Array.isArray(data.items) ? data.items : [];
      state.history.total = Number(data.total) || state.history.items.length;
      state.history.loaded = true;
      state.history.items.forEach(rememberHistoryFile);
      renderHistory();
      if (!silent) toast('转换记录已刷新', 'success', 2200);
    } catch (error) {
      if (!state.history.items.length) {
        setHidden(byId('historyList'), true);
        setHidden(byId('historyEmpty'), false);
        setHistoryEmptyState({
          title: '暂时无法读取转换记录',
          text: error.message || '请求失败，请稍后重试。',
          action: 'reader',
          label: '返回阅读器',
          iconName: 'alert',
        });
      }
      if (!silent) toast(error.message || '读取转换记录失败', 'error', 4500);
    } finally {
      state.history.loading = false;
      if (button) {
        button.disabled = false;
        button.classList.remove('is-loading');
      }
    }
  }

  async function deleteHistoryRecord(itemId, button) {
    const item = state.history.items.find((entry) => entry.id === itemId);
    if (!item) return;
    const confirmed = window.confirm('仅移除这条转换记录，不会删除已经生成的输出文件。\n\n确定移除吗？');
    if (!confirmed) return;
    if (button) button.disabled = true;
    try {
      await api(`/api/history/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
      state.history.items = state.history.items.filter((entry) => entry.id !== itemId);
      state.history.total = Math.max(0, state.history.total - 1);
      renderHistory();
      toast('记录已移除，输出文件仍然保留', 'success', 3000);
    } catch (error) {
      toast(error.message || '移除记录失败', 'error', 4500);
      if (button) button.disabled = false;
    }
  }

  function initHistory() {
    byId('historyFilter').addEventListener('change', renderHistory);
    byId('historyRefreshBtn').addEventListener('click', () => loadHistory({ silent: false }));
    byId('historyEmptyBtn').addEventListener('click', () => {
      const action = byId('historyEmptyBtn').dataset.emptyAction;
      if (action === 'reset') {
        byId('historyFilter').value = 'all';
        renderHistory();
      } else {
        showPage('reader');
      }
    });
  }

  /* ------------------------------------------------------------------------
     AI / OCR 共享工具：SSE、本地 Markdown、复制
     ------------------------------------------------------------------------ */

  function parseSseEventBlock(block) {
    let eventName = 'message';
    const dataLines = [];
    for (const rawLine of String(block || '').split(/\r?\n/)) {
      if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim();
      else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /, ''));
    }
    if (!dataLines.length) return null;
    try {
      const payload = JSON.parse(dataLines.join('\n'));
      if (payload && typeof payload === 'object') {
        if (!payload.type) payload.type = eventName;
        return payload;
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  async function streamSseFetch(url, options, onEvent, signal) {
    let response;
    try {
      response = await fetch(url, {
        ...options,
        signal,
        headers: { Accept: 'text/event-stream', ...(options && options.headers ? options.headers : {}) },
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      throw new Error('无法连接本地服务，请确认 PDF Studio 仍在运行');
    }
    if (!response.ok) {
      let message = `请求失败（HTTP ${response.status}）`;
      try {
        const text = await response.text();
        try {
          const data = JSON.parse(text);
          if (data && typeof data.detail === 'string') message = data.detail;
          else if (data && typeof data.message === 'string') message = data.message;
          else if (data && Array.isArray(data.detail)) message = data.detail.map((item) => item.msg || String(item)).join('；');
        } catch (error) {
          if (text && text.trim() && text.length < 500) message = text.trim();
        }
      } catch (error) {
        /* 保留状态码提示 */
      }
      throw new Error(message);
    }
    const consumeBlock = (block) => {
      const event = parseSseEventBlock(block);
      if (event) onEvent(event);
    };
    if (!response.body) {
      const text = await response.text();
      text.split(/\r?\n\r?\n/).forEach((block) => { if (block.trim()) consumeBlock(block); });
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let match = buffer.match(/\r?\n\r?\n/);
        while (match) {
          const index = match.index;
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + match[0].length);
          if (block.trim()) consumeBlock(block);
          match = buffer.match(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) consumeBlock(buffer);
    } catch (error) {
      try { await reader.cancel(); } catch (cancelError) { /* ignore */ }
      throw error;
    }
  }

  // 本地 KaTeX 渲染：不依赖外网 CDN；异常公式优雅回退原始文本，不抛出异常。
  function renderKatexHtml(expression, displayMode, originalText) {
    const source = String(expression == null ? '' : expression).trim();
    const fallback = escapeHtml(originalText != null ? originalText : source);
    const fallbackHtml = fallback ? `<span class="math-fallback">${fallback}</span>` : fallback;
    const katex = window.katex;
    if (!source || !katex || typeof katex.renderToString !== 'function') return fallbackHtml;
    try {
      const html = katex.renderToString(source, {
        displayMode: Boolean(displayMode),
        throwOnError: false,
        strict: 'ignore',
      });
      if (!html || String(html).includes('katex-error')) return fallbackHtml;
      return html;
    } catch (error) {
      return fallbackHtml;
    }
  }

  function findDollarMathClose(text, start) {
    // text[start] 为开头的 $；在同一行内寻找合法的闭合 $，并避开普通货币金额（如 $100）。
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

  function extractKatexTokens(raw, tokens) {
    const text = String(raw == null ? '' : raw);
    let output = '';
    let index = 0;
    const pushToken = (html) => {
      tokens.push(html);
      return `\u0000${tokens.length - 1}\u0000`;
    };
    while (index < text.length) {
      const char = text[index];
      if (char === '\\' && text[index + 1] === '$') {
        // 转义的美元符号按字面金额输出，不参与公式解析。
        output += '$';
        index += 2;
        continue;
      }
      if (char === '\\' && text[index + 1] === '(') {
        const end = text.indexOf('\\)', index + 2);
        if (end > index + 2 && text.slice(index + 2, end).trim()) {
          const original = text.slice(index, end + 2);
          output += pushToken(`<span class="math-inline">${renderKatexHtml(text.slice(index + 2, end), false, original)}</span>`);
          index = end + 2;
          continue;
        }
      }
      if (char === '$') {
        if (text[index + 1] === '$') {
          const end = text.indexOf('$$', index + 2);
          if (end > index + 2 && text.slice(index + 2, end).trim()) {
            const original = text.slice(index, end + 2);
            output += pushToken(`<span class="math-block math-block-inline">${renderKatexHtml(text.slice(index + 2, end), true, original)}</span>`);
            index = end + 2;
            continue;
          }
        } else if (text[index + 1] && !/\s/.test(text[index + 1])) {
          const end = findDollarMathClose(text, index);
          if (end > index + 1) {
            const original = text.slice(index, end + 1);
            output += pushToken(`<span class="math-inline">${renderKatexHtml(text.slice(index + 1, end), false, original)}</span>`);
            index = end + 1;
            continue;
          }
        }
      }
      output += char;
      index += 1;
    }
    return output;
  }

  function renderInlineMarkdown(text) {
    const tokens = [];
    let safe = String(text == null ? '' : text);
    // 1) 先保护行内代码，避免代码中的 $ 与反斜杠被当作公式解析。
    safe = safe.replace(/`([^`\n]+)`/g, (_, code) => {
      tokens.push(`<code>${escapeHtml(code)}</code>`);
      return `\u0000${tokens.length - 1}\u0000`;
    });
    // 2) 在 HTML 转义前提取公式，保留 <、> 等原始 TeX 符号。
    safe = extractKatexTokens(safe, tokens);
    // 3) 其余文本按原规则转义并渲染 Markdown、加粗、链接与可点击 [第N页] 引用。
    safe = escapeHtml(safe);
    safe = safe.replace(/!\[([^\]]*)\]\([^)\s]+(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt) => alt || '图片');
    safe = safe.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, (_, label) => `<span class="md-link-label">${label}</span>`);
    safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    safe = safe.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    safe = safe.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    safe = safe.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    safe = safe.replace(/\[第\s*(\d+)\s*页\]/g, (_, page) =>
      `<button type="button" class="cite-badge" data-cite-page="${page}" title="跳转到第 ${page} 页">[第${page}页]</button>`);
    safe = safe.replace(/\u0000(\d+)\u0000/g, (_, index) => tokens[Number(index)] || '');
    return safe;
  }

  function collectBlockMath(lines, startIndex) {
    const trimmed = String(lines[startIndex] || '').trim();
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
        const originalLines = lines.slice(startIndex, index).concat(line.slice(0, closeAt + close.length));
        return {
          endIndex: index,
          inner: collected.join('\n'),
          trailing: line.slice(closeAt + close.length),
          original: originalLines.join('\n'),
        };
      }
      collected.push(line);
    }
    return null;
  }

  function renderMarkdownLite(source) {
    const lines = String(source || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const output = [];
    let paragraph = [];
    let listType = null;
    let listItems = [];
    let inCode = false;
    let codeLines = [];
    const flushParagraph = () => {
      if (!paragraph.length) return;
      output.push(`<p>${paragraph.map((line) => renderInlineMarkdown(line)).join('<br>')}</p>`);
      paragraph = [];
    };
    const flushList = () => {
      if (!listType) return;
      output.push(`<${listType}>${listItems.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</${listType}>`);
      listType = null;
      listItems = [];
    };
    let index = 0;
    while (index < lines.length) {
      const rawLine = lines[index];
      const line = rawLine.replace(/\s+$/, '');
      if (/^\s*```/.test(line)) {
        flushParagraph();
        flushList();
        if (inCode) {
          output.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
          codeLines = [];
          inCode = false;
        } else {
          inCode = true;
        }
        index += 1;
        continue;
      }
      if (inCode) {
        codeLines.push(line);
        index += 1;
        continue;
      }
      if (!line.trim()) {
        flushParagraph();
        flushList();
        index += 1;
        continue;
      }
      // 块级公式：$$...$$ 或 \[...\]，支持单行与多行，独立居中并可横向滚动。
      if (/^\s*(\$\$|\\\[)/.test(line)) {
        const block = collectBlockMath(lines, index);
        if (block) {
          flushParagraph();
          flushList();
          if (block.inner.trim()) {
            output.push(`<div class="math-block">${renderKatexHtml(block.inner, true, block.original)}</div>`);
          }
          index = block.endIndex + 1;
          if (block.trailing && block.trailing.trim()) {
            paragraph.push(block.trailing.trim());
          }
          continue;
        }
      }
      let match = line.match(/^\s{0,3}(#{1,3})\s+(.*)$/);
      if (match) {
        flushParagraph();
        flushList();
        const level = match[1].length;
        output.push(`<h${level}>${renderInlineMarkdown(match[2])}</h${level}>`);
        index += 1;
        continue;
      }
      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        flushParagraph();
        flushList();
        output.push('<hr>');
        index += 1;
        continue;
      }
      if (/^\s{0,3}>\s?/.test(line)) {
        flushParagraph();
        flushList();
        output.push(`<blockquote>${renderInlineMarkdown(line.replace(/^\s{0,3}>\s?/, ''))}</blockquote>`);
        index += 1;
        continue;
      }
      match = line.match(/^\s*[-*+]\s+(.*)$/);
      if (match) {
        flushParagraph();
        if (listType && listType !== 'ul') flushList();
        listType = 'ul';
        listItems.push(match[1]);
        index += 1;
        continue;
      }
      match = line.match(/^\s*\d+[.)、]\s+(.*)$/);
      if (match) {
        flushParagraph();
        if (listType && listType !== 'ol') flushList();
        listType = 'ol';
        listItems.push(match[1]);
        index += 1;
        continue;
      }
      if (listType) flushList();
      paragraph.push(line.trim());
      index += 1;
    }
    if (inCode) output.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
    flushParagraph();
    flushList();
    return output.join('') || '<div class="ai-placeholder">正在生成内容…</div>';
  }

  async function copyTextToClipboard(text, successMessage = '已复制到剪贴板') {
    const value = String(text || '');
    if (!value) {
      toast('没有可复制的内容', 'warn', 2400);
      return false;
    }
    const desktopApi = window.pywebview?.api;
    if (typeof desktopApi?.copy_text === 'function') {
      try {
        const result = await desktopApi.copy_text(value);
        if (result?.ok) {
          toast(successMessage, 'success', 2300);
          return true;
        }
      } catch {
        // 原生剪贴板不可用时继续尝试浏览器接口。
      }
    }
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = value;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = document.execCommand('copy');
        textarea.remove();
        if (!ok) throw new Error('execCommand copy failed');
      }
      toast(successMessage, 'success', 2300);
      return true;
    } catch (error) {
      toast('复制失败，请手动选择文本后复制', 'error', 3600);
      return false;
    }
  }

  function aiSettingsNeedsKey(settings = state.ai.settings) {
    return Boolean(settings && settings.requires_api_key && !settings.has_api_key);
  }

  function updateAiBanner() {
    const banner = byId('aiConfigBanner');
    if (!banner) return;
    const visible = aiSettingsNeedsKey() && !['ocr', 'history'].includes(state.ai.tab);
    setHidden(banner, !visible);
  }

  function syncAiSettingsUi() {
    const settings = state.ai.settings;
    const entry = byId('aiEntryStatus');
    const provider = byId('aiDrawerProvider');
    if (!settings) {
      if (entry) entry.textContent = '读取配置中…';
      if (provider) provider.textContent = '正在读取配置…';
      updateAiBanner();
      return;
    }
    const needsKey = aiSettingsNeedsKey(settings);
    if (entry) entry.textContent = needsKey
      ? `${settings.provider_name} · 待配置 Key`
      : `${settings.provider_name} · ${settings.model}`;
    if (provider) provider.textContent = `${settings.provider_name} · ${settings.model}${needsKey ? ' · 未配置 API Key' : ''}`;
    updateAiBanner();
  }

  async function loadAiSettings(showError = false) {
    try {
      const data = await api('/api/ai/settings');
      state.ai.settings = data;
      syncAiSettingsUi();
      return data;
    } catch (error) {
      if (!state.ai.settings) {
        byId('aiEntryStatus').textContent = '配置读取失败';
        byId('aiDrawerProvider').textContent = '无法读取 AI 配置';
      }
      if (showError) toast(error.message || '读取 AI 设置失败', 'error', 4800);
      return null;
    }
  }

  function ensureAiConfigured() {
    if (!aiSettingsNeedsKey()) return true;
    toast('请先在“AI 设置”中填写并保存 API Key', 'warn', 3600);
    openAiSettingsModal();
    return false;
  }

  /* ------------------------------------------------------------------------
     AI 设置弹窗
     ------------------------------------------------------------------------ */

  async function openAiSettingsModal() {
    if (!state.ai.settings) {
      const loaded = await loadAiSettings(true);
      if (!loaded) return;
    }
    const settings = state.ai.settings;
    const presets = Array.isArray(settings.presets) ? settings.presets : [];
    const draft = { preset: settings.provider_preset || 'custom', clearKey: false };
    let presetForHint = presets.find((item) => item.id === draft.preset) || null;
    const presetCards = presets.map((preset) => `
      <button type="button" class="ai-preset-card${preset.id === draft.preset ? ' active' : ''}" data-ai-preset="${escapeAttr(preset.id)}" title="${escapeAttr(preset.description || preset.name)}">
        <span class="ai-preset-dot">${escapeHtml(String(preset.name || 'AI').slice(0, 1))}</span>
        <span class="ai-preset-copy"><b>${escapeHtml(preset.name)}</b><small>${escapeHtml(preset.requires_api_key ? preset.default_model : '本地 · 无需 Key')}</small></span>
      </button>`).join('');
    const bodyHtml = `
      <form class="ai-settings-form" id="aiSettingsForm" autocomplete="off">
        <div class="ai-settings-field">
          <span class="settings-label">服务预设 <span class="optional">点击切换并填入默认地址与模型</span></span>
          <div class="ai-preset-grid" id="aiPresetGrid">${presetCards}</div>
        </div>
        <div class="ai-settings-grid">
          <div class="ai-settings-field span-2">
            <label for="aiSettingBaseUrl">Base URL <span class="optional">OpenAI 兼容接口根地址</span></label>
            <input class="input" id="aiSettingBaseUrl" type="url" spellcheck="false" value="${escapeAttr(settings.base_url)}" placeholder="https://api.example.com/v1">
          </div>
          <div class="ai-settings-field span-2">
            <label for="aiSettingApiKey">API Key <span class="ai-key-status${settings.has_api_key ? '' : ' is-empty'}" id="aiKeyStatus">—</span></label>
            <div class="ai-key-row">
              <input class="input" id="aiSettingApiKey" type="password" autocomplete="new-password" placeholder="输入新的 API Key">
              <button class="ai-key-clear-btn hidden" id="aiClearKeyBtn" type="button">清除密钥</button>
            </div>
            <p class="ai-settings-hint" id="aiKeyHint">API Key 只保存在本机，不会回显到界面；留空则保留已保存的密钥。</p>
          </div>
          <div class="ai-settings-field">
            <label for="aiSettingModel">模型名称</label>
            <input class="input" id="aiSettingModel" type="text" spellcheck="false" value="${escapeAttr(settings.model)}" placeholder="例如 deepseek-chat">
          </div>
          <div class="ai-settings-field">
            <label for="aiSettingChunk">分段长度 max_chunk_chars</label>
            <input class="input" id="aiSettingChunk" type="number" min="${settings.limits?.max_chunk_chars?.[0] || 500}" max="${settings.limits?.max_chunk_chars?.[1] || 30000}" step="500" value="${Number(settings.max_chunk_chars) || 12000}">
          </div>
          <div class="ai-settings-field">
            <span class="settings-label">温度 temperature <span class="ai-number-badge" id="aiSettingTempValue">${Number(settings.temperature).toFixed(1)}</span></span>
            <div class="ai-settings-inline">
              <input class="range" id="aiSettingTemp" type="range" min="0" max="2" step="0.1" value="${Number(settings.temperature)}" aria-label="温度">
            </div>
          </div>
          <div class="ai-settings-field">
            <span class="settings-label">本地隐私</span>
            <label class="ai-toggle-row" for="aiSettingAutoOcr">
              <input type="checkbox" id="aiSettingAutoOcr" ${settings.auto_ocr_for_scan ? 'checked' : ''}>
              <span class="ai-toggle-copy"><b>扫描件自动 OCR</b><small>总结或问答遇到扫描 PDF 时先用本地 RapidOCR 提取文字</small></span>
            </label>
          </div>
        </div>
        <div class="ai-test-result hidden" id="aiTestResult" role="status" aria-live="polite"></div>
        <p class="ai-settings-hint">DeepSeek / Qwen / GLM / Kimi / OpenAI 预设使用对应的 OpenAI 兼容地址；本地 Ollama 预设默认无需 API Key。保存后密钥写入本机 data/ai_settings.json，不会返回给页面。</p>
      </form>`;
    const actionsHtml = `
      <button class="btn btn-ghost" id="aiTestBtn" type="button">${icon('send')}<span>测试连接</span></button>
      <button class="btn btn-primary" id="aiSaveSettingsBtn" type="button">${icon('check')}<span>保存设置</span></button>
      <button class="btn btn-ghost" type="button" data-modal-close>取消</button>`;
    openModal({ kicker: 'AI PROVIDER', title: 'AI 设置', bodyHtml, actionsHtml, wide: true });

    const form = byId('aiSettingsForm');
    const presetGrid = byId('aiPresetGrid');
    const baseUrlInput = byId('aiSettingBaseUrl');
    const keyInput = byId('aiSettingApiKey');
    const keyStatus = byId('aiKeyStatus');
    const keyHint = byId('aiKeyHint');
    const clearKeyBtn = byId('aiClearKeyBtn');
    const modelInput = byId('aiSettingModel');
    const chunkInput = byId('aiSettingChunk');
    const tempInput = byId('aiSettingTemp');
    const tempValue = byId('aiSettingTempValue');
    const autoOcrInput = byId('aiSettingAutoOcr');
    const testResult = byId('aiTestResult');
    const testBtn = byId('aiTestBtn');
    const saveBtn = byId('aiSaveSettingsBtn');
    const savedHasKey = Boolean(settings.has_api_key);
    const savedMask = settings.api_key_masked || '';

    function setTestResult(kind, message) {
      testResult.classList.remove('hidden', 'is-error', 'is-success', 'is-loading');
      testResult.classList.add(kind === 'error' ? 'is-error' : kind === 'success' ? 'is-success' : 'is-loading');
      const iconName = kind === 'loading' ? 'refresh' : kind === 'success' ? 'check' : 'alert';
      testResult.innerHTML = `${icon(iconName)}<span></span>`;
      testResult.querySelector('span').textContent = message;
    }

    function updateKeyUi() {
      const hasNewKey = Boolean(keyInput.value.trim());
      const currentPreset = presets.find((item) => item.id === draft.preset) || presetForHint;
      keyInput.placeholder = savedHasKey ? `已保存 ${savedMask}，留空则保持不变` : (currentPreset?.key_placeholder || 'API Key（本地服务可留空）');
      clearKeyBtn.classList.toggle('hidden', !savedHasKey);
      keyStatus.classList.remove('is-empty');
      if (draft.clearKey) {
        keyStatus.textContent = '保存时将清除已保存的密钥';
        keyStatus.classList.add('is-empty');
        keyHint.textContent = '保存后会删除本机保存的 API Key，直到输入并保存新的密钥。';
        clearKeyBtn.textContent = '撤销清除';
      } else if (hasNewKey) {
        keyStatus.textContent = '将保存新的 API Key';
        keyHint.textContent = '新密钥仅在保存后写入本机；输入框不会回显已保存的旧密钥。';
        clearKeyBtn.textContent = '清除密钥';
      } else if (savedHasKey) {
        keyStatus.textContent = `已保存（${savedMask}）`;
        keyHint.textContent = '留空保持不变。只有输入新值才会替换；点击“清除密钥”可在保存时删除旧密钥。';
        clearKeyBtn.textContent = '清除密钥';
      } else {
        keyStatus.textContent = '尚未配置';
        keyStatus.classList.add('is-empty');
        keyHint.textContent = '远程服务通常需要一个 API Key；本地 Ollama 或本机兼容服务可以留空。API Key 不会回显到界面。';
        clearKeyBtn.textContent = '清除密钥';
      }
    }

    function collectPayload() {
      const temperature = Number(tempInput.value);
      const maxChunkChars = Number(chunkInput.value);
      const payload = {
        provider_preset: draft.preset || 'custom',
        base_url: baseUrlInput.value.trim(),
        model: modelInput.value.trim(),
        temperature: Number.isFinite(temperature) ? temperature : 0.3,
        max_chunk_chars: Number.isFinite(maxChunkChars) ? Math.round(maxChunkChars) : 12000,
        auto_ocr_for_scan: Boolean(autoOcrInput.checked),
      };
      const newKey = keyInput.value.trim();
      if (newKey) payload.api_key = newKey;
      return payload;
    }

    presetGrid.addEventListener('click', (event) => {
      const card = event.target.closest('[data-ai-preset]');
      if (!card) return;
      const preset = presets.find((item) => item.id === card.dataset.aiPreset);
      if (!preset) return;
      draft.preset = preset.id;
      presetForHint = preset;
      draft.clearKey = false;
      presetGrid.querySelectorAll('[data-ai-preset]').forEach((button) => button.classList.toggle('active', button === card));
      baseUrlInput.value = preset.base_url || '';
      modelInput.value = preset.default_model || '';
      testResult.classList.add('hidden');
      updateKeyUi();
    });
    keyInput.addEventListener('input', () => {
      if (keyInput.value.trim()) draft.clearKey = false;
      updateKeyUi();
    });
    clearKeyBtn.addEventListener('click', () => {
      if (!savedHasKey) return;
      draft.clearKey = !draft.clearKey;
      updateKeyUi();
    });
    tempInput.addEventListener('input', () => { tempValue.textContent = Number(tempInput.value).toFixed(1); });
    baseUrlInput.addEventListener('input', () => testResult.classList.add('hidden'));
    modelInput.addEventListener('input', () => testResult.classList.add('hidden'));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      saveBtn.click();
    });

    testBtn.addEventListener('click', async () => {
      const payload = collectPayload();
      testBtn.disabled = true;
      setTestResult('loading', '正在发送轻量测试请求，请稍候…');
      try {
        const result = await api('/api/ai/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setTestResult('success', `${result.message || '连接成功'}${result.latency_ms != null ? `（${result.latency_ms} ms）` : ''}`);
      } catch (error) {
        setTestResult('error', error.message || '连接测试失败');
      } finally {
        testBtn.disabled = false;
      }
    });

    saveBtn.addEventListener('click', async () => {
      const payload = collectPayload();
      payload.clear_api_key = Boolean(draft.clearKey);
      if (!keyInput.value.trim()) payload.api_key = '';
      saveBtn.disabled = true;
      try {
        const updated = await api('/api/ai/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        state.ai.settings = updated;
        syncAiSettingsUi();
        closeModal();
        toast('AI 设置已保存', 'success', 2800);
      } catch (error) {
        setTestResult('error', error.message || '保存 AI 设置失败');
        saveBtn.disabled = false;
      }
    });
    updateKeyUi();
  }

  /* ------------------------------------------------------------------------
     阅读器 AI 助手
     ------------------------------------------------------------------------ */

  const AI_SUMMARY_PLACEHOLDER = '选择风格与页码范围，点击“开始总结”。<br>长文档会自动按页分段提炼，再汇总为完整总结。';
  const AI_CHAT_PLACEHOLDER = '围绕当前 PDF 提问。<br>长文档会按问题相关性选取页码片段并附上摘要，回答中的 [第N页] 可点击跳转。';
  const AI_OCR_PLACEHOLDER = '选择识别范围后开始。结果可复制、导出 TXT / Markdown / Word，或一键生成可搜索双层 PDF。';

  function setAiDrawer(open) {
    const next = Boolean(open);
    state.ai.open = next;
    const drawer = byId('aiDrawer');
    drawer.classList.toggle('open', next);
    drawer.setAttribute('aria-hidden', next ? 'false' : 'true');
    byId('aiDrawerToggle').classList.toggle('is-active', next);
    byId('aiDrawerToggle').setAttribute('aria-expanded', next ? 'true' : 'false');
    updateAiBanner();
    if (next) setAiTab(state.ai.tab || 'summary');
  }

  function setAiTab(tab) {
    const target = ['summary', 'chat', 'ocr', 'history'].includes(tab) ? tab : 'summary';
    state.ai.tab = target;
    $$('.ai-tab').forEach((button) => {
      const active = button.dataset.aiTab === target;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('.ai-panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.aiPanel === target));
    updateAiBanner();
    if (target === 'chat') {
      window.requestAnimationFrame(scrollAiChatToBottom);
    }
    if (target === 'history') {
      loadAiSessions(false);
    }
  }

  function setAiStatus(elementId, mode, message) {
    const element = byId(elementId);
    if (!element) return;
    element.classList.remove('hidden', 'is-error', 'is-success');
    if (!mode) {
      element.classList.add('hidden');
      return;
    }
    if (mode === 'error') element.classList.add('is-error');
    if (mode === 'success') element.classList.add('is-success');
    const textNode = element.querySelector('span:last-child');
    if (textNode) textNode.textContent = message;
    else element.textContent = message;
  }

  function currentAiSessionKey() {
    const doc = state.reader.doc;
    if (!doc) return null;
    const key = String(doc.fingerprint || doc.doc_id || '').trim();
    return key || null;
  }

  function collectAiChatMessagesForSave() {
    const messages = state.ai.chat.messages || [];
    const cleaned = [];
    for (let index = 0; index < messages.length; index += 1) {
      const current = messages[index];
      if (!current || current.role !== 'user' || typeof current.content !== 'string' || !current.content.trim() || current.streaming) continue;
      const next = messages[index + 1];
      if (next && next.role === 'assistant' && !next.streaming && !next.error
        && typeof next.content === 'string' && next.content.trim()) {
        cleaned.push({ role: 'user', content: current.content }, { role: 'assistant', content: next.content });
        index += 1;
      }
    }
    return cleaned;
  }

  function buildAiSessionPayload() {
    const doc = state.reader.doc;
    const summary = state.ai.summary || {};
    const content = typeof summary.content === 'string' ? summary.content : '';
    const hasSummary = Boolean(content.trim());
    const mode = summary.mode || 'summary';
    const rangeInput = byId('aiSummaryRange');
    return {
      doc_name: (doc && doc.filename) || '未命名.pdf',
      page_count: Number(doc && doc.page_count) || 0,
      summary: hasSummary ? {
        mode,
        mode_label: summary.modeLabel || AI_SUMMARY_MODES[mode] || mode,
        page_range: String(summary.pageRange != null ? summary.pageRange : (rangeInput ? rangeInput.value : '') || '').trim(),
        content,
        meta: summary.meta || {},
        updated_at: summary.updatedAt || new Date().toISOString(),
      } : null,
      chat_messages: collectAiChatMessagesForSave(),
      updated_at: new Date().toISOString(),
    };
  }

  async function persistAiSession() {
    const key = currentAiSessionKey();
    if (!key) return null;
    const payload = buildAiSessionPayload();
    if (!payload.summary && !payload.chat_messages.length) return null;
    try {
      const saved = await api(`/api/ai/sessions/${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (currentAiSessionKey() === key) loadAiSessions(false);
      return saved;
    } catch (error) {
      console.warn('自动保存 AI 历史会话失败：', error);
      return null;
    }
  }

  async function syncAiSessionAfterClear() {
    const key = currentAiSessionKey();
    if (!key) return;
    const payload = buildAiSessionPayload();
    if (payload.summary || payload.chat_messages.length) {
      await persistAiSession();
      return;
    }
    try {
      await api(`/api/ai/sessions/${encodeURIComponent(key)}`, { method: 'DELETE' });
    } catch (error) {
      if (!(error && error.status === 404)) console.warn('删除 AI 历史会话失败：', error);
    }
    loadAiSessions(false);
  }

  function resetAiSummaryAndChatState() {
    const ai = state.ai;
    for (const controller of [ai.summary.controller, ai.chat.controller]) {
      if (controller) {
        try { controller.abort(); } catch (error) { /* ignore */ }
      }
    }
    ai.summary = { content: '', mode: 'summary', modeLabel: '核心速览', busy: false, controller: null, meta: null, error: '', pageRange: '', updatedAt: '' };
    ai.chat = { messages: [], busy: false, controller: null };
    const modeSelect = byId('aiSummaryMode');
    if (modeSelect) modeSelect.value = 'summary';
    byId('aiSummaryOutput').innerHTML = `<div class="ai-placeholder">${AI_SUMMARY_PLACEHOLDER}</div>`;
    setHidden(byId('aiSummaryActions'), true);
    setHidden(byId('aiSummaryMeta'), true);
    setHidden(byId('aiSummaryStatus'), true);
    setHidden(byId('aiSummaryStopBtn'), true);
    byId('aiSummarizeBtn').disabled = false;
    byId('aiSummaryRange').value = '';
    byId('aiCustomPrompt').value = '';
    byId('aiChatMessages').innerHTML = `<div class="ai-placeholder">${AI_CHAT_PLACEHOLDER}</div>`;
    byId('aiChatInput').value = '';
    byId('aiChatSendBtn').disabled = false;
    setHidden(byId('aiChatStopBtn'), true);
  }

  function applyAiSessionToUi(session, { restored = false } = {}) {
    const ai = state.ai;
    for (const controller of [ai.summary.controller, ai.chat.controller]) {
      if (controller) {
        try { controller.abort(); } catch (error) { /* ignore */ }
      }
    }
    const rawSummary = session && session.summary;
    const summary = rawSummary && typeof rawSummary.content === 'string' && rawSummary.content.trim() ? rawSummary : null;
    if (summary) {
      const mode = summary.mode || 'summary';
      const modeLabel = summary.mode_label || AI_SUMMARY_MODES[mode] || '核心速览';
      ai.summary = {
        content: summary.content,
        mode,
        modeLabel,
        busy: false,
        controller: null,
        meta: summary.meta || null,
        error: '',
        pageRange: summary.page_range || '',
        updatedAt: summary.updated_at || (session && session.updated_at) || '',
      };
      const modeSelect = byId('aiSummaryMode');
      if (modeSelect && Array.from(modeSelect.options).some((option) => option.value === mode)) {
        modeSelect.value = mode;
      }
      byId('aiSummaryRange').value = ai.summary.pageRange;
      byId('aiSummaryOutput').innerHTML = renderMarkdownLite(ai.summary.content);
      setHidden(byId('aiSummaryActions'), false);
      renderSummaryMeta();
      setAiStatus(
        'aiSummaryStatus',
        'success',
        `${restored ? '已恢复本机历史总结' : '已加载历史总结'}${ai.summary.updatedAt ? ` · ${formatDate(ai.summary.updatedAt)}` : ''}`,
      );
    } else {
      ai.summary = { content: '', mode: 'summary', modeLabel: '核心速览', busy: false, controller: null, meta: null, error: '', pageRange: '', updatedAt: '' };
      byId('aiSummaryOutput').innerHTML = `<div class="ai-placeholder">${AI_SUMMARY_PLACEHOLDER}</div>`;
      setHidden(byId('aiSummaryActions'), true);
      setHidden(byId('aiSummaryMeta'), true);
      setHidden(byId('aiSummaryStatus'), true);
      byId('aiSummaryRange').value = '';
      byId('aiSummarizeBtn').disabled = false;
      setHidden(byId('aiSummaryStopBtn'), true);
    }
    const messages = (session && Array.isArray(session.chat_messages) ? session.chat_messages : [])
      .filter((message) => message
        && (message.role === 'user' || message.role === 'assistant')
        && typeof message.content === 'string'
        && message.content.trim())
      .map((message) => ({ role: message.role, content: message.content }));
    ai.chat = { messages, busy: false, controller: null };
    renderAiChatMessages(false);
    byId('aiChatSendBtn').disabled = false;
    setHidden(byId('aiChatStopBtn'), true);
    updateAiBanner();
  }

  async function restoreAiSessionForDoc(docId) {
    const doc = state.reader.doc;
    if (!doc || doc.doc_id !== docId) return false;
    const key = currentAiSessionKey();
    if (!key) return false;
    try {
      const session = await api(`/api/ai/sessions/${encodeURIComponent(key)}`);
      if (!state.reader.doc || state.reader.doc.doc_id !== docId) return false;
      if (state.ai.summary.busy || state.ai.chat.busy) return false;
      if (!session || (!session.summary && !(session.chat_messages || []).length)) return false;
      applyAiSessionToUi(session, { restored: true });
      return true;
    } catch (error) {
      if (!(error && error.status === 404)) console.warn('读取 AI 历史会话失败：', error);
      return false;
    }
  }

  async function loadAiSessions(showError = false) {
    if (state.ai.sessionsLoading) return;
    state.ai.sessionsLoading = true;
    try {
      const data = await api('/api/ai/sessions');
      state.ai.sessions = Array.isArray(data.items) ? data.items : [];
      state.ai.sessionsLoaded = true;
      renderAiHistoryList();
    } catch (error) {
      if (!state.ai.sessionsLoaded) {
        const list = byId('aiHistoryList');
        if (list) list.innerHTML = `<div class="ai-placeholder compact">读取历史会话失败：${escapeHtml(error.message || '未知错误')}</div>`;
      }
      if (showError) toast(error.message || '读取历史会话失败', 'error', 4200);
    } finally {
      state.ai.sessionsLoading = false;
    }
  }

  function renderAiHistoryList() {
    const list = byId('aiHistoryList');
    if (!list) return;
    const items = Array.isArray(state.ai.sessions) ? state.ai.sessions : [];
    if (!items.length) {
      list.innerHTML = '<div class="ai-placeholder compact">还没有历史会话。打开 PDF 后生成总结或提问，会自动保存在本机，重启软件后仍可恢复。</div>';
      return;
    }
    const currentKey = currentAiSessionKey();
    list.innerHTML = items.map((item) => {
      const key = String(item.session_key || '');
      const modeLabel = item.summary_mode_label || AI_SUMMARY_MODES[item.summary_mode] || '总结';
      const bits = [];
      if (Number(item.page_count)) bits.push(`${Number(item.page_count)} 页`);
      if (item.has_summary) bits.push(modeLabel);
      if (Number(item.chat_count)) bits.push(`${Number(item.chat_count)} 条问答`);
      bits.push(formatDate(item.updated_at));
      const docName = item.doc_name || '未命名.pdf';
      return `
        <article class="ai-history-item${key === currentKey ? ' is-current' : ''}" data-ai-session-key="${escapeAttr(key)}">
          <div class="ai-history-main">
            <div class="ai-history-title">
              <b title="${escapeAttr(docName)}">${escapeHtml(docName)}</b>
              ${key === currentKey ? '<span class="ai-history-badge">当前文档</span>' : ''}
            </div>
            <small class="ai-history-meta">${escapeHtml(bits.join(' · '))}</small>
            <p class="ai-history-preview">${escapeHtml(item.preview || '（暂无内容）')}</p>
          </div>
          <div class="ai-history-actions">
            <button class="btn btn-soft btn-sm" type="button" data-ai-session-action="load">${icon('reader')}<span>加载</span></button>
            <button class="btn btn-ghost btn-sm" type="button" data-ai-session-action="export">${icon('file')}<span>导出</span></button>
            <button class="icon-btn icon-btn-sm" type="button" data-ai-session-action="delete" title="删除该历史会话" aria-label="删除该历史会话">${icon('trash')}</button>
          </div>
        </article>`;
    }).join('');
  }

  async function loadAiSessionByKey(key) {
    try {
      const session = await api(`/api/ai/sessions/${encodeURIComponent(key)}`);
      applyAiSessionToUi(session, { restored: false });
      setAiTab('summary');
      if (key !== currentAiSessionKey()) {
        toast(`已加载「${session.doc_name || '历史文档'}」的 AI 记录；当前文档不同，新的提问将基于当前 PDF`, 'info', 4800);
      } else {
        toast('已加载本机历史会话', 'success', 2400);
      }
      renderAiHistoryList();
    } catch (error) {
      toast(error.message || '加载历史会话失败', 'error', 4600);
    }
  }

  function buildAiSessionTranscript(session) {
    const docName = session.doc_name || '未命名.pdf';
    const lines = [
      `# ${String(docName).replace(/\.pdf$/i, '') || 'document'} · AI 历史会话`,
      '',
      `> 文档：${docName}`,
      `> 保存时间：${session.updated_at || '—'}`,
      '',
    ];
    const summary = session.summary;
    if (summary && typeof summary.content === 'string' && summary.content.trim()) {
      lines.push(`## ${summary.mode_label || AI_SUMMARY_MODES[summary.mode] || '文档总结'}`, '');
      if (summary.page_range) lines.push(`> 页码范围：${summary.page_range}`, '');
      lines.push(summary.content.trim(), '');
    }
    const chats = (Array.isArray(session.chat_messages) ? session.chat_messages : [])
      .filter((message) => message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string' && message.content.trim());
    if (chats.length) {
      lines.push('## 多轮问答', '');
      let questionIndex = 0;
      for (const message of chats) {
        if (message.role === 'user') {
          questionIndex += 1;
          lines.push(`## 问题 ${questionIndex}`, '', message.content.trim(), '');
        } else if (message.role === 'assistant') {
          lines.push(`### 回答 ${questionIndex || 1}`, '', message.content.trim(), '');
        }
      }
    }
    return lines.join('\n').trim() + '\n';
  }

  async function exportAiSessionByKey(key) {
    try {
      const session = await api(`/api/ai/sessions/${encodeURIComponent(key)}`);
      const hasSummary = Boolean(session.summary && typeof session.summary.content === 'string' && session.summary.content.trim());
      const hasChat = Array.isArray(session.chat_messages) && session.chat_messages.some((message) => message && typeof message.content === 'string' && message.content.trim());
      if (!hasSummary && !hasChat) {
        toast('这条历史会话没有可导出的内容', 'warn', 2600);
        return;
      }
      const stem = String(session.doc_name || 'document').replace(/\.pdf$/i, '') || 'document';
      await exportAiContent('md', `${stem}_AI历史会话`, buildAiSessionTranscript(session), hasSummary ? 'summary' : 'chat');
    } catch (error) {
      toast(error.message || '导出历史会话失败', 'error', 4800);
    }
  }

  async function deleteAiSessionByKey(key) {
    const item = (state.ai.sessions || []).find((entry) => entry.session_key === key);
    const label = (item && item.doc_name) || key;
    if (!window.confirm(`确定删除「${label}」的本机 AI 历史会话吗？\n\n删除后无法恢复，原始 PDF 与已导出的文件不受影响。`)) return;
    try {
      await api(`/api/ai/sessions/${encodeURIComponent(key)}`, { method: 'DELETE' });
      state.ai.sessions = (state.ai.sessions || []).filter((entry) => entry.session_key !== key);
      if (key === currentAiSessionKey()) resetAiSummaryAndChatState();
      renderAiHistoryList();
      toast('已删除本机 AI 历史会话', 'info', 2400);
      loadAiSessions(false);
    } catch (error) {
      toast(error.message || '删除历史会话失败', 'error', 4400);
    }
  }

  function resetReaderAiForNewDoc() {
    const ai = state.ai;
    if (ai.ocr.controller) {
      const controller = ai.ocr.controller;
      if (controller) {
        try { controller.abort(); } catch (error) { /* ignore */ }
      }
    }
    resetAiSummaryAndChatState();
    ai.ocr = { job: null, busy: false, controller: null };
    setHidden(byId('aiOcrStatus'), true);
    byId('aiOcrResult').innerHTML = `<div class="ai-placeholder compact">${AI_OCR_PLACEHOLDER}</div>`;
    setHidden(byId('aiOcrResultActions'), true);
    byId('aiOcrCurrentBtn').disabled = false;
    byId('aiOcrFullBtn').disabled = false;
    updateAiBanner();
  }

  function renderSummaryMeta() {
    const meta = state.ai.summary.meta;
    const element = byId('aiSummaryMeta');
    if (!meta) {
      setHidden(element, true);
      return;
    }
    const parts = [
      `已提取 <b>${Number(meta.page_count) || 0}</b> 页`,
      `<b>${Number(meta.chars) || 0}</b> 字符`,
      meta.map_reduce ? `分 <b>${Number(meta.chunk_count) || 0}</b> 段 Map-Reduce 汇总` : '全文单次直出',
    ];
    if (meta.used_ocr) parts.push('已自动 OCR');
    if (meta.skipped_pages && meta.skipped_pages.length) parts.push(`跳过 ${meta.skipped_pages.length} 个扫描页`);
    element.innerHTML = parts.join(' · ');
    setHidden(element, false);
  }

  function summaryOutputScrollToBottom() {
    const wrap = byId('aiSummaryOutput').parentElement;
    if (wrap) wrap.scrollTop = wrap.scrollHeight;
  }

  async function startAiSummary() {
    const doc = state.reader.doc;
    const ai = state.ai;
    if (!doc || ai.summary.busy) return;
    if (!ensureAiConfigured()) return;
    const controller = new AbortController();
    const mode = byId('aiSummaryMode').value || 'summary';
    const modeLabel = AI_SUMMARY_MODES[mode] || mode;
    const pageRange = byId('aiSummaryRange').value.trim();
    ai.summary = {
      content: '',
      mode,
      modeLabel,
      busy: true,
      controller,
      meta: null,
      error: '',
      pageRange,
      updatedAt: '',
    };
    setAiTab('summary');
    byId('aiSummaryOutput').innerHTML = '<div class="ai-placeholder">正在准备总结，请稍候…</div>';
    setHidden(byId('aiSummaryActions'), true);
    setHidden(byId('aiSummaryMeta'), true);
    byId('aiSummaryActions').classList.add('hidden');
    byId('aiSummarizeBtn').disabled = true;
    setHidden(byId('aiSummaryStopBtn'), false);
    setAiStatus('aiSummaryStatus', 'loading', '正在分析文档…');

    let streamError = null;
    let savedOnDone = false;
    try {
      await streamSseFetch(
        '/api/ai/summarize',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            doc_id: doc.doc_id,
            mode,
            custom_prompt: byId('aiCustomPrompt').value.trim(),
            page_range: byId('aiSummaryRange').value.trim(),
          }),
        },
        (event) => {
          if (ai.summary.controller !== controller) return;
          if (event.type === 'status') {
            ai.summary.error = '';
            setAiStatus('aiSummaryStatus', 'loading', event.message || '正在处理…');
          } else if (event.type === 'meta') {
            ai.summary.meta = event;
            renderSummaryMeta();
          } else if (event.type === 'delta') {
            ai.summary.content += event.text || '';
            const output = byId('aiSummaryOutput');
            output.innerHTML = renderMarkdownLite(ai.summary.content);
            summaryOutputScrollToBottom();
          } else if (event.type === 'done') {
            ai.summary.content = event.content || ai.summary.content;
            ai.summary.updatedAt = new Date().toISOString();
            byId('aiSummaryOutput').innerHTML = renderMarkdownLite(ai.summary.content);
            setHidden(byId('aiSummaryActions'), false);
            setAiStatus('aiSummaryStatus', 'success',
              `总结完成 · ${event.mode_label || modeLabel}${event.map_reduce ? ` · ${event.chunk_count || ''} 个分段汇总` : ''}`);
            savedOnDone = true;
            persistAiSession();
          } else if (event.type === 'error') {
            streamError = new Error(event.message || 'AI 总结失败');
            streamError.code = event.code;
            throw streamError;
          }
        },
        controller.signal
      );
      if (ai.summary.controller !== controller) return;
      if (!ai.summary.content && !streamError) throw new Error('AI 未返回总结内容');
      if (ai.summary.content && byId('aiSummaryActions').classList.contains('hidden')) {
        setHidden(byId('aiSummaryActions'), false);
        setAiStatus('aiSummaryStatus', 'success', '总结完成');
      }
    } catch (error) {
      if (ai.summary.controller !== controller) return;
      if (error && error.name === 'AbortError') {
        setAiStatus('aiSummaryStatus', 'success', '已停止生成');
        if (!ai.summary.content) {
          byId('aiSummaryOutput').innerHTML = `<div class="ai-placeholder">已停止生成。可以调整设置后重新开始。</div>`;
        } else {
          setHidden(byId('aiSummaryActions'), false);
        }
      } else {
        const message = error.message || 'AI 总结失败';
        ai.summary.error = message;
        setAiStatus('aiSummaryStatus', 'error', message);
        if (!ai.summary.content) byId('aiSummaryOutput').innerHTML = `<div class="ai-placeholder">总结失败：${escapeHtml(message)}</div>`;
        else setHidden(byId('aiSummaryActions'), false);
        toast(message, 'error', 6000);
      }
    } finally {
      if (ai.summary.controller === controller) {
        ai.summary.busy = false;
        ai.summary.controller = null;
        byId('aiSummarizeBtn').disabled = false;
        setHidden(byId('aiSummaryStopBtn'), true);
        if (ai.summary.content && ai.summary.content.trim() && !savedOnDone) {
          ai.summary.updatedAt = new Date().toISOString();
          persistAiSession();
        }
      }
    }
  }

  function stopAiSummary() {
    const controller = state.ai.summary.controller;
    if (controller) {
      try { controller.abort(); } catch (error) { /* ignore */ }
    }
  }

  async function exportAiContent(format, title, content, kind) {
    const text = String(content || '').trim();
    if (!text) {
      toast('没有可导出的 AI 内容', 'warn', 2800);
      return null;
    }
    try {
      const result = await api('/api/ai/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format, title, content: text, kind, output_name: byId(kind === 'chat' ? 'aiChatOutputName' : 'aiSummaryOutputName').value }),
      });
      rememberFile(result);
      showResultModal(result);
      toast('AI 内容已导出', 'success', 2600);
      return result;
    } catch (error) {
      toast(error.message || 'AI 内容导出失败', 'error', 5500);
      return null;
    }
  }

  function aiDocStem() {
    const filename = state.reader.doc?.filename || 'document';
    return filename.replace(/\.pdf$/i, '') || 'document';
  }

  function scrollAiChatToBottom() {
    const scroll = byId('aiChatScroll');
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }

  function chatMessageMarkup(message, index) {
    const isUser = message.role === 'user';
    const avatar = isUser ? '你' : icon('sparkles');
    if (isUser) {
      return `
        <div class="ai-msg user" data-chat-index="${index}">
          <span class="ai-msg-avatar">${avatar}</span>
          <div class="ai-msg-body">${escapeHtml(message.content || '')}</div>
        </div>`;
    }
    const body = message.content
      ? renderMarkdownLite(message.content)
      : '<div class="ai-placeholder compact">正在思考并准备回答…</div>';
    const status = message.status && message.streaming
      ? `<div class="ai-msg-status">${escapeHtml(message.status)}</div>`
      : '';
    const error = message.error ? `<div class="ai-msg-error">${escapeHtml(message.error)}</div>` : '';
    return `
      <div class="ai-msg assistant${message.streaming ? ' is-streaming' : ''}" data-chat-index="${index}">
        <span class="ai-msg-avatar">${avatar}</span>
        <div class="ai-msg-body"><div class="ai-markdown">${body}</div>${status}${error}</div>
      </div>`;
  }

  function renderAiChatMessages(scroll = true) {
    const messages = state.ai.chat.messages;
    const container = byId('aiChatMessages');
    container.innerHTML = messages.length
      ? messages.map((message, index) => chatMessageMarkup(message, index)).join('')
      : `<div class="ai-placeholder">${AI_CHAT_PLACEHOLDER}</div>`;
    if (scroll) scrollAiChatToBottom();
  }

  async function sendAiChatMessage() {
    const doc = state.reader.doc;
    const ai = state.ai;
    if (!doc || ai.chat.busy) return;
    const input = byId('aiChatInput');
    const question = input.value.trim();
    if (!question) {
      toast('请输入要追问的问题', 'warn', 2600);
      input.focus();
      return;
    }
    if (!ensureAiConfigured()) return;
    const history = ai.chat.messages
      .filter((message) => (message.role === 'user' || message.role === 'assistant') && message.content && message.content.trim())
      .slice(-12)
      .map((message) => ({ role: message.role, content: message.content }));
    const controller = new AbortController();
    ai.chat.busy = true;
    ai.chat.controller = controller;
    input.value = '';
    const userMessage = { role: 'user', content: question };
    const assistantMessage = { role: 'assistant', content: '', streaming: true, error: '', status: '正在分析文档并定位相关页面…' };
    ai.chat.messages.push(userMessage, assistantMessage);
    renderAiChatMessages(true);
    byId('aiChatSendBtn').disabled = true;
    setHidden(byId('aiChatStopBtn'), false);
    const summaryContent = ai.summary.content && ai.summary.content.trim() ? ai.summary.content : '';

    try {
      await streamSseFetch(
        '/api/ai/chat',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            doc_id: doc.doc_id,
            question,
            history,
            summary: summaryContent || undefined,
          }),
        },
        (event) => {
          if (ai.chat.controller !== controller) return;
          if (event.type === 'status') {
            assistantMessage.status = event.message || '';
            renderAiChatMessages(true);
          } else if (event.type === 'delta') {
            assistantMessage.content += event.text || '';
            assistantMessage.status = '';
            renderAiChatMessages(true);
          } else if (event.type === 'done') {
            assistantMessage.content = event.content || assistantMessage.content;
            assistantMessage.streaming = false;
            assistantMessage.status = '';
            assistantMessage.error = '';
            renderAiChatMessages(true);
          } else if (event.type === 'error') {
            const error = new Error(event.message || 'AI 问答失败');
            error.code = event.code;
            throw error;
          }
        },
        controller.signal
      );
      if (ai.chat.controller !== controller) return;
      if (assistantMessage.streaming) {
        assistantMessage.streaming = false;
        assistantMessage.status = '';
        if (!assistantMessage.content) assistantMessage.error = 'AI 未返回回答内容，请重试。';
        renderAiChatMessages(true);
      }
    } catch (error) {
      if (ai.chat.controller !== controller) return;
      assistantMessage.streaming = false;
      assistantMessage.status = '';
      if (error && error.name === 'AbortError') {
        if (!assistantMessage.content) assistantMessage.content = '（已停止生成）';
      } else {
        const message = error.message || 'AI 问答失败';
        assistantMessage.error = message;
        toast(message, 'error', 6000);
      }
      renderAiChatMessages(true);
    } finally {
      if (ai.chat.controller === controller) {
        ai.chat.busy = false;
        ai.chat.controller = null;
        byId('aiChatSendBtn').disabled = false;
        setHidden(byId('aiChatStopBtn'), true);
        input.focus();
        const hasAssistantReply = ai.chat.messages.some((message) =>
          message.role === 'assistant' && typeof message.content === 'string' && message.content.trim());
        if (hasAssistantReply) persistAiSession();
      }
    }
  }

  function stopAiChat() {
    const controller = state.ai.chat.controller;
    if (controller) {
      try { controller.abort(); } catch (error) { /* ignore */ }
    }
  }

  function clearAiChat() {
    if (state.ai.chat.controller) {
      try { state.ai.chat.controller.abort(); } catch (error) { /* ignore */ }
    }
    state.ai.chat.messages = [];
    state.ai.chat.busy = false;
    state.ai.chat.controller = null;
    byId('aiChatSendBtn').disabled = false;
    setHidden(byId('aiChatStopBtn'), true);
    renderAiChatMessages(false);
    syncAiSessionAfterClear();
  }

  function buildAiChatTranscript() {
    const lines = [
      `# ${aiDocStem()} · AI 问答记录`,
      '',
      `> 文档：${state.reader.doc?.filename || '—'}`,
      `> 模型：${state.ai.settings?.provider_name || 'AI'} / ${state.ai.settings?.model || '—'}`,
      '',
    ];
    let questionIndex = 0;
    for (const message of state.ai.chat.messages) {
      if (!message.content || !message.content.trim()) continue;
      if (message.role === 'user') {
        questionIndex += 1;
        lines.push(`## 问题 ${questionIndex}`, '', message.content.trim(), '');
      } else if (message.role === 'assistant') {
        lines.push(`### 回答 ${questionIndex || 1}`, '', message.content.trim(), '');
      }
    }
    return lines.join('\n').trim() + '\n';
  }

  async function exportAiChat(format) {
    if (!state.ai.chat.messages.some((message) => message.content && message.content.trim() && message.role === 'assistant')) {
      toast('还没有可导出的问答记录', 'warn', 2800);
      return;
    }
    await exportAiContent(format, `${aiDocStem()}_AI问答记录`, buildAiChatTranscript(), 'chat');
  }

  function ocrConfidenceText(page) {
    return `${Math.round((Number(page.avg_confidence) || 0) * 1000) / 10}%`;
  }

  function ocrPageBlockHtml(page, scope) {
    const confidence = Math.round((Number(page.avg_confidence) || 0) * 1000) / 10;
    const tone = confidence >= 85 ? '' : confidence >= 65 ? ' is-medium' : ' is-low';
    const text = page.text || '（本页未识别到文字）';
    return `
      <article class="ocr-page-card">
        <div class="ocr-page-head">
          <span class="ocr-page-number">第 ${page.page} 页</span>
          <span class="ocr-page-stats">${Number(page.line_count) || 0} 行 · ${Number(page.char_count) || 0} 字符 · ${page.width}×${page.height}px</span>
          <span class="ocr-confidence-pill${tone}">置信度 ${confidence}%</span>
          <button class="btn btn-ghost ocr-page-copy" type="button" data-ocr-copy-page="${page.index}" data-ocr-copy-scope="${scope}">${icon('copy')}复制</button>
        </div>
        <div class="ocr-page-body${page.text ? '' : ' is-empty'}">${escapeHtml(text)}</div>
      </article>`;
  }

  function renderAiOcrResult() {
    const job = state.ai.ocr.job;
    if (!job) {
      byId('aiOcrResult').innerHTML = `<div class="ai-placeholder compact">${AI_OCR_PLACEHOLDER}</div>`;
      setHidden(byId('aiOcrResultActions'), true);
      return;
    }
    const confidence = job.confidence?.avg_confidence_percent != null
      ? job.confidence.avg_confidence_percent
      : Math.round((Number(job.confidence?.avg_confidence) || 0) * 1000) / 10;
    const summary = `<div class="ai-ocr-summary">共 ${job.page_count} 页 · 平均置信度 ${confidence}% · ${job.total_chars ?? 0} 字符</div>`;
    byId('aiOcrResult').innerHTML = summary + job.pages.map((page) => ocrPageBlockHtml(page, 'drawer')).join('');
    setHidden(byId('aiOcrResultActions'), false);
  }

  async function runReaderOcr(scope) {
    const doc = state.reader.doc;
    const ai = state.ai;
    if (!doc || ai.ocr.busy) return;
    const controller = new AbortController();
    ai.ocr.busy = true;
    ai.ocr.controller = controller;
    ai.ocr.job = null;
    setAiTab('ocr');
    byId('aiOcrCurrentBtn').disabled = true;
    byId('aiOcrFullBtn').disabled = true;
    setHidden(byId('aiOcrResultActions'), true);
    byId('aiOcrResult').innerHTML = `<div class="ai-placeholder compact">${scope === 'current' ? `正在识别第 ${state.reader.page} 页…` : '正在识别整份 PDF，页数较多时需要一些时间…'}</div>`;
    setAiStatus('aiOcrStatus', 'loading', scope === 'current' ? `正在准备识别第 ${state.reader.page} 页…` : '正在分析文档页数并准备本地 OCR…');
    const formData = new FormData();
    formData.append('doc_id', doc.doc_id);
    formData.append('page_range', scope === 'current' ? String(state.reader.page) : '');
    formData.append('dpi', '200');
    let receivedJob = null;
    try {
      await streamSseFetch(
        '/api/ocr/recognize/stream',
        { method: 'POST', body: formData },
        (event) => {
          if (ai.ocr.controller !== controller) return;
          if (event.type === 'progress') {
            setAiStatus('aiOcrStatus', 'loading', event.message || `正在识别第 ${event.current} / ${event.total} 页…`);
          } else if (event.type === 'result') {
            receivedJob = event;
          } else if (event.type === 'error') {
            const error = new Error(event.message || 'OCR 识别失败');
            error.code = event.code;
            throw error;
          }
        },
        controller.signal
      );
      if (ai.ocr.controller !== controller) return;
      if (!receivedJob) throw new Error('OCR 未返回识别结果');
      ai.ocr.job = receivedJob;
      renderAiOcrResult();
      const confidence = receivedJob.confidence?.avg_confidence_percent != null
        ? receivedJob.confidence.avg_confidence_percent
        : Math.round((Number(receivedJob.confidence?.avg_confidence) || 0) * 1000) / 10;
      setAiStatus('aiOcrStatus', 'success', `识别完成 · ${receivedJob.page_count} 页 · 平均置信度 ${confidence}%`);
      toast(`本地 OCR 完成，共识别 ${receivedJob.page_count} 页`, 'success', 3000);
    } catch (error) {
      if (ai.ocr.controller !== controller) return;
      if (error && error.name === 'AbortError') {
        setAiStatus('aiOcrStatus', 'success', '已停止识别');
        byId('aiOcrResult').innerHTML = `<div class="ai-placeholder compact">${AI_OCR_PLACEHOLDER}</div>`;
      } else {
        const message = error.message || 'OCR 识别失败';
        setAiStatus('aiOcrStatus', 'error', message);
        byId('aiOcrResult').innerHTML = `<div class="ai-placeholder compact">识别失败：${escapeHtml(message)}</div>`;
        toast(message, 'error', 5600);
      }
    } finally {
      if (ai.ocr.controller === controller) {
        ai.ocr.busy = false;
        ai.ocr.controller = null;
        byId('aiOcrCurrentBtn').disabled = false;
        byId('aiOcrFullBtn').disabled = false;
      }
    }
  }

  function initAi() {
    byId('aiSettingsBtn').addEventListener('click', openAiSettingsModal);
    byId('aiDrawerSettingsBtn').addEventListener('click', openAiSettingsModal);
    byId('aiBannerSettingsBtn').addEventListener('click', openAiSettingsModal);
    byId('aiDrawerToggle').addEventListener('click', () => setAiDrawer(!state.ai.open));
    byId('aiDrawerCloseBtn').addEventListener('click', () => setAiDrawer(false));
    $$('.ai-tab').forEach((button) => button.addEventListener('click', () => setAiTab(button.dataset.aiTab)));

    byId('aiSummarizeBtn').addEventListener('click', startAiSummary);
    byId('aiSummaryStopBtn').addEventListener('click', stopAiSummary);
    byId('aiSummaryCopyBtn').addEventListener('click', () => copyTextToClipboard(state.ai.summary.content, 'AI 总结已复制'));
    byId('aiSummaryExportMdBtn').addEventListener('click', () => {
      exportAiContent('md', `${aiDocStem()}_${state.ai.summary.modeLabel}_AI总结`, state.ai.summary.content, 'summary');
    });
    byId('aiSummaryExportDocxBtn').addEventListener('click', () => {
      exportAiContent('docx', `${aiDocStem()}_${state.ai.summary.modeLabel}_AI总结`, state.ai.summary.content, 'summary');
    });

    byId('aiChatSendBtn').addEventListener('click', sendAiChatMessage);
    byId('aiChatStopBtn').addEventListener('click', stopAiChat);
    byId('aiChatClearBtn').addEventListener('click', clearAiChat);
    byId('aiChatExportMdBtn').addEventListener('click', () => exportAiChat('md'));
    byId('aiChatExportDocxBtn').addEventListener('click', () => exportAiChat('docx'));
    byId('aiChatInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendAiChatMessage();
      }
    });

    byId('aiOcrCurrentBtn').addEventListener('click', () => runReaderOcr('current'));
    byId('aiOcrFullBtn').addEventListener('click', () => runReaderOcr('full'));
    byId('aiOcrCopyBtn').addEventListener('click', () => {
      const job = state.ai.ocr.job;
      if (job) copyTextToClipboard(job.text || '', 'OCR 全部文字已复制');
      else toast('还没有可复制的 OCR 结果', 'warn', 2500);
    });
    byId('aiOcrExportTxtBtn').addEventListener('click', () => {
      const job = state.ai.ocr.job;
      if (job) exportOcrJob(job, 'txt', { modal: true, button: byId('aiOcrExportTxtBtn') });
    });
    byId('aiOcrExportMdBtn').addEventListener('click', () => {
      const job = state.ai.ocr.job;
      if (job) exportOcrJob(job, 'md', { modal: true, button: byId('aiOcrExportMdBtn') });
    });
    byId('aiOcrExportDocxBtn').addEventListener('click', () => {
      const job = state.ai.ocr.job;
      if (job) exportOcrJob(job, 'docx', { modal: true, button: byId('aiOcrExportDocxBtn') });
    });
    byId('aiOcrPdfBtn').addEventListener('click', () => {
      const job = state.ai.ocr.job;
      if (job) generateSearchablePdf(job.job_id, { modal: true, button: byId('aiOcrPdfBtn') });
    });

    byId('aiHistoryRefreshBtn').addEventListener('click', () => loadAiSessions(true));
    byId('aiHistoryList').addEventListener('click', (event) => {
      const button = event.target.closest('[data-ai-session-action]');
      if (!button) return;
      const item = button.closest('[data-ai-session-key]');
      const key = item && item.dataset.aiSessionKey;
      if (!key) return;
      const action = button.dataset.aiSessionAction;
      if (action === 'load') loadAiSessionByKey(key);
      else if (action === 'export') exportAiSessionByKey(key);
      else if (action === 'delete') deleteAiSessionByKey(key);
    });

    window.addEventListener('beforeunload', () => {
      for (const controller of [state.ai.summary.controller, state.ai.chat.controller, state.ai.ocr.controller]) {
        if (controller) {
          try { controller.abort(); } catch (error) { /* ignore */ }
        }
      }
    });
    resetReaderAiForNewDoc();
    syncAiSettingsUi();
    loadAiSessions(false);
  }

  /* ------------------------------------------------------------------------
     OCR 识别页
     ------------------------------------------------------------------------ */

  function ocrFilesAreImages(files) {
    return Array.isArray(files) && files.length > 0 && files.every((file) => IMAGE_EXT_SET.has(getExtension(file.name)));
  }

  function setOcrProgress(visible, title = '', text = '', percent = 0) {
    const panel = byId('ocrProgress');
    if (!visible) {
      setHidden(panel, true);
      return;
    }
    setHidden(panel, false);
    if (title) byId('ocrProgressTitle').textContent = title;
    if (text) byId('ocrProgressText').textContent = text;
    const value = clamp(Number(percent) || 0, 0, 100);
    byId('ocrProgressPercent').textContent = `${Math.round(value)}%`;
    byId('ocrProgressBar').style.width = `${value}%`;
  }

  function resetOcrResults() {
    state.ocr.job = null;
    state.ocr.pdfResult = null;
    setHidden(byId('ocrResultArea'), true);
    setHidden(byId('ocrProgress'), true);
    byId('ocrExportResult').innerHTML = '';
    byId('ocrPdfResult').innerHTML = '';
    byId('ocrPages').innerHTML = '';
    byId('ocrResultActions').innerHTML = '';
  }

  function renderOcrFileList() {
    const files = state.ocr.files;
    const list = byId('ocrFileList');
    setHidden(list, !files.length);
    list.innerHTML = files.map((file, index) => {
      const ext = getExtension(file.name);
      const isPdf = ext === 'pdf';
      const note = isPdf ? 'PDF 文档 · 按页识别' : `${ext.toUpperCase()} 图片 · 第 ${index + 1} 页`;
      return `
        <div class="ocr-file-item">
          <span class="ocr-file-item-icon${isPdf ? ' is-pdf' : ''}">${icon(isPdf ? 'reader' : 'image')}</span>
          <span class="ocr-file-item-copy">
            <b title="${escapeAttr(file.name)}">${escapeHtml(file.name)}</b>
            <small>${escapeHtml(note)} · ${formatBytes(file.size)}</small>
          </span>
          <button class="icon-btn icon-btn-sm" type="button" data-ocr-remove="${index}" title="移除文件" aria-label="移除 ${escapeAttr(file.name)}">${icon('x')}</button>
        </div>`;
    }).join('');
  }

  function updateOcrRunButton() {
    if (state.ocr.busy) return;
    const button = byId('ocrRunBtn');
    button.disabled = !state.ocr.files.length;
    byId('ocrRunLabel').textContent = state.ocr.mode === 'searchable' ? '生成可搜索双层 PDF' : '开始识别';
  }

  function setOcrMode(mode) {
    if (state.ocr.busy) {
      toast('正在识别，请等待当前任务完成后再切换模式', 'warn', 2800);
      return;
    }
    const target = mode === 'searchable' ? 'searchable' : 'text';
    state.ocr.mode = target;
    $$('[data-ocr-mode]').forEach((tab) => {
      const active = tab.dataset.ocrMode === target;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (target === 'searchable') {
      byId('ocrModeHintTitle').textContent = '生成可搜索双层 PDF：保留外观 + 隐藏文字层';
      byId('ocrModeHintText').textContent = '识别完成后自动生成 PDF：原始扫描页完整保留，在识别框位置写入不可见文字层；输出可在阅读器中搜索中文 / 英文、复制文字并下载。';
    } else {
      byId('ocrModeHintTitle').textContent = '提取文字：可预览、复制与导出';
      byId('ocrModeHintText').textContent = '识别完成后按页显示文本与置信度；可复制全部或单页文本，导出 TXT / Markdown / Word，并记入转换记录。也可在结果中继续生成双层 PDF。';
    }
    updateOcrRunButton();
  }

  function selectOcrFiles(rawFiles, { append = false } = {}) {
    if (state.ocr.busy) {
      toast('正在识别，请等待当前任务完成后再更换文件', 'warn', 2800);
      return;
    }
    const incoming = Array.from(rawFiles || []).filter(Boolean);
    if (!incoming.length) return;
    let candidate = incoming;
    if (append && ocrFilesAreImages(state.ocr.files) && ocrFilesAreImages(incoming)) {
      candidate = [...state.ocr.files, ...incoming];
    }
    const extensions = candidate.map((file) => getExtension(file.name));
    if (extensions.every((ext) => ext === 'pdf')) {
      if (candidate.length !== 1) {
        toast('OCR 一次仅支持一个 PDF 文件', 'warn', 3400);
        return;
      }
    } else if (extensions.every((ext) => IMAGE_EXT_SET.has(ext))) {
      if (candidate.length > 80) {
        toast('一次最多添加 80 张图片，请分批识别', 'warn', 3800);
        return;
      }
    } else {
      toast('请选择一个扫描版 PDF，或多张图片（不要混合 PDF 与图片）', 'warn', 4200);
      return;
    }
    state.ocr.files = candidate;
    resetOcrResults();
    renderOcrFileList();
    updateOcrRunButton();
  }

  function renderOcrResult(job) {
    state.ocr.job = job;
    state.ocr.pdfResult = null;
    byId('ocrExportResult').innerHTML = '';
    byId('ocrPdfResult').innerHTML = '';
    const confidence = job.confidence?.avg_confidence_percent != null
      ? job.confidence.avg_confidence_percent
      : Math.round((Number(job.confidence?.avg_confidence) || 0) * 1000) / 10;
    const sourceType = job.source_type === 'pdf' ? 'PDF 文档' : `${(job.source_names || []).length} 张图片`;
    byId('ocrResultTitle').textContent = 'OCR 识别完成';
    byId('ocrResultMeta').textContent =
      `${sourceType} · ${job.page_count} 页 · 平均置信度 ${confidence}% · ${job.total_chars ?? 0} 字符 · ${job.dpi} DPI`;
    const actionButton = (action, label, iconName, extra = '') =>
      `<button class="btn btn-ghost btn-sm" type="button" data-ocr-action="${action}" ${extra}>${icon(iconName)}<span>${label}</span></button>`;
    byId('ocrResultActions').innerHTML = [
      `<button class="btn btn-primary btn-sm" type="button" data-ocr-action="copy">${icon('copy')}<span>复制全文</span></button>`,
      actionButton('export', '导出 TXT', 'file', 'data-ocr-format="txt"'),
      actionButton('export', '导出 Markdown', 'file', 'data-ocr-format="md"'),
      actionButton('export', '导出 Word', 'word', 'data-ocr-format="docx"'),
      `<button class="btn btn-ai btn-sm" type="button" data-ocr-action="pdf">${icon('reader')}<span>生成可搜索双层 PDF</span></button>`,
    ].join('');
    byId('ocrPagesSummary').textContent = `共 ${job.page_count} 页，${job.confidence?.total_lines ?? 0} 行文本，${job.total_chars ?? 0} 个字符`;
    byId('ocrPages').innerHTML = job.pages.map((page) => ocrPageBlockHtml(page, 'page')).join('');
    setHidden(byId('ocrResultArea'), false);
  }

  async function exportOcrJob(job, format, { modal = false, button = null } = {}) {
    if (!job || !job.job_id) return null;
    if (button) button.disabled = true;
    try {
      const result = await api('/api/ocr/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_id: job.job_id, format, output_name: byId(modal ? 'aiOcrOutputName' : 'ocrOutputName').value }),
      });
      rememberFile(result);
      if (modal) {
        showResultModal(result);
        toast(`OCR 文本已导出为 ${format.toUpperCase()}`, 'success', 2800);
      } else {
        byId('ocrExportResult').innerHTML = resultCardMarkup(result);
        toast(`OCR 结果已导出为 ${format.toUpperCase()}`, 'success', 3000);
      }
      return result;
    } catch (error) {
      toast(error.message || 'OCR 结果导出失败', 'error', 5600);
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function generateSearchablePdf(jobId, { modal = false, button = null } = {}) {
    if (!jobId) return null;
    if (button) button.disabled = true;
    try {
      const result = await api('/api/ocr/searchable-pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_id: jobId, output_name: byId(modal ? 'aiOcrOutputName' : 'ocrOutputName').value }),
      });
      rememberFile(result);
      if (modal) {
        showResultModal(result);
        toast('可搜索双层 PDF 已生成', 'success', 3000);
      } else {
        state.ocr.pdfResult = result;
        byId('ocrPdfResult').innerHTML = resultCardMarkup(result);
        byId('ocrResultTitle').textContent = '可搜索双层 PDF 已生成';
        toast('可搜索双层 PDF 已生成，可直接在阅读器中打开', 'success', 3400);
      }
      return result;
    } catch (error) {
      toast(error.message || '生成可搜索双层 PDF 失败', 'error', 6000);
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function runOcrPage() {
    const files = state.ocr.files;
    if (!files.length || state.ocr.busy) {
      if (!files.length) toast('请先选择一个扫描 PDF 或多张图片', 'warn', 2800);
      return;
    }
    const mode = state.ocr.mode;
    const isPdf = getExtension(files[0].name) === 'pdf';
    const dpiInput = $('input[name="ocrDpi"]:checked');
    const dpi = dpiInput ? dpiInput.value : '200';
    const formData = new FormData();
    files.forEach((file) => formData.append('files', file, file.name));
    formData.append('dpi', dpi);
    if (isPdf) formData.append('page_range', byId('ocrPageRange').value.trim());
    state.ocr.busy = true;
    state.ocr.job = null;
    state.ocr.pdfResult = null;
    resetOcrResults();
    byId('ocrRunBtn').disabled = true;
    byId('ocrRunLabel').textContent = mode === 'searchable' ? '正在识别并生成双层 PDF…' : '正在识别文字…';
    setOcrProgress(true, '正在准备本地 OCR', '正在载入页面并初始化 RapidOCR（首次识别会自动加载模型）…', 4);
    let receivedJob = null;
    let streamedPages = 0;
    let totalPages = files.length;
    try {
      await streamSseFetch(
        '/api/ocr/recognize/stream',
        { method: 'POST', body: formData },
        (event) => {
          if (!state.ocr.busy) return;
          if (event.type === 'progress') {
            streamedPages = Number(event.current) || streamedPages + 1;
            totalPages = Number(event.total) || totalPages;
            const percent = totalPages ? clamp(Math.round((streamedPages / totalPages) * 92) + 4, 5, 96) : 10;
            setOcrProgress(true, mode === 'searchable' ? '正在识别页面文字' : '正在识别文字', event.message || '正在识别…', percent);
          } else if (event.type === 'result') {
            receivedJob = event;
            setOcrProgress(true, '正在整理识别结果', `已识别 ${event.page_count || totalPages} 页，正在生成预览与置信度统计…`, 97);
          } else if (event.type === 'error') {
            const error = new Error(event.message || 'OCR 识别失败');
            error.code = event.code;
            throw error;
          }
        }
      );
      if (!receivedJob) throw new Error('OCR 未返回识别结果');
      renderOcrResult(receivedJob);
      setOcrProgress(true, '识别完成', `共识别 ${receivedJob.page_count} 页，平均置信度 ${receivedJob.confidence?.avg_confidence_percent ?? '—'}%`, 100);
      if (mode === 'searchable') {
        setOcrProgress(true, '正在生成可搜索双层 PDF', '正在嵌入不可见中英文文字层并优化字体体积，请稍候…', 96);
        await generateSearchablePdf(receivedJob.job_id, { modal: false });
      } else {
        toast(`OCR 识别完成，共 ${receivedJob.page_count} 页`, 'success', 3200);
      }
    } catch (error) {
      const message = error.message || 'OCR 识别失败';
      toast(message, 'error', 6200);
      if (!receivedJob) {
        byId('ocrResultTitle').textContent = 'OCR 识别未完成';
        setHidden(byId('ocrResultArea'), true);
      }
    } finally {
      state.ocr.busy = false;
      setOcrProgress(false);
      updateOcrRunButton();
    }
  }

  function initOcrPage() {
    const chooseOcrFiles = () => pickFile({
      accept: ['.pdf', ...IMAGE_EXTS.map((ext) => `.${ext}`)].join(','),
      multiple: true,
      onPick: (picked) => {
        const files = Array.isArray(picked) ? picked : [picked];
        const append = ocrFilesAreImages(state.ocr.files) && ocrFilesAreImages(files);
        selectOcrFiles(files, { append });
      },
    });
    bindDropzone(byId('ocrDropzone'), {
      onChoose: chooseOcrFiles,
      onFiles: (files) => {
        const append = ocrFilesAreImages(state.ocr.files) && ocrFilesAreImages(files);
        selectOcrFiles(files, { append });
      },
    });
    byId('ocrFileList').addEventListener('click', (event) => {
      const button = event.target.closest('[data-ocr-remove]');
      if (!button || state.ocr.busy) return;
      const index = Number(button.dataset.ocrRemove);
      if (!Number.isInteger(index) || index < 0 || index >= state.ocr.files.length) return;
      state.ocr.files.splice(index, 1);
      resetOcrResults();
      renderOcrFileList();
      updateOcrRunButton();
    });
    $$('[data-ocr-mode]').forEach((tab) => tab.addEventListener('click', () => setOcrMode(tab.dataset.ocrMode)));
    byId('ocrRunBtn').addEventListener('click', runOcrPage);
    byId('ocrResultActions').addEventListener('click', async (event) => {
      const button = event.target.closest('[data-ocr-action]');
      if (!button || !state.ocr.job) return;
      const action = button.dataset.ocrAction;
      if (action === 'copy') {
        await copyTextToClipboard(state.ocr.job.text || '', 'OCR 全文已复制');
      } else if (action === 'export') {
        await exportOcrJob(state.ocr.job, button.dataset.ocrFormat || 'txt', { modal: false, button });
      } else if (action === 'pdf') {
        await generateSearchablePdf(state.ocr.job.job_id, { modal: false, button });
      }
    });
    byId('ocrPageRange').addEventListener('input', () => {
      if (state.ocr.job) {
        /* 页码范围变化后旧任务仍可导出；下一次识别前不强制清空结果。 */
      }
    });
    setOcrMode('text');
    renderOcrFileList();
    updateOcrRunButton();
  }

  /* ------------------------------------------------------------------------
     全局事件与初始化
     ------------------------------------------------------------------------ */

  function trapModalFocus(event) {
    if (event.key !== 'Tab') return;
    const modal = $('.modal');
    if (!modal || byId('modalBackdrop').classList.contains('hidden')) return;
    const focusable = $$('button, [href], input, select, textarea, iframe, [tabindex]:not([tabindex="-1"])', modal)
      .filter((element) => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  function handleKeyboard(event) {
    if (onboardingIsOpen()) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeOnboarding();
        return;
      }
      if (event.key === 'Tab') {
        trapOnboardingFocus(event);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const steps = onboardingStepNodes();
        const total = steps.length;
        if (!total) return;
        const onStepDot = Boolean(event.target && event.target.closest && event.target.closest('.onboarding-step-btn'));
        const nextStep = clamp(onboardingStep + (event.key === 'ArrowRight' ? 1 : -1), 0, total - 1);
        setOnboardingStep(nextStep, { focusDot: onStepDot });
        return;
      }
      return;
    }
    if (event.key === 'Escape') {
      if (!byId('modalBackdrop').classList.contains('hidden')) {
        event.preventDefault();
        closeModal();
        return;
      }
      if (!byId('busyOverlay').classList.contains('hidden')) return;
    }
    trapModalFocus(event);
    if (isTypingTarget(event.target)) return;
    if (!byId('modalBackdrop').classList.contains('hidden') || !byId('busyOverlay').classList.contains('hidden')) return;
    if (state.page !== 'reader' || !state.reader.doc) return;
    const reader = state.reader;
    const ctrl = event.ctrlKey || event.metaKey;
    if (ctrl && (event.key === '+' || event.key === '=')) {
      event.preventDefault();
      zoomBy(1.15);
    } else if (ctrl && event.key === '-') {
      event.preventDefault();
      zoomBy(1 / 1.15);
    } else if (ctrl && event.key === '0') {
      event.preventDefault();
      resetZoom();
    } else if (!ctrl && !event.altKey) {
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        goToPage(reader.page - 1);
      } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        goToPage(reader.page + 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        goToPage(1);
      } else if (event.key === 'End') {
        event.preventDefault();
        goToPage(reader.doc.page_count);
      }
    }
  }

  /* ------------------------------------------------------------------------
     GitHub 自动更新（关于软件页）
     ------------------------------------------------------------------------ */

  function updateElements() {
    return {
      autoCheck: byId('updateAutoCheck'),
      checkBtn: byId('updateCheckBtn'),
      version: byId('updateVersion'),
      badge: byId('updateBadge'),
      badgeText: byId('updateBadgeText'),
      lastChecked: byId('updateLastChecked'),
      result: byId('updateResult'),
      dot: byId('navUpdateDot'),
    };
  }

  function setUpdateDot(visible) {
    const els = updateElements();
    setHidden(els.dot, !visible);
    const aboutNav = document.querySelector('.nav-item[data-page="about"]');
    if (aboutNav) {
      if (visible) aboutNav.dataset.updateAvailable = '1';
      else delete aboutNav.dataset.updateAvailable;
      aboutNav.title = visible ? '发现新版本，点击查看' : '';
    }
  }

  function updateExternalLink(url, label = '在浏览器查看') {
    const value = String(url || '').trim();
    if (!/^https:\/\/(?:www\.)?github\.com\//i.test(value)) return '';
    return `<a class="btn btn-ghost btn-sm update-external-link" href="${escapeAttr(value)}" target="_blank" rel="noopener noreferrer" data-update-url="${escapeAttr(value)}">${icon('external')}<span>${escapeHtml(label)}</span></a>`;
  }

  function fillUpdatePreferences(settings) {
    const els = updateElements();
    if (!els.autoCheck) return;
    els.autoCheck.checked = Boolean(settings && settings.auto_check);
    els.autoCheck.disabled = false;
  }

  function syncUpdateHeader() {
    const els = updateElements();
    const settings = state.update.settings;
    if (!settings || !els.version) return;
    const currentVersion = String(settings.current_version || settings.app_version || '').replace(/^v/i, '');
    els.version.textContent = `当前版本 v${currentVersion}`;

    const candidate = state.update.lastResult || settings.last_result;
    const last = candidate && typeof candidate === 'object' ? candidate : null;

    let status = 'idle';
    let label = '待检查';
    if (last) {
      const available = Boolean(last.update_available || last.has_update || last.status === 'update_available');
      if (available) {
        status = 'available';
        label = '发现新版本';
      } else if (last.status === 'up_to_date' || last.update_available === false) {
        status = 'current';
        label = '已是最新';
      }
    }
    if (els.badge) els.badge.className = `update-badge is-${status}`;
    if (els.badgeText) els.badgeText.textContent = label;
    if (els.lastChecked) {
      const checkedAt = (last && last.checked_at) || settings.last_checked_at || '';
      els.lastChecked.textContent = checkedAt ? `上次检查：${formatDate(checkedAt)}` : '上次检查：尚未检查';
    }
    setUpdateDot(status === 'available');
  }

  function renderUpdateNotice(kind, title, text, extrasHtml = '') {
    const els = updateElements();
    if (!els.result) return;
    const variant = kind === 'error' ? ' is-error' : kind === 'success' ? ' is-success' : '';
    els.result.className = `update-result${variant}`;
    els.result.innerHTML = `
      <div class="update-result-head">
        <span class="update-result-icon">${icon(kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'info')}</span>
        <div class="update-result-copy">
          <b>${escapeHtml(title)}</b>
          <span class="update-result-meta">${escapeHtml(text)}</span>
        </div>
      </div>
      ${extrasHtml || ''}`;
  }

  function renderUpdateFromSettings() {
    const els = updateElements();
    if (!els.result) return;
    const last = state.update.settings && state.update.settings.last_result;
    if (!last || typeof last !== 'object' || !(last.update_available || last.has_update || last.status === 'update_available')) {
      els.result.className = 'update-result hidden';
      els.result.innerHTML = '';
      return;
    }
    renderUpdateCheckResult(last);
  }

  function renderUpdateCheckResult(result) {
    const els = updateElements();
    if (!els.result || !result) return;
    state.update.lastResult = result;
    if (!result.update_available) {
      const versionText = result.latest_version || result.latest_version_number
        || (result.latest_commit_short ? `提交 ${result.latest_commit_short}` : '');
      els.result.className = 'update-result is-success';
      els.result.innerHTML = `
        <div class="update-result-head">
          <span class="update-result-icon">${icon('check')}</span>
          <div class="update-result-copy">
            <b>当前已是最新版本</b>
            <span class="update-result-meta">当前 v${escapeHtml(result.current_version || '')}${versionText ? ` · 最新 ${escapeHtml(versionText)}` : ''} · 检查时间 ${escapeHtml(formatDate(result.checked_at))}</span>
          </div>
        </div>
        <p class="update-result-text">${escapeHtml(result.message || '没有发现可用的新版本。')}</p>`;
      syncUpdateHeader();
      return;
    }
    const isCommit = result.source === 'commit';
    const frozen = Boolean(result.frozen || (state.update.settings && state.update.settings.frozen));
    const commitShort = result.latest_commit_short || String(result.latest_commit || result.target_commit || '').slice(0, 7);
    const heading = isCommit
      ? `发现新的源码提交 ${escapeHtml(commitShort || '')}`
      : `发现新版本 ${escapeHtml(result.latest_version || result.latest_version_number || '')}`;
    const metaParts = [];
    if (result.latest_name) metaParts.push(escapeHtml(result.latest_name));
    if (result.published_at) metaParts.push(`发布时间 ${escapeHtml(formatDate(result.published_at))}`);
    if (result.current_version) metaParts.push(`当前 v${escapeHtml(result.current_version)}`);
    if (isCommit && result.local_commit) metaParts.push(`本地 ${escapeHtml(result.local_commit)}`);
    const notes = String(result.notes || '').trim();
    const notesHtml = notes
      ? `<div class="update-notes"><div class="update-notes-title">${icon('file')}<span>更新说明</span></div><pre class="update-notes-body">${escapeHtml(notes.length > 12000 ? `${notes.slice(0, 12000)}\n…（已截断，完整内容请在浏览器查看）` : notes)}</pre></div>`
      : '<div class="update-notes"><span class="update-notes-empty">该版本没有填写更新说明。</span></div>';
    const asset = result.preferred_asset;
    const actions = [];
    if (!frozen || (asset && result.can_apply !== false)) {
      actions.push(`<button class="btn btn-primary btn-sm" id="updateApplyBtn" type="button">${icon(frozen ? 'download' : 'refresh')}<span>${frozen ? '下载安装包' : '一键更新'}</span></button>`);
    }
    if (!isCommit && asset && !frozen) {
      const assetLabel = '下载安装包 (.' + asset.kind + ')';
      actions.push(`<button class="btn btn-ghost btn-sm" id="updateInstallerBtn" type="button">${icon('download')}<span>${escapeHtml(assetLabel)}</span></button>`);
    }
    const external = updateExternalLink(result.html_url, isCommit ? '前往 GitHub 查看提交' : '前往 GitHub 发布页');
    if (external) actions.push(external);
    els.result.className = 'update-result is-available';
    els.result.innerHTML = `
      <div class="update-result-head">
        <span class="update-result-icon">${icon('download')}</span>
        <div class="update-result-copy">
          <b>${heading}</b>
          <span class="update-result-meta">${metaParts.join(' · ')}</span>
        </div>
      </div>
      ${frozen && !asset ? escapeHtml(result.message) : ''}
      ${notesHtml}
      <div class="update-result-actions">${actions.join('')}</div>`;
    const applyBtn = byId('updateApplyBtn');
    if (applyBtn) applyBtn.addEventListener('click', () => runUpdateApply(applyBtn, 'auto'));
    const installerBtn = byId('updateInstallerBtn');
    if (installerBtn) installerBtn.addEventListener('click', () => runUpdateApply(installerBtn, 'installer'));
    syncUpdateHeader();
  }

  function renderApplyResult(result) {
    const els = updateElements();
    if (!els.result || !result) return;
    if (result.mode === 'installer') {
      els.result.className = 'update-result is-success';
      els.result.innerHTML = `
        <div class="update-result-head">
          <span class="update-result-icon">${icon('check')}</span>
          <div class="update-result-copy">
            <b>安装包已下载${result.latest_version || result.target_version ? `：${escapeHtml(result.latest_version || result.target_version)}` : ''}</b>
            <span class="update-result-meta">${escapeHtml(result.installer_name || '')}</span>
          </div>
        </div>
        <p class="update-result-text">${escapeHtml(result.message || '请打开所在目录运行安装程序完成更新。')}</p>
        <code class="update-result-path">${escapeHtml(result.installer_path || '')}</code>
        <div class="update-result-actions">
          <button class="btn btn-primary btn-sm" id="updateRevealBtn" type="button">${icon('folder')}<span>打开所在目录</span></button>
          ${updateExternalLink(result.html_url, '前往 GitHub 发布页')}
        </div>`;
      const revealBtn = byId('updateRevealBtn');
      if (revealBtn) revealBtn.addEventListener('click', () => openUpdateReveal(revealBtn));
      return;
    }
    const fileCount = Number(result.files_updated) || 0;
    const versionText = result.target_version ? `：v${String(result.target_version).replace(/^v/i, '')}` : '';
    const metaParts = [`已更新 ${fileCount} 个源码文件`];
    if (result.commit_short) metaParts.push(`提交 ${escapeHtml(result.commit_short)}`);
    if (result.dependencies_changed) metaParts.push('requirements.txt 有变更');
    els.result.className = 'update-result is-success';
    els.result.innerHTML = `
      <div class="update-result-head">
        <span class="update-result-icon">${icon('check')}</span>
        <div class="update-result-copy">
          <b>更新已应用${escapeHtml(versionText)}</b>
          <span class="update-result-meta">${metaParts.join(' · ')}</span>
        </div>
      </div>
      <p class="update-result-text">${escapeHtml(result.message || '更新已完成，请重启软件后生效。')}</p>
      <div class="update-restart-hint${result.dependencies_changed ? ' is-dependency' : ''}">
        ${icon(result.dependencies_changed ? 'alert' : 'info')}
        <span>${escapeHtml(result.restart_hint || '请关闭并重新运行 run.bat 以重启软件生效。')}</span>
      </div>`;
  }

  function syncUpdateAboutView() {
    if (!state.update.settings) return;
    syncUpdateHeader();
    if (state.update.lastResult) renderUpdateCheckResult(state.update.lastResult);
    else renderUpdateFromSettings();
  }

  function scrollUpdateResultIntoView() {
    if (state.page !== 'about') return;
    const els = updateElements();
    if (!els.result || els.result.classList.contains('hidden')) return;
    window.requestAnimationFrame(() => {
      if (state.page !== 'about') return;
      els.result.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }

  async function loadUpdateSettings({ showError = false, fillForm = true } = {}) {
    try {
      const settings = await api('/api/update/settings');
      state.update.settings = settings;
      if (fillForm) fillUpdatePreferences(settings);
      if (state.page === 'about') syncUpdateAboutView();
      else syncUpdateHeader();
      // 只在页面首次加载设置时评估“启动时自动检查”，避免保存/应用更新后重复触发
      if (fillForm && !state.update.autoCheckStarted) {
        state.update.autoCheckStarted = true;
        if (settings.auto_check) {
          window.setTimeout(() => {
            runUpdateCheck({ silent: true }).catch(() => {});
          }, 0);
        }
      }
      return settings;
    } catch (error) {
      if (showError) toast(error.message || '读取更新设置失败', 'error', 4500);
      return null;
    }
  }

  async function runUpdateCheck({ silent = false } = {}) {
    if (state.update.checking) {
      if (!silent) toast('正在检查更新，请稍候…', 'warn', 2200);
      return null;
    }
    const els = updateElements();
    if (!silent) {
      beginButtonBusy(els.checkBtn, '正在检查…');
    }
    state.update.checking = true;
    try {
      // 不再提交仓库 / 渠道 / 分支 / Token 草稿；后端使用内置官方仓库与已保存设置。
      const result = await api('/api/update/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      state.update.lastResult = result;
      state.update.lastError = '';
      if (!silent || state.page === 'about') renderUpdateCheckResult(result);
      try {
        state.update.settings = await api('/api/update/settings');
      } catch (error) {
        /* 刷新设置失败时保留上一次的配置，不影响本次检查结果展示 */
      }
      syncUpdateHeader();
      if (result.update_available) setUpdateDot(true);
      if (!silent) {
        toast(result.message || (result.update_available ? '发现新版本' : '当前已是最新版本'), 'success', 3600);
        scrollUpdateResultIntoView();
      }
      return result;
    } catch (error) {
      const message = error.message || '检查更新失败，请稍后重试';
      state.update.lastError = message;
      if (!silent) {
        state.update.lastResult = null;
        renderUpdateNotice('error', '检查更新失败', message);
        syncUpdateHeader();
        toast(message, 'error', 5200);
        scrollUpdateResultIntoView();
      }
      return null;
    } finally {
      state.update.checking = false;
      if (!silent) endButtonBusy(els.checkBtn);
    }
  }

  async function saveUpdateAutoCheck(checked) {
    const els = updateElements();
    if (state.update.saving) {
      if (els.autoCheck) els.autoCheck.checked = Boolean(state.update.settings && state.update.settings.auto_check);
      return;
    }
    const previous = Boolean(state.update.settings && state.update.settings.auto_check);
    state.update.saving = true;
    if (els.autoCheck) {
      els.autoCheck.disabled = true;
      els.autoCheck.setAttribute('aria-busy', 'true');
    }
    try {
      const updated = await api('/api/update/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto_check: Boolean(checked) }),
      });
      state.update.settings = updated;
      if (els.autoCheck) els.autoCheck.checked = Boolean(updated.auto_check);
      syncUpdateHeader();
      toast(updated.auto_check ? '已开启启动时自动检查更新' : '已关闭启动时自动检查更新', 'success', 2400);
    } catch (error) {
      if (els.autoCheck) els.autoCheck.checked = previous;
      toast(error.message || '保存自动检查设置失败', 'error', 4600);
    } finally {
      state.update.saving = false;
      if (els.autoCheck) {
        els.autoCheck.disabled = false;
        els.autoCheck.removeAttribute('aria-busy');
      }
    }
  }

  async function runUpdateApply(button, mode) {
    if (state.update.applying) return;
    const payload = { mode };
    state.update.applying = true;
    beginButtonBusy(button, mode === 'installer' ? '正在下载安装包…' : '正在更新…');
    setBusy(true, mode === 'installer' ? '正在下载安装包' : '正在下载并应用更新', '正在从 GitHub 获取更新内容，请保持网络连接，不要关闭软件…');
    try {
      const result = await api('/api/update/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setBusy(false);
      state.update.lastResult = null;
      if (result.mode !== 'installer') await loadUpdateSettings({ fillForm: false });
      renderApplyResult(result);
      syncUpdateHeader();
      scrollUpdateResultIntoView();
      if (result.mode === 'installer') toast('安装包已下载完成', 'success', 4200);
      else if (result.dependencies_changed) toast('更新已应用，请重新运行 run.bat 同步依赖并重启', 'success', 5200);
      else toast('更新已应用，请重启软件生效', 'success', 5200);
    } catch (error) {
      setBusy(false);
      state.update.lastResult = null;
      state.update.lastError = error.message || '更新失败，请稍后重试';
      renderUpdateNotice('error', '更新未完成', state.update.lastError);
      syncUpdateHeader();
      toast(state.update.lastError, 'error', 5200);
      scrollUpdateResultIntoView();
    } finally {
      state.update.applying = false;
      if (button && button.isConnected) endButtonBusy(button);
    }
  }

  async function openUpdateReveal(button) {
    beginButtonBusy(button, '正在打开…');
    try {
      await api('/api/update/reveal', { method: 'POST' });
      endButtonBusy(button);
    } catch (error) {
      endButtonBusy(button);
      toast(error.message || '无法打开所在目录', 'error', 4200);
    }
  }

  async function openUpdateExternal(url) {
    const value = String(url || '').trim();
    if (!/^https:\/\/(?:www\.)?github\.com\//i.test(value)) {
      toast('已阻止打开不安全的链接', 'error', 3200);
      return;
    }
    try {
      await api('/api/update/open-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: value }),
      });
      toast('已在系统浏览器中打开', 'success', 2400);
    } catch (error) {
      await copyTextToClipboard(value, '无法自动打开浏览器，链接已复制到剪贴板');
    }
  }

  function initUpdate() {
    const els = updateElements();
    if (!els.checkBtn) return;
    els.checkBtn.addEventListener('click', () => runUpdateCheck());
    if (els.autoCheck) {
      els.autoCheck.addEventListener('change', () => saveUpdateAutoCheck(Boolean(els.autoCheck.checked)));
    }
    document.addEventListener('click', (event) => {
      const link = event.target.closest('a.update-external-link');
      if (!link) return;
      event.preventDefault();
      openUpdateExternal(link.dataset.updateUrl || link.getAttribute('href') || '');
    });
  }

  /* ------------------------------------------------------------------------
     初次入门教程
     ------------------------------------------------------------------------ */

  const ONBOARDING_KEY = 'pdf_studio_onboarding_v1';

  function onboardingWasSeen() {
    try {
      return localStorage.getItem(ONBOARDING_KEY) === '1';
    } catch (error) {
      return false;
    }
  }

  function rememberOnboardingSeen() {
    try {
      localStorage.setItem(ONBOARDING_KEY, '1');
    } catch (error) {
      /* 本地存储不可用时仍允许关闭，本次会话内不再打扰 */
    }
  }

  // 关闭教程（跳过 / 开始使用 / 关闭按钮 / Esc / 遮罩）时同时持久化到后端数据目录。
  // localStorage 按 origin（含随机端口）隔离，换端口后就再也读不到，不能作为唯一存储。
  function persistOnboardingCompleted() {
    onboardingCompletedThisSession = true;
    rememberOnboardingSeen();
    try {
      api('/api/ui/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ onboarding_completed: true }),
        keepalive: true,
      }).catch(() => {});
    } catch (error) {
      /* 后端暂时不可用时保留 localStorage 标记，不阻塞关闭教程 */
    }
  }

  function onboardingIsOpen() {
    const backdrop = byId('onboardingBackdrop');
    return Boolean(backdrop && !backdrop.classList.contains('hidden'));
  }

  function onboardingStepNodes() {
    const body = byId('onboardingBody');
    return body ? $$('.onboarding-step', body) : [];
  }

  function setOnboardingBackgroundInert(inert) {
    const shell = $('.app-shell');
    if (!shell) return;
    if (inert) {
      shell.setAttribute('inert', '');
      shell.setAttribute('aria-hidden', 'true');
    } else {
      shell.removeAttribute('inert');
      shell.removeAttribute('aria-hidden');
    }
  }

  function updateOnboardingUI() {
    const steps = onboardingStepNodes();
    const total = steps.length;
    if (!total) return;
    onboardingStep = clamp(onboardingStep, 0, total - 1);
    steps.forEach((step, index) => {
      const active = index === onboardingStep;
      step.classList.toggle('is-active', active);
      step.hidden = !active;
    });
    $$('.onboarding-step-btn').forEach((button, index) => {
      const active = index === onboardingStep;
      button.classList.toggle('is-active', active);
      button.classList.toggle('is-done', index < onboardingStep);
      if (active) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
    });
    const bar = byId('onboardingProgressBar');
    if (bar) bar.style.width = `${((onboardingStep + 1) / total) * 100}%`;
    const count = byId('onboardingStepCount');
    if (count) count.textContent = `第 ${onboardingStep + 1} 步 / 共 ${total} 步`;
    const prev = byId('onboardingPrevBtn');
    if (prev) prev.disabled = onboardingStep === 0;
    const isLast = onboardingStep === total - 1;
    const nextLabel = byId('onboardingNextLabel');
    const nextIcon = byId('onboardingNextIcon');
    const next = byId('onboardingNextBtn');
    if (nextLabel) nextLabel.textContent = isLast ? '开始使用' : '下一步';
    if (nextIcon) nextIcon.setAttribute('href', isLast ? '#i-check' : '#i-chev-right');
    if (next) next.classList.toggle('is-finish', isLast);
    const body = byId('onboardingBody');
    if (body) body.scrollTop = 0;
  }

  function setOnboardingStep(index, { focusDot = false } = {}) {
    const steps = onboardingStepNodes();
    if (!steps.length) return;
    onboardingStep = clamp(Number(index) || 0, 0, steps.length - 1);
    updateOnboardingUI();
    if (focusDot) {
      const dot = $(`.onboarding-step-btn[data-onboarding-jump="${onboardingStep}"]`);
      if (dot) dot.focus({ preventScroll: true });
    }
  }

  function openOnboarding() {
    const backdrop = byId('onboardingBackdrop');
    if (!backdrop || onboardingIsOpen()) return;
    onboardingLastFocus = document.activeElement;
    onboardingStep = 0;
    setOnboardingBackgroundInert(true);
    setHidden(backdrop, false);
    updateOnboardingUI();
    window.setTimeout(() => {
      if (!onboardingIsOpen()) return;
      const dialog = byId('onboardingDialog');
      if (dialog) dialog.focus({ preventScroll: true });
    }, 0);
  }

  function closeOnboarding() {
    const backdrop = byId('onboardingBackdrop');
    if (!backdrop || backdrop.classList.contains('hidden')) return;
    persistOnboardingCompleted();
    backdrop.classList.add('hidden');
    setOnboardingBackgroundInert(false);
    const restore = onboardingLastFocus;
    onboardingLastFocus = null;
    window.setTimeout(() => {
      if (onboardingIsOpen()) return;
      if (restore && restore.isConnected && restore !== document.body && typeof restore.focus === 'function') {
        try {
          restore.focus({ preventScroll: true });
        } catch (error) {
          /* 忽略焦点恢复失败 */
        }
      } else if (state.page === 'about') {
        const trigger = byId('aboutOnboardingBtn');
        if (trigger) trigger.focus({ preventScroll: true });
      }
    }, 0);
  }

  async function maybeOpenOnboarding({ startupFile = false } = {}) {
    if (onboardingCompletedThisSession) return;
    let completed = onboardingWasSeen();
    try {
      const settings = await api('/api/ui/settings');
      if (settings && typeof settings.onboarding_completed === 'boolean') {
        completed = settings.onboarding_completed;
        if (completed) rememberOnboardingSeen();
      }
    } catch (error) {
      /* 后端不可用时回退到 localStorage（同一 origin 内仍然有效） */
    }
    if (onboardingCompletedThisSession || startupFile || completed || onboardingIsOpen()) return;
    openOnboarding();
  }

  function startupStagedIdFromLocation() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const raw = (params.get('startup_file') || '').trim();
      return /^[0-9a-f]{32}$/.test(raw) ? raw : '';
    } catch (error) {
      return '';
    }
  }

  function startupFileNameFromResponse(response) {
    const header = (response && response.headers && response.headers.get('content-disposition')) || '';
    const encoded = /filename\*\s*=\s*utf-8''([^;]+)/i.exec(header);
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
    const raw = encoded ? encoded[1] : plain ? plain[1] : '';
    if (!raw) return 'startup.pdf';
    const cleaned = raw.trim().replace(/^"|"$/g, '');
    try {
      return decodeURIComponent(cleaned) || 'startup.pdf';
    } catch (error) {
      return cleaned || 'startup.pdf';
    }
  }

  async function openStartupStagedPdf(stagedId) {
    const id = String(stagedId || '').trim();
    if (!/^[0-9a-f]{32}$/.test(id)) return false;
    setBusy(true, '正在打开 PDF', '正在载入启动文件…');
    try {
      let response;
      try {
        response = await fetch('/api/desktop/staged/' + encodeURIComponent(id), { cache: 'no-store' });
      } catch (error) {
        throw new Error('无法连接本地服务，请确认 PDF Studio 仍在运行');
      }
      if (!response.ok) {
        let message = '';
        try {
          const payload = await response.json();
          if (payload && typeof payload === 'object') {
            if (typeof payload.detail === 'string') message = payload.detail;
            else if (typeof payload.message === 'string') message = payload.message;
          }
        } catch (error) {
          /* 非 JSON 错误响应 */
        }
        throw new Error(message || '启动文件不存在或已过期，请重新打开该 PDF');
      }
      const blob = await response.blob();
      const name = startupFileNameFromResponse(response);
      const file = new File([blob], name, { type: blob.type || 'application/pdf' });
      return await openReaderFile(file, { skipBusy: true });
    } catch (error) {
      toast(error.message || '无法打开启动 PDF 文件', 'error', 6000);
      return false;
    } finally {
      setBusy(false);
    }
  }

  // 已运行的主窗口收到第二个实例转发来的 PDF（/api/desktop/activate 暂存）时，
  // 后端会通过 pywebview 的 evaluate_js 调用此全局钩子，在当前阅读器中直接打开。
  window.__pdfStudioOpenStagedFile = async function openStagedPdfFromActivation(stagedId) {
    const id = String(stagedId || '').trim();
    if (!/^[0-9a-f]{32}$/.test(id)) return false;
    return openStartupStagedPdf(id);
  };

  function trapOnboardingFocus(event) {
    if (event.key !== 'Tab' || !onboardingIsOpen()) return;
    const dialog = byId('onboardingDialog');
    if (!dialog) return;
    const focusable = $$('button, [href], input, select, textarea, iframe, [tabindex]:not([tabindex="-1"])', dialog)
      .filter((element) => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length > 0);
    if (!focusable.length) {
      event.preventDefault();
      dialog.focus({ preventScroll: true });
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || active === dialog || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || active === dialog || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }

  function initOnboarding() {
    const backdrop = byId('onboardingBackdrop');
    if (!backdrop) return;
    const closeBtn = byId('onboardingCloseBtn');
    const skipBtn = byId('onboardingSkipBtn');
    const prevBtn = byId('onboardingPrevBtn');
    const nextBtn = byId('onboardingNextBtn');
    const trigger = byId('aboutOnboardingBtn');
    if (closeBtn) closeBtn.addEventListener('click', closeOnboarding);
    if (skipBtn) skipBtn.addEventListener('click', closeOnboarding);
    if (prevBtn) prevBtn.addEventListener('click', () => setOnboardingStep(onboardingStep - 1));
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        const total = onboardingStepNodes().length;
        if (!total) return;
        if (onboardingStep >= total - 1) closeOnboarding();
        else setOnboardingStep(onboardingStep + 1);
      });
    }
    $$('.onboarding-step-btn', backdrop).forEach((button) => {
      button.addEventListener('click', () => setOnboardingStep(Number(button.dataset.onboardingJump || 0)));
    });
    backdrop.addEventListener('mousedown', (event) => {
      if (event.target === backdrop) closeOnboarding();
    });
    if (trigger) trigger.addEventListener('click', openOnboarding);
    setOnboardingBackgroundInert(false);
    updateOnboardingUI();
  }

  function initGlobalEvents() {
    byId('globalFilePicker').addEventListener('change', (event) => {
      const files = Array.from(event.target.files || []);
      const callback = filePickerCallback;
      filePickerCallback = null;
      event.target.value = '';
      if (callback && files.length) callback(files);
    });

    $$('.nav-item').forEach((item) => {
      item.addEventListener('click', () => showPage(item.dataset.page));
    });
    byId('copyWechatBtn').addEventListener('click', () => {
      copyTextToClipboard('zhangyifan5045', '微信号已复制：zhangyifan5045');
    });
    window.addEventListener('hashchange', () => {
      const hashPage = window.location.hash ? window.location.hash.slice(1) : '';
      if (PAGES.includes(hashPage) && hashPage !== state.page) showPage(hashPage);
    });
    byId('mobileMenuBtn').addEventListener('click', () => {
      byId('sidebar').classList.toggle('mobile-open');
    });
    document.addEventListener('click', (event) => {
      const sidebar = byId('sidebar');
      if (sidebar.classList.contains('mobile-open')
        && !sidebar.contains(event.target)
        && !byId('mobileMenuBtn').contains(event.target)
        && !event.target.closest('.nav-item')) {
        closeMobileNav();
      }
    });
    byId('openOutputDirBtn').addEventListener('click', openOutputDirectory);
    byId('engineRefreshBtn').addEventListener('click', () => loadEngines(true));

    byId('modalCloseBtn').addEventListener('click', closeModal);
    byId('modalBackdrop').addEventListener('mousedown', (event) => {
      if (event.target === byId('modalBackdrop')) closeModal();
    });

    document.addEventListener('click', (event) => {
      const citation = event.target.closest('.cite-badge[data-cite-page]');
      if (citation) {
        event.preventDefault();
        const page = Number(citation.dataset.citePage);
        const doc = state.reader.doc;
        if (!doc) {
          toast('当前没有已打开的 PDF 文档', 'warn', 2600);
          return;
        }
        if (!Number.isInteger(page) || page < 1 || page > doc.page_count) {
          toast(`引用页码 [第${citation.dataset.citePage}页] 超出当前文档范围`, 'warn', 3200);
          return;
        }
        goToPage(page);
        return;
      }
      const pageCopy = event.target.closest('[data-ocr-copy-page]');
      if (pageCopy) {
        event.preventDefault();
        const copyScope = pageCopy.dataset.ocrCopyScope === 'drawer' ? state.ai.ocr : state.ocr;
        const job = copyScope.job;
        const page = job && (job.pages || []).find((item) => Number(item.index) === Number(pageCopy.dataset.ocrCopyPage));
        if (page) copyTextToClipboard(page.text || '', `已复制第 ${page.page} 页 OCR 文字`);
        else toast('没有找到对应的 OCR 页面结果', 'warn', 2600);
        return;
      }
      const modalClose = event.target.closest('[data-modal-close]');
      if (modalClose) {
        event.preventDefault();
        closeModal();
        return;
      }
      const deleteButton = event.target.closest('[data-history-delete]');
      if (deleteButton) {
        event.preventDefault();
        deleteHistoryRecord(deleteButton.dataset.historyDelete, deleteButton);
        return;
      }
      const actionButton = event.target.closest('[data-action][data-file-id]');
      if (actionButton) {
        event.preventDefault();
        const file = fileRegistry.get(actionButton.dataset.fileId);
        if (!file) {
          toast('输出文件信息已失效，请刷新转换记录后重试', 'warn', 3600);
          return;
        }
        handleFileAction(actionButton.dataset.action, file);
      }
    });

    document.addEventListener('change', (event) => {
      const input = event.target;
      if (!input || !input.matches || !input.matches('input[type="radio"]')) return;
      const group = input.closest('.mode-options, .size-options');
      if (group) {
        $$('label', group).forEach((label) => {
          const radio = label.querySelector('input[type="radio"]');
          if (radio) label.classList.toggle('active', radio.checked);
        });
      }
    });

    document.addEventListener('keydown', handleKeyboard);
    window.addEventListener('dragover', (event) => {
      if (hasFileDrag(event)) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      }
    });
    window.addEventListener('drop', (event) => {
      if (hasFileDrag(event) || (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length)) {
        event.preventDefault();
      }
    });
    window.addEventListener('pywebviewready', () => {
      document.body.classList.add('desktop-ready');
    });
  }

  async function init() {
    initGlobalEvents();
    initReader();
    initWord();
    initPpt();
    initImages();
    initLong();
    initOcrPage();
    initHistory();
    initAi();
    initUpdate();
    initOnboarding();
    const hashPage = window.location.hash ? window.location.hash.slice(1) : '';
    const initialPage = PAGES.includes(hashPage) ? hashPage : 'reader';
    showPage(initialPage, { initial: true });
    loadEngines(false);
    loadAiSettings(false);
    loadUpdateSettings();
    const startupStagedId = startupStagedIdFromLocation();
    if (startupStagedId) {
      // 桌面“打开方式”直接传入的 PDF：先打开文档，不自动弹出新手教程打断阅读。
      await openStartupStagedPdf(startupStagedId);
    }
    await maybeOpenOnboarding({ startupFile: Boolean(startupStagedId) });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
