import { api } from './api.js';

export class Realtime {
  constructor({ boardId, user, store, onPresence, onCursor, onPreview, onStatus, onRole, onMember }) {
    this.boardId = boardId;
    this.user = user;
    this.store = store;
    this.onPresence = onPresence || (() => {});
    this.onCursor = onCursor || (() => {});
    this.onPreview = onPreview || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onRole = onRole || (() => {});
    this.onMember = onMember || (() => {});
    this.conn = null;
    this.retryTimer = null;
    this.closed = false;
  }

  async connect() {
    const url = `/hub?userId=${encodeURIComponent(this.user.id)}&nickname=${encodeURIComponent(this.user.name)}`;
    const connection = new signalR.HubConnectionBuilder()
      .withUrl(url)
      .withAutomaticReconnect({
        nextRetryDelayInMilliseconds: (ctx) => Math.min(4000, 300 * Math.pow(2, ctx.previousRetryCount)),
      })
      .configureLogging(signalR.LogLevel.Warning)
      .build();

    connection.on('OpApplied', (op) => this.handleOp(op));
    connection.on('PresenceChanged', (users) => this.onPresence(users || []));
    connection.on('Cursor', (c) => this.onCursor(c));
    connection.on('Preview', (p) => this.onPreview(p));
    connection.on('MemberJoined', (m) => this.onMember(m));
    connection.onreconnecting(() => this.onStatus('reconnecting'));
    connection.onreconnected(async () => {
      try {
        await this.join();
        await this.resync();
        this.onStatus('online');
      } catch (err) {
        console.error('rejoin failed', err);
        this.onStatus('reconnecting');
      }
    });
    connection.onclose(() => {
      if (this.closed) return;
      this.onStatus('reconnecting');
      this.scheduleRetry();
    });

    this.conn = connection;
    try {
      await connection.start();
      await this.join();
      this.onStatus('online');
    } catch (err) {
      console.warn('connect failed, retrying', err);
      this.onStatus('reconnecting');
      this.scheduleRetry();
    }
  }

  scheduleRetry() {
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setTimeout(async () => {
      this.retryTimer = null;
      if (this.closed || !this.conn || this.conn.state !== signalR.HubConnectionState.Disconnected) return;
      try {
        await this.conn.start();
        await this.join();
        await this.resync();
        this.onStatus('online');
      } catch (err) {
        console.warn('retry failed', err);
        this.scheduleRetry();
      }
    }, 1800);
  }

  async join() {
    const res = await this.conn.invoke('JoinBoard', this.boardId);
    this.onPresence(res.users || []);
    if (res.role && res.role !== this.store.myRole) this.onRole(res.role);
  }

  async resync() {
    for (let i = 0; i < 60; i++) {
      const res = await api.opsSince(this.boardId, this.store.seq);
      const ops = res.ops || [];
      if (!ops.length) break;
      for (const op of ops) this.handleOp(op);
      if (ops.length < 2000) break;
    }
  }

  handleOp(op) {
    const meta = this.store.pending.get(op.id) || null;
    this.store.ingest(op, meta);
    if (meta) {
      this.store.pending.delete(op.id);
      meta.resolve({ ok: true, op });
    }
  }

  isOnline() {
    return !!this.conn && this.conn.state === signalR.HubConnectionState.Connected;
  }

  sendOp(req, meta = {}) {
    if (!this.isOnline()) {
      return Promise.resolve({ ok: false, error: 'offline', message: 'Still connecting — try again in a moment.' });
    }
    return new Promise((resolve) => {
      this.store.pending.set(req.id, { ...meta, req, resolve });
      this.conn
        .invoke('SendOp', this.boardId, req)
        .then((res) => {
          if (res && res.ok && res.op) {
            this.handleOp(res.op);
            return;
          }
          const pending = this.store.pending.get(req.id);
          if (pending) {
            this.store.pending.delete(req.id);
            pending.resolve(res || { ok: false, error: 'error', message: 'The action did not go through.' });
          }
        })
        .catch((err) => {
          const pending = this.store.pending.get(req.id);
          if (pending) {
            this.store.pending.delete(req.id);
            pending.resolve({
              ok: false,
              error: 'network',
              message: (err && err.message) || 'Connection lost. That action was not saved.',
            });
          }
        });
    });
  }

  setActivePage(pageId) {
    if (!this.isOnline()) return;
    this.conn.invoke('SetActivePage', this.boardId, pageId).catch(() => {});
  }

  cursor(pageId, x, y) {
    if (!this.isOnline()) return;
    this.conn.invoke('Cursor', this.boardId, pageId, x, y).catch(() => {});
  }

  preview(pageId, type, data) {
    if (!this.isOnline()) return;
    this.conn.invoke('Preview', this.boardId, { pageId, type, data: data ?? null }).catch(() => {});
  }

  async disconnect() {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.conn) {
      try {
        await this.conn.stop();
      } catch {
        /* already gone */
      }
    }
  }
}
