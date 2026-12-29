import { api, loadUser, saveUser, newId, initials, timeAgo, escapeHtml } from './api.js';
import { toast, openModal } from './ui.js';

export function initLanding() {
  const form = document.getElementById('nick-form');
  const input = document.getElementById('nick-input');
  const avatar = document.getElementById('nick-avatar');
  const hint = document.getElementById('nick-hint');
  const submit = document.getElementById('nick-submit');
  const grid = document.getElementById('boards-grid');
  const empty = document.getElementById('boards-empty');
  const count = document.getElementById('boards-count');
  const newBtn = document.getElementById('new-board-btn');
  const userBox = document.getElementById('landing-user');
  const next = new URLSearchParams(location.search).get('next');

  let user = loadUser();
  let boards = [];

  if (next && next.startsWith('/b/') && user) {
    location.replace(next);
    return;
  }

  function setHint(text, isError = false) {
    hint.textContent = text;
    hint.classList.toggle('error', isError);
  }

  function shake() {
    form.classList.remove('shake');
    void form.offsetWidth;
    form.classList.add('shake');
    input.focus();
  }

  function refreshUserUi() {
    const intro = form.closest('.intro');
    if (user) {
      input.value = user.name;
      avatar.textContent = initials(user.name);
      submit.textContent = 'Save nickname';
      setHint(`You're drawing as ${user.name}.`);
      form.hidden = true;
      intro.classList.add('single');
      userBox.innerHTML = `<span>Drawing as <b>${escapeHtml(user.name)}</b></span><button class="link-btn" type="button" id="change-nick">change</button>`;
      document.getElementById('change-nick').addEventListener('click', () => {
        form.hidden = false;
        intro.classList.remove('single');
        input.focus();
        input.select();
        setHint('Type a new nickname and press Save nickname.');
      });
    } else {
      avatar.textContent = '?';
      submit.textContent = 'Start drawing';
      setHint('Pick anything you like. You can change it later.');
      form.hidden = false;
      intro.classList.remove('single');
      userBox.innerHTML = '';
    }
  }

  function ensureUser() {
    const name = input.value.trim().replace(/\s+/g, ' ');
    if (!name) {
      setHint('Type a nickname first.', true);
      shake();
      return null;
    }
    if (!user || user.name !== name) {
      user = { id: user ? user.id : newId(), name };
      saveUser(user);
      refreshUserUi();
    }
    return user;
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const u = ensureUser();
    if (!u) return;
    refreshUserUi();
    if (next && next.startsWith('/b/')) {
      location.href = next;
      return;
    }
    toast(`You're in as ${u.name}`);
  });

  input.addEventListener('input', () => {
    const name = input.value.trim();
    if (user && name !== user.name) setHint('Press Save nickname to keep the new name.');
    else if (user) setHint(`You're drawing as ${user.name}.`);
    else setHint('Pick anything you like. You can change it later.');
    avatar.textContent = name ? initials(name) : '?';
  });

  async function loadBoards() {
    try {
      const res = await api.boards();
      boards = res.boards || [];
      renderBoards();
    } catch (err) {
      grid.innerHTML = '';
      count.textContent = '';
      empty.hidden = false;
      empty.innerHTML = `<p>Couldn't load the boards.</p><p class="boards-empty-sub">${escapeHtml(err.message)}</p>`;
    }
  }

  function renderBoards() {
    count.textContent = boards.length ? `(${boards.length})` : '';
    if (!boards.length) {
      grid.innerHTML = '';
      empty.hidden = false;
      empty.innerHTML =
        '<p>No boards yet.</p><p class="boards-empty-sub">Create the first one and share the link with whoever you want to draw with.</p>';
      return;
    }
    empty.hidden = true;
    grid.innerHTML = boards
      .map((b) => {
        const pages = `${b.pageCount} ${b.pageCount === 1 ? 'page' : 'pages'}`;
        const letter = escapeHtml((b.title || '?').trim().charAt(0).toUpperCase() || '?');
        const thumb = b.thumbnail
          ? `<img src="${b.thumbnail}" alt="">`
          : `<span class="placeholder">${letter}</span>`;
        return `<button class="board-card" type="button" data-id="${b.id}">
          <span class="board-thumb">${thumb}</span>
          <span class="board-info">
            <span class="board-name">${escapeHtml(b.title)}</span>
            <span class="board-meta">by ${escapeHtml(b.createdByName)} · ${pages} · ${escapeHtml(timeAgo(b.updatedAt))}</span>
          </span>
        </button>`;
      })
      .join('');
  }

  grid.addEventListener('click', (e) => {
    const card = e.target.closest('.board-card');
    if (!card) return;
    const u = ensureUser();
    if (!u) return;
    location.href = `/b/${card.dataset.id}`;
  });

  newBtn.addEventListener('click', () => {
    const u = ensureUser();
    if (!u) return;
    openModal({
      title: 'New board',
      build(body, foot, close) {
        body.innerHTML = `
          <div class="field">
            <label for="nb-title">Board title</label>
            <input id="nb-title" maxlength="60" placeholder="Untitled board" autocomplete="off">
          </div>
          <div class="field">
            <label for="nb-role">Anyone with the link can</label>
            <select id="nb-role">
              <option value="edit" selected>Edit the board</option>
              <option value="pages">Edit and manage pages</option>
              <option value="view">Only view</option>
            </select>
            <p class="hint">You can change this any time under Access.</p>
          </div>`;
        foot.innerHTML = `<button class="btn" type="button" data-cancel>Cancel</button><button class="btn btn-accent" type="button" data-create>Create board</button>`;
        const titleInput = body.querySelector('#nb-title');
        const roleSel = body.querySelector('#nb-role');
        const createBtn = foot.querySelector('[data-create]');
        foot.querySelector('[data-cancel]').addEventListener('click', close);

        const create = async () => {
          if (createBtn.disabled) return;
          createBtn.disabled = true;
          createBtn.textContent = 'Creating…';
          try {
            const res = await api.createBoard(titleInput.value.trim(), roleSel.value);
            location.href = `/b/${res.id}`;
          } catch (err) {
            createBtn.disabled = false;
            createBtn.textContent = 'Create board';
            toast(err.message, 'warn');
          }
        };
        createBtn.addEventListener('click', create);
        titleInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            create();
          }
        });
        setTimeout(() => titleInput.focus(), 30);
      },
    });
  });

  window.addEventListener('focus', () => loadBoards());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') loadBoards();
  });

  refreshUserUi();
  loadBoards();
}
