/*
 * Better Sidebar for Antigravity — 前端交互逻辑
 */
(() => {
  const apiFetch = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const $ = (id) => document.getElementById(id);

  const STATE = {
    workspaces: [],
    currentRoot: '',
    currentDir: '',
    isGitRepo: false,
    showHidden: localStorage.getItem('bs_show_hidden') === '1',
    layout: localStorage.getItem('bs_layout') || 'split-v',
    lastSplitLayout:
      localStorage.getItem('bs_last_split_layout') ||
      (localStorage.getItem('bs_layout') === 'split-h' ? 'split-h' : 'split-v'),
    expandedDirs: new Set(),
    dirCache: new Map(), // dirPath -> items[]
    searchQuery: '',
    searchResults: null,
    selectedFile: null, // { path, relPath, uri, kind, ... }
    editorDirty: false,
    editorText: '',
    viewMode: 'preview', // 'preview' | 'edit'
    imageZoom: 'fit',
    imageFrame: 1,
    imageRenderToken: 0,
    pdfZoom: 'fit',
    pdfPage: 1,
    pdfTextMode: false,
    pdfRenderToken: 0,
    activeSheetIdx: 0,
    createKind: null, // 'touch' | 'mkdir' | null
    toastTimer: null,
    refreshTimer: null,
    lastTreeSig: '',
  };

  const LIGHTBOX_STATE = {
    open: false,
    type: 'img', // 'img' | 'svg'
    zoom: 'fit', // 'fit' | '50' | '100' | '150' | '200'
    lightCanvas: true,
    src: '',
    svgEl: null,
    title: '',
  };

  const KATEX_MACROS = {
    '\\bm': '\\boldsymbol',
    '\\dd': '\\mathrm{d}',
    '\\argmax': '\\operatorname*{arg\\,max}',
    '\\argmin': '\\operatorname*{arg\\,min}',
  };

  let katexFallbackPromise = null;

  // ---------- 主题同步 ----------
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #ffffff)';
    document.documentElement.appendChild(probe);
    const col = getComputedStyle(probe).color;
    probe.remove();
    const nums = (col.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = col.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- 工具函数 ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    if (STATE.toastTimer) clearTimeout(STATE.toastTimer);
    STATE.toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const IMAGE_ICON_EXTS = new Set([
    '.png', '.jpg', '.jpeg', '.jfif', '.pjpeg', '.pjp', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif',
    '.tif', '.tiff', '.heic', '.heif', '.jp2', '.j2k', '.jpx', '.psd', '.tga', '.icns',
    '.ppm', '.pgm', '.pbm', '.pnm', '.dds', '.pcx', '.dib', '.exr', '.hdr',
    '.dng', '.cr2', '.nef', '.arw', '.raf', '.orf', '.rw2',
  ]);

  function fileIcon(item) {
    if (item.isDir) return '📁';
    const ext = item.ext || '';
    if (['.md', '.mdx', '.txt', '.rst'].includes(ext)) return '📝';
    if (IMAGE_ICON_EXTS.has(ext)) return '🖼️';
    if (ext === '.pdf') return '📕';
    if (['.docx', '.doc'].includes(ext)) return '📘';
    if (['.xlsx', '.xlsm', '.csv', '.tsv'].includes(ext)) return '📊';
    if (['.pptx', '.ppt'].includes(ext)) return '📽️';
    if (['.html', '.htm'].includes(ext)) return '🌐';
    if (['.json', '.yaml', '.yml', '.toml', '.xml'].includes(ext)) return '⚙️';
    if (['.mp4', '.webm', '.mov'].includes(ext)) return '🎬';
    if (['.mp3', '.wav', '.ogg', '.m4a'].includes(ext)) return '🎵';
    return '📄';
  }

  async function apiGet(path, params = {}) {
    const qs = new URLSearchParams(params);
    const url = qs.toString() ? `${path}?${qs.toString()}` : path;
    const res = await apiFetch(url, { method: 'GET' });
    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : {};
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = new Error(json?.error || `请求失败 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return json ?? {};
  }

  async function apiPost(path, body = {}) {
    const res = await apiFetch(path, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `请求失败 (${res.status})`);
    return json;
  }

  function isRichPreviewable(file) {
    if (!file || file.kind !== 'text') return false;
    const ext = file.ext || '';
    return ['.md', '.markdown', '.html', '.htm', '.csv', '.tsv'].includes(ext);
  }

  // ---------- 布局管理 ----------
  function applyLayout(layout) {
    STATE.layout = layout;
    localStorage.setItem('bs_layout', layout);
    if (layout === 'split-v' || layout === 'split-h') {
      STATE.lastSplitLayout = layout;
      localStorage.setItem('bs_last_split_layout', layout);
    }
    const appEl = $('app');
    appEl.classList.remove('layout-split-v', 'layout-split-h', 'layout-tree-only', 'layout-preview-only');
    appEl.classList.add(`layout-${layout}`);
    document.querySelectorAll('.layout-switch .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.layout === layout);
    });
    const pct = localStorage.getItem(layout === 'split-h' ? 'bs_pct_h' : 'bs_pct_v');
    if (pct) $('workbench').style.setProperty('--split-pct', `${pct}%`);
    else $('workbench').style.removeProperty('--split-pct');
  }

  function initResizer() {
    const resizer = $('resizer');
    const wb = $('workbench');
    let dragging = false;

    resizer.addEventListener('mousedown', (e) => {
      if (STATE.layout !== 'split-v' && STATE.layout !== 'split-h') return;
      dragging = true;
      resizer.classList.add('dragging');
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const rect = wb.getBoundingClientRect();
      let pct;
      if (STATE.layout === 'split-v') {
        pct = ((e.clientY - rect.top) / rect.height) * 100;
        pct = Math.max(18, Math.min(82, pct));
        localStorage.setItem('bs_pct_v', pct.toFixed(1));
      } else {
        pct = ((e.clientX - rect.left) / rect.width) * 100;
        pct = Math.max(20, Math.min(78, pct));
        localStorage.setItem('bs_pct_h', pct.toFixed(1));
      }
      wb.style.setProperty('--split-pct', `${pct.toFixed(1)}%`);
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
    });
  }

  // ---------- 工作区与文件树 ----------
  async function loadWorkspaces(uris = []) {
    try {
      const data = await apiGet('/api/workspaces', { uris: JSON.stringify(uris || []) });
      STATE.workspaces = data.workspaces || [];
      const select = $('workspace-select');
      select.innerHTML = '';
      if (STATE.workspaces.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '未检测到工作区';
        select.appendChild(opt);
        $('tree-list').innerHTML = '<div class="tree-empty">当前对话暂未关联本地工作区目录。</div>';
        return;
      }

      for (const ws of STATE.workspaces) {
        const opt = document.createElement('option');
        opt.value = ws.path;
        opt.textContent = ws.isFallback ? `${ws.name} (默认)` : ws.name;
        select.appendChild(opt);
      }

      const nextRoot = STATE.workspaces.some((w) => w.path === STATE.currentRoot)
        ? STATE.currentRoot
        : STATE.workspaces[0].path;
      select.value = nextRoot;
      if (nextRoot !== STATE.currentRoot) {
        await switchWorkspace(nextRoot);
      }
    } catch (err) {
      $('tree-list').innerHTML = `<div class="tree-empty">加载工作区失败：${esc(err.message)}</div>`;
    }
  }

  async function switchWorkspace(rootPath) {
    STATE.currentRoot = rootPath;
    STATE.currentDir = rootPath;
    STATE.expandedDirs = new Set([rootPath]);
    STATE.dirCache.clear();
    STATE.searchQuery = '';
    STATE.searchResults = null;
    $('search-input').value = '';
    $('workspace-path-label').textContent = rootPath;
    $('workspace-path-label').title = rootPath;
    await refreshTree();
  }

  async function fetchDir(dirPath) {
    if (!STATE.currentRoot) return;
    const data = await apiGet('/api/tree', {
      root: STATE.currentRoot,
      dir: dirPath,
      showHidden: STATE.showHidden ? '1' : '0',
    });
    STATE.isGitRepo = !!data.isGitRepo;
    $('git-badge').classList.toggle('hidden', !STATE.isGitRepo);
    STATE.dirCache.set(dirPath, data.items || []);
  }

  async function refreshTree(forceRender = false) {
    if (!STATE.currentRoot) return;
    const dirsToLoad = [STATE.currentRoot, ...Array.from(STATE.expandedDirs)];
    const uniqueDirs = [...new Set(dirsToLoad)];
    await Promise.all(uniqueDirs.map((d) => fetchDir(d).catch(() => {})));

    // 若磁盘上的已打开文件发生了外部变更且当前无未保存修改，则自动刷新预览
    if (STATE.selectedFile && !STATE.editorDirty) {
      const parentDir = STATE.selectedFile.path.slice(0, STATE.selectedFile.path.lastIndexOf('/')) || STATE.currentRoot;
      const items = STATE.dirCache.get(parentDir);
      const match = items?.find((it) => it.path === STATE.selectedFile.path);
      if (match && match.mtime && Math.abs(match.mtime - (STATE.selectedFile.mtime || 0)) > 1) {
        openFile(STATE.selectedFile.path, true);
      }
    }

    const sig = uniqueDirs
      .map((d) => `${d}:${(STATE.dirCache.get(d) || []).map((i) => `${i.name}|${i.size}|${i.mtime}|${i.gitStatus}`).join(',')}`)
      .join(';');
    if (forceRender || sig !== STATE.lastTreeSig) {
      STATE.lastTreeSig = sig;
      renderTree();
    }
  }

  function renderTree() {
    const container = $('tree-list');
    container.innerHTML = '';

    if (STATE.searchResults !== null) {
      if (STATE.searchResults.length === 0) {
        container.innerHTML = '<div class="tree-empty">没有匹配的文件或目录</div>';
        return;
      }
      for (const item of STATE.searchResults) {
        container.appendChild(createTreeRow(item, 0, true));
      }
      return;
    }

    const rootItems = STATE.dirCache.get(STATE.currentRoot);
    if (!rootItems) {
      container.innerHTML = '<div class="tree-empty">正在读取目录…</div>';
      return;
    }
    if (rootItems.length === 0) {
      container.innerHTML = '<div class="tree-empty">当前目录为空</div>';
      return;
    }
    renderTreeNodes(container, rootItems, 0);
  }

  function renderTreeNodes(container, items, depth) {
    for (const item of items) {
      container.appendChild(createTreeRow(item, depth, false));
      if (item.isDir && STATE.expandedDirs.has(item.path)) {
        const children = STATE.dirCache.get(item.path) || [];
        renderTreeNodes(container, children, depth + 1);
      }
    }
  }

  function createTreeRow(item, depth, isSearch) {
    const row = document.createElement('div');
    const isSelected = STATE.selectedFile?.path === item.path;
    const isDirActive = item.isDir && STATE.currentDir === item.path;
    const gitClass = item.gitStatus && item.gitStatus !== '•' ? `git-${item.gitStatus}` : '';

    row.className = `tree-row ${isSelected ? 'selected' : ''} ${isDirActive ? 'dir-active' : ''} ${gitClass}`;
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.setAttribute('role', 'treeitem');
    row.title = item.relPath;

    // 折叠箭头
    const chevron = document.createElement('span');
    chevron.className = `tree-chevron ${item.isDir && STATE.expandedDirs.has(item.path) ? 'open' : ''}`;
    if (item.isDir && !isSearch) {
      chevron.innerHTML = '<svg width="10" height="10" viewBox="0 0 16 16"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    row.appendChild(chevron);

    // 图标
    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.textContent = fileIcon(item);
    row.appendChild(icon);

    // 文件名
    const nameSpan = document.createElement('span');
    nameSpan.className = 'tree-name';
    nameSpan.textContent = item.name;
    row.appendChild(nameSpan);

    // 搜索模式下展示相对路径
    if (isSearch && item.relPath !== item.name) {
      const relSpan = document.createElement('span');
      relSpan.className = 'tree-rel';
      relSpan.textContent = item.relPath;
      row.appendChild(relSpan);
    }

    // Git 状态字母
    if (item.gitStatus) {
      const tag = document.createElement('span');
      const cls = item.gitStatus === '•' ? 'dot' : item.gitStatus;
      tag.className = `git-tag git-tag-${cls}`;
      tag.textContent = item.gitStatus;
      row.appendChild(tag);
    }

    // 悬停快捷动作
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'row-mini-btn';
    copyBtn.textContent = '@';
    copyBtn.title = '复制 @相对路径';
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyRefPath(item.relPath);
    });
    actions.appendChild(copyBtn);

    const finderBtn = document.createElement('button');
    finderBtn.type = 'button';
    finderBtn.className = 'row-mini-btn';
    finderBtn.textContent = '↗';
    finderBtn.title = '在 Finder 中显示';
    finderBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      runAction('reveal', item.path);
    });
    actions.appendChild(finderBtn);

    row.appendChild(actions);

    row.addEventListener('click', () => handleItemClick(item, isSearch));
    return row;
  }

  async function handleItemClick(item, isSearch) {
    if (item.isDir) {
      STATE.currentDir = item.path;
      if (isSearch) {
        STATE.searchQuery = '';
        STATE.searchResults = null;
        $('search-input').value = '';
        STATE.expandedDirs.add(item.path);
        await fetchDir(item.path);
        renderTree();
        return;
      }
      if (STATE.expandedDirs.has(item.path)) {
        STATE.expandedDirs.delete(item.path);
      } else {
        STATE.expandedDirs.add(item.path);
        await fetchDir(item.path);
      }
      renderTree();
      return;
    }

    // 打开文件前检查是否有未保存内容
    if (STATE.editorDirty && STATE.selectedFile && STATE.selectedFile.path !== item.path) {
      let ok = true;
      try {
        ok = window.confirm(`文件 ${STATE.selectedFile.name} 有未保存的更改，确定放弃修改并切换吗？`);
      } catch {
        ok = true;
      }
      if (!ok) return;
    }

    STATE.currentDir = item.path.slice(0, item.path.lastIndexOf('/')) || STATE.currentRoot;
    await openFile(item.path);
    if (STATE.layout === 'tree-only') {
      applyLayout(STATE.lastSplitLayout || 'split-v');
    }
  }

  function closePreview() {
    if (STATE.editorDirty && STATE.selectedFile) {
      let ok = true;
      try {
        ok = window.confirm(`文件 ${STATE.selectedFile.name} 有未保存的更改，确定放弃修改并关闭预览吗？`);
      } catch {
        ok = true;
      }
      if (!ok) return;
    }

    STATE.pdfRenderToken++;
    STATE.imageRenderToken++;
    closeLightbox();

    STATE.selectedFile = null;
    STATE.editorDirty = false;
    STATE.editorText = '';
    STATE.imageZoom = 'fit';
    STATE.imageFrame = 1;
    STATE.pdfZoom = 'fit';
    STATE.pdfPage = 1;
    STATE.pdfTextMode = false;

    const body = $('preview-body');
    if (body) body.innerHTML = '';

    applyLayout('tree-only');
    renderPreview();
    renderTree();
  }

  // ---------- 文件打开、预览与编辑 ----------
  async function openFile(filePath, preserveMode = false) {
    try {
      const prevMode = STATE.viewMode;
      const file = await apiGet('/api/file', { root: STATE.currentRoot, path: filePath });
      STATE.selectedFile = file;
      STATE.editorDirty = false;
      STATE.editorText = typeof file.content === 'string' ? file.content : '';
      if (!preserveMode) {
        STATE.imageZoom = 'fit';
        STATE.imageFrame = 1;
        STATE.pdfZoom = 'fit';
        STATE.pdfPage = 1;
        STATE.pdfTextMode = false;
        STATE.activeSheetIdx = 0;
        STATE.viewMode = isRichPreviewable(file) || file.kind === 'image' ? 'preview' : 'edit';
      } else {
        STATE.viewMode = prevMode;
      }
      renderTree();
      renderPreview();
    } catch (err) {
      showToast(`打开失败：${err.message}`);
    }
  }

  function renderPreview() {
    const file = STATE.selectedFile;
    if (!file) {
      $('preview-empty').classList.remove('hidden');
      $('preview-container').classList.add('hidden');
      return;
    }
    $('preview-empty').classList.add('hidden');
    $('preview-container').classList.remove('hidden');

    $('preview-filename').textContent = file.relPath || file.name;
    $('preview-filename').title = file.path;
    $('preview-meta').textContent = formatSize(file.size);
    $('preview-dirty-dot').classList.toggle('hidden', !STATE.editorDirty);

    // 判断按钮显示
    const canToggleMode =
      isRichPreviewable(file) || (file.kind === 'image' && file.ext === '.svg' && typeof file.content === 'string');
    const isEditableText =
      (file.kind === 'text' && !file.truncated && (!canToggleMode || STATE.viewMode === 'edit')) ||
      (file.kind === 'image' && file.ext === '.svg' && STATE.viewMode === 'edit');

    const modeBtn = $('btn-mode-toggle');
    modeBtn.classList.toggle('hidden', !canToggleMode);
    if (canToggleMode) {
      modeBtn.textContent = STATE.viewMode === 'preview' ? '源码编辑' : '预览效果';
    }

    $('btn-save').classList.toggle('hidden', !isEditableText);
    $('btn-open-native').classList.toggle('hidden', !window.sidecar?.ui?.toggleAuxPane);

    const body = $('preview-body');
    body.innerHTML = '';

    if (file.kind === 'text' || (file.ext === '.svg' && STATE.viewMode === 'edit')) {
      if (isRichPreviewable(file) && STATE.viewMode === 'preview') {
        const ext = file.ext;
        if (ext === '.md' || ext === '.markdown') {
          const mdDiv = document.createElement('div');
          mdDiv.className = 'md-view';
          renderMarkdownInto(mdDiv, STATE.editorText, file);
          body.appendChild(mdDiv);
          return;
        }
        if (ext === '.html' || ext === '.htm') {
          const iframe = document.createElement('iframe');
          iframe.className = 'frame-preview';
          iframe.setAttribute('sandbox', 'allow-scripts');
          iframe.srcdoc = STATE.editorText;
          body.appendChild(iframe);
          return;
        }
        if (ext === '.csv' || ext === '.tsv') {
          const wrap = document.createElement('div');
          wrap.className = 'table-wrap';
          wrap.innerHTML = renderCsvTable(STATE.editorText, ext === '.tsv' ? '\t' : ',');
          body.appendChild(wrap);
          return;
        }
      }

      if (file.truncated) {
        const banner = document.createElement('div');
        banner.className = 'truncate-banner';
        banner.textContent = '文件较大，当前仅以只读方式展示前 200 KB 内容。';
        body.appendChild(banner);
      }

      renderCodeEditor(body, STATE.editorText, !!file.truncated);
      return;
    }

    if (file.kind === 'image') {
      renderImagePreview(body, file);
      return;
    }

    if (file.kind === 'pdf') {
      renderPdfPreview(body, file);
      return;
    }

    if (file.kind === 'audio') {
      const rawUrl = `/api/raw?root=${encodeURIComponent(STATE.currentRoot)}&path=${encodeURIComponent(file.path)}&t=${file.mtime}`;
      const wrap = document.createElement('div');
      wrap.className = 'media-view';
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.src = rawUrl;
      wrap.appendChild(audio);
      body.appendChild(wrap);
      return;
    }

    if (file.kind === 'video') {
      const rawUrl = `/api/raw?root=${encodeURIComponent(STATE.currentRoot)}&path=${encodeURIComponent(file.path)}&t=${file.mtime}`;
      const wrap = document.createElement('div');
      wrap.className = 'media-view';
      const video = document.createElement('video');
      video.controls = true;
      video.src = rawUrl;
      wrap.appendChild(video);
      body.appendChild(wrap);
      return;
    }

    if (file.kind === 'office' && file.office) {
      renderOfficePreview(body, file.office);
      return;
    }

    const msgBox = document.createElement('div');
    msgBox.className = 'binary-box';
    const reason = file.error || file.reason || '该文件类型暂不支持内联预览。';
    msgBox.innerHTML = `<p>${esc(reason)}</p>`;
    const extBtn = document.createElement('button');
    extBtn.type = 'button';
    extBtn.className = 'sm-btn primary';
    extBtn.textContent = '使用系统默认应用打开';
    extBtn.addEventListener('click', () => runAction('openExternal', file.path));
    msgBox.appendChild(extBtn);
    body.appendChild(msgBox);
  }

  function renderCodeEditor(container, content, readOnly) {
    const wrap = document.createElement('div');
    wrap.className = 'editor-wrap';

    const linesEl = document.createElement('div');
    linesEl.className = 'line-numbers';

    const textarea = document.createElement('textarea');
    textarea.className = 'code-editor';
    textarea.spellcheck = false;
    textarea.readOnly = readOnly;
    textarea.value = content;

    const updateLineNumbers = () => {
      const count = textarea.value.split('\n').length;
      const arr = [];
      for (let i = 1; i <= count; i++) arr.push(i);
      linesEl.textContent = arr.join('\n');
    };
    updateLineNumbers();

    textarea.addEventListener('scroll', () => {
      linesEl.scrollTop = textarea.scrollTop;
    });

    textarea.addEventListener('input', () => {
      STATE.editorText = textarea.value;
      if (!STATE.editorDirty) {
        STATE.editorDirty = true;
        $('preview-dirty-dot').classList.remove('hidden');
      }
      updateLineNumbers();
    });

    textarea.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrentFile();
        return;
      }
      if (e.key === 'Tab' && !readOnly) {
        e.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.value = `${textarea.value.slice(0, start)}  ${textarea.value.slice(end)}`;
        textarea.selectionStart = textarea.selectionEnd = start + 2;
        textarea.dispatchEvent(new Event('input'));
      }
    });

    wrap.appendChild(linesEl);
    wrap.appendChild(textarea);
    container.appendChild(wrap);
  }

  async function saveCurrentFile() {
    const file = STATE.selectedFile;
    if (!file) return;
    try {
      const res = await apiPost('/api/save', {
        root: STATE.currentRoot,
        path: file.path,
        content: STATE.editorText,
      });
      STATE.editorDirty = false;
      file.size = res.size;
      file.mtime = res.mtime;
      file.content = STATE.editorText;
      $('preview-dirty-dot').classList.add('hidden');
      $('preview-meta').textContent = formatSize(file.size);
      showToast('已保存');
      refreshTree();
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  }

  // ---------- 图片预览（含 TIFF 等非原生格式转码与多帧翻页） ----------
  function getImagePreviewUrl(file, frame) {
    if (file.needsTranscode) {
      return `/api/image/render?root=${encodeURIComponent(STATE.currentRoot)}&path=${encodeURIComponent(file.path)}&frame=${frame}&maxDim=2400&t=${file.mtime}`;
    }
    return `/api/raw?root=${encodeURIComponent(STATE.currentRoot)}&path=${encodeURIComponent(file.path)}&t=${file.mtime}`;
  }

  function applyImageZoomStyle(imgEl, zoom) {
    if (!imgEl) return;
    if (zoom === 'fit') {
      imgEl.style.width = '';
      imgEl.style.maxWidth = '100%';
    } else {
      imgEl.style.width = `${zoom}%`;
      imgEl.style.maxWidth = 'none';
    }
  }

  function renderImagePreview(container, file) {
    const token = ++STATE.imageRenderToken;
    const shell = document.createElement('div');
    shell.className = 'image-shell';

    const toolbar = document.createElement('div');
    toolbar.className = 'image-toolbar';

    const zoomGroup = document.createElement('div');
    zoomGroup.className = 'image-toolbar-group';

    const zoomBtns = [];
    for (const zDef of [
      { value: 'fit', label: '适应' },
      { value: '50', label: '50%' },
      { value: '100', label: '100%' },
      { value: '150', label: '150%' },
      { value: '200', label: '200%' },
    ]) {
      const zb = document.createElement('button');
      zb.type = 'button';
      zb.className = `sm-btn ${String(STATE.imageZoom) === zDef.value ? 'primary' : ''}`;
      zb.textContent = zDef.label;
      zb.dataset.zoom = zDef.value;
      zb.addEventListener('click', () => {
        STATE.imageZoom = zDef.value;
        for (const btn of zoomBtns) {
          btn.classList.toggle('primary', btn.dataset.zoom === String(STATE.imageZoom));
        }
        applyImageZoomStyle(stage.querySelector('img.preview-image-el'), STATE.imageZoom);
      });
      zoomBtns.push(zb);
      zoomGroup.appendChild(zb);
    }

    const lightboxBtn = document.createElement('button');
    lightboxBtn.type = 'button';
    lightboxBtn.className = 'sm-btn';
    lightboxBtn.textContent = '放大';
    zoomGroup.appendChild(lightboxBtn);

    const frameGroup = document.createElement('div');
    frameGroup.className = 'image-toolbar-group hidden';

    const prevFrameBtn = document.createElement('button');
    prevFrameBtn.type = 'button';
    prevFrameBtn.className = 'sm-btn';
    prevFrameBtn.textContent = '上一帧';

    const frameInput = document.createElement('input');
    frameInput.type = 'number';
    frameInput.className = 'pdf-page-input';
    frameInput.min = '1';
    frameInput.value = String(STATE.imageFrame);
    frameInput.setAttribute('aria-label', '当前帧号');

    const frameTotalSpan = document.createElement('span');
    frameTotalSpan.className = 'pdf-page-total';
    frameTotalSpan.textContent = '/ 1 页';

    const nextFrameBtn = document.createElement('button');
    nextFrameBtn.type = 'button';
    nextFrameBtn.className = 'sm-btn';
    nextFrameBtn.textContent = '下一帧';

    frameGroup.appendChild(prevFrameBtn);
    frameGroup.appendChild(frameInput);
    frameGroup.appendChild(frameTotalSpan);
    frameGroup.appendChild(nextFrameBtn);

    toolbar.appendChild(zoomGroup);
    toolbar.appendChild(frameGroup);
    shell.appendChild(toolbar);

    const metaBar = document.createElement('div');
    metaBar.className = 'image-meta-bar hidden';
    shell.appendChild(metaBar);

    const stage = document.createElement('div');
    stage.className = 'media-view image-stage';
    shell.appendChild(stage);
    container.appendChild(shell);

    let totalFrames = 1;
    let currentSrc = getImagePreviewUrl(file, STATE.imageFrame);

    const syncFrameControls = () => {
      if (totalFrames > 1) {
        frameGroup.classList.remove('hidden');
        frameInput.max = String(totalFrames);
        if (document.activeElement !== frameInput) {
          frameInput.value = String(STATE.imageFrame);
        }
        frameTotalSpan.textContent = `/ ${totalFrames} 页`;
        prevFrameBtn.disabled = STATE.imageFrame <= 1;
        nextFrameBtn.disabled = STATE.imageFrame >= totalFrames;
      } else {
        frameGroup.classList.add('hidden');
      }
    };

    const openImageLightbox = () => {
      openLightbox({
        type: 'img',
        src: currentSrc,
        title: totalFrames > 1 ? `${file.name} · 第 ${STATE.imageFrame}/${totalFrames} 页` : file.name,
        lightCanvas: file.ext === '.svg',
      });
    };

    lightboxBtn.addEventListener('click', openImageLightbox);

    const loadCurrentImage = () => {
      if (token !== STATE.imageRenderToken || !shell.isConnected) return;
      currentSrc = getImagePreviewUrl(file, STATE.imageFrame);
      stage.innerHTML = '';

      if (file.needsTranscode) {
        const loading = document.createElement('div');
        loading.className = 'image-loading-state';
        loading.textContent = totalFrames > 1 ? `正在解码第 ${STATE.imageFrame} 页图像…` : '正在解码并转换图像格式…';
        stage.appendChild(loading);
      }

      const img = document.createElement('img');
      img.className = 'preview-image-el';
      img.alt = file.name;
      applyImageZoomStyle(img, STATE.imageZoom);

      img.addEventListener('load', () => {
        if (token !== STATE.imageRenderToken || !shell.isConnected) return;
        stage.innerHTML = '';
        stage.appendChild(img);
        if (!file.needsTranscode && img.naturalWidth > 0) {
          metaBar.textContent = `${file.ext.replace('.', '').toUpperCase()} · ${img.naturalWidth} × ${img.naturalHeight}`;
          metaBar.classList.remove('hidden');
        }
      });

      img.addEventListener('error', () => {
        if (token !== STATE.imageRenderToken || !shell.isConnected) return;
        stage.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'binary-box';
        const msg = document.createElement('p');
        msg.textContent = file.needsTranscode
          ? '该图片解码或渲染失败（若刚更新插件，请在插件管理页关闭再开启一次 Better Sidebar 以加载新后端）。'
          : '图片加载失败。';
        box.appendChild(msg);

        const actions = document.createElement('div');
        actions.className = 'pdf-error-actions';

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'sm-btn';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', loadCurrentImage);
        actions.appendChild(retryBtn);

        const extBtn = document.createElement('button');
        extBtn.type = 'button';
        extBtn.className = 'sm-btn primary';
        extBtn.textContent = '使用系统默认应用打开';
        extBtn.addEventListener('click', () => runAction('openExternal', file.path));
        actions.appendChild(extBtn);

        box.appendChild(actions);
        stage.appendChild(box);
      });

      img.addEventListener('click', openImageLightbox);
      img.src = currentSrc;
    };

    const goToFrame = (nextFrame) => {
      const clamped = Math.max(1, Math.min(totalFrames, Number(nextFrame) || 1));
      if (clamped === STATE.imageFrame && stage.querySelector('img.preview-image-el')) return;
      STATE.imageFrame = clamped;
      syncFrameControls();
      loadCurrentImage();
    };

    prevFrameBtn.addEventListener('click', () => goToFrame(STATE.imageFrame - 1));
    nextFrameBtn.addEventListener('click', () => goToFrame(STATE.imageFrame + 1));
    frameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        goToFrame(frameInput.value);
        frameInput.blur();
      }
    });
    frameInput.addEventListener('change', () => goToFrame(frameInput.value));

    const applyImageInfo = (info) => {
      if (!info || token !== STATE.imageRenderToken || !shell.isConnected) return;
      totalFrames = Math.max(1, Number(info.frameCount || 1));
      STATE.imageFrame = Math.max(1, Math.min(totalFrames, STATE.imageFrame || 1));
      syncFrameControls();

      const parts = [];
      if (info.format) parts.push(info.format);
      if (info.width && info.height) parts.push(`${info.width} × ${info.height}`);
      if (info.mode) parts.push(`${info.mode}`);
      if (info.bitDepth && info.bitDepth > 8) parts.push(`${info.bitDepth}-bit`);
      if (totalFrames > 1) parts.push(`共 ${totalFrames} 页`);
      if (info.toneMapped) parts.push('已自动对比度归一化');
      if (parts.length > 0) {
        metaBar.textContent = parts.join(' · ');
        metaBar.classList.remove('hidden');
      }
    };

    if (file.needsTranscode) {
      if (file.__imageInfo) {
        applyImageInfo(file.__imageInfo);
      } else {
        apiGet('/api/image/info', {
          root: STATE.currentRoot,
          path: file.path,
          t: file.mtime,
        })
          .then((info) => {
            file.__imageInfo = info;
            applyImageInfo(info);
          })
          .catch(() => {});
      }
    }

    loadCurrentImage();
  }

  // ---------- PDF 分页高清阅读器 ----------
  function renderPdfErrorBox(shell, file, message) {
    shell.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'binary-box';
    const p = document.createElement('p');
    p.textContent = message;
    box.appendChild(p);

    const actions = document.createElement('div');
    actions.className = 'pdf-error-actions';

    const extBtn = document.createElement('button');
    extBtn.type = 'button';
    extBtn.className = 'sm-btn primary';
    extBtn.textContent = '使用系统默认应用打开';
    extBtn.addEventListener('click', () => runAction('openExternal', file.path));
    actions.appendChild(extBtn);

    if (file.uri && window.sidecar?.ui?.toggleAuxPane) {
      const nativeBtn = document.createElement('button');
      nativeBtn.type = 'button';
      nativeBtn.className = 'sm-btn';
      nativeBtn.textContent = '在 Antigravity 原生标签页打开';
      nativeBtn.addEventListener('click', () => {
        window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: file.uri });
      });
      actions.appendChild(nativeBtn);
    }

    box.appendChild(actions);
    shell.appendChild(box);
  }

  function getPdfRenderDpi(zoom) {
    if (zoom === 'fit') return 150;
    const num = Number(zoom);
    if (!Number.isFinite(num) || num <= 125) return 150;
    if (num <= 150) return 216;
    return 260;
  }

  async function renderPdfPreview(container, file) {
    const token = ++STATE.pdfRenderToken;
    const shell = document.createElement('div');
    shell.className = 'pdf-shell';

    const loadingBox = document.createElement('div');
    loadingBox.className = 'pdf-loading-state';
    loadingBox.textContent = '正在解析 PDF 页面…';
    shell.appendChild(loadingBox);
    container.appendChild(shell);

    let info = file.__pdfInfo || null;
    if (!info) {
      try {
        info = await apiGet('/api/pdf/info', {
          root: STATE.currentRoot,
          path: file.path,
          t: file.mtime,
        });
        file.__pdfInfo = info;
      } catch (err) {
        if (token !== STATE.pdfRenderToken || !shell.isConnected) return;
        const msg =
          err.status === 404
            ? 'PDF 渲染后端尚未重载，请在插件管理页关闭再开启一次 Better Sidebar 即可生效。'
            : err.message || '读取 PDF 失败';
        renderPdfErrorBox(shell, file, msg);
        return;
      }
    }

    if (token !== STATE.pdfRenderToken || !shell.isConnected) return;
    const total = Number(info.pageCount || info.pages?.length || 0);
    if (total <= 0) {
      renderPdfErrorBox(shell, file, '该 PDF 不包含可渲染的页面。');
      return;
    }

    STATE.pdfPage = Math.max(1, Math.min(total, STATE.pdfPage || 1));
    shell.innerHTML = '';

    // 顶部固定工具栏
    const toolbar = document.createElement('div');
    toolbar.className = 'pdf-toolbar';

    const navGroup = document.createElement('div');
    navGroup.className = 'pdf-toolbar-group';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'sm-btn';
    prevBtn.textContent = '上一页';

    const pageInput = document.createElement('input');
    pageInput.type = 'number';
    pageInput.className = 'pdf-page-input';
    pageInput.min = '1';
    pageInput.max = String(total);
    pageInput.value = String(STATE.pdfPage);
    pageInput.setAttribute('aria-label', '当前页码');

    const totalSpan = document.createElement('span');
    totalSpan.className = 'pdf-page-total';
    totalSpan.textContent = `/ ${total} 页`;

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'sm-btn';
    nextBtn.textContent = '下一页';

    navGroup.appendChild(prevBtn);
    navGroup.appendChild(pageInput);
    navGroup.appendChild(totalSpan);
    navGroup.appendChild(nextBtn);
    toolbar.appendChild(navGroup);

    const toolGroup = document.createElement('div');
    toolGroup.className = 'pdf-toolbar-group';

    const zoomSelect = document.createElement('select');
    zoomSelect.className = 'pdf-zoom-select';
    zoomSelect.setAttribute('aria-label', 'PDF 缩放比例');
    for (const optDef of [
      { value: 'fit', label: '适应宽度' },
      { value: '75', label: '75%' },
      { value: '100', label: '100%' },
      { value: '125', label: '125%' },
      { value: '150', label: '150%' },
      { value: '200', label: '200%' },
    ]) {
      const opt = document.createElement('option');
      opt.value = optDef.value;
      opt.textContent = optDef.label;
      zoomSelect.appendChild(opt);
    }
    zoomSelect.value = String(STATE.pdfZoom);
    zoomSelect.disabled = STATE.pdfTextMode;

    const copyTextBtn = document.createElement('button');
    copyTextBtn.type = 'button';
    copyTextBtn.className = 'sm-btn';
    copyTextBtn.textContent = '复制本页';

    const textModeBtn = document.createElement('button');
    textModeBtn.type = 'button';
    textModeBtn.className = `sm-btn ${STATE.pdfTextMode ? 'primary' : ''}`;
    textModeBtn.textContent = STATE.pdfTextMode ? '页面视图' : '文本视图';

    toolGroup.appendChild(zoomSelect);
    toolGroup.appendChild(copyTextBtn);
    toolGroup.appendChild(textModeBtn);
    toolbar.appendChild(toolGroup);
    shell.appendChild(toolbar);

    // 主阅读区域（页面图列表 + 文本视图）
    const viewport = document.createElement('div');
    viewport.className = 'pdf-viewport';

    const pagesWrap = document.createElement('div');
    pagesWrap.className = `pdf-pages ${STATE.pdfTextMode ? 'hidden' : ''}`;

    const textPanel = document.createElement('div');
    textPanel.className = `pdf-text-panel ${STATE.pdfTextMode ? '' : 'hidden'}`;

    viewport.appendChild(pagesWrap);
    viewport.appendChild(textPanel);
    shell.appendChild(viewport);

    const textCache = new Map();
    const pageCards = [];
    let io = null;

    const syncPageControls = () => {
      prevBtn.disabled = STATE.pdfPage <= 1;
      nextBtn.disabled = STATE.pdfPage >= total;
      if (document.activeElement !== pageInput) {
        pageInput.value = String(STATE.pdfPage);
      }
    };

    const fetchPageText = async (pageNum) => {
      if (textCache.has(pageNum)) return textCache.get(pageNum);
      const data = await apiGet('/api/pdf/text', {
        root: STATE.currentRoot,
        path: file.path,
        page: String(pageNum),
        t: file.mtime,
      });
      const txt = data.text || '';
      textCache.set(pageNum, txt);
      return txt;
    };

    const renderTextPanel = async (pageNum) => {
      textPanel.innerHTML = `<div class="pdf-text-meta">第 ${pageNum} / ${total} 页文本提取</div><div class="pdf-loading-state">正在提取第 ${pageNum} 页文字…</div>`;
      try {
        const txt = await fetchPageText(pageNum);
        if (token !== STATE.pdfRenderToken || !shell.isConnected || STATE.pdfPage !== pageNum) return;
        textPanel.innerHTML = '';
        const meta = document.createElement('div');
        meta.className = 'pdf-text-meta';
        meta.textContent = `第 ${pageNum} / ${total} 页纯文本（支持自由划词复制）`;
        const pre = document.createElement('pre');
        pre.className = 'pdf-text-content';
        pre.textContent = txt.trim() ? txt : '（本页未检测到可提取的文字层，可能是扫描图片页）';
        textPanel.appendChild(meta);
        textPanel.appendChild(pre);
      } catch (err) {
        if (token !== STATE.pdfRenderToken || !shell.isConnected) return;
        textPanel.innerHTML = `<div class="binary-box"><p>${esc(err.message || '提取文本失败')}</p></div>`;
      }
    };

    const loadPageImage = (card, pageNum) => {
      if (token !== STATE.pdfRenderToken || !shell.isConnected) return;
      const dpi = getPdfRenderDpi(STATE.pdfZoom);
      const loadKey = `${dpi}|${file.mtime}`;
      if (card.dataset.loadedKey === loadKey) return;
      card.dataset.loadedKey = loadKey;

      const canvas = card.querySelector('.pdf-page-canvas');
      canvas.innerHTML = `<div class="pdf-page-loading">第 ${pageNum} 页加载中…</div>`;

      const pageUrl = `/api/pdf/page?root=${encodeURIComponent(STATE.currentRoot)}&path=${encodeURIComponent(file.path)}&page=${pageNum}&dpi=${dpi}&t=${file.mtime}`;
      const img = document.createElement('img');
      img.className = 'pdf-page-img';
      img.alt = `${file.name} 第 ${pageNum} 页`;

      img.addEventListener('load', () => {
        if (token !== STATE.pdfRenderToken || !shell.isConnected) return;
        canvas.innerHTML = '';
        canvas.appendChild(img);
      });

      img.addEventListener('error', () => {
        if (token !== STATE.pdfRenderToken || !shell.isConnected) return;
        card.dataset.loadedKey = '';
        canvas.innerHTML = '';
        const errWrap = document.createElement('div');
        errWrap.className = 'pdf-page-error';
        const span = document.createElement('span');
        span.textContent = `第 ${pageNum} 页渲染失败`;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'sm-btn';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => loadPageImage(card, pageNum));
        errWrap.appendChild(span);
        errWrap.appendChild(retryBtn);
        canvas.appendChild(errWrap);
      });

      img.addEventListener('click', () => {
        openLightbox({
          type: 'img',
          src: pageUrl,
          title: `${file.name} · 第 ${pageNum} 页`,
          lightCanvas: true,
        });
      });

      img.src = pageUrl;
    };

    const buildPageCards = () => {
      if (io) {
        io.disconnect();
        io = null;
      }
      pagesWrap.innerHTML = '';
      pageCards.length = 0;

      const pagesMeta = Array.isArray(info.pages) && info.pages.length === total
        ? info.pages
        : Array.from({ length: total }, (_, idx) => ({ page: idx + 1, width: 595, height: 842 }));

      for (const pm of pagesMeta) {
        const card = document.createElement('div');
        card.className = 'pdf-page-card';
        card.dataset.page = String(pm.page);

        const ptW = Number(pm.width) > 0 ? Number(pm.width) : 595;
        const ptH = Number(pm.height) > 0 ? Number(pm.height) : 842;
        if (STATE.pdfZoom === 'fit') {
          card.style.width = '100%';
          card.style.maxWidth = '920px';
        } else {
          const pxW = Math.max(240, Math.round(ptW * (Number(STATE.pdfZoom) / 100) * 1.333));
          card.style.width = `${pxW}px`;
          card.style.maxWidth = 'none';
        }

        const canvas = document.createElement('div');
        canvas.className = 'pdf-page-canvas';
        canvas.style.aspectRatio = `${ptW} / ${ptH}`;
        canvas.innerHTML = `<div class="pdf-page-loading">第 ${pm.page} 页</div>`;

        const badge = document.createElement('div');
        badge.className = 'pdf-page-badge';
        badge.textContent = `${pm.page} / ${total}`;

        card.appendChild(canvas);
        card.appendChild(badge);
        pagesWrap.appendChild(card);
        pageCards.push(card);
      }

      // 优先立即加载当前页及邻近页，确保首屏与切换缩放即刻显示
      const immediatePages = new Set([1, Math.min(2, total), STATE.pdfPage]);
      for (const pNum of immediatePages) {
        const c = pageCards[pNum - 1];
        if (c) loadPageImage(c, pNum);
      }

      if (typeof IntersectionObserver !== 'undefined') {
        io = new IntersectionObserver(
          (entries) => {
            if (token !== STATE.pdfRenderToken || !shell.isConnected) {
              io?.disconnect();
              return;
            }
            for (const entry of entries) {
              if (entry.isIntersecting) {
                const pNum = Number(entry.target.dataset.page || 0);
                if (pNum > 0) loadPageImage(entry.target, pNum);
              }
            }
          },
          { root: viewport, rootMargin: '600px 0px', threshold: 0.01 }
        );
        for (const card of pageCards) {
          io.observe(card);
        }
      } else {
        pageCards.slice(0, 10).forEach((card, idx) => loadPageImage(card, idx + 1));
      }
    };

    const goToPage = (targetPage, smooth = true) => {
      const clamped = Math.max(1, Math.min(total, Number(targetPage) || 1));
      STATE.pdfPage = clamped;
      syncPageControls();
      if (STATE.pdfTextMode) {
        renderTextPanel(clamped);
        return;
      }
      const card = pageCards[clamped - 1];
      if (card) {
        loadPageImage(card, clamped);
        card.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
      }
    };

    // 滚动同步当前页码
    let scrollRaf = 0;
    viewport.addEventListener('scroll', () => {
      if (STATE.pdfTextMode || token !== STATE.pdfRenderToken || !shell.isConnected) return;
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (STATE.pdfTextMode || pageCards.length === 0) return;
        const vpRect = viewport.getBoundingClientRect();
        const anchorY = vpRect.top + vpRect.height * 0.3;
        let bestPage = STATE.pdfPage;
        let bestDist = Infinity;
        for (const card of pageCards) {
          const r = card.getBoundingClientRect();
          const center = (r.top + r.bottom) / 2;
          const dist = Math.abs(center - anchorY);
          if (dist < bestDist) {
            bestDist = dist;
            bestPage = Number(card.dataset.page || bestPage);
          }
        }
        if (bestPage !== STATE.pdfPage) {
          STATE.pdfPage = bestPage;
          syncPageControls();
        }
      });
    });

    prevBtn.addEventListener('click', () => goToPage(STATE.pdfPage - 1));
    nextBtn.addEventListener('click', () => goToPage(STATE.pdfPage + 1));
    pageInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        goToPage(pageInput.value);
        pageInput.blur();
      }
    });
    pageInput.addEventListener('change', () => goToPage(pageInput.value));

    zoomSelect.addEventListener('change', () => {
      STATE.pdfZoom = zoomSelect.value;
      const keepPage = STATE.pdfPage;
      buildPageCards();
      if (!STATE.pdfTextMode) {
        const card = pageCards[keepPage - 1];
        if (card) card.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    });

    copyTextBtn.addEventListener('click', async () => {
      const targetPage = STATE.pdfPage;
      try {
        const txt = await fetchPageText(targetPage);
        if (!txt.trim()) {
          showToast('该页无可提取文字（可能是扫描件）');
          return;
        }
        await navigator.clipboard.writeText(txt);
        showToast(`已复制第 ${targetPage} 页文字`);
      } catch (err) {
        showToast(`复制失败：${err.message}`);
      }
    });

    textModeBtn.addEventListener('click', () => {
      STATE.pdfTextMode = !STATE.pdfTextMode;
      textModeBtn.classList.toggle('primary', STATE.pdfTextMode);
      textModeBtn.textContent = STATE.pdfTextMode ? '页面视图' : '文本视图';
      zoomSelect.disabled = STATE.pdfTextMode;
      pagesWrap.classList.toggle('hidden', STATE.pdfTextMode);
      textPanel.classList.toggle('hidden', !STATE.pdfTextMode);
      if (STATE.pdfTextMode) {
        renderTextPanel(STATE.pdfPage);
      } else {
        const card = pageCards[STATE.pdfPage - 1];
        if (card) {
          loadPageImage(card, STATE.pdfPage);
          card.scrollIntoView({ behavior: 'auto', block: 'start' });
        }
      }
    });

    syncPageControls();
    buildPageCards();
    if (STATE.pdfTextMode) {
      renderTextPanel(STATE.pdfPage);
    }
  }

  // ---------- Office 结构化预览 ----------
  function renderOfficePreview(container, office) {
    const shell = document.createElement('div');
    shell.className = 'office-shell';

    if (office.format === 'docx') {
      const note = document.createElement('div');
      note.className = 'office-note-bar';
      note.textContent = office.truncated
        ? 'Word 内容预览（文档较长，仅展示前 500 个区块；点击右上角播放图标可用本机应用打开）'
        : 'Word 内容预览（只读）；如需完整排版请点击右上角用系统应用打开';
      shell.appendChild(note);

      const mdView = document.createElement('div');
      mdView.className = 'md-view';
      for (const blk of office.blocks || []) {
        if (blk.type === 'paragraph') {
          const tag = blk.level > 0 ? `h${Math.min(blk.level, 4)}` : 'p';
          const el = document.createElement(tag);
          el.textContent = blk.text;
          mdView.appendChild(el);
        } else if (blk.type === 'table') {
          const tbl = document.createElement('table');
          tbl.className = 'data-table';
          (blk.rows || []).forEach((row, rIdx) => {
            const tr = document.createElement('tr');
            for (const cell of row) {
              const td = document.createElement(rIdx === 0 ? 'th' : 'td');
              td.textContent = cell;
              tr.appendChild(td);
            }
            tbl.appendChild(tr);
          });
          mdView.appendChild(tbl);
        }
      }
      if ((office.blocks || []).length === 0) {
        mdView.innerHTML = '<p style="color:var(--muted-fg)">文档中暂无可提取的文字或表格内容。</p>';
      }
      const scrollBox = document.createElement('div');
      scrollBox.style.overflow = 'auto';
      scrollBox.style.flex = '1';
      scrollBox.appendChild(mdView);
      shell.appendChild(scrollBox);
      container.appendChild(shell);
      return;
    }

    if (office.format === 'xlsx') {
      const sheets = office.sheets || [];
      if (sheets.length === 0) {
        shell.innerHTML = '<div class="binary-box"><p>工作簿中没有工作表</p></div>';
        container.appendChild(shell);
        return;
      }
      if (STATE.activeSheetIdx >= sheets.length) STATE.activeSheetIdx = 0;

      const tabs = document.createElement('div');
      tabs.className = 'sheet-tabs';
      sheets.forEach((sh, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sheet-tab ${idx === STATE.activeSheetIdx ? 'active' : ''}`;
        btn.textContent = sh.name;
        btn.addEventListener('click', () => {
          STATE.activeSheetIdx = idx;
          renderPreview();
        });
        tabs.appendChild(btn);
      });
      shell.appendChild(tabs);

      const cur = sheets[STATE.activeSheetIdx];
      const note = document.createElement('div');
      note.className = 'office-note-bar';
      note.textContent = `工作表「${cur.name}」：共 ${cur.maxRow} 行 × ${cur.maxCol} 列${cur.truncated ? '（仅展示前 150 行）' : ''}`;
      shell.appendChild(note);

      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'data-table';
      (cur.rows || []).forEach((row, rIdx) => {
        const tr = document.createElement('tr');
        for (const val of row) {
          const td = document.createElement(rIdx === 0 ? 'th' : 'td');
          td.textContent = val;
          tr.appendChild(td);
        }
        tbl.appendChild(tr);
      });
      wrap.appendChild(tbl);
      shell.appendChild(wrap);
      container.appendChild(shell);
      return;
    }

    if (office.format === 'pptx') {
      const note = document.createElement('div');
      note.className = 'office-note-bar';
      note.textContent = `PowerPoint 共 ${office.totalSlides || 0} 页幻灯片${office.truncated ? '（仅展示前 100 页）' : ''}`;
      shell.appendChild(note);

      const list = document.createElement('div');
      list.className = 'ppt-list';
      list.style.overflow = 'auto';
      list.style.flex = '1';

      for (const sl of office.slides || []) {
        const card = document.createElement('div');
        card.className = 'ppt-card';

        const head = document.createElement('div');
        head.className = 'ppt-card-head';
        const num = document.createElement('span');
        num.className = 'ppt-num';
        num.textContent = `P${sl.index}`;
        const title = document.createElement('span');
        title.className = 'ppt-title';
        title.textContent = sl.title || '（无标题幻灯片）';
        head.appendChild(num);
        head.appendChild(title);
        card.appendChild(head);

        for (const txt of sl.texts || []) {
          const p = document.createElement('div');
          p.className = 'ppt-text';
          p.textContent = txt;
          card.appendChild(p);
        }

        for (const tblRows of sl.tables || []) {
          const tbl = document.createElement('table');
          tbl.className = 'data-table';
          tblRows.forEach((row, rIdx) => {
            const tr = document.createElement('tr');
            for (const c of row) {
              const td = document.createElement(rIdx === 0 ? 'th' : 'td');
              td.textContent = c;
              tr.appendChild(td);
            }
            tbl.appendChild(tr);
          });
          card.appendChild(tbl);
        }

        if (sl.notes) {
          const nDiv = document.createElement('div');
          nDiv.className = 'ppt-notes';
          nDiv.textContent = `演讲备注：${sl.notes}`;
          card.appendChild(nDiv);
        }
        list.appendChild(card);
      }

      shell.appendChild(list);
      container.appendChild(shell);
    }
  }

  // ---------- 路径解析、Markdown / SVG / KaTeX 渲染与 Lightbox ----------
  const PH_START = '\uE000';
  const PH_END = '\uE001';
  const SVG_FORBIDDEN_TAGS = new Set([
    'script',
    'iframe',
    'frame',
    'frameset',
    'object',
    'embed',
    'applet',
    'base',
    'meta',
    'link',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'audio',
    'video',
    'source',
    'portal',
    'template',
    'noscript',
    'handler',
    'set',
  ]);
  const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp|avif|svg\+xml)(?:;|,)/i;
  const SAFE_SVG_EMBED_DATA_RE = /^data:image\/(png|jpeg|jpg|gif|webp|avif)(?:;|,)/i;

  function normalizePosixPath(inputPath) {
    const normalized = String(inputPath || '').replace(/\\/g, '/');
    const hasLeadingSlash = normalized.startsWith('/');
    const stack = [];
    for (const seg of normalized.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length > 0 && stack[stack.length - 1] !== '..') {
          stack.pop();
        } else if (!hasLeadingSlash) {
          stack.push('..');
        }
      } else {
        stack.push(seg);
      }
    }
    const joined = stack.join('/');
    if (hasLeadingSlash) return `/${joined}`;
    return joined || '.';
  }

  function safeDecodeUri(str) {
    try {
      return decodeURIComponent(str);
    } catch {
      return str;
    }
  }

  function splitUrlSuffix(raw) {
    const hashIdx = raw.indexOf('#');
    const beforeHash = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
    const hash = hashIdx === -1 ? '' : raw.slice(hashIdx);
    const qIdx = beforeHash.indexOf('?');
    const base = qIdx === -1 ? beforeHash : beforeHash.slice(0, qIdx);
    const query = qIdx === -1 ? '' : beforeHash.slice(qIdx);
    return { base, query, hash };
  }

  /**
   * 将 Markdown 或 HTML 中的图片/链接路径解析为可直接访问的 URL 或工作区文件路径。
   */
  function resolveLocalAssetPath(rawSrc, mdFile, workspaceRoot) {
    if (!rawSrc || typeof rawSrc !== 'string') return { kind: 'invalid', url: '' };
    const trimmed = rawSrc.trim();
    if (!trimmed) return { kind: 'invalid', url: '' };

    if (/^(javascript|vbscript):/i.test(trimmed)) {
      return { kind: 'blocked', url: '' };
    }
    if (/^data:/i.test(trimmed)) {
      if (!SAFE_DATA_IMAGE_RE.test(trimmed)) return { kind: 'blocked', url: '' };
      return {
        kind: 'data',
        url: trimmed,
        isSvg: /^data:image\/svg\+xml/i.test(trimmed),
      };
    }
    if (/^https?:\/\//i.test(trimmed)) {
      const { base } = splitUrlSuffix(trimmed);
      return {
        kind: 'external',
        url: trimmed,
        isSvg: /\.svg$/i.test(base),
      };
    }
    if (/^(mailto|tel):/i.test(trimmed)) {
      return { kind: 'external', url: trimmed, isSvg: false };
    }
    if (trimmed.startsWith('#')) {
      return { kind: 'anchor', url: trimmed, isSvg: false };
    }

    let targetInput = trimmed;
    if (/^file:\/\//i.test(targetInput)) {
      try {
        targetInput = new URL(targetInput).pathname;
      } catch {
        return { kind: 'invalid', url: '' };
      }
    }

    const { base, hash } = splitUrlSuffix(targetInput);
    const decodedBase = base
      .split('/')
      .map((seg) => safeDecodeUri(seg))
      .join('/');

    const root = workspaceRoot || STATE.currentRoot || '';
    const mdPath = mdFile?.path || '';
    const mdDir = mdPath ? mdPath.slice(0, mdPath.lastIndexOf('/')) || root : root;

    let resolvedPath;
    if (decodedBase.startsWith('/')) {
      if (root && (decodedBase === root || decodedBase.startsWith(`${root}/`))) {
        resolvedPath = normalizePosixPath(decodedBase);
      } else {
        resolvedPath = normalizePosixPath(`${root}${decodedBase}`);
      }
    } else {
      resolvedPath = normalizePosixPath(mdDir ? `${mdDir}/${decodedBase}` : decodedBase);
    }

    const stamp = encodeURIComponent(mdFile?.mtime || Date.now());
    const rawUrl = `/api/raw?root=${encodeURIComponent(root)}&path=${encodeURIComponent(resolvedPath)}&t=${stamp}${hash}`;
    return {
      kind: 'local',
      url: rawUrl,
      filePath: resolvedPath,
      hash,
      isSvg: /\.svg$/i.test(resolvedPath),
    };
  }

  function isEscapedAt(str, index) {
    let bs = 0;
    for (let k = index - 1; k >= 0 && str[k] === '\\'; k--) bs++;
    return bs % 2 === 1;
  }

  function stripBlockquotePrefix(text, depth) {
    if (!depth) return text;
    return text
      .split('\n')
      .map((line) => {
        let cur = line;
        for (let d = 0; d < depth; d++) {
          const m = cur.match(/^\s{0,3}>\s?(.*)$/);
          if (m) cur = m[1];
          else break;
        }
        return cur;
      })
      .join('\n');
  }

  function protectInlineCode(str, tempInlineCodes) {
    let res = '';
    let idx = 0;
    while (idx < str.length) {
      if (str[idx] === '\\' && idx + 1 < str.length && str[idx + 1] === '`') {
        res += str.slice(idx, idx + 2);
        idx += 2;
        continue;
      }
      if (str[idx] === '`') {
        let tickEnd = idx;
        while (tickEnd < str.length && str[tickEnd] === '`') tickEnd++;
        const tickLen = tickEnd - idx;
        let search = tickEnd;
        let foundClose = -1;
        while (search < str.length) {
          if (str[search] === '\n' && str[search + 1] === '\n') break;
          if (str[search] === '`') {
            let closeEnd = search;
            while (closeEnd < str.length && str[closeEnd] === '`') closeEnd++;
            if (closeEnd - search === tickLen) {
              foundClose = closeEnd;
              break;
            }
            search = closeEnd;
            continue;
          }
          search++;
        }
        if (foundClose !== -1) {
          const id = tempInlineCodes.length;
          tempInlineCodes.push(str.slice(idx, foundClose));
          res += `${PH_START}BSICODE${id}${PH_END}`;
          idx = foundClose;
          continue;
        }
        res += str.slice(idx, tickEnd);
        idx = tickEnd;
        continue;
      }
      res += str[idx];
      idx++;
    }
    return res;
  }

  function extractInlineSvgs(str, ctx) {
    let res = '';
    let idx = 0;
    const lower = str.toLowerCase();
    const stripTags = (s) => s.replace(/<\/?[a-zA-Z][^>]*>/g, '').trim();

    while (idx < str.length) {
      const start = lower.indexOf('<svg', idx);
      if (start === -1) {
        res += str.slice(idx);
        break;
      }
      const nextCh = str[start + 4] || '';
      if (!/[\s>/]/.test(nextCh)) {
        res += str.slice(idx, start + 4);
        idx = start + 4;
        continue;
      }

      let depth = 0;
      let pos = start;
      let endPos = -1;
      while (pos < str.length) {
        if (str[pos] === '<') {
          if (lower.startsWith('<svg', pos) && /[\s>/]/.test(str[pos + 4] || '')) {
            depth++;
            pos += 4;
            let quote = '';
            let selfClosed = false;
            while (pos < str.length) {
              const ch = str[pos];
              if (quote) {
                if (ch === quote) quote = '';
              } else if (ch === '"' || ch === "'") {
                quote = ch;
              } else if (ch === '>') {
                if (str[pos - 1] === '/') selfClosed = true;
                pos++;
                break;
              }
              pos++;
            }
            if (selfClosed) {
              depth--;
              if (depth === 0) {
                endPos = pos;
                break;
              }
            }
            continue;
          }
          if (lower.startsWith('</svg', pos) && /[\s>]/.test(str[pos + 5] || '')) {
            const closeGt = str.indexOf('>', pos + 5);
            if (closeGt === -1) break;
            depth--;
            pos = closeGt + 1;
            if (depth <= 0) {
              endPos = pos;
              break;
            }
            continue;
          }
        }
        pos++;
      }

      if (endPos === -1) {
        res += str.slice(idx, start + 4);
        idx = start + 4;
        continue;
      }

      res += str.slice(idx, start);
      const rawSvg = str.slice(start, endPos);

      const lineStart = str.lastIndexOf('\n', start - 1) + 1;
      const lineEndIdx = str.indexOf('\n', endPos);
      const lineEnd = lineEndIdx === -1 ? str.length : lineEndIdx;
      const beforeSameLine = str.slice(lineStart, start);
      const afterSameLine = str.slice(endPos, lineEnd);
      const beforeClean = stripTags(beforeSameLine.replace(/^(?:\s{0,3}>\s?)+/, ''));
      const afterClean = stripTags(afterSameLine);
      const hasTextAround = beforeClean.length > 0 || afterClean.length > 0;

      const openTagMatch = rawSvg.match(/^<svg\b([^>]*)>/i);
      const attrs = openTagMatch ? openTagMatch[1] : '';
      const wMatch = attrs.match(/\bwidth\s*=\s*["']?([\d.]+)(?:px)?["']?/i);
      const hMatch = attrs.match(/\bheight\s*=\s*["']?([\d.]+)(?:px)?["']?/i);
      const vbMatch = attrs.match(/\bviewBox\s*=\s*["']?\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']?/i);
      const wVal = wMatch ? parseFloat(wMatch[1]) : NaN;
      const hVal = hMatch ? parseFloat(hMatch[1]) : NaN;
      const vbW = vbMatch ? parseFloat(vbMatch[1]) : NaN;
      const vbH = vbMatch ? parseFloat(vbMatch[2]) : NaN;
      const hasW = !Number.isNaN(wVal);
      const hasH = !Number.isNaN(hVal);
      const hasVb = !Number.isNaN(vbW) && !Number.isNaN(vbH);

      let isSmallIcon = false;
      if (hasW && hasH) {
        isSmallIcon = wVal <= 36 && hVal <= 36;
      } else if (hasW || hasH) {
        const singleDim = hasW ? wVal : hVal;
        isSmallIcon = singleDim <= 36 && (!hasVb || (vbW <= 48 && vbH <= 48));
      } else if (hasVb) {
        isSmallIcon = vbW <= 36 && vbH <= 36;
      } else {
        isSmallIcon = rawSvg.length < 250;
      }
      const isInline = hasTextAround && isSmallIcon;

      const id = ctx.svgs.length;
      ctx.svgs.push({ raw: rawSvg, fromFence: false, inline: isInline });

      const insideHtmlContainer =
        /<(?:div|figure|center|p|span|a)\b[^>]*>\s*$/i.test(beforeSameLine) ||
        /^\s*<\/(?:div|figure|center|p|span|a)>/i.test(afterSameLine) ||
        /^(?:\s{0,3}>\s?)+\s*$/.test(beforeSameLine);

      if (isInline || insideHtmlContainer) {
        res += `${PH_START}BSSVG${id}${PH_END}`;
      } else {
        res += `\n\n${PH_START}BSSVG${id}${PH_END}\n\n`;
      }
      idx = endPos;
    }
    return res;
  }

  function extractDelimitedDisplayMath(str, openDelim, closeDelim, ctx) {
    let res = '';
    let idx = 0;
    const openLen = openDelim.length;
    const closeLen = closeDelim.length;

    while (idx < str.length) {
      const start = str.indexOf(openDelim, idx);
      if (start === -1) {
        res += str.slice(idx);
        break;
      }
      if (isEscapedAt(str, start)) {
        res += str.slice(idx, start + openLen);
        idx = start + openLen;
        continue;
      }
      let search = start + openLen;
      let close = -1;
      while (search < str.length) {
        const candidate = str.indexOf(closeDelim, search);
        if (candidate === -1) break;
        if (!isEscapedAt(str, candidate)) {
          close = candidate;
          break;
        }
        search = candidate + closeLen;
      }
      if (close === -1) {
        res += str.slice(idx, start + openLen);
        idx = start + openLen;
        continue;
      }

      const lineStart = str.lastIndexOf('\n', start - 1) + 1;
      const beforeOnLine = str.slice(lineStart, start);
      const bqMatch = beforeOnLine.match(/^((?:\s{0,3}>\s?)+)\s*$/);
      const bqDepth = bqMatch ? (bqMatch[1].match(/>/g) || []).length : 0;
      const rawBody = str.slice(start + openLen, close);
      const cleanTex = stripBlockquotePrefix(rawBody, bqDepth).trim();

      res += str.slice(idx, start);
      if (!cleanTex) {
        res += str.slice(start, close + closeLen);
        idx = close + closeLen;
        continue;
      }

      const id = ctx.maths.length;
      ctx.maths.push({ tex: cleanTex, displayMode: true, fromFence: false });

      if (bqMatch) {
        res += `${PH_START}BSMATH${id}${PH_END}`;
      } else {
        res += `\n\n${PH_START}BSMATH${id}${PH_END}\n\n`;
      }
      idx = close + closeLen;
    }
    return res;
  }

  function extractTopLevelEnvironments(str, ctx) {
    const envRe =
      /\\begin\{(equation\*?|align\*?|aligned|gather\*?|multline\*?|alignat\*?|flalign\*?|split|cases|CD|[pbvBV]?matrix)\}([\s\S]*?)\\end\{\1\}/g;
    return str.replace(envRe, (fullMatch, _env, _body, offset) => {
      if (isEscapedAt(str, offset)) return fullMatch;
      const lineStart = str.lastIndexOf('\n', offset - 1) + 1;
      const beforeOnLine = str.slice(lineStart, offset);
      const bqMatch = beforeOnLine.match(/^((?:\s{0,3}>\s?)+)\s*$/);
      const bqDepth = bqMatch ? (bqMatch[1].match(/>/g) || []).length : 0;
      const cleanTex = stripBlockquotePrefix(fullMatch, bqDepth).trim();
      const id = ctx.maths.length;
      ctx.maths.push({ tex: cleanTex, displayMode: true, fromFence: false });
      return bqMatch ? `${PH_START}BSMATH${id}${PH_END}` : `\n\n${PH_START}BSMATH${id}${PH_END}\n\n`;
    });
  }

  function extractInlineParenMath(str, ctx) {
    let res = '';
    let idx = 0;
    while (idx < str.length) {
      const start = str.indexOf('\\(', idx);
      if (start === -1) {
        res += str.slice(idx);
        break;
      }
      if (isEscapedAt(str, start)) {
        res += str.slice(idx, start + 2);
        idx = start + 2;
        continue;
      }
      let search = start + 2;
      let close = -1;
      while (search < str.length) {
        const blank = str.indexOf('\n\n', search);
        const candidate = str.indexOf('\\)', search);
        if (candidate === -1 || (blank !== -1 && blank < candidate)) break;
        if (!isEscapedAt(str, candidate)) {
          close = candidate;
          break;
        }
        search = candidate + 2;
      }
      if (close === -1) {
        res += str.slice(idx, start + 2);
        idx = start + 2;
        continue;
      }
      const tex = str.slice(start + 2, close).trim();
      if (!tex) {
        res += str.slice(idx, close + 2);
        idx = close + 2;
        continue;
      }
      const id = ctx.maths.length;
      ctx.maths.push({ tex, displayMode: false, fromFence: false });
      res += `${str.slice(idx, start)}${PH_START}BSMATH${id}${PH_END}`;
      idx = close + 2;
    }
    return res;
  }

  function extractInlineDollarMath(str, ctx) {
    let res = '';
    let idx = 0;
    while (idx < str.length) {
      const ch = str[idx];
      if (ch !== '$' || isEscapedAt(str, idx)) {
        res += ch;
        idx++;
        continue;
      }
      if (str[idx + 1] === '$') {
        res += '$$';
        idx += 2;
        continue;
      }
      const prevCh = idx > 0 ? str[idx - 1] : '';
      const nextCh = idx + 1 < str.length ? str[idx + 1] : '';
      if ((prevCh && /[0-9]/.test(prevCh)) || !nextCh || /[\s\r\n]/.test(nextCh)) {
        res += ch;
        idx++;
        continue;
      }

      let p = idx + 1;
      let close = -1;
      while (p < str.length) {
        const cur = str[p];
        if (cur === '\n') break;
        if (cur === '$' && !isEscapedAt(str, p)) {
          if (str[p + 1] !== '$') {
            const closePrev = str[p - 1];
            const closeNext = p + 1 < str.length ? str[p + 1] : '';
            const inner = str.slice(idx + 1, p);
            if (inner.trim().length > 0 && !/[\s]/.test(closePrev) && !(closeNext && /[A-Za-z0-9$]/.test(closeNext))) {
              close = p;
            }
          }
          // 遇到未转义的 $ 要么立即合法闭合，要么中止当前候选搜索（防货币误跨越）
          break;
        }
        p++;
      }

      if (close === -1) {
        res += ch;
        idx++;
        continue;
      }
      const tex = str.slice(idx + 1, close).trim();
      const id = ctx.maths.length;
      ctx.maths.push({ tex, displayMode: false, fromFence: false });
      res += `${PH_START}BSMATH${id}${PH_END}`;
      idx = close + 1;
    }
    return res;
  }

  /**
   * 三阶段管线第 1 阶段：词法保护并提取围栏 SVG/Math、内联 SVG、LaTeX 公式，同时保护代码区。
   */
  function preprocessMarkdown(md) {
    const ctx = { svgs: [], maths: [], phStart: PH_START, phEnd: PH_END };
    const tempCodes = [];
    const tempInlineCodes = [];

    const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
    const outLines = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const m = line.match(/^((?:\s{0,3}>\s?)*)\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (m) {
        const bqPrefix = m[1] || '';
        const fence = m[2];
        const fenceChar = fence[0];
        const fenceLen = fence.length;
        const info = m[3] || '';
        if (!(fenceChar === '`' && info.includes('`'))) {
          const lang = info.trim().split(/\s+/)[0].toLowerCase();
          const rawBlockLines = [line];
          const innerLines = [];
          const bqDepth = bqPrefix ? (bqPrefix.match(/>/g) || []).length : 0;
          let j = i + 1;
          while (j < lines.length) {
            const cur = lines[j];
            rawBlockLines.push(cur);
            const stripped = bqDepth ? stripBlockquotePrefix(cur, bqDepth) : cur;
            const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
            if (closeRe.test(stripped)) {
              j++;
              break;
            }
            innerLines.push(stripped);
            j++;
          }
          const innerCode = innerLines.join('\n');
          if (lang === 'svg') {
            const id = ctx.svgs.length;
            ctx.svgs.push({ raw: innerCode, fromFence: true, inline: false });
            if (bqPrefix) {
              outLines.push(`${bqPrefix}${PH_START}BSSVG${id}${PH_END}`);
            } else {
              outLines.push('', `${PH_START}BSSVG${id}${PH_END}`, '');
            }
          } else if (lang === 'math') {
            const id = ctx.maths.length;
            ctx.maths.push({ tex: innerCode.trim(), displayMode: true, fromFence: true });
            if (bqPrefix) {
              outLines.push(`${bqPrefix}${PH_START}BSMATH${id}${PH_END}`);
            } else {
              outLines.push('', `${PH_START}BSMATH${id}${PH_END}`, '');
            }
          } else {
            const id = tempCodes.length;
            tempCodes.push(rawBlockLines.join('\n'));
            outLines.push(`${PH_START}BSCODE${id}${PH_END}`);
          }
          i = j;
          continue;
        }
      }
      outLines.push(line);
      i++;
    }

    let work = outLines.join('\n');
    work = protectInlineCode(work, tempInlineCodes);
    work = extractInlineSvgs(work, ctx);
    work = extractDelimitedDisplayMath(work, '$$', '$$', ctx);
    work = extractDelimitedDisplayMath(work, '\\[', '\\]', ctx);
    work = extractTopLevelEnvironments(work, ctx);
    work = extractInlineParenMath(work, ctx);
    work = extractInlineDollarMath(work, ctx);

    work = work.replace(/\uE000BSICODE(\d+)\uE001/g, (_, id) => tempInlineCodes[Number(id)]);
    work = work.replace(/\uE000BSCODE(\d+)\uE001/g, (_, id) => tempCodes[Number(id)]);

    return { markdown: work, ctx };
  }

  /**
   * 仅当 window.marked 暂不可用时的增强降级解析器。
   */
  function renderInlineMdFallback(raw) {
    const inlineCodes = [];
    let s = String(raw || '').replace(/`([^`\n]+)`/g, (_, code) => {
      const id = inlineCodes.length;
      inlineCodes.push(`<code>${esc(code)}</code>`);
      return `${PH_START}FBIC${id}${PH_END}`;
    });
    const mediaHtml = [];
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, alt, src, title) => {
      const id = mediaHtml.length;
      const tAttr = title ? ` title="${esc(title)}"` : '';
      mediaHtml.push(`<img src="${esc(src)}" alt="${esc(alt)}"${tAttr}>`);
      return `${PH_START}FBIMG${id}${PH_END}`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => {
      const id = mediaHtml.length;
      if (/^(javascript|vbscript):/i.test(href.trim())) {
        mediaHtml.push(esc(text));
      } else {
        mediaHtml.push(`<a href="${esc(href)}">${esc(text)}</a>`);
      }
      return `${PH_START}FBIMG${id}${PH_END}`;
    });
    s = esc(s);
    s = s.replace(/\\\$/g, '$');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    s = s.replace(/\uE000FBIMG(\d+)\uE001/g, (_, id) => mediaHtml[Number(id)]);
    s = s.replace(/\uE000FBIC(\d+)\uE001/g, (_, id) => inlineCodes[Number(id)]);
    return s;
  }

  function renderMarkdownFallback(md) {
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})([\w-]*)\s*$/);
      if (fenceMatch) {
        const closeChar = fenceMatch[1][0];
        const closeLen = fenceMatch[1].length;
        const lang = fenceMatch[2] || '';
        const codeLines = [];
        i++;
        const closeRe = new RegExp(`^\\s{0,3}${closeChar}{${closeLen},}\\s*$`);
        while (i < lines.length && !closeRe.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        i++;
        const cls = lang ? ` class="language-${esc(lang)}"` : '';
        out.push(`<pre><code${cls}>${esc(codeLines.join('\n'))}</code></pre>`);
        continue;
      }

      if (!line.trim()) {
        i++;
        continue;
      }

      if (/^\s*\uE000BS(?:SVG|MATH)\d+\uE001\s*$/.test(line)) {
        out.push(line.trim());
        i++;
        continue;
      }

      // 透传单行或多行常见安全 HTML 容器 / <img>
      if (/^\s*<(?:div|p|figure|center|img|details|summary|hr|br)\b/i.test(line)) {
        const htmlLines = [line];
        i++;
        if (!/^.*<\/(?:div|p|figure|center|details)>\s*$/i.test(line) && !/^\s*<(?:img|hr|br)\b/i.test(line)) {
          while (i < lines.length && lines[i].trim()) {
            htmlLines.push(lines[i]);
            const done = /<\/(?:div|p|figure|center|details)>\s*$/i.test(lines[i]);
            i++;
            if (done) break;
          }
        }
        out.push(htmlLines.join('\n'));
        continue;
      }

      if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
        out.push('<hr>');
        i++;
        continue;
      }

      const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (hMatch) {
        const lvl = hMatch[1].length;
        out.push(`<h${lvl}>${renderInlineMdFallback(hMatch[2])}</h${lvl}>`);
        i++;
        continue;
      }

      if (line.startsWith('>')) {
        const qLines = [];
        while (i < lines.length && lines[i].startsWith('>')) {
          qLines.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        out.push(`<blockquote>${qLines.map((l) => renderInlineMdFallback(l)).join('<br>')}</blockquote>`);
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
        const splitRow = (rowLine) =>
          rowLine
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());
        const headers = splitRow(line);
        i += 2;
        let tbl = '<table><thead><tr>' + headers.map((h) => `<th>${renderInlineMdFallback(h)}</th>`).join('') + '</tr></thead><tbody>';
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          const cells = splitRow(lines[i]);
          tbl += '<tr>' + cells.map((c) => `<td>${renderInlineMdFallback(c)}</td>`).join('') + '</tr>';
          i++;
        }
        tbl += '</tbody></table>';
        out.push(tbl);
        continue;
      }

      if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
        const isOrdered = /^\s*\d+\.\s+/.test(line);
        const tag = isOrdered ? 'ol' : 'ul';
        let listHtml = `<${tag}>`;
        while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
          let itemText = lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, '');
          itemText = itemText
            .replace(/^\[x\]\s+/i, '☑ ')
            .replace(/^\[ \]\s+/, '☐ ');
          listHtml += `<li>${renderInlineMdFallback(itemText)}</li>`;
          i++;
        }
        listHtml += `</${tag}>`;
        out.push(listHtml);
        continue;
      }

      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s{0,3}(`{3,}|~{3,})/.test(lines[i]) &&
        !lines[i].startsWith('#') &&
        !lines[i].startsWith('>') &&
        !/^\s*([-*+]|\d+\.)\s+/.test(lines[i]) &&
        !/^(\*{3,}|-{3,}|_{3,})\s*$/.test(lines[i])
      ) {
        pLines.push(lines[i]);
        i++;
      }
      out.push(`<p>${pLines.map((l) => renderInlineMdFallback(l)).join('<br>')}</p>`);
    }
    return out.join('\n');
  }

  /**
   * 清洗 Markdown 转出的 HTML；优先使用本地 DOMPurify，否则启用 DOM 白名单降级清洗。
   */
  function sanitizeHtmlString(rawHtml) {
    let clean = '';
    if (typeof window !== 'undefined' && window.DOMPurify?.sanitize) {
      clean = window.DOMPurify.sanitize(rawHtml, {
        USE_PROFILES: { html: true },
        ADD_TAGS: ['details', 'summary', 'figure', 'figcaption', 'mark', 'kbd', 'sub', 'sup', 'center'],
        ADD_ATTR: ['align', 'target', 'rel', 'open', 'width', 'height', 'loading', 'type', 'checked', 'disabled'],
        FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'textarea', 'select'],
        ALLOW_UNKNOWN_PROTOCOLS: false,
      });
    } else if (typeof document !== 'undefined') {
      const tpl = document.createElement('template');
      tpl.innerHTML = rawHtml;
      for (const node of [...tpl.content.querySelectorAll('*')]) {
        const tag = node.tagName.toLowerCase();
        if (SVG_FORBIDDEN_TAGS.has(tag)) {
          node.remove();
          continue;
        }
        for (const attr of [...node.attributes]) {
          const aname = attr.name.toLowerCase();
          const aval = attr.value.trim();
          if (aname.startsWith('on') || aname === 'srcdoc' || aname === 'formaction') {
            node.removeAttribute(attr.name);
            continue;
          }
          if ((aname === 'href' || aname === 'src') && /^(javascript|vbscript):/i.test(aval)) {
            node.removeAttribute(attr.name);
          }
        }
      }
      clean = tpl.innerHTML;
    } else {
      clean = rawHtml;
    }
    return clean.replace(/<p>\s*(\uE000BS(?:SVG|MATH)\d+\uE001)\s*<\/p>/g, '$1');
  }

  function sanitizeSvgStyleCss(cssText) {
    return String(cssText || '')
      .replace(/@import[^;]*;?/gi, '')
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/javascript\s*:/gi, '')
      .replace(/vbscript\s*:/gi, '')
      .replace(/url\(\s*(['"]?)\s*(?!#)(?!data:image\/(?:png|jpeg|jpg|gif|webp|avif))[^)]*\)/gi, 'url()');
  }

  function sanitizeSvgElement(svgEl) {
    const nodes = [svgEl, ...svgEl.querySelectorAll('*')];
    for (const node of nodes) {
      if (!node.parentNode && node !== svgEl) continue;
      const tag = (node.localName || node.tagName || '').toLowerCase();
      if (node !== svgEl && SVG_FORBIDDEN_TAGS.has(tag)) {
        node.remove();
        continue;
      }

      if (tag === 'style') {
        node.textContent = sanitizeSvgStyleCss(node.textContent);
      }

      for (const attr of [...node.attributes]) {
        const aname = attr.name.toLowerCase();
        const aval = attr.value.trim();

        if (aname.startsWith('on') || aname === 'srcdoc' || aname === 'formaction') {
          node.removeAttribute(attr.name);
          continue;
        }

        if (aname === 'style') {
          if (/javascript:|vbscript:|expression\s*\(|@import/i.test(aval)) {
            node.setAttribute(attr.name, sanitizeSvgStyleCss(aval));
          }
          continue;
        }

        if (aname === 'href' || aname === 'xlink:href' || aname === 'src' || aname === 'action' || aname === 'data') {
          if (aval.startsWith('#')) continue;
          if (SAFE_SVG_EMBED_DATA_RE.test(aval)) continue;
          if (tag === 'a' && (aname === 'href' || aname === 'xlink:href') && /^https?:\/\//i.test(aval)) {
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener noreferrer');
            continue;
          }
          node.removeAttribute(attr.name);
        }
      }
    }

    if (!svgEl.hasAttribute('viewBox')) {
      const wAttr = svgEl.getAttribute('width') || '';
      const hAttr = svgEl.getAttribute('height') || '';
      const wm = wAttr.match(/^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i);
      const hm = hAttr.match(/^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i);
      if (wm && hm && parseFloat(wm[1]) > 0 && parseFloat(hm[1]) > 0) {
        svgEl.setAttribute('viewBox', `0 0 ${wm[1]} ${hm[1]}`);
      }
    }
  }

  /**
   * 解析并净化原始 SVG 源码，支持缺少 xmlns 及包含 HTML 实体的容错解析。
   */
  function parseAndSanitizeSvg(rawSvg) {
    let prepared = String(rawSvg || '')
      .replace(/^\uFEFF/, '')
      .replace(/<\?xml[\s\S]*?\?>/gi, '')
      .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
      .trim();

    if (!/^<svg[\s>/]/i.test(prepared)) {
      const match = prepared.match(/<svg[\s\S]*<\/svg>/i);
      if (!match) return { ok: false, error: '未检测到有效的 <svg> 标签' };
      prepared = match[0];
    }

    prepared = prepared.replace(/^<svg\b([^>]*)>/i, (full, attrs) => {
      let nextAttrs = attrs;
      if (!/\bxmlns\s*=/i.test(nextAttrs)) {
        nextAttrs += ' xmlns="http://www.w3.org/2000/svg"';
      }
      if (/\bxlink:/i.test(prepared) && !/\bxmlns:xlink\s*=/i.test(nextAttrs)) {
        nextAttrs += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
      }
      return `<svg${nextAttrs}>`;
    });

    let svgEl = null;
    if (typeof DOMParser !== 'undefined') {
      try {
        const xmlDoc = new DOMParser().parseFromString(prepared, 'image/svg+xml');
        const hasErr = xmlDoc.querySelector('parsererror');
        const root = xmlDoc.documentElement;
        if (!hasErr && root && (root.localName || root.tagName || '').toLowerCase() === 'svg') {
          svgEl = root;
        }
      } catch {}
    }

    if (!svgEl && typeof document !== 'undefined') {
      const tpl = document.createElement('template');
      tpl.innerHTML = prepared;
      svgEl = tpl.content.querySelector('svg');
    }

    if (!svgEl) {
      return { ok: false, error: 'SVG 语法解析失败' };
    }

    sanitizeSvgElement(svgEl);
    let serialized = '';
    try {
      if (typeof XMLSerializer !== 'undefined') {
        serialized = new XMLSerializer().serializeToString(svgEl);
      } else {
        serialized = svgEl.outerHTML || prepared;
      }
    } catch {
      serialized = svgEl.outerHTML || prepared;
    }

    return { ok: true, svgEl, serialized };
  }

  function renderKatexIntoElement(el, item) {
    if (typeof window !== 'undefined' && window.katex?.render) {
      el.classList.remove('md-math-fallback');
      try {
        window.katex.render(item.tex, el, {
          displayMode: !!item.displayMode,
          throwOnError: false,
          strict: 'ignore',
          trust: false,
          macros: KATEX_MACROS,
        });
      } catch (err) {
        el.classList.add('md-math-fallback');
        el.textContent = item.displayMode ? `$$\n${item.tex}\n$$` : `$${item.tex}$`;
        el.title = err.message || '公式渲染失败';
      }
      return true;
    }
    el.classList.add('md-math-fallback');
    el.textContent = item.displayMode ? `$$\n${item.tex}\n$$` : `$${item.tex}$`;
    return false;
  }

  function ensureKatexFallbackLoaded() {
    if (typeof window === 'undefined' || window.katex?.render) return Promise.resolve(true);
    if (katexFallbackPromise) return katexFallbackPromise;

    katexFallbackPromise = new Promise((resolvePromise) => {
      if (typeof document === 'undefined' || !document.head) {
        resolvePromise(false);
        return;
      }
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/katex.min.css';
      document.head.appendChild(css);

      const loadScript = (src) =>
        new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = src;
          s.onload = () => res();
          s.onerror = () => rej(new Error('load failed'));
          document.head.appendChild(s);
        });

      loadScript('https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/katex.min.js')
        .then(() =>
          loadScript('https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/contrib/mhchem.min.js').catch(() => {})
        )
        .then(() => resolvePromise(!!window.katex?.render))
        .catch(() => resolvePromise(false));
    });
    return katexFallbackPromise;
  }

  function createSvgHostNode(item) {
    const parsed = parseAndSanitizeSvg(item.raw);
    if (!parsed.ok) {
      if (item.inline) {
        const code = document.createElement('code');
        code.textContent = item.raw;
        return code;
      }
      const card = document.createElement('div');
      card.className = 'md-svg-card md-svg-error-card';
      const errBar = document.createElement('div');
      errBar.className = 'md-svg-toolbar';
      errBar.innerHTML = `<span class="md-svg-badge">SVG 解析失败：${esc(parsed.error)}</span>`;
      const pre = document.createElement('pre');
      pre.className = 'md-svg-source';
      const code = document.createElement('code');
      code.textContent = item.raw;
      pre.appendChild(code);
      card.appendChild(errBar);
      card.appendChild(pre);
      return card;
    }

    if (item.inline) {
      const span = document.createElement('span');
      span.className = 'md-svg-inline';
      if (span.attachShadow) {
        const shadow = span.attachShadow({ mode: 'open' });
        const st = document.createElement('style');
        st.textContent =
          ':host{display:inline-flex;align-items:center;vertical-align:middle;} svg{display:block;max-width:2em;max-height:2em;width:auto;height:auto;}';
        shadow.appendChild(st);
        shadow.appendChild(document.importNode(parsed.svgEl, true));
      } else {
        span.appendChild(document.importNode(parsed.svgEl, true));
      }
      return span;
    }

    const card = document.createElement('div');
    card.className = 'md-svg-card';

    let lightCanvas = true;
    let showingSource = false;

    const toolbar = document.createElement('div');
    toolbar.className = 'md-svg-toolbar';

    const badge = document.createElement('span');
    badge.className = 'md-svg-badge';
    badge.textContent = item.fromFence ? 'SVG 代码块' : 'SVG 图表';
    toolbar.appendChild(badge);

    const actions = document.createElement('div');
    actions.className = 'md-svg-actions';

    const bgBtn = document.createElement('button');
    bgBtn.type = 'button';
    bgBtn.className = 'sm-btn';
    bgBtn.title = '切换浅色/深色画布背景';

    const srcBtn = document.createElement('button');
    srcBtn.type = 'button';
    srcBtn.className = 'sm-btn';
    srcBtn.textContent = '源码';

    const zoomBtn = document.createElement('button');
    zoomBtn.type = 'button';
    zoomBtn.className = 'sm-btn';
    zoomBtn.textContent = '放大';

    actions.appendChild(bgBtn);
    actions.appendChild(srcBtn);
    actions.appendChild(zoomBtn);
    toolbar.appendChild(actions);

    const stage = document.createElement('div');
    stage.className = 'md-svg-stage';

    const syncCanvas = () => {
      stage.classList.toggle('canvas-light', lightCanvas);
      stage.classList.toggle('canvas-dark', !lightCanvas);
      bgBtn.textContent = lightCanvas ? '暗底' : '浅底';
    };
    syncCanvas();

    if (stage.attachShadow) {
      const shadow = stage.attachShadow({ mode: 'open' });
      const st = document.createElement('style');
      st.textContent =
        ':host{display:block;width:100%;} svg{display:block;max-width:100% !important;height:auto !important;margin:0 auto;}';
      shadow.appendChild(st);
      shadow.appendChild(document.importNode(parsed.svgEl, true));
    } else {
      stage.appendChild(document.importNode(parsed.svgEl, true));
    }

    const pre = document.createElement('pre');
    pre.className = 'md-svg-source hidden';
    const code = document.createElement('code');
    code.textContent = item.raw;
    pre.appendChild(code);

    bgBtn.addEventListener('click', () => {
      lightCanvas = !lightCanvas;
      syncCanvas();
    });

    srcBtn.addEventListener('click', () => {
      showingSource = !showingSource;
      stage.classList.toggle('hidden', showingSource);
      pre.classList.toggle('hidden', !showingSource);
      bgBtn.disabled = showingSource;
      srcBtn.textContent = showingSource ? '渲染' : '源码';
    });

    const openSvgZoom = () => {
      openLightbox({
        type: 'svg',
        svgEl: parsed.svgEl,
        title: item.fromFence ? 'SVG 代码块' : 'SVG 图表',
        lightCanvas,
      });
    };

    zoomBtn.addEventListener('click', openSvgZoom);
    stage.addEventListener('click', (e) => {
      const path = e.composedPath ? e.composedPath() : [];
      const clickedAnchor = path.some((n) => n?.tagName && n.tagName.toLowerCase() === 'a');
      if (!clickedAnchor) openSvgZoom();
    });

    card.appendChild(toolbar);
    card.appendChild(stage);
    card.appendChild(pre);
    return card;
  }

  function hydrateMarkdownView(mdDiv, ctx, file) {
    const walker = document.createTreeWalker(mdDiv, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    let curNode;
    while ((curNode = walker.nextNode())) {
      if (curNode.nodeValue && curNode.nodeValue.includes(PH_START)) {
        textNodes.push(curNode);
      }
    }

    let missingKatex = false;
    const phRe = /\uE000BS(SVG|MATH)(\d+)\uE001/g;

    for (const textNode of textNodes) {
      const val = textNode.nodeValue;
      phRe.lastIndex = 0;
      let match;
      let lastIdx = 0;
      const frag = document.createDocumentFragment();
      let changed = false;

      while ((match = phRe.exec(val)) !== null) {
        changed = true;
        if (match.index > lastIdx) {
          frag.appendChild(document.createTextNode(val.slice(lastIdx, match.index)));
        }
        const kind = match[1];
        const idx = Number(match[2]);

        if (kind === 'MATH' && ctx.maths[idx]) {
          const item = ctx.maths[idx];
          const el = document.createElement(item.displayMode ? 'div' : 'span');
          el.className = item.displayMode ? 'md-math-block' : 'md-math-inline';
          el.dataset.mathIndex = String(idx);
          const ok = renderKatexIntoElement(el, item);
          if (!ok) missingKatex = true;
          frag.appendChild(el);
        } else if (kind === 'SVG' && ctx.svgs[idx]) {
          frag.appendChild(createSvgHostNode(ctx.svgs[idx]));
        } else {
          frag.appendChild(document.createTextNode(match[0]));
        }
        lastIdx = phRe.lastIndex;
      }

      if (changed) {
        if (lastIdx < val.length) {
          frag.appendChild(document.createTextNode(val.slice(lastIdx)));
        }
        textNode.parentNode.replaceChild(frag, textNode);
      }
    }

    if (missingKatex && ctx.maths.length > 0) {
      const notice = document.createElement('div');
      notice.className = 'md-notice-banner';
      notice.textContent = '正在按需加载公式引擎（若离线，请在插件页开关一次 Better Sidebar 以启用本地离线 KaTeX）…';
      mdDiv.prepend(notice);
      ensureKatexFallbackLoaded().then((loaded) => {
        if (!mdDiv.isConnected) return;
        if (loaded) {
          notice.remove();
          mdDiv.querySelectorAll('[data-math-index]').forEach((el) => {
            const mItem = ctx.maths[Number(el.dataset.mathIndex)];
            if (mItem) renderKatexIntoElement(el, mItem);
          });
        } else {
          notice.textContent = '本地公式路由尚未加载且当前无法联网，请在插件页开关一次 Better Sidebar 启用离线 KaTeX。';
        }
      });
    }

    // 处理所有 <img>（涵盖 ![]() 与原生 <img>）
    for (const img of [...mdDiv.querySelectorAll('img')]) {
      const rawSrc = img.getAttribute('src') || '';
      const resolved = resolveLocalAssetPath(rawSrc, file, STATE.currentRoot);
      if (resolved.kind === 'blocked' || resolved.kind === 'invalid') {
        const errBox = document.createElement('span');
        errBox.className = 'md-img-error';
        errBox.textContent = `[已拦截无效图片地址: ${rawSrc}]`;
        img.replaceWith(errBox);
        continue;
      }

      img.setAttribute('src', resolved.url);
      img.setAttribute('loading', 'lazy');
      if (resolved.isSvg) img.classList.add('md-img-svg');

      img.addEventListener('error', () => {
        const errBox = document.createElement('span');
        errBox.className = 'md-img-error';
        errBox.textContent = `🖼️ 图片加载失败：${img.getAttribute('alt') || rawSrc}`;
        errBox.title = rawSrc;
        img.replaceWith(errBox);
      });

      img.addEventListener('click', (e) => {
        if (img.closest('a')) return;
        e.preventDefault();
        openLightbox({
          type: 'img',
          src: resolved.url,
          title: img.getAttribute('alt') || rawSrc,
          lightCanvas: resolved.isSvg,
        });
      });
    }

    // 表格横向滚动容器
    for (const tbl of [...mdDiv.querySelectorAll('table')]) {
      if (tbl.parentElement?.classList.contains('md-table-wrap')) continue;
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      tbl.parentNode.insertBefore(wrap, tbl);
      wrap.appendChild(tbl);
    }

    // 普通代码块复制按钮与语言徽标
    for (const pre of [...mdDiv.querySelectorAll('pre')]) {
      if (pre.classList.contains('md-svg-source') || pre.parentElement?.classList.contains('md-code-wrap')) continue;
      const codeEl = pre.querySelector('code');
      if (!codeEl) continue;

      const wrap = document.createElement('div');
      wrap.className = 'md-code-wrap';
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);

      const bar = document.createElement('div');
      bar.className = 'md-code-bar';

      const langMatch = (codeEl.className || '').match(/language-([\w-]+)/);
      if (langMatch) {
        const langTag = document.createElement('span');
        langTag.className = 'md-code-lang';
        langTag.textContent = langMatch[1];
        bar.appendChild(langTag);
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'md-code-copy';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(codeEl.textContent || '');
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            copyBtn.textContent = '复制';
          }, 1500);
        } catch {
          showToast('复制失败');
        }
      });
      bar.appendChild(copyBtn);
      wrap.appendChild(bar);
    }

    // 链接点击增强：外链、锚点与工作区本地文件跳转
    for (const a of [...mdDiv.querySelectorAll('a')]) {
      const rawHref = (a.getAttribute('href') || '').trim();
      if (!rawHref || /^(javascript|vbscript|data):/i.test(rawHref)) {
        a.removeAttribute('href');
        continue;
      }
      if (rawHref.startsWith('#')) {
        a.addEventListener('click', (e) => {
          e.preventDefault();
          const id = safeDecodeUri(rawHref.slice(1));
          const target =
            mdDiv.querySelector(`[id="${CSS?.escape ? CSS.escape(id) : id}"]`) ||
            [...mdDiv.querySelectorAll('h1,h2,h3,h4,h5,h6')].find(
              (h) => h.textContent.trim().toLowerCase() === id.toLowerCase()
            );
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        continue;
      }
      if (/^https?:\/\//i.test(rawHref)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        continue;
      }
      if (/^(mailto|tel):/i.test(rawHref)) continue;

      const resolved = resolveLocalAssetPath(rawHref, file, STATE.currentRoot);
      if (resolved.kind === 'local' && resolved.filePath) {
        a.title = resolved.filePath;
        a.addEventListener('click', (e) => {
          e.preventDefault();
          openFile(resolved.filePath);
        });
      }
    }
  }

  /**
   * 将 Markdown 文本渲染并水合到指定容器内（支持 GFM、LaTeX 公式及多种 SVG 图形）。
   */
  function renderMarkdownInto(container, md, file) {
    const { markdown: processedMd, ctx } = preprocessMarkdown(md);
    let rawHtml = '';
    if (typeof window !== 'undefined' && window.marked?.parse) {
      rawHtml = window.marked.parse(processedMd, { gfm: true, breaks: true });
    } else {
      rawHtml = renderMarkdownFallback(processedMd);
    }
    const sanitizedHtml = sanitizeHtmlString(rawHtml);
    container.innerHTML = sanitizedHtml;
    hydrateMarkdownView(container, ctx, file);
    return ctx;
  }

  // ---------- Lightbox 放大查看 ----------
  function renderLightboxStage() {
    const overlay = $('media-lightbox');
    if (!overlay) return;
    if (!LIGHTBOX_STATE.open) {
      overlay.classList.add('hidden');
      return;
    }
    overlay.classList.remove('hidden');
    $('lightbox-title').textContent = LIGHTBOX_STATE.title || '媒体预览';

    const stage = $('lightbox-stage');
    stage.innerHTML = '';
    stage.classList.toggle('canvas-light', LIGHTBOX_STATE.lightCanvas);
    stage.classList.toggle('canvas-dark', !LIGHTBOX_STATE.lightCanvas);

    const bgBtn = $('lb-bg-toggle');
    bgBtn.textContent = LIGHTBOX_STATE.lightCanvas ? '暗底' : '浅底';

    document.querySelectorAll('.lb-zoom-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.zoom === String(LIGHTBOX_STATE.zoom));
    });

    if (LIGHTBOX_STATE.type === 'img') {
      const img = document.createElement('img');
      img.className = 'lightbox-img';
      img.src = LIGHTBOX_STATE.src;
      img.alt = LIGHTBOX_STATE.title || '';
      if (LIGHTBOX_STATE.zoom !== 'fit') {
        img.style.width = `${LIGHTBOX_STATE.zoom}%`;
        img.style.maxWidth = 'none';
        img.style.maxHeight = 'none';
      }
      stage.appendChild(img);
      return;
    }

    if (LIGHTBOX_STATE.type === 'svg' && LIGHTBOX_STATE.svgEl) {
      const host = document.createElement('div');
      host.className = 'lightbox-svg-host';
      if (LIGHTBOX_STATE.zoom !== 'fit') {
        host.style.width = `${LIGHTBOX_STATE.zoom}%`;
        host.style.height = 'auto';
        host.style.flexShrink = '0';
      }
      const clonedSvg = document.importNode(LIGHTBOX_STATE.svgEl, true);
      if (host.attachShadow) {
        const shadow = host.attachShadow({ mode: 'open' });
        const st = document.createElement('style');
        st.textContent =
          LIGHTBOX_STATE.zoom === 'fit'
            ? ':host{display:flex;align-items:center;justify-content:center;width:100%;height:100%;} svg{display:block;width:100%;height:100%;max-width:100%;max-height:100%;}'
            : ':host{display:block;width:100%;} svg{display:block;width:100% !important;height:auto !important;margin:0 auto;}';
        shadow.appendChild(st);
        shadow.appendChild(clonedSvg);
      } else {
        host.appendChild(clonedSvg);
      }
      stage.appendChild(host);
    }
  }

  function openLightbox({ type, src = '', svgEl = null, title = '', lightCanvas = true }) {
    LIGHTBOX_STATE.open = true;
    LIGHTBOX_STATE.type = type;
    LIGHTBOX_STATE.src = src;
    LIGHTBOX_STATE.svgEl = svgEl;
    LIGHTBOX_STATE.title = title;
    LIGHTBOX_STATE.zoom = 'fit';
    LIGHTBOX_STATE.lightCanvas = lightCanvas;
    renderLightboxStage();
  }

  function closeLightbox() {
    if (!LIGHTBOX_STATE.open) return;
    LIGHTBOX_STATE.open = false;
    LIGHTBOX_STATE.svgEl = null;
    renderLightboxStage();
  }

  // ---------- CSV 表格渲染 ----------

  function renderCsvTable(text, delim) {
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cell += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delim) {
        row.push(cell);
        cell = '';
      } else if (ch === '\r') {
        // skip
      } else if (ch === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        if (rows.length >= 300) break;
      } else {
        cell += ch;
      }
    }
    if (cell.length > 0 || row.length > 0) {
      row.push(cell);
      rows.push(row);
    }
    if (rows.length === 0) return '<p>空表格</p>';

    let html = '<table class="data-table">';
    rows.forEach((r, idx) => {
      const tag = idx === 0 ? 'th' : 'td';
      html += '<tr>' + r.map((c) => `<${tag}>${esc(c)}</${tag}>`).join('') + '</tr>';
    });
    html += '</table>';
    return html;
  }

  // ---------- 交互动作 ----------
  async function copyRefPath(relPath) {
    const text = `@${relPath}`;
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制引用：${text}`);
    } catch {
      showToast(`引用路径：${text}`);
    }
  }

  async function runAction(action, targetPath, name = '') {
    try {
      const res = await apiPost('/api/action', {
        root: STATE.currentRoot,
        path: targetPath,
        action,
        name,
      });
      if (action === 'mkdir' || action === 'touch') {
        STATE.expandedDirs.add(targetPath);
        await refreshTree();
        if (action === 'touch' && res.path) {
          await openFile(res.path);
        }
        showToast(action === 'mkdir' ? '文件夹已创建' : '文件已创建');
      } else if (action === 'reveal') {
        showToast('已在 Finder 中显示');
      }
    } catch (err) {
      showToast(`操作失败：${err.message}`);
    }
  }

  function showInlineCreate(kind) {
    if (!STATE.currentRoot) return;
    STATE.createKind = kind;
    $('inline-create-label').textContent = kind === 'mkdir' ? '新建文件夹：' : '新建文件：';
    $('inline-create-input').value = '';
    $('inline-create').classList.remove('hidden');
    $('inline-create-input').focus();
  }

  function hideInlineCreate() {
    STATE.createKind = null;
    $('inline-create').classList.add('hidden');
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    $('workspace-select').addEventListener('change', (e) => {
      if (e.target.value) switchWorkspace(e.target.value);
    });

    $('btn-layout-v').addEventListener('click', () => applyLayout('split-v'));
    $('btn-layout-h').addEventListener('click', () => applyLayout('split-h'));
    $('btn-layout-tree').addEventListener('click', () => applyLayout('tree-only'));
    $('btn-layout-preview').addEventListener('click', () => applyLayout('preview-only'));

    $('btn-toggle-hidden').setAttribute('aria-pressed', String(STATE.showHidden));
    $('btn-toggle-hidden').addEventListener('click', async () => {
      STATE.showHidden = !STATE.showHidden;
      localStorage.setItem('bs_show_hidden', STATE.showHidden ? '1' : '0');
      $('btn-toggle-hidden').setAttribute('aria-pressed', String(STATE.showHidden));
      await refreshTree(true);
    });

    $('btn-refresh').addEventListener('click', async () => {
      await refreshTree(true);
      showToast('目录已刷新');
    });

    $('btn-new-file').addEventListener('click', () => showInlineCreate('touch'));
    $('btn-new-folder').addEventListener('click', () => showInlineCreate('mkdir'));
    $('inline-create-cancel').addEventListener('click', hideInlineCreate);
    $('inline-create-ok').addEventListener('click', () => {
      const name = $('inline-create-input').value.trim();
      const kind = STATE.createKind;
      if (!name || !kind) return;
      hideInlineCreate();
      runAction(kind, STATE.currentDir || STATE.currentRoot, name);
    });
    $('inline-create-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('inline-create-ok').click();
      if (e.key === 'Escape') hideInlineCreate();
    });

    let searchTimer = null;
    $('search-input').addEventListener('input', (e) => {
      const q = e.target.value.trim();
      STATE.searchQuery = q;
      if (searchTimer) clearTimeout(searchTimer);
      if (!q) {
        STATE.searchResults = null;
        renderTree();
        return;
      }
      searchTimer = setTimeout(async () => {
        try {
          const data = await apiGet('/api/search', {
            root: STATE.currentRoot,
            q,
            showHidden: STATE.showHidden ? '1' : '0',
          });
          STATE.searchResults = data.items || [];
          renderTree();
        } catch {}
      }, 180);
    });

    $('btn-mode-toggle').addEventListener('click', () => {
      STATE.viewMode = STATE.viewMode === 'preview' ? 'edit' : 'preview';
      renderPreview();
    });

    $('btn-save').addEventListener('click', saveCurrentFile);
    $('btn-copy-ref').addEventListener('click', () => {
      if (STATE.selectedFile) copyRefPath(STATE.selectedFile.relPath);
    });
    $('btn-reveal').addEventListener('click', () => {
      if (STATE.selectedFile) runAction('reveal', STATE.selectedFile.path);
    });
    $('btn-open-ext').addEventListener('click', () => {
      if (STATE.selectedFile) runAction('openExternal', STATE.selectedFile.path);
    });
    $('btn-open-native').addEventListener('click', () => {
      if (STATE.selectedFile?.uri && window.sidecar?.ui?.toggleAuxPane) {
        window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: STATE.selectedFile.uri });
      }
    });
    $('btn-close-preview')?.addEventListener('click', closePreview);

    // Lightbox 放大预览控制
    $('lb-close')?.addEventListener('click', closeLightbox);
    $('lb-bg-toggle')?.addEventListener('click', () => {
      LIGHTBOX_STATE.lightCanvas = !LIGHTBOX_STATE.lightCanvas;
      renderLightboxStage();
    });
    document.querySelectorAll('.lb-zoom-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        LIGHTBOX_STATE.zoom = btn.dataset.zoom || 'fit';
        renderLightboxStage();
      });
    });
    $('media-lightbox')?.addEventListener('click', (e) => {
      if (e.target === $('media-lightbox') || e.target === $('lightbox-stage')) {
        closeLightbox();
      }
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && LIGHTBOX_STATE.open) {
        closeLightbox();
      }
    });
  }

  // ---------- 启动 ----------
  async function boot() {
    applyLayout(STATE.layout);
    initResizer();
    bindEvents();

    if (window.sidecar?.onWorkspaceChange) {
      window.sidecar.onWorkspaceChange((uris) => {
        loadWorkspaces(uris);
      });
    }
    const uris = window.sidecar?.getWorkspaceUris ? await window.sidecar.getWorkspaceUris() : [];
    await loadWorkspaces(uris);

    // 定时静默刷新当前展开目录和 Git 状态（3 秒）
    STATE.refreshTimer = setInterval(() => {
      if (!document.hidden && STATE.currentRoot && STATE.searchResults === null) {
        refreshTree();
      }
    }, 3000);
  }

  if (typeof window !== 'undefined') {
    window.__betterSidebarMd = {
      normalizePosixPath,
      resolveLocalAssetPath,
      preprocessMarkdown,
      parseAndSanitizeSvg,
      sanitizeHtmlString,
      renderMarkdownInto,
      openFile,
      renderPdfPreview,
      closePreview,
    };
    if (!window.__BS_NO_AUTOBOOT__) {
      boot();
    }
  }
})();
