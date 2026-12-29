export function toast(message, kind = '') {
  const root = document.getElementById('toasts');
  if (!root) return;
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = message;
  root.appendChild(el);
  while (root.children.length > 3) root.firstChild.remove();
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 320);
  }, 2600);
}

let modalKeyHandler = null;

export function openModal({ title, build, onClose }) {
  const root = document.getElementById('modal-root');
  const body = document.getElementById('modal-body');
  const foot = document.getElementById('modal-foot');
  document.getElementById('modal-title').textContent = title;
  body.innerHTML = '';
  foot.innerHTML = '';

  const close = () => {
    if (root.hidden) return;
    root.hidden = true;
    body.innerHTML = '';
    foot.innerHTML = '';
    if (modalKeyHandler) {
      document.removeEventListener('keydown', modalKeyHandler, true);
      modalKeyHandler = null;
    }
    if (onClose) onClose();
  };
  root._close = close;

  modalKeyHandler = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  document.addEventListener('keydown', modalKeyHandler, true);

  build(body, foot, close);
  root.hidden = false;
  return close;
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (root && root._close) root._close();
}

export function isModalOpen() {
  const root = document.getElementById('modal-root');
  return !!root && !root.hidden;
}

document.addEventListener('click', (e) => {
  const closer = e.target.closest('[data-close-modal]');
  if (closer) closeModal();
});

export function initTooltips() {
  const tip = document.getElementById('tooltip');
  if (!tip) return;
  let current = null;

  const show = (el) => {
    const text = el.getAttribute('title');
    if (!text) return;
    el.setAttribute('data-tip', text);
    el.removeAttribute('title');
    current = el;
    tip.textContent = text;
    tip.hidden = false;
    const r = el.getBoundingClientRect();
    const tr = tip.getBoundingClientRect();
    let left;
    let top;
    if (el.closest('.toolpanel')) {
      left = r.right + 8;
      top = r.top + r.height / 2 - tr.height / 2;
    } else {
      left = r.left + r.width / 2 - tr.width / 2;
      top = r.bottom + 8;
    }
    left = Math.max(6, Math.min(window.innerWidth - tr.width - 6, left));
    top = Math.max(6, Math.min(window.innerHeight - tr.height - 6, top));
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  };

  const hide = () => {
    if (!current) return;
    const text = current.getAttribute('data-tip');
    if (text) current.setAttribute('title', text);
    current.removeAttribute('data-tip');
    current = null;
    tip.hidden = true;
  };

  document.addEventListener('pointerover', (e) => {
    const el = e.target.closest('[title]');
    if (el) {
      if (el !== current) {
        hide();
        show(el);
      }
    } else if (current && !current.contains(e.target)) {
      hide();
    }
  });
  document.addEventListener('pointerout', (e) => {
    if (current && !current.contains(e.relatedTarget)) hide();
  });
  document.addEventListener('pointerdown', hide);
  document.addEventListener('scroll', hide, true);
  window.addEventListener('blur', hide);
}
