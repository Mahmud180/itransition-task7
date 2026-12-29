const STORAGE_KEY = 'tafel.user';

export function loadUser() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const u = JSON.parse(raw);
    if (u && typeof u.id === 'string' && u.id && typeof u.name === 'string' && u.name.trim()) {
      return { id: u.id, name: u.name.trim() };
    }
  } catch {
    /* broken storage, start fresh */
  }
  return null;
}

export function saveUser(user) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: user.id, name: user.name }));
  } catch {
    /* storage blocked, the session still works */
  }
}

export function newId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function timeAgo(iso) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 172800) return 'yesterday';
  if (s < 604800) return `${Math.round(s / 86400)} days ago`;
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

export function formatClock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function truncate(text, max = 28) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

async function request(method, path, body) {
  const headers = {};
  const user = loadUser();
  if (user) {
    headers['X-User-Id'] = user.id;
    headers['X-User-Name'] = encodeURIComponent(user.name);
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty or non-JSON response */
  }

  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status}).`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  boards: () => request('GET', '/api/boards'),
  createBoard: (title, defaultRole) => request('POST', '/api/boards', { title, defaultRole }),
  board: (id) => request('GET', `/api/boards/${encodeURIComponent(id)}`),
  opsSince: (id, since) => request('GET', `/api/boards/${encodeURIComponent(id)}/ops?since=${since}`),
  history: (id, before, limit = 80) => request('GET', `/api/boards/${encodeURIComponent(id)}/history?before=${before || 0}&limit=${limit}`),
  putThumbnail: (id, thumbnail) => request('PUT', `/api/boards/${encodeURIComponent(id)}/thumbnail`, { thumbnail }),
  deleteBoard: (id) => request('DELETE', `/api/boards/${encodeURIComponent(id)}`),
};
