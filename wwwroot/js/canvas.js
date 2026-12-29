import { truncate } from './api.js';
import {
  PAGE_W,
  PAGE_H,
  PAGE_BG,
  TEXT_FONT,
  drawElement,
  boundsOf,
  handlesFor,
  hitTest,
  snapToAngle,
  resizeData,
  textBounds,
} from './render.js';

const ACCENT = '#d6492f';
const PAPER = '#f1ece1';
const MIN_SCALE = 0.08;
const MAX_SCALE = 8;
const clone = (o) => JSON.parse(JSON.stringify(o));
const r1 = (v) => Math.round(v * 10) / 10;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const labelOf = (el) => ({ stroke: 'stroke', line: 'line', rect: 'rectangle', ellipse: 'ellipse', text: 'text' }[el?.type] || 'element');

function moveData(el, orig, dx, dy) {
  switch (el.type) {
    case 'stroke':
      return { ...orig, points: orig.points.map(([x, y]) => [r1(x + dx), r1(y + dy)]) };
    case 'line':
      return { ...orig, x1: r1(orig.x1 + dx), y1: r1(orig.y1 + dy), x2: r1(orig.x2 + dx), y2: r1(orig.y2 + dy) };
    case 'rect':
      return { ...orig, x: r1(orig.x + dx), y: r1(orig.y + dy) };
    case 'ellipse':
      return { ...orig, cx: r1(orig.cx + dx), cy: r1(orig.cy + dy) };
    case 'text':
      return { ...orig, x: r1(orig.x + dx), y: r1(orig.y + dy) };
    default:
      return orig;
  }
}

// Everything that happens on the stage: viewport, tools, selection, text input,
// live previews and the drawing loop. The shell (board.js) owns the data, the
// network and the chrome around it.
export class CanvasView {
  constructor(stage, opts) {
    this.stage = stage;
    this.canvas = stage.querySelector('#canvas');
    this.ctx = this.canvas.getContext('2d');
    this.editor = stage.querySelector('#text-editor');
    this.opts = opts;
    this.store = opts.store;
    this.user = opts.user;
    this.pending = opts.pending;

    this.view = { scale: 1, x: 0, y: 0 };
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.tool = 'select';
    this.color = '#2b2a28';
    this.width = 6;
    this.fill = 'none';
    this.textSize = 52;

    this.selection = new Set();
    this.draft = null;
    this.drag = null;
    this.editing = null;
    this.eraseHover = null;
    this.previews = new Map();
    this.cursors = new Map();
    this.spaceDown = false;
    this.raf = 0;
    this.bumpTimer = 0;
    this.lastPreviewAt = 0;
    this.lastCursorAt = 0;

    this.buildPattern();
    this.bind();
    this.resize();
    this.ro = new ResizeObserver(() => {
      this.resize();
      this.redraw();
    });
    this.ro.observe(stage);
  }

  /* ---------- setup ---------- */

  buildPattern() {
    const p = document.createElement('canvas');
    p.width = 24;
    p.height = 24;
    const c = p.getContext('2d');
    c.fillStyle = 'rgba(43, 42, 40, .075)';
    c.beginPath();
    c.arc(12, 12, 1.05, 0, Math.PI * 2);
    c.fill();
    this.dotPattern = this.ctx.createPattern(p, 'repeat');
  }

  bind() {
    const cv = this.canvas;
    cv.addEventListener('pointerdown', (e) => this.onDown(e));
    cv.addEventListener('pointermove', (e) => this.onMove(e));
    cv.addEventListener('pointerup', (e) => this.onUp(e));
    cv.addEventListener('pointercancel', (e) => this.onUp(e, true));
    cv.addEventListener('dblclick', (e) => this.onDblClick(e));
    cv.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    cv.addEventListener('pointerleave', () => {
      if (this.eraseHover) {
        this.eraseHover = null;
        this.redraw();
      }
    });

    const ed = this.editor;
    ed.addEventListener('input', () => this.autosizeEditor());
    ed.addEventListener('keydown', (e) => this.editorKeys(e));
    ed.addEventListener('blur', () => this.commitText());

    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' || e.repeat) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (!document.getElementById('modal-root').hidden) return;
      if (t && t.closest && t.closest('button, a, select')) return;
      e.preventDefault();
      if (!this.spaceDown) {
        this.spaceDown = true;
        this.stage.classList.add('space-pan');
      }
    });
    const dropSpace = () => {
      this.spaceDown = false;
      this.stage.classList.remove('space-pan');
    };
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') dropSpace();
    });
    window.addEventListener('blur', dropSpace);
  }

  resize() {
    const rect = this.stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = rect.width;
    this.h = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.opts.onZoom?.(this.view.scale);
  }

  /* ---------- viewport ---------- */

  fit() {
    if (!this.w || !this.h) return;
    const pad = 56;
    const scale = clamp(Math.min((this.w - pad) / PAGE_W, (this.h - pad) / PAGE_H), MIN_SCALE, 1);
    this.view.scale = scale;
    this.view.x = (this.w - PAGE_W * scale) / 2;
    this.view.y = (this.h - PAGE_H * scale) / 2;
    this.opts.onZoom?.(scale);
    this.redraw();
  }

  zoomAt(sx, sy, factor) {
    const v = this.view;
    const next = clamp(v.scale * factor, MIN_SCALE, MAX_SCALE);
    if (next === v.scale) return;
    v.x = sx - (sx - v.x) * (next / v.scale);
    v.y = sy - (sy - v.y) * (next / v.scale);
    v.scale = next;
    this.opts.onZoom?.(next);
    this.redraw();
  }

  zoomBy(factor) {
    this.zoomAt(this.w / 2, this.h / 2, factor);
  }

  resetZoom() {
    this.zoomAt(this.w / 2, this.h / 2, 1 / this.view.scale);
  }

  world(e) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    return { x: (sx - this.view.x) / this.view.scale, y: (sy - this.view.y) / this.view.scale, sx, sy };
  }

  onWheel(e) {
    e.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    let delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    delta = clamp(delta, -240, 240);
    const factor = Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0016));
    this.zoomAt(sx, sy, factor);
  }

  /* ---------- tools & style ---------- */

  selectTool(name) {
    this.commitText();
    this.cancelDraft();
    this.eraseHover = null;
    this.tool = name;
    for (const cls of [...this.stage.classList]) {
      if (cls.startsWith('tool-')) this.stage.classList.remove(cls);
    }
    this.stage.classList.add('tool-' + name);
    if (name !== 'select') this.selection.clear();
    this.redraw();
  }

  setColor(v) {
    this.color = v;
  }
  setWidth(v) {
    this.width = v;
  }
  setFill(v) {
    this.fill = v;
  }
  setTextSize(v) {
    this.textSize = v;
  }

  elements() {
    const pid = this.opts.activePageId();
    return pid ? this.store.elementsOn(pid) : [];
  }

  /* ---------- pointer handling ---------- */

  onDown(e) {
    if (e.button === 2) return;
    if (!document.getElementById('modal-root').hidden) return;
    if (this.editing) this.commitText();
    const p = this.world(e);

    if (this.spaceDown || e.button === 1 || this.tool === 'hand') {
      e.preventDefault();
      this.drag = { kind: 'pan', startX: e.clientX, startY: e.clientY, vx: this.view.x, vy: this.view.y };
      this.stage.classList.add('panning');
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        /* older browsers */
      }
      return;
    }
    if (e.button !== 0) return;
    if (!this.opts.activePageId()) return;

    if (this.tool === 'text') {
      e.preventDefault();
      if (this.opts.canEdit()) this.openTextEditor(null, p);
      return;
    }

    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* older browsers */
    }
    switch (this.tool) {
      case 'select':
        this.selectDown(e, p);
        break;
      case 'pen':
        this.shapeDown('stroke', p);
        break;
      case 'line':
      case 'rect':
      case 'ellipse':
        this.shapeDown(this.tool, p);
        break;
      case 'eraser':
        this.eraserDown(p);
        break;
      default:
        break;
    }
  }

  onMove(e) {
    const p = this.world(e);
    this.opts.onCoords?.(p.x, p.y);

    const now = performance.now();
    if (now - this.lastCursorAt > 55) {
      this.lastCursorAt = now;
      this.opts.sendCursor?.(Math.round(p.x), Math.round(p.y));
    }

    const d = this.drag;
    if (!d) {
      if (this.tool === 'eraser' && this.opts.canEdit()) {
        const hit = hitTest(this.elements(), p.x, p.y, 9 / this.view.scale);
        const cur = this.eraseHover ? this.eraseHover.id : null;
        if ((hit ? hit.id : null) !== cur) {
          this.eraseHover = hit;
          this.redraw();
        }
      }
      return;
    }

    switch (d.kind) {
      case 'pan': {
        this.view.x = d.vx + (e.clientX - d.startX);
        this.view.y = d.vy + (e.clientY - d.startY);
        this.redraw();
        break;
      }
      case 'draw':
        this.shapeMove(p, e);
        break;
      case 'move':
      case 'resize':
      case 'marquee':
        this.selectMove(p, e);
        break;
      case 'erase':
        this.eraseAt(p);
        break;
      default:
        break;
    }
  }

  onUp(e, cancel = false) {
    const d = this.drag;
    if (!d) return;
    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const p = this.world(e);
    switch (d.kind) {
      case 'pan':
        this.drag = null;
        this.stage.classList.remove('panning');
        break;
      case 'draw':
        this.shapeUp(cancel);
        break;
      case 'move':
      case 'resize':
      case 'marquee':
        if (cancel) {
          this.drag = null;
          this.redraw();
        } else {
          this.selectUp(p, e);
        }
        break;
      case 'erase':
        if (cancel) {
          this.drag = null;
          this.redraw();
        } else {
          this.eraserUp();
        }
        break;
      default:
        this.drag = null;
        break;
    }
  }

  onDblClick(e) {
    if (this.tool !== 'select' || !this.opts.canEdit()) return;
    const p = this.world(e);
    const hit = hitTest(this.elements(), p.x, p.y, 6 / this.view.scale);
    if (hit && hit.type === 'text') {
      this.selection.clear();
      this.openTextEditor(hit, p);
      this.redraw();
    }
  }

  /* ---------- drawing shapes ---------- */

  shapeDown(type, p) {
    if (!this.opts.canEdit()) return;
    if (type === 'stroke') {
      this.draft = { type, data: { points: [[r1(p.x), r1(p.y)]], color: this.color, width: this.width } };
    } else {
      this.draft = { type, data: null };
    }
    this.drag = { kind: 'draw', start: p, type };
    this.sendPreview(true);
    this.redraw();
  }

  shapeMove(p, e) {
    if (!this.draft) return;
    if (this.draft.type === 'stroke') {
      const pts = this.draft.data.points;
      const last = pts[pts.length - 1];
      if (Math.hypot(p.x - last[0], p.y - last[1]) * this.view.scale < 1.6) return;
      pts.push([r1(p.x), r1(p.y)]);
    } else {
      this.draft.data = this.shapeData(this.draft.type, this.drag.start, p, e.shiftKey);
    }
    this.sendPreview(false);
    this.redraw();
  }

  shapeData(type, start, p, shift) {
    if (type === 'line') {
      let ex = p.x;
      let ey = p.y;
      if (shift) [ex, ey] = snapToAngle(start.x, start.y, p.x, p.y);
      return { x1: r1(start.x), y1: r1(start.y), x2: r1(ex), y2: r1(ey), color: this.color, width: this.width };
    }
    let w = p.x - start.x;
    let h = p.y - start.y;
    if (shift) {
      const side = Math.max(Math.abs(w), Math.abs(h));
      w = side * (w < 0 ? -1 : 1);
      h = side * (h < 0 ? -1 : 1);
    }
    const x = Math.min(start.x, start.x + w);
    const y = Math.min(start.y, start.y + h);
    const aw = Math.abs(w);
    const ah = Math.abs(h);
    if (type === 'rect') {
      return { x: r1(x), y: r1(y), w: r1(aw), h: r1(ah), color: this.color, width: this.width, fill: this.fill };
    }
    return { cx: r1(x + aw / 2), cy: r1(y + ah / 2), rx: r1(aw / 2), ry: r1(ah / 2), color: this.color, width: this.width, fill: this.fill };
  }

  shapeUp(cancel) {
    this.drag = null;
    const draft = this.draft;
    this.draft = null;
    this.sendPreview(true, 'clear');
    if (draft && !cancel && draft.data) {
      const { type, data } = draft;
      if (type === 'stroke') {
        this.opts.addElement('stroke', data, 'Drew a stroke');
      } else if (type === 'line') {
        if (Math.hypot(data.x2 - data.x1, data.y2 - data.y1) >= 3) this.opts.addElement('line', data, 'Drew a line');
      } else if (type === 'rect') {
        if (data.w >= 3 && data.h >= 3) this.opts.addElement('rect', data, 'Drew a rectangle');
      } else if (type === 'ellipse') {
        if (data.rx >= 1.5 && data.ry >= 1.5) this.opts.addElement('ellipse', data, 'Drew an ellipse');
      }
    }
    this.redraw();
  }

  cancelDraft() {
    if (!this.draft) return;
    this.draft = null;
    if (this.drag && this.drag.kind === 'draw') this.drag = null;
    this.sendPreview(true, 'clear');
    this.redraw();
  }

  sendPreview(force, type = 'draft') {
    const rt = this.opts.rt();
    if (!rt) return;
    const now = performance.now();
    if (!force && now - this.lastPreviewAt < 45) return;
    this.lastPreviewAt = now;
    const pid = this.opts.activePageId();
    if (!pid) return;
    if (type === 'clear') {
      rt.preview(pid, 'clear', null);
    } else if (this.draft && this.draft.data) {
      rt.preview(pid, 'draft', { type: this.draft.type, data: this.draft.data });
    }
  }

  /* ---------- select tool ---------- */

  selectDown(e, p) {
    const scale = this.view.scale;
    const canEdit = this.opts.canEdit();
    const pid = this.opts.activePageId();

    if (canEdit && this.selection.size === 1) {
      const el = this.store.elements.get([...this.selection][0]);
      if (el && el.pageId === pid) {
        const h = handlesFor(el).find((hd) => Math.hypot(p.x - hd.x, p.y - hd.y) <= 9 / scale);
        if (h) {
          this.drag = { kind: 'resize', id: el.id, handle: h.id, el, preview: null };
          return;
        }
      }
    }

    const hit = hitTest(this.elements(), p.x, p.y, 6 / scale);
    if (hit) {
      if (e.shiftKey) {
        if (this.selection.has(hit.id)) this.selection.delete(hit.id);
        else this.selection.add(hit.id);
        this.redraw();
        return;
      }
      if (!this.selection.has(hit.id)) {
        this.selection.clear();
        this.selection.add(hit.id);
      }
      if (canEdit) {
        const originals = new Map();
        for (const id of this.selection) {
          const el = this.store.elements.get(id);
          if (el) originals.set(id, clone(el.data));
        }
        this.drag = { kind: 'move', start: p, originals, moved: false, previews: new Map() };
      }
      this.redraw();
      return;
    }

    if (!e.shiftKey) this.selection.clear();
    this.drag = { kind: 'marquee', start: p, cur: p, additive: e.shiftKey, base: new Set(this.selection) };
    this.redraw();
  }

  selectMove(p, e) {
    const d = this.drag;
    if (d.kind === 'resize') {
      d.preview = resizeData(d.el, d.handle, p, e.shiftKey);
      this.redraw();
    } else if (d.kind === 'move') {
      const dx = p.x - d.start.x;
      const dy = p.y - d.start.y;
      if (Math.hypot(dx, dy) * this.view.scale > 2) d.moved = true;
      d.previews.clear();
      for (const [id, orig] of d.originals) {
        const el = this.store.elements.get(id);
        if (el) d.previews.set(id, moveData(el, orig, dx, dy));
      }
      this.redraw();
    } else if (d.kind === 'marquee') {
      d.cur = p;
      this.redraw();
    }
  }

  selectUp(p, e) {
    const d = this.drag;
    this.drag = null;
    if (d.kind === 'resize') {
      if (d.preview) this.opts.updateElement(d.id, d.preview, d.el.rev, `Resized ${labelOf(d.el)}`);
    } else if (d.kind === 'move') {
      if (d.moved) {
        for (const [id, orig] of d.originals) {
          const el = this.store.elements.get(id);
          const data = d.previews.get(id);
          if (el && data) this.opts.updateElement(id, data, el.rev, `Moved ${labelOf(el)}`);
        }
      }
    } else if (d.kind === 'marquee') {
      const scale = this.view.scale;
      const x1 = Math.min(d.start.x, p.x);
      const y1 = Math.min(d.start.y, p.y);
      const x2 = Math.max(d.start.x, p.x);
      const y2 = Math.max(d.start.y, p.y);
      const tiny = (x2 - x1) * scale < 3 && (y2 - y1) * scale < 3;
      const sel = d.additive ? new Set(d.base) : new Set();
      if (!tiny) {
        for (const el of this.elements()) {
          const b = boundsOf(el);
          if (b.x < x2 && b.x + b.w > x1 && b.y < y2 && b.y + b.h > y1) sel.add(el.id);
        }
      }
      this.selection = sel;
    }
    this.redraw();
  }

  deleteSelection() {
    if (!this.opts.canEdit() || !this.selection.size) return;
    const ids = [...this.selection].filter((id) => this.store.elements.has(id));
    if (!ids.length) return;
    const revs = {};
    for (const id of ids) revs[id] = this.store.elements.get(id).rev;
    const title = ids.length === 1 ? `Erased ${labelOf(this.store.elements.get(ids[0]))}` : `Erased ${ids.length} elements`;
    this.selection.clear();
    this.opts.removeElements(ids, revs, title);
    this.redraw();
  }

  clearSelection() {
    if (!this.selection.size) return;
    this.selection.clear();
    this.redraw();
  }

  pruneSelection() {
    for (const id of [...this.selection]) {
      if (!this.store.elements.has(id)) this.selection.delete(id);
    }
  }

  forgetElement(id) {
    this.selection.delete(id);
    if (this.editing && this.editing.id === id) this.cancelText();
    if (this.eraseHover && this.eraseHover.id === id) this.eraseHover = null;
    this.redraw();
  }

  onPageChanged() {
    this.selection.clear();
    this.eraseHover = null;
    this.draft = null;
    this.drag = null;
    this.redraw();
  }

  /* ---------- eraser ---------- */

  eraserDown(p) {
    if (!this.opts.canEdit()) return;
    this.drag = { kind: 'erase', ids: new Map() };
    this.eraseAt(p);
  }

  eraseAt(p) {
    const hit = hitTest(this.elements(), p.x, p.y, 9 / this.view.scale);
    if (hit && !this.drag.ids.has(hit.id)) {
      this.drag.ids.set(hit.id, hit.rev);
      this.redraw();
    }
  }

  eraserUp() {
    const d = this.drag;
    this.drag = null;
    if (d.ids.size) {
      const ids = [...d.ids.keys()];
      const revs = Object.fromEntries(d.ids);
      let title;
      if (ids.length === 1) {
        title = `Erased ${labelOf(this.store.elements.get(ids[0]))}`;
      } else {
        title = `Erased ${ids.length} elements`;
      }
      this.opts.removeElements(ids, revs, title);
    }
    this.redraw();
  }

  /* ---------- text ---------- */

  openTextEditor(el, p) {
    const d = el ? el.data : { x: r1(p.x), y: r1(p.y), color: this.color, size: this.textSize, text: '' };
    this.editing = {
      id: el ? el.id : null,
      rev: el ? el.rev : null,
      base: el ? clone(el.data) : null,
      x: d.x,
      y: d.y,
      color: d.color,
      size: d.size,
      pageId: this.opts.activePageId(),
    };
    this.selection.clear();
    const ed = this.editor;
    ed.value = d.text || '';
    ed.hidden = false;
    ed.style.color = d.color;
    ed.style.left = Math.round(d.x * this.view.scale + this.view.x - 3.5) + 'px';
    ed.style.top = Math.round(d.y * this.view.scale + this.view.y - 2) + 'px';
    ed.style.fontSize = Math.max(8, d.size * this.view.scale) + 'px';
    ed.style.fontFamily = TEXT_FONT;
    this.autosizeEditor();
    ed.focus();
    const n = ed.value.length;
    try {
      ed.setSelectionRange(n, n);
    } catch {
      /* ignore */
    }
    requestAnimationFrame(() => {
      if (this.editing && document.activeElement !== ed) {
        ed.focus();
        try {
          ed.setSelectionRange(ed.value.length, ed.value.length);
        } catch {
          /* ignore */
        }
      }
    });
    this.redraw();
  }

  autosizeEditor() {
    const ed = this.editor;
    const edt = this.editing;
    if (!edt) return;
    const scale = this.view.scale;
    const lines = String(ed.value || '').split('\n');
    let maxW = 0;
    for (const line of lines) {
      maxW = Math.max(maxW, textBounds({ x: 0, y: 0, text: line || ' ', size: edt.size }).w);
    }
    ed.style.width = Math.max(48, Math.round(maxW * scale + 18)) + 'px';
    ed.style.height = Math.round(Math.max(1, lines.length) * edt.size * 1.25 * scale + 9) + 'px';
  }

  editorKeys(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.cancelText();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      this.commitText();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      this.commitText();
    }
  }

  commitText() {
    const edt = this.editing;
    if (!edt) return;
    this.editing = null;
    const ed = this.editor;
    const raw = ed.value;
    ed.hidden = true;
    ed.value = '';
    const text = raw.replace(/\r/g, '').replace(/^\s+|\s+$/g, '');
    this.redraw();
    if (!text || !this.opts.canEdit()) return;
    if (edt.id) {
      if (edt.base && text === edt.base.text) return;
      const el = this.store.elements.get(edt.id);
      if (!el) return;
      this.opts.updateElement(edt.id, { ...edt.base, text }, edt.rev, `Edited text “${truncate(text, 22)}”`);
    } else {
      this.opts.addElement('text', { x: edt.x, y: edt.y, text, color: edt.color, size: edt.size }, `Added text “${truncate(text, 22)}”`, edt.pageId);
    }
  }

  cancelText() {
    if (!this.editing) return;
    this.editing = null;
    this.editor.hidden = true;
    this.editor.value = '';
    this.redraw();
  }

  /* ---------- remote cursors & previews ---------- */

  onCursor(c) {
    if (c.userId === this.user.id) return;
    this.cursors.set(c.userId, { nickname: c.nickname, color: c.color, pageId: c.pageId, x: c.x, y: c.y, at: performance.now() });
    this.redraw();
    this.bump();
  }

  onPreview(p) {
    if (p.userId === this.user.id) return;
    if (!p.type || p.type === 'clear' || !p.data) this.previews.delete(p.userId);
    else this.previews.set(p.userId, { pageId: p.pageId, type: p.type, data: p.data, at: performance.now() });
    this.redraw();
    this.bump();
  }

  onPresence(users) {
    const ids = new Set(users.map((u) => u.userId));
    for (const uid of [...this.cursors.keys()]) if (!ids.has(uid)) this.cursors.delete(uid);
    for (const uid of [...this.previews.keys()]) if (!ids.has(uid)) this.previews.delete(uid);
    this.redraw();
  }

  dropUserEphemeral(userId) {
    if (this.previews.delete(userId)) this.redraw();
  }

  bump() {
    if (this.bumpTimer) return;
    this.bumpTimer = setTimeout(() => {
      this.bumpTimer = 0;
      const now = performance.now();
      let alive = false;
      for (const [uid, c] of this.cursors) {
        if (now - c.at > 7000) this.cursors.delete(uid);
        else alive = true;
      }
      for (const [uid, p] of this.previews) {
        if (now - p.at > 3000) this.previews.delete(uid);
        else alive = true;
      }
      this.redraw();
      if (alive) this.bump();
    }, 600);
  }

  /* ---------- drawing ---------- */

  redraw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  pendingData() {
    const pid = this.opts.activePageId();
    const map = new Map();
    for (const p of this.pending.edits.values()) {
      if (p.pageId === pid) map.set(p.id, p.data);
    }
    return map;
  }

  roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  draw() {
    const ctx = this.ctx;
    const { w, h, dpr, view } = this;
    if (!w || !h) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, w, h);
    if (this.dotPattern) {
      ctx.fillStyle = this.dotPattern;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.save();
    ctx.translate(view.x, view.y);
    ctx.scale(view.scale, view.scale);
    ctx.shadowColor = 'rgba(34, 28, 18, .22)';
    ctx.shadowBlur = 36 / view.scale;
    ctx.shadowOffsetY = 12 / view.scale;
    ctx.fillStyle = PAGE_BG;
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    const pid = this.opts.activePageId();
    const page = pid ? this.store.page(pid) : null;
    if (page) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, PAGE_W, PAGE_H);
      ctx.clip();
      const pend = this.pendingData();
      for (const el of this.store.elementsOn(pid)) {
        if (this.editing && this.editing.id === el.id) continue;
        const data = pend.get(el.id);
        drawElement(ctx, data ? { ...el, data } : el);
      }
      for (const p of this.pending.adds.values()) {
        if (p.pageId === pid) drawElement(ctx, p.el);
      }
      for (const p of this.previews.values()) {
        if (p.pageId === pid && p.type === 'draft' && p.data) drawElement(ctx, { type: p.data.type, data: p.data.data });
      }
      if (this.draft && this.draft.data) drawElement(ctx, { type: this.draft.type, data: this.draft.data });

      const marked = new Set();
      if (this.drag && this.drag.kind === 'erase') for (const id of this.drag.ids.keys()) marked.add(id);
      if (this.tool === 'eraser' && this.eraseHover) marked.add(this.eraseHover.id);
      if (marked.size) {
        const inv = 1 / view.scale;
        for (const id of marked) {
          const el = this.store.elements.get(id);
          if (!el || el.pageId !== pid) continue;
          const b = boundsOf(el);
          ctx.fillStyle = 'rgba(214, 73, 47, .08)';
          ctx.fillRect(b.x - 4 * inv, b.y - 4 * inv, b.w + 8 * inv, b.h + 8 * inv);
          ctx.strokeStyle = 'rgba(214, 73, 47, .9)';
          ctx.lineWidth = 1.5 * inv;
          ctx.setLineDash([6 * inv, 5 * inv]);
          ctx.strokeRect(b.x - 4 * inv, b.y - 4 * inv, b.w + 8 * inv, b.h + 8 * inv);
          ctx.setLineDash([]);
        }
      }
      ctx.restore();
    }
    ctx.strokeStyle = 'rgba(43, 42, 40, .12)';
    ctx.lineWidth = 1 / view.scale;
    ctx.strokeRect(0, 0, PAGE_W, PAGE_H);
    ctx.restore();

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const toS = (x, y) => [x * view.scale + view.x, y * view.scale + view.y];
    const pend = this.pendingData();
    const d = this.drag;

    for (const id of this.selection) {
      const el = this.store.elements.get(id);
      if (!el || el.pageId !== pid) continue;
      let data = pend.get(id) || el.data;
      if (d && d.kind === 'move' && d.previews.has(id)) data = d.previews.get(id);
      if (d && d.kind === 'resize' && d.id === id && d.preview) data = d.preview;
      const vel = { ...el, data };
      const b = boundsOf(vel);
      const [sx, sy] = toS(b.x, b.y);
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1.25;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(sx - 3, sy - 3, b.w * view.scale + 6, b.h * view.scale + 6);
      ctx.setLineDash([]);
      if (this.selection.size === 1 && this.tool === 'select' && !this.editing) {
        for (const hd of handlesFor(vel)) {
          const [hx, hy] = toS(hd.x, hd.y);
          ctx.fillStyle = '#fffdf8';
          ctx.strokeStyle = ACCENT;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.rect(hx - 4.5, hy - 4.5, 9, 9);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    if (d && d.kind === 'marquee') {
      const [ax, ay] = toS(Math.min(d.start.x, d.cur.x), Math.min(d.start.y, d.cur.y));
      const mw = Math.abs(d.cur.x - d.start.x) * view.scale;
      const mh = Math.abs(d.cur.y - d.start.y) * view.scale;
      ctx.fillStyle = 'rgba(214, 73, 47, .07)';
      ctx.fillRect(ax, ay, mw, mh);
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.strokeRect(ax + 0.5, ay + 0.5, mw, mh);
      ctx.setLineDash([]);
    }

    const now = performance.now();
    for (const c of this.cursors.values()) {
      if (c.pageId !== pid || now - c.at > 7000) continue;
      const [sx, sy] = toS(c.x, c.y);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 15);
      ctx.lineTo(4.2, 11.4);
      ctx.lineTo(7, 17.2);
      ctx.lineTo(9.8, 15.9);
      ctx.lineTo(7.1, 10.3);
      ctx.lineTo(12.2, 10.1);
      ctx.closePath();
      ctx.fillStyle = c.color;
      ctx.fill();
      ctx.strokeStyle = '#fffdf8';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.font = '600 11px Inter, system-ui, sans-serif';
      const tw = ctx.measureText(c.nickname).width;
      const lx = 13;
      const ly = 15;
      ctx.fillStyle = c.color;
      this.roundRect(ctx, lx, ly, tw + 14, 20, 5);
      ctx.fill();
      ctx.fillStyle = '#fffdf8';
      ctx.textBaseline = 'middle';
      ctx.fillText(c.nickname, lx + 7, ly + 10.5);
      ctx.restore();
    }
  }
}
