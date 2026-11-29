// 在阅读器里划线、写笔记，存进 Paper_Mind（另一个插件）的论文库。
// - Paper_Mind 启动时会发 "paper-mind-hello" 报上自己的扩展编号（service-worker.js 记在 paperMindId）；
//   没装 Paper_Mind 时这里什么都不显示，阅读器照常用。
// - 一条 PDF 高亮存：第几页、在页面上的位置（按页面宽高的比例，缩放不用重算）、原文和前后文、颜色、笔记。
// - 同一篇换了版本（arXiv v1→v2）位置会变：按原句在新版本里重新找，找不到的列在“找不到位置”里。
const COLORS = [
  { id: 'yellow', zh: '重点', fill: 'rgba(255, 213, 0, 0.42)', solid: '#e0b100' },
  { id: 'green', zh: '方法', fill: 'rgba(70, 200, 110, 0.34)', solid: '#2f9e5a' },
  { id: 'blue', zh: '实验数据', fill: 'rgba(70, 150, 255, 0.32)', solid: '#3b7be0' },
  { id: 'red', zh: '存疑', fill: 'rgba(255, 90, 90, 0.32)', solid: '#d94848' },
  { id: 'purple', zh: '灵感', fill: 'rgba(170, 110, 255, 0.32)', solid: '#8b5cf6' },
];
const colorOf = (id) => COLORS.find((color) => color.id === id) || COLORS[0];
const INVISIBLE = /[\s\u00ad\u200b-\u200d\u2060\ufeff]/g;
const INVISIBLE_CHAR = /[\s\u00ad\u200b-\u200d\u2060\ufeff]/;
const strip = (text) => String(text || '').replace(INVISIBLE, '');
// 统一写法再比：PDF 里的 ﬁ / ﬂ 合字、全角字符在不同阅读器的文字层里写法可能不同
const comparable = (text) => strip(String(text || '').normalize('NFKC'));
const collapse = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function documentKeys(info, fingerprint) {
  const keys = [];
  if (fingerprint) keys.push(`pdf:fp:${fingerprint}`);
  if (info.arxivId) keys.push(`pdf:arxiv:${String(info.arxivId).toLowerCase().replace(/v\d+$/, '')}`);
  if (String(info.id || '').startsWith('local:')) keys.push(`pdf:local:${info.id.slice(6)}`);
  if (info.url) {
    try { const url = new URL(info.url); url.hash = ''; keys.push(`pdf:url:${url.href}`); } catch { /* 没有网址的本地文件 */ }
  }
  return keys;
}

export async function enablePaperMindAnnotations({ pdf, viewer, eventBus, container, info, zoom }) {
  const { paperMindId } = await chrome.storage.local.get('paperMindId');
  if (!paperMindId) return null;
  const send = async (action, payload = {}) => {
    const result = await chrome.runtime.sendMessage(paperMindId, { type: 'pm-annot', action, ...payload });
    if (!result?.ok) throw new Error(result?.error || 'Paper_Mind 没有响应');
    return result;
  };
  try { await send('ping'); } catch { return null; }

  const fingerprint = pdf.fingerprints?.[0] || '';
  const docKeys = documentKeys(info, fingerprint);
  const arxivId = info.arxivId ? String(info.arxivId).replace(/v\d+$/, '') : '';
  const readerUrl = () => { const url = new URL(location.href); url.hash = ''; return url.href; };
  // enabled：这篇 PDF 开没开划线笔记。默认不开，在 Paper_Mind 弹窗里打开；已经有高亮的 PDF 自动开
  const state = { items: [], labels: {}, noteDisplay: 'click', enabled: false, panelOpen: false, paper: undefined, selection: null, editor: null, relocated: new Map(), missing: new Set() };

  /* ----- 界面 ----- */
  const button = document.createElement('button');
  button.id = 'pm-notes-button';
  button.type = 'button';
  button.title = '本文的高亮笔记（存在 Paper_Mind）';
  document.querySelector('.reader-controls')?.append(button);
  const toolbar = document.createElement('div');
  toolbar.className = 'pm-toolbar';
  toolbar.hidden = true;
  const editor = document.createElement('div');
  editor.className = 'pm-editor';
  editor.hidden = true;
  const panel = document.createElement('aside');
  panel.className = 'pm-panel';
  panel.hidden = true;
  const toast = document.createElement('div');
  toast.className = 'pm-toast';
  toast.hidden = true;
  document.body.append(toolbar, editor, panel, toast);
  toolbar.addEventListener('mousedown', (event) => event.preventDefault());

  const label = (id) => state.labels[id] || colorOf(id).zh;
  const dots = (selected = '') => COLORS.map((color) => `<button type="button" class="pm-dot${color.id === selected ? ' selected' : ''}" data-color="${color.id}" title="${escapeHtml(label(color.id))}" style="--c:${color.solid}"></button>`).join('');
  let toastTimer = 0;
  function say(message) {
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 2600);
  }
  function renderButton() {
    button.hidden = !state.enabled;
    marginButton.hidden = !state.enabled;
    button.textContent = `🖍 笔记 ${state.items.length}`;
    button.setAttribute('aria-pressed', String(state.panelOpen));
  }

  /* ----- 位置：选区 ↔ 页面比例坐标 ----- */
  function pageElementAt(x, y) {
    for (const element of container.querySelectorAll('.page[data-page-number]')) {
      const rect = element.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return element;
    }
    return null;
  }

  function rangeRects(range) {
    const rects = [];
    for (const rect of range.getClientRects()) {
      if (rect.width < 1 || rect.height < 1) continue;
      const page = pageElementAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!page) continue;
      // 按页面边框以内的区域算比例：高亮层画在边框以内（inset: 0），用外框算会整体偏一个边框宽
      const outer = page.getBoundingClientRect();
      const box = { left: outer.left + page.clientLeft, top: outer.top + page.clientTop, width: page.clientWidth, height: page.clientHeight };
      rects.push({ p: Number(page.dataset.pageNumber), x: (rect.left - box.left) / box.width, y: (rect.top - box.top) / box.height, w: rect.width / box.width, h: rect.height / box.height });
    }
    // 同一行连在一起的小块合成一块
    rects.sort((a, b) => a.p - b.p || a.y - b.y || a.x - b.x);
    const merged = [];
    for (const rect of rects) {
      const last = merged[merged.length - 1];
      if (last && last.p === rect.p && Math.abs(last.y - rect.y) < last.h * 0.5 && rect.x <= last.x + last.w + 0.01) {
        const right = Math.max(last.x + last.w, rect.x + rect.w);
        const bottom = Math.max(last.y + last.h, rect.y + rect.h);
        last.y = Math.min(last.y, rect.y);
        last.w = right - last.x;
        last.h = bottom - last.y;
      } else merged.push({ ...rect });
    }
    return merged;
  }

  function context(range) {
    const layer = range.startContainer.parentElement?.closest('.textLayer');
    const endLayer = range.endContainer.parentElement?.closest('.textLayer');
    let prefix = '', suffix = '';
    try {
      if (layer) { const before = document.createRange(); before.setStart(layer, 0); before.setEnd(range.startContainer, range.startOffset); prefix = strip(before.toString()).slice(-32); }
      if (endLayer) { const after = document.createRange(); after.setStart(range.endContainer, range.endOffset); after.setEnd(endLayer, endLayer.childNodes.length); suffix = strip(after.toString()).slice(0, 32); }
    } catch { /* 跨页选区算不出前后文也没关系 */ }
    return { prefix, suffix };
  }

  // 换了版本：按原句在那一页（找不到再全文）的文字层里重新找
  function locateInTextLayer(item, pageNumber) {
    const layer = viewer.getPageView(pageNumber - 1)?.textLayer?.div;
    if (!layer) return null;
    const nodes = [];
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    let text = '';
    const map = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push(node);
      for (let i = 0; i < node.data.length; i += 1) {
        for (const char of node.data[i].normalize('NFKC')) {
          if (INVISIBLE_CHAR.test(char)) continue;
          map.push([node, i]);
          text += char;
        }
      }
    }
    const target = comparable(item.quote.exact);
    if (!target) return null;
    let at = -1, best = -1;
    for (let index = text.indexOf(target); index >= 0; index = text.indexOf(target, index + 1)) {
      const score = commonTail(text.slice(Math.max(0, index - 32), index), item.quote.prefix || '');
      if (score > best) { best = score; at = index; }
    }
    if (at < 0) return null;
    const range = document.createRange();
    const [startNode, startOffset] = map[at];
    const [endNode, endOffset] = map[at + target.length - 1];
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset + 1);
    return rangeRects(range);
  }
  function commonTail(a, b) { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1; return n; }

  let pageTexts = null;
  async function findPageOf(item) {
    pageTexts ||= (async () => {
      const texts = [];
      for (let page = 1; page <= pdf.numPages; page += 1) {
        const content = await (await pdf.getPage(page)).getTextContent();
        texts.push(comparable(content.items.map((part) => part.str || '').join('')));
      }
      return texts;
    })();
    const texts = await pageTexts;
    const target = comparable(item.quote.exact);
    const hinted = (item.pdf?.page || 1) - 1;
    if (texts[hinted]?.includes(target)) return hinted + 1;
    const index = texts.findIndex((text) => text.includes(target));
    return index >= 0 ? index + 1 : 0;
  }

  // 这一条在当前这份 PDF 上的位置：同一个文件直接用存下的坐标；换了版本、或者只存了原文没存坐标
  // （从 alphaXiv 同步来的就是这样），用按原文重新找到的位置
  function rectsOf(item) {
    if (!item.pdf) return [];
    const sameFile = !item.pdf.fingerprint || !fingerprint || item.pdf.fingerprint === fingerprint;
    if (sameFile && item.pdf.rects?.length) return item.pdf.rects;
    return state.relocated.get(item.id) || [];
  }

  async function relocate() {
    for (const item of state.items) {
      if (rectsOf(item).length || state.missing.has(item.id) || !item.quote?.exact) continue;
      const page = await findPageOf(item);
      if (!page) { state.missing.add(item.id); continue; }
      item.relocatedPage = page;
      const rects = locateInTextLayer(item, page);
      if (rects?.length) state.relocated.set(item.id, rects);
    }
    drawAll();
    if (state.panelOpen) renderPanel();
    scheduleLayout();
  }

  /* ----- 画到页面上 ----- */
  function drawPage(pageNumber) {
    const div = viewer.getPageView(pageNumber - 1)?.div;
    if (!div) return;
    let layer = div.querySelector(':scope > .pm-annot-layer');
    const mine = state.items.flatMap((item) => rectsOf(item).filter((rect) => rect.p === pageNumber).map((rect) => [item, rect]));
    if (!mine.length) { layer?.remove(); return; }
    // 每页渲染完、文字层出来都会调到这里：内容没变就不重画，免得高亮闪烁
    const signature = JSON.stringify(mine.map(([item, rect]) => [item.id, item.color, Boolean(item.note?.trim()), rect.x, rect.y, rect.w, rect.h]));
    if (layer?.dataset.signature === signature) return;
    if (!layer) { layer = document.createElement('div'); layer.className = 'pm-annot-layer'; div.append(layer); }
    layer.dataset.signature = signature;
    layer.replaceChildren(...mine.map(([item, rect]) => {
      const box = document.createElement('div');
      box.className = `pm-annot-rect${item.note?.trim() ? ' has-note' : ''}`;
      box.dataset.id = item.id;
      box.style.cssText = `left:${rect.x * 100}%;top:${rect.y * 100}%;width:${rect.w * 100}%;height:${rect.h * 100}%;--fill:${colorOf(item.color).fill};--solid:${colorOf(item.color).solid}`;
      return box;
    }));
  }
  function drawAll() {
    const pages = new Set(state.items.flatMap((item) => rectsOf(item).map((rect) => rect.p)));
    container.querySelectorAll('.pm-annot-layer').forEach((layer) => { if (!pages.has(Number(layer.parentElement?.dataset.pageNumber))) layer.remove(); });
    for (const page of pages) drawPage(page);
    if (typeof scheduleLayout === 'function') scheduleLayout();
  }
  eventBus.on('pagerendered', ({ pageNumber }) => drawPage(pageNumber));
  eventBus.on('textlayerrendered', ({ pageNumber }) => {
    drawPage(pageNumber);
    // 靠原文定位的条目（换了版本、或只存了原文），每次这一页的文字层重新渲染（缩放后）都按当前这一版重算，
    // 用旧缩放下算的位置会偏几个像素
    let changed = false;
    for (const item of state.items) {
      if (item.relocatedPage === pageNumber) {
        const rects = locateInTextLayer(item, pageNumber);
        if (rects?.length) { state.relocated.set(item.id, rects); changed = true; }
      }
    }
    if (changed) { drawPage(pageNumber); if (state.panelOpen) renderPanel(); scheduleLayout(); }
  });

  function rectElements(id) { return [...container.querySelectorAll(`.pm-annot-rect[data-id="${CSS.escape(id)}"]`)]; }
  function flash(id) {
    for (const element of rectElements(id)) { element.classList.add('flash'); setTimeout(() => element.classList.remove('flash'), 1600); }
  }
  function focusItem(id, { edit = false } = {}) {
    const item = state.items.find((entry) => entry.id === id);
    if (!item) return;
    const rects = rectsOf(item);
    const page = rects[0]?.p || item.relocatedPage || item.pdf?.page || 1;
    viewer.currentPageNumber = page;
    // 只存了原文的（比如从 alphaXiv 同步来的）要等那一页的文字层出来、按原文找到位置后才画得出来
    let tries = 0;
    const attempt = () => {
      const element = rectElements(id)[0];
      if (!element && tries++ < 16) { setTimeout(attempt, 250); return; }
      element?.scrollIntoView({ block: 'center' });
      flash(id);
      if (edit) openEditor({ item });
    };
    setTimeout(attempt, 450);
  }

  /* ----- 拉取 ----- */
  async function refresh() {
    if (!state.enabled) {
      state.items = [];
      renderButton();
      drawAll();
      return false;
    }
    try {
      const result = await send('lookup', { docKeys });
      state.items = result.annotations || [];
      renderButton();
      drawAll();
      relocate();
      if (state.panelOpen) renderPanel();
      scheduleLayout();
      return true;
    } catch { return false; }
  }

  /* ----- 选中文字 → 工具条 ----- */
  function currentSelection() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || container.classList.contains('selecting-image')) return null;
    const range = selection.getRangeAt(0);
    const element = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
    if (!container.contains(element) || !(element.closest('.textLayer') || range.startContainer.parentElement?.closest('.textLayer'))) return null;
    if (!selection.toString().trim()) return null;
    const rects = [...range.getClientRects()].filter((rect) => rect.width || rect.height);
    return rects.length ? { range: range.cloneRange(), rect: rects[rects.length - 1] } : null;
  }
  let selectionTimer = 0;
  document.addEventListener('selectionchange', () => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      if (state.editor || !state.enabled) return;
      const info = currentSelection();
      if (!info) { if (!toolbar.matches(':hover')) toolbar.hidden = true; state.selection = null; return; }
      state.selection = info;
      toolbar.innerHTML = `${dots()}<span class="pm-sep"></span><button type="button" data-act="note">✎ 写笔记</button><button type="button" data-act="copy">⧉ 复制</button>`;
      toolbar.hidden = false;
      const left = Math.max(8, Math.min(info.rect.right + 6, window.innerWidth - toolbar.offsetWidth - 8));
      let top = info.rect.bottom + 8;
      if (top + 44 > window.innerHeight) top = info.rect.top - 48;
      toolbar.style.left = `${left}px`;
      toolbar.style.top = `${Math.max(96, top)}px`;
    }, 140);
  });
  container.addEventListener('scroll', () => { toolbar.hidden = true; }, { passive: true });

  toolbar.addEventListener('click', async (event) => {
    const target = event.target.closest('button');
    const info = state.selection || currentSelection();
    if (!target || !info) return;
    toolbar.hidden = true;
    if (target.dataset.act === 'copy') {
      const title = document.title.replace(/\s*·\s*LLM_in_PDF$/, '');
      const page = rangeRects(info.range)[0]?.p;
      await navigator.clipboard.writeText(`“${collapse(info.range.toString())}”\n—— ${title}${page ? `，第 ${page} 页` : ''}`).then(() => say('已复制原文和出处'), () => {});
      return;
    }
    const draft = describe(info.range, target.dataset.color || 'yellow');
    if (!draft) { say('这段文字没有可用的位置，换一段试试'); return; }
    window.getSelection()?.removeAllRanges();
    if (target.dataset.act === 'note') openEditor({ draft });
    else await save(draft);
  });

  function describe(range, color) {
    const rects = rangeRects(range);
    const exact = collapse(range.toString()).slice(0, 5000);
    if (!rects.length || !exact) return null;
    return { quote: { exact, ...context(range) }, pdf: { page: rects[0].p, rects, fingerprint }, color, note: '' };
  }

  async function save(draft) {
    try {
      const result = await send('create', { annotation: { ...draft, surface: 'pdf', docKeys, url: readerUrl(), arxivId, title: document.title.replace(/\s*·\s*LLM_in_PDF$/, '') } });
      state.items.push(result.annotation);
      state.paper = undefined;
      renderButton();
      drawAll();
      if (state.panelOpen) renderPanel();
      return result.annotation;
    } catch (error) {
      say(`没存上：${error.message}`);
      return null;
    }
  }

  /* ----- 笔记框 ----- */
  function openEditor({ item = null, draft = null }) {
    const data = item || draft;
    state.editor = { item, draft, color: data.color, confirmDelete: false };
    editor.innerHTML = `<div class="pm-quote">${escapeHtml(data.quote.exact)}</div>
      <div class="pm-dots">${dots(data.color)}</div>
      <textarea rows="4" placeholder="写下你的想法…（⌘/Ctrl + Enter 保存，Esc 取消）">${escapeHtml(item?.note || '')}</textarea>
      <div class="pm-actions">${item ? '<button type="button" class="pm-danger" data-act="delete">删除</button>' : ''}<span class="pm-grow"></span><button type="button" data-act="cancel">取消</button><button type="button" class="pm-primary" data-act="save">保存</button></div>`;
    editor.hidden = false;
    const anchor = item ? rectElements(item.id).pop()?.getBoundingClientRect() : state.selection?.rect;
    const width = Math.min(340, window.innerWidth - 16);
    editor.style.width = `${width}px`;
    const height = editor.offsetHeight || 220;
    let top = anchor ? anchor.bottom + 8 : window.innerHeight / 3;
    if (top + height > window.innerHeight - 8) top = Math.max(96, (anchor?.top || 0) - height - 8);
    editor.style.left = `${Math.max(8, Math.min(anchor?.left ?? (window.innerWidth - width) / 2, window.innerWidth - width - 8))}px`;
    editor.style.top = `${Math.max(96, top)}px`;
    editor.querySelector('textarea').focus();
  }
  function closeEditor() { state.editor = null; editor.hidden = true; editor.innerHTML = ''; }
  async function saveEditor() {
    const current = state.editor;
    if (!current) return;
    const note = editor.querySelector('textarea').value;
    closeEditor();
    if (current.draft) { await save({ ...current.draft, color: current.color, note }); return; }
    try {
      const result = await send('update', { id: current.item.id, note, color: current.color });
      Object.assign(current.item, result.annotation);
      drawAll();
      if (state.panelOpen) renderPanel();
    } catch (error) { say(`没存上：${error.message}`); }
  }
  async function remove(item) {
    try {
      await send('delete', { id: item.id });
      state.items = state.items.filter((entry) => entry.id !== item.id);
      renderButton();
      drawAll();
      if (state.panelOpen) renderPanel();
      say('已删除');
    } catch (error) { say(`没删掉：${error.message}`); }
  }
  editor.addEventListener('click', (event) => {
    const target = event.target.closest('button');
    const current = state.editor;
    if (!target || !current) return;
    if (target.dataset.color) { current.color = target.dataset.color; editor.querySelector('.pm-dots').innerHTML = dots(current.color); }
    else if (target.dataset.act === 'save') saveEditor();
    else if (target.dataset.act === 'cancel') closeEditor();
    else if (target.dataset.act === 'delete') {
      if (!current.confirmDelete) { current.confirmDelete = true; target.textContent = '确认删除'; return; }
      const item = current.item;
      closeEditor();
      remove(item);
    }
  });
  editor.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeEditor();
    else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); saveEditor(); }
  });

  // 点已经划过的地方：高亮层不挡鼠标（要让下面的文字能选），所以按坐标判断点没点中
  container.addEventListener('click', (event) => {
    if (!window.getSelection()?.isCollapsed || container.classList.contains('selecting-image')) return;
    if (event.target.closest('a[href], .annotationLayer section')) return;
    const hit = [...container.querySelectorAll('.pm-annot-rect')].find((element) => {
      const rect = element.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
    });
    const item = hit && state.items.find((entry) => entry.id === hit.dataset.id);
    if (!item) return;
    // 两侧显示时，点有笔记的高亮就让旁边那张卡片跳一下
    if (marginOn() && hasNote(item) && pulseCard(item)) return;
    openEditor({ item });
  });

  /* ----- 本文笔记栏（放左边：右边是 AI 对话栏） ----- */
  async function loadPaper() {
    try {
      const result = await send('page-status', { docKeys, url: readerUrl(), arxivId });
      state.paper = result.paper || null;
    } catch { state.paper = null; }
    if (state.panelOpen) renderPanel();
  }
  function placeOf(item) {
    const rects = rectsOf(item);
    return [rects[0]?.p || item.relocatedPage || item.pdf?.page || 0, rects[0]?.y || 0];
  }
  function renderPanel() {
    panel.hidden = false;
    const sorted = state.items.slice().sort((a, b) => { const [pa, ya] = placeOf(a); const [pb, yb] = placeOf(b); return pa - pb || ya - yb; });
    const placed = sorted.filter((item) => rectsOf(item).length);
    // 没划线、写在整篇论文上的笔记（alphaXiv 有这种）单独列，不算“找不到”
    const whole = sorted.filter((item) => !rectsOf(item).length && !item.quote?.exact);
    const lost = sorted.filter((item) => !rectsOf(item).length && item.quote?.exact);
    const source = (item) => item.external?.source === 'alphaxiv' ? ' · 来自 alphaXiv' : '';
    const card = (item) => `<article class="pm-card${rectsOf(item).length ? '' : ' lost'}" data-id="${escapeHtml(item.id)}" style="--c:${colorOf(item.color).solid}">
        ${item.quote?.exact ? `<div class="pm-card-quote">${escapeHtml(item.quote.exact)}</div>` : ''}
        ${item.note?.trim() ? `<div class="pm-card-note">${escapeHtml(item.note)}</div>` : ''}
        <div class="pm-card-meta"><span>${item.quote?.exact ? `${escapeHtml(label(item.color))} · 第 ${placeOf(item)[0] || '?'} 页` : '整篇笔记'}${source(item)}</span><span class="pm-grow"></span><button type="button" data-act="edit">编辑</button><button type="button" class="pm-danger-link" data-act="delete">删除</button></div></article>`;
    const status = state.paper === undefined ? '' : state.paper
      ? `<div class="pm-status">✓ 已收藏到《${escapeHtml(state.paper.title)}》 <button type="button" data-act="open-paper">在 Paper_Mind 里打开</button></div>`
      : '<div class="pm-status"><span class="pm-muted">这篇还没收藏</span> <button type="button" data-act="collect">收藏这篇</button></div>';
    panel.innerHTML = `<header><strong>本文笔记</strong><span class="pm-count">${state.items.length}</span><span class="pm-grow"></span><button type="button" class="pm-x" data-act="close">✕</button></header>
      ${status}
      <div class="pm-list">${whole.length ? `<h4 class="pm-whole">整篇笔记 · ${whole.length}</h4>${whole.map(card).join('')}` : ''}
      ${placed.map(card).join('') || (lost.length || whole.length ? '' : '<p class="pm-muted">还没有高亮。选中文字，旁边会出现颜色条。</p>')}
      ${lost.length ? `<h4>找不到位置 · ${lost.length}</h4><p class="pm-muted">这一版里没找到同样的句子（可能是在别的版本里划的，或者正在查找）。笔记还在。</p>${lost.map(card).join('')}` : ''}</div>
      <footer><button type="button" data-act="export">导出 Markdown</button></footer>`;
  }
  function togglePanel(open = !state.panelOpen) {
    state.panelOpen = open;
    document.documentElement.classList.toggle('pm-panel-open', open);
    renderButton();
    if (!open) { panel.hidden = true; return; }
    if (state.paper === undefined) loadPaper();
    renderPanel();
  }
  function exportMarkdown() {
    const title = document.title.replace(/\s*·\s*LLM_in_PDF$/, '');
    const lines = [`## ${title}`, ''];
    for (const item of state.items.slice().sort((a, b) => placeOf(a)[0] - placeOf(b)[0] || placeOf(a)[1] - placeOf(b)[1])) {
      lines.push(`> ${item.quote.exact}`, '>', `> — ${label(item.color)} · 第 ${placeOf(item)[0] || '?'} 页`);
      if (item.note?.trim()) lines.push('', item.note.trim());
      lines.push('');
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([`${lines.join('\n').trim()}\n`], { type: 'text/markdown;charset=utf-8' }));
    link.download = `${title.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80) || 'notes'}-笔记.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 4000);
  }
  panel.addEventListener('click', (event) => {
    const target = event.target.closest('button');
    const card = event.target.closest('.pm-card');
    const item = card && state.items.find((entry) => entry.id === card.dataset.id);
    const act = target?.dataset.act;
    if (act === 'close') togglePanel(false);
    else if (act === 'export') exportMarkdown();
    else if (act === 'collect') send('open-popup').catch(() => say('点浏览器右上角的 Paper_Mind 图标，就能收藏这篇'));
    else if (act === 'open-paper' && state.paper) send('open-paper', { paperId: state.paper.id }).catch((error) => say(error.message));
    else if (act === 'edit' && item) { if (rectsOf(item).length) focusItem(item.id, { edit: true }); else openEditor({ item }); }
    else if (act === 'delete' && item) { if (target.dataset.confirm) remove(item); else { target.dataset.confirm = '1'; target.textContent = '确认删除'; } }
    else if (!target && item && rectsOf(item).length) focusItem(item.id);
  });
  button.addEventListener('click', () => togglePanel());
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.editor) closeEditor();
    else if (state.panelOpen) togglePanel(false);
  });
  // 在 Paper_Mind 里改了笔记，切回阅读器时同步一下
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    const enabled = await checkEnabled();
    if (enabled !== state.enabled) await setEnabled(enabled);
    loadSettings();
    refresh();
  });

  /* ----- 两侧笔记：在页面左右的灰色空白里排出全部笔记 -----
     和网页版同一套排法：卡片和原句对齐，放在离原句最近、不重叠的一侧，两侧同宽、颜色条朝页面。
     自动缩放（适合宽度 / 整页）时把页面缩小一点给两边腾位置；手动选了具体比例就不动，放不下时改成小标记。 */
  const CARD_W = 236;
  const CARD_MIN = 160;
  const GAP = 18;
  const CARD_GAP = 10;
  const expanded = new Set();
  const marginButton = document.createElement('button');
  marginButton.id = 'pm-margin-button';
  marginButton.type = 'button';
  button.after(marginButton);
  const marginLayer = document.createElement('div');
  marginLayer.className = 'pm-margin-layer';
  container.append(marginLayer);
  const connector = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  connector.classList.add('pm-connector');
  connector.style.display = 'none';
  container.append(connector);
  const hasNote = (item) => Boolean(item.note?.trim());
  const marginOn = () => state.noteDisplay === 'all';

  function renderMarginButton() {
    const on = marginOn();
    marginButton.textContent = on ? '▥ 两侧笔记 开' : '▥ 两侧笔记';
    marginButton.setAttribute('aria-pressed', String(on));
    marginButton.title = on ? '收起两侧笔记（点到高亮才显示）' : '在页面两侧显示全部笔记';
  }

  // 自动缩放时给两侧留出卡片的位置
  function zoomFor(value) {
    if (!state.enabled || !marginOn() || !state.items.some(hasNote) || !['page-width', 'page-fit', 'auto'].includes(value)) return value;
    const view = viewer.getPageView(Math.max(0, viewer.currentPageNumber - 1)) || viewer.getPageView(0);
    if (!view?.viewport || !view.scale) return value;
    const width1 = view.viewport.width / view.scale;
    const height1 = view.viewport.height / view.scale;
    let scale = (container.clientWidth - 2 * (CARD_W + GAP * 2) - 24) / width1;
    if (value === 'page-fit') scale = Math.min(scale, (container.clientHeight - 24) / height1);
    return String(Math.max(0.3, Math.min(4, scale)));
  }
  zoom?.set(zoomFor);

  let layoutTimer = 0;
  function scheduleLayout() {
    clearTimeout(layoutTimer);
    layoutTimer = setTimeout(layoutMargins, 60);
  }

  function placeCards(cards, sides) {
    const bottoms = { left: 8 - CARD_GAP, right: 8 - CARD_GAP };
    return cards.slice().sort((a, b) => a.target - b.target).map((card) => {
      const options = ['left', 'right'].filter((side) => sides[side]).map((side) => {
        const y = Math.max(card.target, bottoms[side] + CARD_GAP);
        return { side, y, cost: y - card.target + (card.prefer === side ? 0 : 18) };
      });
      options.sort((a, b) => a.cost - b.cost);
      bottoms[options[0].side] = options[0].y + card.height;
      return { ...card, side: options[0].side, y: options[0].y };
    });
  }

  function cardHtml(item) {
    const where = item.quote?.exact ? `第 ${placeOf(item)[0] || '?'} 页` : '整篇笔记';
    return `<div class="pm-mcard-head"><span class="pm-mdot" style="background:${colorOf(item.color).solid}"></span><span>${escapeHtml(label(item.color))} · ${where}</span><span class="pm-grow"></span><button type="button" data-act="edit">编辑</button></div>
      <div class="pm-mcard-body">${escapeHtml(item.note.trim())}</div>`;
  }

  function layoutMargins() {
    marginLayer.replaceChildren();
    hideConnector();
    renderMarginButton();
    if (!marginOn() || !state.enabled) return;
    const entries = state.items.filter(hasNote).map((item) => {
      const rects = rectsOf(item);
      const page = rects[0]?.p || item.relocatedPage || item.pdf?.page || 1;
      const div = viewer.getPageView(page - 1)?.div;
      if (!div) return null;
      const rect = rects[0];
      return {
        item, rect, div,
        // 还没定位到的（只有页码）先放在那一页顶上；整篇笔记放在第一页顶上
        target: div.offsetTop + div.clientTop + (rect ? rect.y * div.clientHeight : 8) - 4,
        prefer: rect && rect.x + rect.w / 2 < 0.5 ? 'left' : 'right'
      };
    }).filter(Boolean);
    if (!entries.length) return;
    const page = entries[0].div;
    const leftSpace = page.offsetLeft - GAP * 2;
    const rightSpace = container.clientWidth - (page.offsetLeft + page.offsetWidth) - GAP * 2 - 14;
    const sides = { left: leftSpace >= CARD_MIN, right: rightSpace >= CARD_MIN };
    if (!sides.left && !sides.right) { layoutMarkers(entries); return; }
    const width = Math.floor(Math.min(CARD_W, sides.left && sides.right ? Math.min(leftSpace, rightSpace) : sides.left ? leftSpace : rightSpace));
    const cards = entries.map((entry) => {
      const element = document.createElement('article');
      element.className = `pm-mcard${expanded.has(entry.item.id) ? ' expanded' : ''}`;
      element.dataset.id = entry.item.id;
      element.style.cssText = `width:${width}px;--c:${colorOf(entry.item.color).solid};visibility:hidden`;
      element.innerHTML = cardHtml(entry.item);
      marginLayer.append(element);
      const body = element.querySelector('.pm-mcard-body');
      element.classList.toggle('clamped', body.scrollHeight > body.clientHeight + 2);
      return { ...entry, element, height: element.offsetHeight };
    });
    for (const card of placeCards(cards, sides)) {
      const left = card.side === 'left' ? card.div.offsetLeft - GAP - width : card.div.offsetLeft + card.div.offsetWidth + GAP;
      card.element.classList.add(card.side === 'left' ? 'side-left' : 'side-right');
      card.element.style.left = `${Math.max(6, left)}px`;
      card.element.style.top = `${card.y}px`;
      card.element.style.visibility = '';
    }
  }

  function layoutMarkers(entries) {
    for (const { item, rect, div } of entries) {
      if (!rect) continue;
      const rects = rectsOf(item).filter((part) => part.p === rect.p);
      const last = rects[rects.length - 1] || rect;
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'pm-marker';
      marker.dataset.id = item.id;
      marker.textContent = '✎';
      marker.title = '页面两侧放不下，笔记收成了小标记：移上去看，点一下编辑';
      marker.style.cssText = `left:${div.offsetLeft + div.clientLeft + (last.x + last.w) * div.clientWidth - 3}px;top:${div.offsetTop + div.clientTop + last.y * div.clientHeight - 7}px;--c:${colorOf(item.color).solid}`;
      marginLayer.append(marker);
    }
  }

  function showConnector(card, item) {
    const target = rectElements(item.id)[0];
    target?.classList.add('hover');
    if (!target || !card.classList.contains('pm-mcard')) return;
    const box = card.getBoundingClientRect();
    const hit = target.getBoundingClientRect();
    const page = target.closest('.page')?.getBoundingClientRect() || hit;
    const origin = container.getBoundingClientRect();
    const left = card.classList.contains('side-left');
    const toLocal = (x, y) => [x - origin.left + container.scrollLeft, y - origin.top + container.scrollTop];
    const [x1, y1] = toLocal(left ? box.right : box.left, box.top + 15);
    // 只连到页面边上那一行，不横穿正文；原句本身会加亮
    const [x2, y2] = toLocal(left ? page.left - 3 : page.right + 3, hit.top + hit.height / 2);
    const minX = Math.min(x1, x2) - 6, minY = Math.min(y1, y2) - 6;
    const dx = (x2 - x1) / 2;
    const color = colorOf(item.color).solid;
    const p = (x, y) => `${(x - minX).toFixed(1)} ${(y - minY).toFixed(1)}`;
    connector.setAttribute('width', Math.abs(x2 - x1) + 12);
    connector.setAttribute('height', Math.abs(y2 - y1) + 12);
    connector.style.cssText = `display:block;left:${minX}px;top:${minY}px`;
    connector.innerHTML = `<path d="M ${p(x1, y1)} C ${p(x1 + dx, y1)} ${p(x2 - dx, y2)} ${p(x2, y2)}" fill="none" stroke="${color}" stroke-width="1.6" stroke-opacity=".8"/><circle cx="${(x2 - minX).toFixed(1)}" cy="${(y2 - minY).toFixed(1)}" r="3" fill="${color}"/>`;
  }
  function hideConnector() {
    connector.style.display = 'none';
    container.querySelectorAll('.pm-annot-rect.hover').forEach((element) => element.classList.remove('hover'));
  }
  const peek = document.createElement('div');
  peek.className = 'pm-mcard pm-peek';
  peek.hidden = true;
  document.body.append(peek);
  peek.addEventListener('mouseleave', () => { peek.hidden = true; });
  peek.addEventListener('click', (event) => {
    const item = state.items.find((entry) => entry.id === peek.dataset.id);
    if (item && event.target.closest('[data-act="edit"]')) { peek.hidden = true; openEditor({ item }); }
  });

  marginLayer.addEventListener('mouseover', (event) => {
    const target = event.target.closest('.pm-mcard, .pm-marker');
    const item = target && state.items.find((entry) => entry.id === target.dataset.id);
    if (!item) return;
    target.classList.add('active');
    showConnector(target, item);
    if (target.classList.contains('pm-marker')) {
      peek.innerHTML = cardHtml(item);
      peek.dataset.id = item.id;
      peek.style.setProperty('--c', colorOf(item.color).solid);
      peek.hidden = false;
      const box = target.getBoundingClientRect();
      peek.style.left = `${Math.max(8, Math.min(box.left - 140, window.innerWidth - 300))}px`;
      peek.style.top = `${box.bottom + 8}px`;
    }
  });
  marginLayer.addEventListener('mouseout', (event) => {
    const target = event.target.closest('.pm-mcard, .pm-marker');
    if (!target || target.contains(event.relatedTarget)) return;
    target.classList.remove('active');
    hideConnector();
    if (target.classList.contains('pm-marker') && !peek.matches(':hover')) peek.hidden = true;
  });
  marginLayer.addEventListener('click', (event) => {
    const target = event.target.closest('.pm-mcard, .pm-marker');
    const item = target && state.items.find((entry) => entry.id === target.dataset.id);
    if (!item) return;
    if (event.target.closest('[data-act="edit"]') || target.classList.contains('pm-marker')) { hideConnector(); peek.hidden = true; openEditor({ item }); return; }
    if (target.classList.contains('clamped') || target.classList.contains('expanded')) {
      if (expanded.has(item.id)) expanded.delete(item.id); else expanded.add(item.id);
      scheduleLayout();
    }
    flash(item.id);
  });

  function pulseCard(item) {
    const card = marginLayer.querySelector(`[data-id="${CSS.escape(item.id)}"]`);
    if (!card) return false;
    card.classList.remove('pulse');
    void card.offsetWidth;
    card.classList.add('pulse');
    showConnector(card, item);
    setTimeout(hideConnector, 1400);
    return true;
  }

  async function setNoteDisplay(mode) {
    state.noteDisplay = mode;
    renderMarginButton();
    zoom?.apply();
    scheduleLayout();
    if (mode === 'all' && !state.items.some(hasNote)) say('本文的高亮还没写笔记，写了笔记才会显示在两侧');
    try { await send('set-note-display', { noteDisplay: mode }); } catch (error) { say(error.message); }
  }
  marginButton.addEventListener('click', () => setNoteDisplay(marginOn() ? 'click' : 'all'));

  async function loadSettings() {
    try {
      const { settings } = await send('settings');
      const before = state.noteDisplay;
      state.labels = settings?.labels || {};
      state.noteDisplay = settings?.noteDisplay === 'all' ? 'all' : 'click';
      if (before !== state.noteDisplay) zoom?.apply();
    } catch { /* 用默认 */ }
    renderMarginButton();
    scheduleLayout();
  }
  eventBus.on('pagerendered', scheduleLayout);
  eventBus.on('scalechanging', scheduleLayout);
  new ResizeObserver(scheduleLayout).observe(container);

  /* ----- 开 / 关这篇 PDF 的划线笔记（在 Paper_Mind 弹窗里切换，Paper_Mind → 本插件后台 → 这里） ----- */
  async function checkEnabled() {
    try { return Boolean((await send('page-enabled', { docKeys })).enabled); } catch { return false; }
  }
  async function setEnabled(on) {
    if (on === state.enabled) return;
    state.enabled = on;
    if (!on) {
      closeEditor();
      toolbar.hidden = true;
      if (state.panelOpen) togglePanel(false);
    }
    renderButton();
    await refresh();
    zoom?.apply();
    scheduleLayout();
  }
  const myTab = await chrome.tabs.getCurrent().catch(() => null);
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'pm-page-notes' && myTab && message.tabId === myTab.id) setEnabled(Boolean(message.on));
  });

  state.enabled = await checkEnabled();
  renderButton();
  await loadSettings();
  await refresh();
  // 从 Paper_Mind 的「回原文」打开：#page=N&pmAnn=<编号>
  const focus = new URLSearchParams(location.hash.slice(1)).get('pmAnn');
  if (focus) focusItem(focus);
  return { refresh, togglePanel };
}
