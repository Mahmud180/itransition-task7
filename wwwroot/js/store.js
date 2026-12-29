export const ROLE_LABELS = {
  view: 'Viewer',
  edit: 'Editor',
  pages: 'Editor + pages',
  manage: 'Manager',
};

export const TYPE_LABELS = {
  stroke: 'stroke',
  line: 'line',
  rect: 'rectangle',
  ellipse: 'ellipse',
  text: 'text',
};

// The request that reverses an applied op. Used for undo and, in turn, for redo.
export function invertOp(op) {
  const p = op.payload;
  switch (op.kind) {
    case 'element.add':
      return { kind: 'element.remove', payload: { ids: [p.id], expectRevs: { [p.id]: p.rev } } };
    case 'element.update':
      return { kind: 'element.update', payload: { id: p.id, set: { data: p.before.data, z: p.before.z }, expectRev: p.rev } };
    case 'element.remove':
      return {
        kind: 'element.restore',
        payload: {
          elements: p.elements.map((e) => ({ id: e.id, pageId: e.pageId, type: e.type, data: e.data, z: e.z })),
          expectRevs: Object.fromEntries(p.elements.map((e) => [e.id, e.rev])),
        },
      };
    case 'element.restore':
      return {
        kind: 'element.remove',
        payload: {
          ids: p.elements.map((e) => e.id),
          expectRevs: Object.fromEntries(p.elements.map((e) => [e.id, e.rev])),
        },
      };
    case 'page.add':
      return { kind: 'page.remove', payload: { id: p.page.id, expectRev: p.page.rev } };
    case 'page.remove':
      return {
        kind: 'page.restore',
        payload: { page: { id: p.page.id, title: p.page.title, position: p.page.position }, expectRev: p.page.rev },
      };
    case 'page.restore':
      return { kind: 'page.remove', payload: { id: p.page.id, expectRev: p.page.rev } };
    case 'page.rename':
      return { kind: 'page.rename', payload: { id: p.id, title: p.before, expectRev: p.rev } };
    case 'board.rename':
      return { kind: 'board.rename', payload: { title: p.before } };
    case 'board.settings':
      return { kind: 'board.settings', payload: { defaultRole: p.before } };
    case 'member.role':
      return { kind: 'member.role', payload: { userId: p.userId, role: p.before } };
    default:
      return null;
  }
}

export class BoardStore {
  constructor() {
    this.board = null;
    this.myId = null;
    this.myRole = 'view';
    this.myColor = '#2b2a28';
    this.members = new Map();
    this.pages = [];
    this.elements = new Map();
    this.seq = 0;
    this.ops = [];
    this.undoStack = [];
    this.redoStack = [];
    this.seen = new Set();
    this.pending = new Map();
    this.listeners = new Map();
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event)?.delete(fn);
  }

  emit(event, data) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(data);
      } catch (err) {
        console.error('listener failed', event, err);
      }
    }
  }

  loadState(state, userId) {
    this.board = state.board;
    this.myId = userId;
    this.myRole = state.myRole;
    this.myColor = state.myColor;
    this.members = new Map(state.members.map((m) => [m.userId, m]));
    this.pages = [...state.pages].sort((a, b) => a.position - b.position);
    this.elements = new Map(state.elements.map((e) => [e.id, e]));
    this.seq = state.seq;
    this.ops = [...state.ops];
    this.seen = new Set(state.ops.map((o) => o.id));
    this.undoStack = [];
    this.redoStack = [];
  }

  page(id) {
    return this.pages.find((p) => p.id === id) || null;
  }

  elementsOn(pageId) {
    return [...this.elements.values()].filter((e) => e.pageId === pageId).sort((a, b) => a.z - b.z);
  }

  member(userId) {
    return this.members.get(userId) || null;
  }

  addMember(m) {
    if (!m || !m.userId) return;
    const cur = this.members.get(m.userId);
    if (cur && cur.role === m.role && cur.nickname === m.nickname && cur.color === m.color) return;
    this.members.set(m.userId, { ...(cur || {}), ...m });
    this.emit('members');
  }

  canEdit() {
    return this.myRole === 'edit' || this.myRole === 'pages' || this.myRole === 'manage';
  }

  canPages() {
    return this.myRole === 'pages' || this.myRole === 'manage';
  }

  canManage() {
    return this.myRole === 'manage';
  }

  // What an op touches, expressed as stack target keys.
  targetsOf(op) {
    const p = op.payload || {};
    switch (op.kind) {
      case 'element.add':
      case 'element.update':
        return ['el:' + p.id];
      case 'element.remove':
      case 'element.restore':
        return (p.elements || []).map((e) => 'el:' + e.id);
      case 'page.add':
      case 'page.restore':
        return ['page:' + p.page.id];
      case 'page.rename':
        return ['page:' + p.id];
      case 'page.remove': {
        const keys = ['page:' + p.page.id];
        for (const el of this.elements.values()) {
          if (el.pageId === p.page.id) keys.push('el:' + el.id);
        }
        return keys;
      }
      case 'board.rename':
      case 'board.settings':
        return ['board'];
      case 'member.role':
        return ['member:' + p.userId];
      default:
        return [];
    }
  }

  supersede(touched) {
    if (!touched.length) return [];
    const set = new Set(touched);
    const removed = [];
    const keep = (entry) => !entry.targets.some((t) => set.has(t));
    this.undoStack = this.undoStack.filter((e) => {
      if (keep(e)) return true;
      removed.push(e);
      return false;
    });
    this.redoStack = this.redoStack.filter((e) => {
      if (keep(e)) return true;
      removed.push(e);
      return false;
    });
    return removed;
  }

  removeEntry(entry, stackName) {
    const stack = stackName === 'redo' ? this.redoStack : this.undoStack;
    const idx = stack.indexOf(entry);
    if (idx >= 0) stack.splice(idx, 1);
    this.emit('stacks');
  }

  // Applies an op once. `meta` describes this client's own pending action:
  // { type: 'forward' | 'undo' | 'redo', req?, entry? }
  ingest(op, meta = null) {
    if (this.seen.has(op.id)) return false;
    this.seen.add(op.id);
    if (this.seen.size > 2000) {
      this.seen = new Set([...this.seen].slice(-1000));
    }

    const targets = this.targetsOf(op);

    if (meta && meta.type === 'forward') {
      const inverse = invertOp(op);
      if (inverse) {
        this.undoStack.push({
          title: meta.req.title,
          opId: op.id,
          pageId: meta.req.pageId ?? null,
          action: meta.req,
          inverse,
          targets,
        });
      }
      this.redoStack = [];
      this.emit('stacks');
    } else if (meta && meta.type === 'undo') {
      const idx = this.undoStack.indexOf(meta.entry);
      if (idx >= 0) {
        const [entry] = this.undoStack.splice(idx, 1);
        const inverse = invertOp(op);
        if (inverse) {
          entry.action = inverse;
          this.redoStack.push(entry);
        }
      }
      this.emit('stacks');
    } else if (meta && meta.type === 'redo') {
      const idx = this.redoStack.indexOf(meta.entry);
      if (idx >= 0) {
        const [entry] = this.redoStack.splice(idx, 1);
        const inverse = invertOp(op);
        if (inverse) {
          entry.inverse = inverse;
          this.undoStack.push(entry);
        }
      }
      this.emit('stacks');
    } else {
      // Somebody else's action (or the same nickname in another tab).
      const removed = this.supersede(targets);
      if (op.userId === this.myId && !op.undoOf) this.redoStack = [];
      if (removed.length) this.emit('superseded', { removed, by: op.userName });
      this.emit('stacks');
    }

    this.applyToState(op);
    this.refreshRevs(op);

    this.ops.unshift(op);
    if (this.ops.length > 400) this.ops.length = 400;
    if (op.seq > this.seq) this.seq = op.seq;
    this.emit('op', op);
    return true;
  }

  // An op changes the revision of the things it touches. Entries still waiting
  // lower in our stacks were recorded against the old revision, so move them
  // along — otherwise undoing twice in a row would look like a conflict.
  refreshRevs(op) {
    const p = op.payload || {};
    const updates = new Map();
    switch (op.kind) {
      case 'element.add':
      case 'element.update':
        updates.set('el:' + p.id, p.rev);
        break;
      case 'element.remove':
      case 'element.restore':
        for (const e of p.elements || []) updates.set('el:' + e.id, e.rev);
        break;
      case 'page.add':
      case 'page.remove':
      case 'page.restore':
        if (p.page) updates.set('page:' + p.page.id, p.page.rev);
        break;
      case 'page.rename':
        updates.set('page:' + p.id, p.rev);
        break;
      default:
        return;
    }
    const fix = (req) => {
      if (!req || !req.payload) return;
      const pl = req.payload;
      if (req.kind === 'element.update' && pl.expectRev !== undefined) {
        const k = 'el:' + pl.id;
        if (updates.has(k)) pl.expectRev = updates.get(k);
      } else if ((req.kind === 'element.remove' || req.kind === 'element.restore') && pl.expectRevs) {
        for (const id of Object.keys(pl.expectRevs)) {
          const k = 'el:' + id;
          if (updates.has(k)) pl.expectRevs[id] = updates.get(k);
        }
      } else if (pl.expectRev !== undefined && req.kind.startsWith('page.')) {
        const k = 'page:' + (pl.id || (pl.page && pl.page.id));
        if (updates.has(k)) pl.expectRev = updates.get(k);
      }
    };
    for (const entry of [...this.undoStack, ...this.redoStack]) {
      fix(entry.inverse);
      fix(entry.action);
    }
  }

  applyToState(op) {
    const p = op.payload || {};
    switch (op.kind) {
      case 'board.create':
        break;
      case 'board.rename':
        if (this.board) this.board.title = p.after;
        this.emit('board');
        break;
      case 'board.settings':
        if (this.board) this.board.defaultRole = p.after;
        this.emit('board');
        break;
      case 'member.role': {
        const m = this.members.get(p.userId);
        if (m) m.role = p.after;
        if (p.userId === this.myId && this.myRole !== p.after) {
          this.myRole = p.after;
          this.emit('role', p.after);
        }
        this.emit('members');
        break;
      }
      case 'page.add':
        if (!this.page(p.page.id)) {
          this.pages.push(p.page);
          this.pages.sort((a, b) => a.position - b.position);
        }
        this.emit('pages', { added: p.page.id });
        break;
      case 'page.rename': {
        const pg = this.page(p.id);
        if (pg) {
          pg.title = p.after;
          pg.rev = p.rev;
        }
        this.emit('pages');
        break;
      }
      case 'page.remove':
        this.pages = this.pages.filter((x) => x.id !== p.page.id);
        this.emit('pages', { removed: p.page.id });
        break;
      case 'page.restore':
        if (!this.page(p.page.id)) {
          this.pages.push(p.page);
          this.pages.sort((a, b) => a.position - b.position);
        }
        this.emit('pages', { restored: p.page.id });
        break;
      case 'element.add':
        this.elements.set(p.id, {
          id: p.id,
          pageId: p.pageId,
          type: p.type,
          data: p.data,
          z: p.z,
          rev: p.rev,
          createdBy: p.createdBy,
          updatedBy: p.createdBy,
        });
        this.emit('elements', { pageId: p.pageId, kind: op.kind });
        break;
      case 'element.update': {
        const el = this.elements.get(p.id);
        if (el) {
          el.data = p.after.data;
          el.z = p.after.z;
          el.rev = p.rev;
          el.updatedBy = op.userId;
        }
        this.emit('elements', { pageId: p.pageId, kind: op.kind, id: p.id });
        break;
      }
      case 'element.remove':
        for (const e of p.elements || []) {
          this.elements.delete(e.id);
          this.emit('element-removed', e);
        }
        this.emit('elements', { pageId: p.elements?.[0]?.pageId, kind: op.kind });
        break;
      case 'element.restore':
        for (const e of p.elements || []) {
          this.elements.set(e.id, {
            id: e.id,
            pageId: e.pageId,
            type: e.type,
            data: e.data,
            z: e.z,
            rev: e.rev,
            createdBy: e.createdBy,
            updatedBy: op.userId,
          });
        }
        this.emit('elements', { pageId: p.elements?.[0]?.pageId, kind: op.kind });
        break;
      default:
        break;
    }
  }
}
