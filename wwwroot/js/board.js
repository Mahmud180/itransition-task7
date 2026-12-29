import { api, loadUser, newId, initials, formatClock, escapeHtml, truncate } from './api.js';
import { BoardStore, ROLE_LABELS } from './store.js';
import { Realtime } from './realtime.js';
import { CanvasView } from './canvas.js';
import { PAGE_W, PAGE_H, PAGE_BG, PALETTE, STROKE_WIDTHS, TEXT_SIZES, drawElement, renderPageCanvas } from './render.js';
import { toast, openModal, closeModal, isModalOpen } from './ui.js';

const TOOL_KEYS = { v: 'select', h: 'hand', p: 'pen', l: 'line', r: 'rect', o: 'ellipse', t: 'text', e: 'eraser' };

function slug(text) {
  return (
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'board'
  );
}

export class BoardApp {
  constructor(root, boardId) {
    this.root = root;
    this.boardId = boardId;
    this.user = loadUser();
    this.store = new BoardStore();
    this.rt = null;
    this.cv = null;
    this.activePageId = null;
    this.pending = { adds: new Map(), edits: new Map() };
    this.presence = [];

    this.color = PALETTE[0].value;
    this.width = STROKE_WIDTHS[1];
    this.fill = 'none';
    this.textSize = TEXT_SIZES[1].value;

    this.history = [];
    this.histLoaded = false;
    this.historyHasMore = false;
    this.historyLoading = false;
    this.busy = false;
    this.thumbTimer = 0;
  }

  async start() {
    this.cacheDom();
    this.buildPalette();
    this.buildWidths();
    this.buildSizes();
    this.bindChrome();

    try {
      const state = await api.board(this.boardId);
      this.store.loadState(state, this.user.id);
    } catch (err) {
      this.showFatal(err);
      return;
    }
    this.activePageId = this.store.pages[0]?.id ?? null;

    this.cv = new CanvasView(this.stage, {
      store: this.store,
      user: this.user,
      pending: this.pending,
      activePageId: () => this.activePageId,
      canEdit: () => this.store.canEdit(),
      rt: () => this.rt,
      sendCursor: (x, y) => {
        if (this.rt) this.rt.cursor(this.activePageId, x, y);
      },
      onCoords: (x, y) => {
        this.coords.textContent = `x ${Math.round(x)} · y ${Math.round(y)}`;
      },
      onZoom: (scale) => {
        this.zoomLevel.textContent = Math.round(scale * 100) + '%';
      },
      addElement: (type, data, title, pageId) => this.addElement(type, data, title, pageId),
      updateElement: (id, data, expectRev, title) => this.updateElement(id, data, expectRev, title),
      removeElements: (ids, revs, title) => this.send('element.remove', { ids, expectRevs: revs }, title),
    });
    this.cv.setColor(this.color);
    this.cv.setWidth(this.width);
    this.cv.setFill(this.fill);
    this.cv.setTextSize(this.textSize);

    this.applyBoardUi();
    this.applyPermissions();
    this.wireStore();
    this.cv.resize();
    this.cv.fit();

    this.rt = new Realtime({
      boardId: this.boardId,
      user: this.user,
      store: this.store,
      onPresence: (users) => this.onPresence(users),
      onCursor: (c) => this.cv.onCursor(c),
      onPreview: (p) => this.cv.onPreview(p),
      onStatus: (s) => this.onStatus(s),
      onRole: (role) => this.onRole(role),
      onMember: (m) => this.store.addMember(m),
    });
    this.rt.connect();

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => this.cv?.redraw());
    }
  }

  /* ---------- dom ---------- */

  cacheDom() {
    const $ = (id) => document.getElementById(id);
    this.stage = $('stage');
    this.titleInput = $('board-title');
    this.roleChip = $('role-chip');
    this.undoBtn = $('undo-btn');
    this.redoBtn = $('redo-btn');
    this.undoTitle = $('undo-title');
    this.redoTitle = $('redo-title');
    this.avatars = $('avatars');
    this.meChip = $('me-chip');
    this.inviteBtn = $('invite-btn');
    this.historyBtn = $('history-btn');
    this.exportBtn = $('export-btn');
    this.accessBtn = $('access-btn');
    this.toolBtns = [...document.querySelectorAll('.tool[data-tool]')];
    this.swatches = $('swatches');
    this.widths = $('widths');
    this.fills = $('fills');
    this.sizes = $('sizes');
    this.fillBtns = [...this.fills.querySelectorAll('button')];
    this.pagesBtn = $('pages-btn');
    this.pagesCount = $('pages-count');
    this.viewerBanner = $('viewer-banner');
    this.connBanner = $('conn-banner');
    this.coords = $('coords');
    this.zoomLevel = $('zoom-level');
    this.textEditor = $('text-editor');
    this.pagesDrawer = $('pages-drawer');
    this.pagesList = $('pages-list');
    this.addPageBtn = $('add-page-btn');
    this.historyDrawer = $('history-drawer');
    this.historyList = $('history-list');
    this.historyMore = $('history-more');
  }

  buildPalette() {
    this.swatches.innerHTML = '';
    for (const c of PALETTE) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch';
      b.dataset.color = c.value;
      b.title = c.name;
      b.style.setProperty('--c', c.value);
      b.addEventListener('click', () => this.setColor(c.value));
      this.swatches.appendChild(b);
    }
    const label = document.createElement('label');
    label.className = 'swatch custom';
    label.title = 'Custom colour';
    const inp = document.createElement('input');
    inp.type = 'color';
    inp.value = this.color;
    inp.setAttribute('aria-label', 'Custom colour');
    inp.addEventListener('input', () => this.setColor(inp.value));
    label.appendChild(inp);
    this.swatches.appendChild(label);
    this.customInput = inp;
    this.setColor(this.color);
  }

  buildWidths() {
    this.widths.innerHTML = '';
    for (const w of STROKE_WIDTHS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'width-btn';
      b.dataset.width = String(w);
      b.title = `Stroke width ${w}`;
      const dot = document.createElement('i');
      const size = Math.min(w, 12);
      dot.style.width = size + 'px';
      dot.style.height = size + 'px';
      b.appendChild(dot);
      b.addEventListener('click', () => this.setWidth(w));
      this.widths.appendChild(b);
    }
    this.setWidth(this.width);
  }

  buildSizes() {
    this.sizes.innerHTML = '';
    for (const s of TEXT_SIZES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.size = String(s.value);
      b.title = `Text size ${s.label}`;
      b.textContent = s.label;
      b.addEventListener('click', () => this.setTextSize(s.value));
      this.sizes.appendChild(b);
    }
    this.setTextSize(this.textSize);
  }

  setColor(value) {
    this.color = value;
    if (this.cv) this.cv.setColor(value);
    const v = value.toLowerCase();
    let matched = false;
    for (const b of this.swatches.querySelectorAll('.swatch[data-color]')) {
      const on = b.dataset.color.toLowerCase() === v;
      b.classList.toggle('active', on);
      if (on) matched = true;
    }
    const custom = this.swatches.querySelector('.swatch.custom');
    if (custom) {
      custom.classList.toggle('active', !matched);
      custom.style.setProperty('--custom', value);
    }
    if (this.customInput && this.customInput.value.toLowerCase() !== v) this.customInput.value = v;
  }

  setWidth(v) {
    this.width = v;
    if (this.cv) this.cv.setWidth(v);
    for (const b of this.widths.querySelectorAll('.width-btn')) b.classList.toggle('active', Number(b.dataset.width) === v);
  }

  setFill(v) {
    this.fill = v;
    if (this.cv) this.cv.setFill(v);
    for (const b of this.fillBtns) b.classList.toggle('active', b.dataset.fill === v);
  }

  setTextSize(v) {
    this.textSize = v;
    if (this.cv) this.cv.setTextSize(v);
    for (const b of this.sizes.querySelectorAll('button')) b.classList.toggle('active', Number(b.dataset.size) === v);
  }

  setTool(name) {
    if (name !== 'select' && name !== 'hand' && !this.store.canEdit()) return;
    this.cv.selectTool(name);
    for (const b of this.toolBtns) b.classList.toggle('active', b.dataset.tool === name);
  }

  /* ---------- chrome wiring ---------- */

  bindChrome() {
    for (const b of this.toolBtns) b.addEventListener('click', () => this.setTool(b.dataset.tool));
    for (const b of this.fillBtns) b.addEventListener('click', () => this.setFill(b.dataset.fill));

    this.undoBtn.addEventListener('click', () => this.undo());
    this.redoBtn.addEventListener('click', () => this.redo());
    this.inviteBtn.addEventListener('click', () => this.copyInvite());
    this.exportBtn.addEventListener('click', () => this.exportJpeg());
    this.accessBtn.addEventListener('click', () => this.openAccess());

    document.getElementById('zoom-out').addEventListener('click', () => this.cv.zoomBy(1 / 1.2));
    document.getElementById('zoom-in').addEventListener('click', () => this.cv.zoomBy(1.2));
    this.zoomLevel.addEventListener('click', () => this.cv.resetZoom());
    document.getElementById('zoom-fit').addEventListener('click', () => this.cv.fit());

    this.pagesBtn.addEventListener('click', () => {
      this.pagesDrawer.hidden = !this.pagesDrawer.hidden;
      if (!this.pagesDrawer.hidden) this.renderPages();
    });
    this.addPageBtn.addEventListener('click', () => this.addPage());

    this.pagesList.addEventListener('click', (e) => {
      const rm = e.target.closest('.page-remove');
      if (rm) {
        e.stopPropagation();
        if (!rm.disabled) this.removePage(rm.dataset.remove);
        return;
      }
      const card = e.target.closest('.page-card');
      if (card && !e.target.closest('input')) this.setActivePage(card.dataset.id);
    });
    this.pagesList.addEventListener('dblclick', (e) => {
      const title = e.target.closest('.page-title');
      if (title) this.startRenamePage(title.closest('.page-card').dataset.id, title);
    });

    this.historyBtn.addEventListener('click', () => this.toggleHistory());
    document.getElementById('history-close').addEventListener('click', () => {
      this.historyDrawer.hidden = true;
    });
    this.historyMore.addEventListener('click', () => this.loadOlder());

    this.titleInput.addEventListener('click', () => {
      if (!this.store.canManage() || !this.titleInput.readOnly) return;
      this.titleInput.readOnly = false;
      this.titleInput.focus();
      this.titleInput.select();
    });
    this.titleInput.addEventListener('keydown', (e) => {
      if (this.titleInput.readOnly) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this.titleInput.blur();
      } else if (e.key === 'Escape') {
        this.titleInput.value = this.store.board.title;
        this.titleInput.blur();
      }
    });
    this.titleInput.addEventListener('blur', async () => {
      if (this.titleInput.readOnly) return;
      this.titleInput.readOnly = true;
      const val = this.titleInput.value.trim().replace(/\s+/g, ' ');
      if (!val || val === this.store.board.title) {
        this.titleInput.value = this.store.board.title;
        return;
      }
      const res = await this.send('board.rename', { title: val }, `Renamed the board to “${val}”`);
      if (!res.ok) this.titleInput.value = this.store.board.title;
    });

    window.addEventListener('keydown', (e) => this.onKeyDown(e));
  }

  onKeyDown(e) {
    if (!this.cv) return;
    const t = e.target;
    const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    if (isModalOpen() || typing) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (mod && key === 'y') {
      e.preventDefault();
      this.redo();
      return;
    }
    if (mod || e.altKey) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      this.cv.deleteSelection();
      return;
    }
    if (e.key === 'Escape') {
      this.cv.cancelDraft();
      this.cv.clearSelection();
      return;
    }
    if (e.key === '0') {
      this.cv.fit();
      return;
    }
    if (e.key === '+' || e.key === '=') {
      this.cv.zoomBy(1.2);
      return;
    }
    if (e.key === '-' || e.key === '_') {
      this.cv.zoomBy(1 / 1.2);
      return;
    }
    const tool = TOOL_KEYS[key];
    if (tool) this.setTool(tool);
  }

  /* ---------- state → ui ---------- */

  applyBoardUi() {
    const b = this.store.board;
    this.titleInput.value = b.title;
    document.title = `${b.title} — Tafel`;
    this.meChip.innerHTML = `<span class="dot" style="background:${escapeHtml(this.store.myColor)}"></span><span>${escapeHtml(this.user.name)}</span>`;
    this.pagesCount.textContent = String(this.store.pages.length);
    this.refreshStacks();
  }

  onBoardChanged() {
    const b = this.store.board;
    if (document.activeElement !== this.titleInput) this.titleInput.value = b.title;
    document.title = `${b.title} — Tafel`;
  }

  applyPermissions() {
    const role = this.store.myRole;
    const canEdit = this.store.canEdit();
    this.roleChip.hidden = false;
    this.roleChip.textContent = ROLE_LABELS[role] || role;
    this.viewerBanner.hidden = canEdit;
    this.accessBtn.hidden = !this.store.canManage();
    this.titleInput.readOnly = true;

    for (const b of this.toolBtns) {
      const t = b.dataset.tool;
      if (t !== 'select' && t !== 'hand') b.disabled = !canEdit;
    }
    for (const b of this.fillBtns) b.disabled = !canEdit;
    for (const el of this.swatches.querySelectorAll('button, input')) el.disabled = !canEdit;
    for (const el of this.widths.querySelectorAll('button')) el.disabled = !canEdit;
    for (const el of this.sizes.querySelectorAll('button')) el.disabled = !canEdit;
    this.addPageBtn.hidden = !this.store.canPages();

    if (!canEdit) {
      clearTimeout(this.thumbTimer);
      this.thumbTimer = 0;
    }
    if (!canEdit && this.cv && this.cv.tool !== 'select' && this.cv.tool !== 'hand') this.setTool('select');
    if (!this.store.canManage() && isModalOpen() && document.getElementById('modal-title').textContent === 'Members and permissions') {
      closeModal();
    }
    this.refreshStacks();
    if (!this.pagesDrawer.hidden) this.renderPages();
  }

  refreshStacks() {
    const canEdit = this.store.canEdit();
    const u = this.store.undoStack;
    const r = this.store.redoStack;
    this.undoBtn.disabled = !canEdit || !u.length || this.busy;
    this.redoBtn.disabled = !canEdit || !r.length || this.busy;
    this.undoTitle.textContent = u.length ? truncate(u[u.length - 1].title, 22) : '';
    this.redoTitle.textContent = r.length ? truncate(r[r.length - 1].title, 22) : '';
  }

  wireStore() {
    const store = this.store;
    store.on('op', (op) => {
      this.pending.adds.delete(op.id);
      this.pending.edits.delete(op.id);
      this.cv.dropUserEphemeral(op.userId);
      if (this.histLoaded) {
        if (!this.history.some((o) => o.id === op.id)) {
          this.history.unshift(op);
          if (this.history.length > 500) this.history.pop();
        }
        if (!this.historyDrawer.hidden) this.prependHistory(op);
      }
      if (op.kind.startsWith('element.') || op.kind.startsWith('page.')) this.scheduleThumb();
      this.cv.redraw();
    });
    store.on('stacks', () => this.refreshStacks());
    store.on('superseded', ({ removed, by }) => {
      if (!removed.length) return;
      const msg =
        removed.length === 1
          ? `“${truncate(removed[0].title, 30)}” was changed by ${by}, so it left your undo history.`
          : `${removed.length} of your actions were changed by ${by}, so they left your undo history.`;
      toast(msg, 'info');
    });
    store.on('role', () => {
      this.applyPermissions();
      this.cv.redraw();
    });
    store.on('members', () => {
      if (this.accessRefresh) this.accessRefresh();
    });
    store.on('board', () => this.onBoardChanged());
    store.on('pages', () => this.onPagesChanged());
    store.on('elements', () => {
      this.cv.pruneSelection();
      if (!this.pagesDrawer.hidden) this.renderPages();
      this.cv.redraw();
    });
    store.on('element-removed', (e) => this.cv.forgetElement(e.id));
  }

  onRole(role) {
    if (!role || role === this.store.myRole) return;
    this.store.myRole = role;
    const m = this.store.members.get(this.store.myId);
    if (m) m.role = role;
    this.applyPermissions();
    this.cv?.redraw();
  }

  onPresence(users) {
    this.presence = users || [];
    this.renderAvatars();
    this.cv?.onPresence(this.presence);
  }

  renderAvatars() {
    const others = this.presence.filter((u) => u.userId !== this.user.id);
    const shown = others.slice(0, 4);
    let html = shown
      .map((u) => `<span class="avatar" style="background:${escapeHtml(u.color)}" title="${escapeHtml(u.nickname)}">${escapeHtml(initials(u.nickname))}</span>`)
      .join('');
    if (others.length > 4) html += `<span class="avatar avatar-more" title="${others.length - 4} more here">+${others.length - 4}</span>`;
    this.avatars.innerHTML = html;
  }

  onStatus(status) {
    this.connBanner.hidden = status === 'online';
    if (status === 'online') {
      if (this.activePageId) this.rt.setActivePage(this.activePageId);
      this.rt.resync().catch(() => {});
    }
  }

  /* ---------- ops ---------- */

  async send(kind, payload, title) {
    if (!this.rt) return { ok: false, error: 'offline', message: 'Still connecting — try again in a moment.' };
    const req = { id: newId(), pageId: this.activePageId, kind, title, payload, undoOf: null };
    const res = await this.rt.sendOp(req, { type: 'forward' });
    if (!res.ok) toast(res.message || 'That did not save.', 'warn');
    return res;
  }

  async addElement(type, data, title, pageId = this.activePageId) {
    if (!this.rt || !pageId) return;
    const req = { id: newId(), pageId, kind: 'element.add', title, payload: { id: newId(), pageId, type, data }, undoOf: null };
    this.pending.adds.set(req.id, { pageId, el: { id: req.payload.id, pageId, type, data, z: 0, rev: 1 } });
    this.cv.redraw();
    const res = await this.rt.sendOp(req, { type: 'forward' });
    this.pending.adds.delete(req.id);
    if (!res.ok) toast(res.message || 'That did not save.', 'warn');
    this.cv.redraw();
  }

  async updateElement(id, data, expectRev, title) {
    if (!this.rt) return;
    const pageId = this.activePageId;
    const req = { id: newId(), pageId, kind: 'element.update', title, payload: { id, set: { data }, expectRev }, undoOf: null };
    this.pending.edits.set(req.id, { pageId, id, data });
    this.cv.redraw();
    const res = await this.rt.sendOp(req, { type: 'forward' });
    this.pending.edits.delete(req.id);
    if (!res.ok) toast(res.message || 'That change did not save.', 'warn');
    this.cv.redraw();
  }

  async undo() {
    if (this.busy || !this.store.canEdit()) return;
    this.busy = true;
    this.refreshStacks();
    try {
      while (this.store.undoStack.length) {
        const entry = this.store.undoStack[this.store.undoStack.length - 1];
        const req = { ...entry.inverse, id: newId(), pageId: entry.pageId ?? null, title: 'Undo: ' + entry.title, undoOf: entry.opId };
        const res = await this.rt.sendOp(req, { type: 'undo', entry });
        if (res.ok) return;
        if (res.error === 'stale') {
          this.store.removeEntry(entry, 'undo');
          toast(`Skipped “${truncate(entry.title, 32)}” — someone else changed it first.`, 'info');
          continue;
        }
        toast(res.message || 'Could not undo that.', 'warn');
        return;
      }
    } finally {
      this.busy = false;
      this.refreshStacks();
    }
  }

  async redo() {
    if (this.busy || !this.store.canEdit()) return;
    this.busy = true;
    this.refreshStacks();
    try {
      while (this.store.redoStack.length) {
        const entry = this.store.redoStack[this.store.redoStack.length - 1];
        const req = { ...entry.action, id: newId(), pageId: entry.pageId ?? null, title: 'Redo: ' + entry.title, undoOf: entry.opId };
        const res = await this.rt.sendOp(req, { type: 'redo', entry });
        if (res.ok) return;
        if (res.error === 'stale') {
          this.store.removeEntry(entry, 'redo');
          toast(`Skipped redo of “${truncate(entry.title, 32)}” — the board changed.`, 'info');
          continue;
        }
        toast(res.message || 'Could not redo that.', 'warn');
        return;
      }
    } finally {
      this.busy = false;
      this.refreshStacks();
    }
  }

  /* ---------- pages ---------- */

  setActivePage(id) {
    if (!id || id === this.activePageId) return;
    this.cv?.commitText();
    this.cv?.cancelDraft();
    this.activePageId = id;
    this.cv?.onPageChanged();
    if (this.rt) this.rt.setActivePage(id);
    if (!this.pagesDrawer.hidden) this.renderPages();
    this.updatePagesActive();
  }

  updatePagesActive() {
    for (const card of this.pagesList.querySelectorAll('.page-card')) {
      card.classList.toggle('active', card.dataset.id === this.activePageId);
    }
  }

  onPagesChanged() {
    if (!this.store.page(this.activePageId)) {
      const first = this.store.pages[0];
      if (first) this.setActivePage(first.id);
    }
    this.pagesCount.textContent = String(this.store.pages.length);
    if (!this.pagesDrawer.hidden) this.renderPages();
    this.cv?.redraw();
  }

  renderPages() {
    const pages = this.store.pages;
    const canPages = this.store.canPages();
    const frag = document.createDocumentFragment();
    for (const pg of pages) {
      const card = document.createElement('div');
      card.className = 'page-card' + (pg.id === this.activePageId ? ' active' : '');
      card.dataset.id = pg.id;

      const c = document.createElement('canvas');
      c.className = 'page-thumb';
      renderPageCanvas(c, this.store.elementsOn(pg.id), { width: 160, height: 90 });
      card.appendChild(c);

      const meta = document.createElement('div');
      meta.className = 'page-meta';
      const title = document.createElement('span');
      title.className = 'page-title';
      title.textContent = pg.title;
      title.title = canPages ? 'Double-click to rename' : pg.title;
      meta.appendChild(title);
      if (canPages) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'page-remove';
        rm.dataset.remove = pg.id;
        rm.textContent = '×';
        rm.title = pages.length > 1 ? 'Remove this page' : 'A board needs at least one page';
        if (pages.length <= 1) rm.disabled = true;
        meta.appendChild(rm);
      }
      card.appendChild(meta);
      frag.appendChild(card);
    }
    this.pagesList.innerHTML = '';
    this.pagesList.appendChild(frag);
  }

  async addPage() {
    if (!this.store.canPages()) return;
    const next = Math.max(0, ...this.store.pages.map((p) => p.position)) + 1;
    const title = `Page ${next}`;
    const id = newId();
    const res = await this.send('page.add', { id, title }, `Added “${title}”`);
    if (res.ok) this.setActivePage(id);
  }

  async removePage(id) {
    if (!this.store.canPages()) return;
    if (this.store.pages.length <= 1) {
      toast('A board needs at least one page.', 'warn');
      return;
    }
    const pg = this.store.page(id);
    if (!pg) return;
    await this.send('page.remove', { id, expectRev: pg.rev }, `Removed “${pg.title}”`);
  }

  startRenamePage(id, titleEl) {
    if (!this.store.canPages()) return;
    const pg = this.store.page(id);
    if (!pg) return;
    const input = document.createElement('input');
    input.className = 'page-title-input';
    input.maxLength = 40;
    input.value = pg.title;
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (commit) => {
      if (done) return;
      done = true;
      const val = input.value.trim().replace(/\s+/g, ' ');
      if (commit && val && val !== pg.title) {
        await this.send('page.rename', { id, title: val, expectRev: pg.rev }, `Renamed the page to “${val}”`);
      }
      if (!this.pagesDrawer.hidden) this.renderPages();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  }

  /* ---------- history ---------- */

  toggleHistory() {
    if (!this.historyDrawer.hidden) {
      this.historyDrawer.hidden = true;
      return;
    }
    if (!this.histLoaded) {
      this.histLoaded = true;
      this.history = [...this.store.ops];
      this.historyHasMore = this.history.length >= 80 && this.history[this.history.length - 1].seq > 1;
    }
    this.historyDrawer.hidden = false;
    this.renderHistory();
  }

  historyItem(op, fresh) {
    const div = document.createElement('div');
    div.className = 'history-item' + (fresh ? ' fresh' : '');
    div.innerHTML = `<span class="h-time">${escapeHtml(formatClock(op.createdAt))}</span><div><span class="h-name">${escapeHtml(op.userName)}</span> <span class="h-title">${escapeHtml(op.title)}</span></div>`;
    return div;
  }

  renderHistory() {
    this.historyList.innerHTML = '';
    if (!this.history.length) {
      this.historyList.innerHTML = '<div class="history-empty">Nothing has happened on this board yet.</div>';
    } else {
      const frag = document.createDocumentFragment();
      for (const op of this.history) frag.appendChild(this.historyItem(op));
      this.historyList.appendChild(frag);
    }
    this.historyMore.hidden = !this.historyHasMore;
  }

  prependHistory(op) {
    if (this.historyDrawer.hidden) return;
    const empty = this.historyList.querySelector('.history-empty');
    if (empty) empty.remove();
    this.historyList.prepend(this.historyItem(op, true));
    while (this.historyList.children.length > 300) this.historyList.lastChild.remove();
  }

  async loadOlder() {
    if (!this.historyHasMore || this.historyLoading) return;
    this.historyLoading = true;
    this.historyMore.disabled = true;
    try {
      const last = this.history[this.history.length - 1];
      const res = await api.history(this.boardId, last ? last.seq : 0, 80);
      const ops = res.ops || [];
      for (const op of ops) this.history.push(op);
      if (ops.length < 80 || (ops.length && ops[ops.length - 1].seq <= 1)) this.historyHasMore = false;
      if (!this.historyDrawer.hidden) this.renderHistory();
    } catch (err) {
      toast(err.message, 'warn');
    } finally {
      this.historyLoading = false;
      this.historyMore.disabled = false;
      this.historyMore.hidden = !this.historyHasMore;
    }
  }

  /* ---------- share, export, thumbnails ---------- */

  async copyInvite() {
    const url = location.href;
    try {
      await navigator.clipboard.writeText(url);
      toast('Board link copied — send it to whoever you want to draw with.');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        toast('Board link copied.');
      } catch {
        toast('Copy this link: ' + url);
      }
      ta.remove();
    }
  }

  async exportJpeg() {
    const page = this.store.page(this.activePageId);
    if (!page) return;
    const c = document.createElement('canvas');
    c.width = PAGE_W;
    c.height = PAGE_H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = PAGE_BG;
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);
    for (const el of this.store.elementsOn(page.id)) drawElement(ctx, el);
    const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) {
      toast('Could not create the image.', 'warn');
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${slug(this.store.board.title)}-${slug(page.title)}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('Exported this page as a JPEG.');
  }

  scheduleThumb() {
    if (!this.store.canEdit()) return;
    clearTimeout(this.thumbTimer);
    this.thumbTimer = setTimeout(() => this.saveThumbnail(), 1400);
  }

  async saveThumbnail() {
    try {
      if (!this.store.canEdit()) return;
      const page = this.store.pages[0];
      if (!page) return;
      const c = document.createElement('canvas');
      renderPageCanvas(c, this.store.elementsOn(page.id), { width: 480, height: 270 });
      const dataUrl = c.toDataURL('image/jpeg', 0.72);
      await api.putThumbnail(this.boardId, dataUrl);
    } catch {
      /* a missing thumbnail is not worth bothering anyone about */
    }
  }

  /* ---------- access dialog ---------- */

  openAccess() {
    if (!this.store.canManage()) return;
    const store = this.store;
    openModal({
      title: 'Members and permissions',
      onClose: () => {
        this.accessRefresh = null;
      },
      build: (body, foot, close) => {
        const me = store.myId;
        const owner = store.board.createdBy;
        const roleOptions = (current) =>
          ['view', 'edit', 'pages', 'manage']
            .map((r) => `<option value="${r}"${r === current ? ' selected' : ''}>${ROLE_LABELS[r]}</option>`)
            .join('');
        const memberRows = () => {
          const members = [...store.members.values()].sort((a, b) => (a.userId === owner ? -1 : 0) - (b.userId === owner ? -1 : 0));
          return members
            .map((m) => {
              const isOwner = m.userId === owner;
              const isMe = m.userId === me;
              const locked = isOwner || isMe;
              const tags = `${isOwner ? '<span class="member-tag">owner</span>' : ''}${isMe ? '<span class="member-tag">you</span>' : ''}`;
              const control = isOwner
                ? '<span class="member-tag">Manager</span>'
                : `<select data-user="${m.userId}" aria-label="Role for ${escapeHtml(m.nickname)}"${locked ? ' disabled' : ''}>${roleOptions(m.role)}</select>`;
              return `<div class="member-row">
                <span class="member-dot" style="background:${escapeHtml(m.color)}"></span>
                <span class="member-name">${escapeHtml(m.nickname)}${tags}</span>
                ${control}
              </div>`;
            })
            .join('');
        };
        const bindMembers = (box) => {
          for (const sel of box.querySelectorAll('select')) {
            sel.addEventListener('change', async () => {
              const target = store.members.get(sel.dataset.user);
              if (!target) return;
              const role = sel.value;
              const res = await this.send('member.role', { userId: target.userId, role }, `Changed ${target.nickname}'s role to ${ROLE_LABELS[role]}`);
              if (!res.ok) sel.value = target.role;
            });
          }
        };
        const def = store.board.defaultRole;
        body.innerHTML = `
          <div class="section-title">Anyone with the link</div>
          <div class="access-inline">
            <span>Can join as</span>
            <select id="acc-default" aria-label="Default role for new people">
              <option value="view"${def === 'view' ? ' selected' : ''}>Viewer</option>
              <option value="edit"${def === 'edit' ? ' selected' : ''}>Editor</option>
              <option value="pages"${def === 'pages' ? ' selected' : ''}>Editor + pages</option>
            </select>
          </div>
          <p style="margin-top:2px;font-size:12.5px">Applies to people who open this board link for the first time.</p>
          <div class="section-title" id="acc-count">Members (${store.members.size})</div>
          <div id="acc-members"></div>
          <div class="danger-row">
            <div>
              <div style="font-weight:600">Delete this board</div>
              <div class="hint">Removes the board, its pages and its history for everyone.</div>
            </div>
            <button class="btn btn-danger btn-small" type="button" id="acc-delete">Delete</button>
          </div>`;
        foot.innerHTML = '<button class="btn btn-primary" type="button" data-ok>Done</button>';
        foot.querySelector('[data-ok]').addEventListener('click', close);

        const box = body.querySelector('#acc-members');
        box.innerHTML = memberRows();
        bindMembers(box);
        this.accessRefresh = () => {
          if (!document.getElementById('acc-members')) return;
          const count = document.getElementById('acc-count');
          if (count) count.textContent = `Members (${store.members.size})`;
          box.innerHTML = memberRows();
          bindMembers(box);
        };

        const defSel = body.querySelector('#acc-default');
        defSel.addEventListener('change', async () => {
          const val = defSel.value;
          const res = await this.send('board.settings', { defaultRole: val }, `Set link access to ${ROLE_LABELS[val]}`);
          if (!res.ok) defSel.value = store.board.defaultRole;
        });

        body.querySelector('#acc-delete').addEventListener('click', () => {
          openModal({
            title: 'Delete this board?',
            build: (b2, f2, close2) => {
              b2.innerHTML = `<p>“${escapeHtml(store.board.title)}” and everything on it will be removed for everyone. This can't be undone.</p>`;
              f2.innerHTML = '<button class="btn" type="button" data-cancel>Cancel</button><button class="btn btn-danger" type="button" data-del>Delete board</button>';
              f2.querySelector('[data-cancel]').addEventListener('click', () => this.openAccess());
              const del = f2.querySelector('[data-del]');
              del.addEventListener('click', async () => {
                if (del.disabled) return;
                del.disabled = true;
                del.textContent = 'Deleting…';
                try {
                  await api.deleteBoard(this.boardId);
                  if (this.rt) this.rt.disconnect();
                  location.href = '/';
                } catch (err) {
                  del.disabled = false;
                  del.textContent = 'Delete board';
                  toast(err.message, 'warn');
                }
              });
            },
          });
        });
      },
    });
  }

  showFatal(err) {
    const notFound = err && err.status === 404;
    const title = notFound ? 'Board not found' : "Couldn't open the board";
    const msg = notFound ? 'This board may have been deleted, or the link is wrong.' : (err && err.message) || 'Something went wrong while loading the board.';
    this.root.innerHTML = `<div class="fatal"><div class="fatal-card"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(msg)}</p><div style="display:flex;gap:8px;justify-content:center"><a class="btn btn-primary" href="/">Back to boards</a>${
      notFound ? '' : '<button class="btn" type="button" id="fatal-retry">Try again</button>'
    }</div></div></div>`;
    const retry = document.getElementById('fatal-retry');
    if (retry) retry.addEventListener('click', () => location.reload());
  }
}
