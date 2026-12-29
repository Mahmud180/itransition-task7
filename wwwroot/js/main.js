import { loadUser } from './api.js';
import { initTooltips } from './ui.js';
import { initLanding } from './landing.js';
import { BoardApp } from './board.js';

initTooltips();

const match = location.pathname.match(/^\/b\/([0-9a-fA-F-]{36})\/?$/);
if (match) {
  const user = loadUser();
  if (!user) {
    location.replace('/?next=' + encodeURIComponent(location.pathname));
  } else {
    const appEl = document.getElementById('app');
    appEl.hidden = false;
    const app = new BoardApp(appEl, match[1].toLowerCase());
    app.start();
  }
} else {
  document.getElementById('landing').hidden = false;
  initLanding();
}
