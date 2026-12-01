// Runs inside Slack's web app in the box browser (web-browser.js injects it into an isolated world of
// every app.slack.com page: Slack's own scripts cannot see or call it). It adds two items to a
// message's "More actions" menu, next to "Copy link", and a small button on a hovered message:
//   Start task in claude-box…   -> the New session dialog, filled in with the message
//   Quick session in claude-box -> a temp session that reads the thread right away
// A click hands {action, url, title} to the box through the cbClaudeBox binding, which only this
// isolated world has; only a real click of the user counts (event.isTrusted).
(() => {
  // web-browser.js puts the host in front of this file (a test serves a stand-in page elsewhere)
  const HOST = typeof CB_SLACK_HOST === 'string' ? CB_SLACK_HOST : 'app.slack.com';   // eslint-disable-line no-undef
  if (location.hostname !== HOST || window.__cbSlack) return;
  window.__cbSlack = true;
  // the binding may arrive after this script starts: looked up at the click
  const send = (s) => { if (typeof cbClaudeBox === 'function') cbClaudeBox(s); };   // eslint-disable-line no-undef

  // the workspace's own domain (https://<domain>.slack.com/archives/...): Slack keeps it in localStorage
  function domainOf(team) {
    try {
      const cfg = JSON.parse(localStorage.getItem('localConfig_v2') || '{}');
      const t = cfg.teams && cfg.teams[team];
      return (t && (t.domain || (t.url && new URL(t.url).hostname.split('.')[0]))) || '';
    } catch (_) { return ''; }
  }
  // what a message element stands for: its permalink and a short title
  function describe(el) {
    const box = el && el.closest('[data-msg-ts][data-msg-channel-id]');
    if (!box) return null;
    const ts = box.getAttribute('data-msg-ts'), ch = box.getAttribute('data-msg-channel-id');
    if (!/^\d+\.\d+$/.test(ts) || !/^[A-Z0-9]+$/.test(ch)) return null;
    const m = /^\/client\/(T[A-Z0-9]+)\//.exec(location.pathname), team = m ? m[1] : '';
    // a reply in the thread pane belongs to the thread open there
    const th = /\/thread\/([A-Z0-9]+)-(\d+\.\d+)/.exec(location.pathname);
    const threadTs = box.closest('[data-qa="threads_flexpane"]') && th && th[1] === ch && th[2] !== ts ? th[2] : '';
    const p = 'p' + ts.replace('.', '');
    const dom = domainOf(team);
    const url = dom
      ? `https://${dom}.slack.com/archives/${ch}/${p}` + (threadTs ? `?thread_ts=${threadTs}&cid=${ch}` : '')
      : `https://app.slack.com/client/${team}/${ch}/thread/${ch}-${threadTs || ts}`;
    const textEl = box.querySelector('[data-qa="message-text"]');
    const title = (textEl ? textEl.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return { url, title };
  }
  function fire(action, msg, ev) {
    if (!ev || !ev.isTrusted || !msg) return;
    ev.preventDefault(); ev.stopPropagation();
    try { send(JSON.stringify({ action, url: msg.url, title: msg.title })); } catch (_) {}
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));   // close Slack's menu
    toast(action === 'task' ? 'Opening a new task in claude-box…' : 'Starting a session in claude-box…');
  }
  function toast(text) {
    const t = document.createElement('div');
    t.textContent = text;
    t.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;background:#4f46e5;color:#fff;' +
      'font:600 13px system-ui,sans-serif;padding:8px 14px;border-radius:999px;box-shadow:0 6px 20px rgba(0,0,0,.25);pointer-events:none';
    document.body.appendChild(t); setTimeout(() => t.remove(), 2200);
  }

  // the message the pointer was last on (Slack's menu itself does not say which message it is for)
  let last = null, hoverBtn = null;
  document.addEventListener('mouseover', (e) => {
    const box = e.target.closest && e.target.closest('[data-msg-ts][data-msg-channel-id]');
    if (box) { last = box; showButton(box); }
  }, true);

  // 1) the "More actions" menu: our two items after "Copy link"
  const ITEMS = [['task', 'Start task in claude-box…'], ['quick', 'Quick session in claude-box']];
  function addToMenu(menu) {
    if (menu.querySelector('[data-cb-item]')) return;
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    const copy = items.find((i) => /copy[_ -]?link/i.test(i.getAttribute('data-qa') || '') || /^copy link/i.test((i.innerText || '').trim()));
    if (!copy || !last) return;
    const msg = describe(last);
    if (!msg) return;
    let after = copy;
    for (const [action, label] of ITEMS) {
      const it = copy.cloneNode(true);
      it.setAttribute('data-cb-item', action); it.removeAttribute('id'); it.removeAttribute('data-qa');
      const span = [...it.querySelectorAll('*')].reverse().find((n) => n.childElementCount === 0 && n.textContent.trim()) || it;
      span.textContent = label;
      it.addEventListener('click', (ev) => fire(action, msg, ev), true);
      after.parentNode.insertBefore(it, after.nextSibling); after = it;
    }
  }
  const watch = () => new MutationObserver((ms) => {
    for (const m of ms) for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      const menu = n.matches && n.matches('[role="menu"]') ? n : n.querySelector && n.querySelector('[role="menu"]');
      if (menu) addToMenu(menu);
    }
  }).observe(document.body, { childList: true, subtree: true });
  // this runs before the page has a body
  if (document.body) watch(); else document.addEventListener('DOMContentLoaded', watch, { once: true });

  // 2) a small button on the hovered message (works even if Slack changes its menu)
  function showButton(box) {
    if (!hoverBtn) {
      hoverBtn = document.createElement('div');
      hoverBtn.style.cssText = 'position:fixed;z-index:2147483646;display:flex;gap:2px;background:#fff;border:1px solid #ddd;border-radius:8px;' +
        'box-shadow:0 2px 8px rgba(0,0,0,.12);padding:2px;font:600 12px system-ui,sans-serif';
      for (const [action, label, tip] of [['task', '▶ task', 'Start task in claude-box…'], ['quick', '⚡ quick', 'Quick session in claude-box']]) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label; b.title = tip;
        b.style.cssText = 'border:0;background:none;color:#4f46e5;cursor:pointer;padding:3px 7px;border-radius:6px;font:inherit';
        b.addEventListener('mouseenter', () => { b.style.background = '#eef'; });
        b.addEventListener('mouseleave', () => { b.style.background = 'none'; });
        b.addEventListener('click', (ev) => fire(action, describe(hoverBtn.box), ev), true);
        hoverBtn.appendChild(b);
      }
      hoverBtn.addEventListener('mouseleave', (e) => { if (!hoverBtn.box || !hoverBtn.box.contains(e.relatedTarget)) hoverBtn.style.display = 'none'; });
      document.body.appendChild(hoverBtn);
    }
    hoverBtn.box = box;
    const r = box.getBoundingClientRect();
    hoverBtn.style.display = 'flex';
    hoverBtn.style.top = Math.max(0, r.top + 4) + 'px';
    // left of Slack's own action bar at the top right of the message
    hoverBtn.style.left = Math.max(r.left, r.right - 360) + 'px';
  }
  document.addEventListener('mouseout', (e) => {
    if (!hoverBtn || !hoverBtn.box) return;
    const to = e.relatedTarget;
    if (to && (hoverBtn.contains(to) || hoverBtn.box.contains(to))) return;
    if (e.target.closest && e.target.closest('[data-msg-ts]') === hoverBtn.box) hoverBtn.style.display = 'none';
  }, true);
  window.addEventListener('scroll', () => { if (hoverBtn) hoverBtn.style.display = 'none'; }, true);
})();
