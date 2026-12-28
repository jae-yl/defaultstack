'use strict';

const { ipcRenderer } = require('electron');

// Inlined from spotify-web-helpers.js so this sandboxed preload has no relative require() calls.
function extractTrackIdFromHref(href) {
  const raw = String(href || '').trim();
  if (!raw) return '';

  const uriMatch = raw.match(/^spotify:track:([a-zA-Z0-9]+)$/i);
  if (uriMatch) return uriMatch[1];

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'open.spotify.com' && !host.endsWith('.spotify.com')) {
        return '';
      }
      const pathMatch = parsed.pathname.match(
        /^(?:\/intl-[a-z-]+)?(?:\/embed)?\/track\/([a-zA-Z0-9]+)(?:\/|$)/i
      );
      return pathMatch ? pathMatch[1] : '';
    } catch {
      return '';
    }
  }

  const relMatch = raw.match(
    /^(?:\/intl-[a-z-]+)?(?:\/embed)?\/track\/([a-zA-Z0-9]+)(?:[/?#]|$)/i
  );
  if (relMatch) return relMatch[1];

  return '';
}

function parseDurationTextToMs(text) {
  const raw = String(text || '').trim();
  if (!raw) return 0;

  const match = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return 0;

  if (match[3] !== undefined) {
    const hours = Number(match[1]);
    const mins = Number(match[2]);
    const secs = Number(match[3]);
    if (mins >= 60 || secs >= 60) return 0;
    return (hours * 3600 + mins * 60 + secs) * 1000;
  }

  const mins = Number(match[1]);
  const secs = Number(match[2]);
  if (secs >= 60) return 0;
  return (mins * 60 + secs) * 1000;
}

function normalizeWebTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const rawId = String(raw.id || '').trim();
  let id = '';
  if (/^[a-zA-Z0-9]+$/.test(rawId)) {
    id = rawId;
  } else if (rawId) {
    id = extractTrackIdFromHref(rawId);
  }
  if (!id) {
    id = extractTrackIdFromHref(raw.uri);
  }
  if (!id) {
    id = extractTrackIdFromHref(raw.href);
  }
  if (!id) return null;

  const uri = `spotify:track:${id}`;
  const name = String(raw.name || '').trim() || 'Unknown Track';
  const artists = String(raw.artists || '').trim();
  const albumName = String(raw.albumName || '').trim();
  const albumArt = String(raw.albumArt || '').trim();
  const durationRaw = Number(raw.durationMs || 0);
  const durationMs =
    Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw) : 0;

  return {
    id,
    uri,
    name,
    artists,
    albumName,
    albumArt,
    durationMs,
  };
}

const STYLE_ID = 'ds-jam-style';
const TOAST_ID = 'ds-jam-toast';
const ROW_BTN_CLASS = 'ds-jam-row-btn';
const ACTION_BTN_CLASS = 'ds-jam-action-btn';
const MENU_MARKER_ATTR = 'data-ds-jam-menu';
const MENU_TRACK_MAX_AGE_MS = 3000;
const DURATION_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;

function initSpotifyWebJam() {
  if (typeof window === 'undefined' || window.location.hostname !== 'open.spotify.com') {
    return;
  }

  let jamJoined = false;
  let lastMenuTrack = null;
  let toastTimer = null;
  let rafScheduled = false;

  function setJamJoined(nextJoined) {
    jamJoined = Boolean(nextJoined);
    if (document.documentElement) {
      document.documentElement.classList.toggle('ds-jam-joined', jamJoined);
    }
    if (jamJoined) {
      scheduleSync();
    }
  }

  function injectStyles() {
    if (!document.head || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .${ROW_BTN_CLASS},
      .${ACTION_BTN_CLASS} {
        display: none;
        align-items: center;
        justify-content: center;
        border: 1px solid rgba(29, 185, 84, 0.55);
        background: rgba(29, 185, 84, 0.14);
        color: #7bf0a5;
        font-family: system-ui, -apple-system, sans-serif;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
        transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
      }

      html.ds-jam-joined .${ROW_BTN_CLASS},
      html.ds-jam-joined .${ACTION_BTN_CLASS} {
        display: inline-flex;
      }

      .${ROW_BTN_CLASS} {
        height: 22px;
        min-width: 40px;
        padding: 0 7px;
        margin-right: 8px;
        border-radius: 999px;
        font-size: 10px;
        line-height: 1;
        z-index: 2;
      }

      .${ROW_BTN_CLASS}:hover,
      .${ACTION_BTN_CLASS}:hover {
        background: rgba(29, 185, 84, 0.28);
        border-color: #1db954;
        color: #e6fff0;
      }

      .${ROW_BTN_CLASS}.ds-jam-added,
      .${ACTION_BTN_CLASS}.ds-jam-added {
        background: #1db954;
        border-color: #1db954;
        color: #06140b;
      }

      .${ROW_BTN_CLASS}:disabled,
      .${ACTION_BTN_CLASS}:disabled {
        opacity: 0.6;
        cursor: default;
      }

      .${ACTION_BTN_CLASS} {
        height: 32px;
        padding: 0 14px;
        margin-left: 12px;
        border-radius: 999px;
        font-size: 12px;
        line-height: 1;
      }

      .ds-jam-menu-item {
        list-style: none;
        margin: 0;
        padding: 0;
      }

      .ds-jam-menu-btn {
        width: 100%;
        display: flex;
        align-items: center;
        gap: 8px;
        border: none;
        background: transparent;
        color: #7bf0a5;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 14px;
        font-weight: 500;
        line-height: 1.4;
        padding: 10px 12px;
        border-radius: 2px;
        cursor: pointer;
        text-align: left;
        box-sizing: border-box;
      }

      .ds-jam-menu-btn:hover {
        background: rgba(255, 255, 255, 0.1);
        color: #e6fff0;
      }

      #${TOAST_ID} {
        position: fixed;
        right: 16px;
        bottom: 92px;
        z-index: 999999;
        padding: 8px 14px;
        border-radius: 999px;
        background: rgba(17, 20, 28, 0.96);
        border: 1px solid rgba(29, 185, 84, 0.6);
        color: #e6fff0;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 12px;
        font-weight: 600;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        pointer-events: none;
        opacity: 0;
        transform: translateY(6px);
        transition: opacity 150ms ease, transform 150ms ease;
      }

      #${TOAST_ID}.visible {
        opacity: 1;
        transform: translateY(0);
      }

      #${TOAST_ID}.error {
        border-color: rgba(248, 113, 113, 0.7);
        color: #fecaca;
      }
    `;
    document.head.appendChild(style);
  }

  function showToast(message, isError = false) {
    if (!document.body) return;
    let el = document.getElementById(TOAST_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = TOAST_ID;
      document.body.appendChild(el);
    }
    el.textContent = String(message || '');
    el.classList.toggle('error', Boolean(isError));
    el.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (el) el.classList.remove('visible');
    }, 2200);
  }

  function getUniqueLinkTexts(root, selector) {
    const seen = new Set();
    const out = [];
    const nodes = root.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i += 1) {
      const text = (nodes[i].textContent || '').trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
    return out;
  }

  function getHeaderTitle() {
    const h1 = document.querySelector('main h1');
    return h1 ? (h1.textContent || '').trim() : '';
  }

  function getFallbackArt() {
    const img = document.querySelector(
      '[data-testid="entityImage"] img, main img[src*="i.scdn.co/image"]'
    );
    return img && img.src ? img.src : '';
  }

  function findDurationInContainer(container) {
    if (!container) return 0;
    const candidates = container.querySelectorAll('div, span');
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const el = candidates[i];
      if (el.children.length > 0) continue;
      const text = (el.textContent || '').trim();
      if (DURATION_RE.test(text)) {
        const ms = parseDurationTextToMs(text);
        if (ms > 0) return ms;
      }
    }
    const ownText = (container.textContent || '').trim();
    if (DURATION_RE.test(ownText)) {
      return parseDurationTextToMs(ownText);
    }
    return 0;
  }

  function extractDurationFromRow(row) {
    const cells = row.querySelectorAll('[role="gridcell"]');
    if (cells.length > 0) {
      const lastMs = findDurationInContainer(cells[cells.length - 1]);
      if (lastMs > 0) return lastMs;
      for (let i = cells.length - 2; i >= 0; i -= 1) {
        const ms = findDurationInContainer(cells[i]);
        if (ms > 0) return ms;
      }
    }
    return findDurationInContainer(row);
  }

  function extractTrackFromRow(row) {
    if (!row) return null;
    const trackLink = row.querySelector(
      'a[data-testid="internal-track-link"][href*="/track/"], a[href*="/track/"]'
    );
    if (!trackLink) return null;
    const href = trackLink.getAttribute('href') || trackLink.href || '';
    const id = extractTrackIdFromHref(href);
    if (!id) return null;

    const name = (trackLink.textContent || '').trim() || 'Unknown Track';
    const artistList = getUniqueLinkTexts(row, 'a[href*="/artist/"]');
    let artists = artistList.join(', ');
    if (!artists && window.location.pathname.startsWith('/artist/')) {
      artists = getHeaderTitle();
    }

    const albumLink = row.querySelector('a[href*="/album/"]');
    let albumName = albumLink ? (albumLink.textContent || '').trim() : '';
    if (!albumName && window.location.pathname.startsWith('/album/')) {
      albumName = getHeaderTitle();
    }

    const img = row.querySelector('img');
    const albumArt = (img && img.src) || getFallbackArt();
    const durationMs = extractDurationFromRow(row);

    return normalizeWebTrack({
      id,
      uri: `spotify:track:${id}`,
      name,
      artists,
      albumName,
      albumArt,
      durationMs,
    });
  }

  function extractTrackFromCurrentPage() {
    const id = extractTrackIdFromHref(window.location.pathname);
    if (!id) return null;
    const name = getHeaderTitle() || 'Unknown Track';
    const artists = getUniqueLinkTexts(
      document.querySelector('main') || document,
      'a[href*="/artist/"]'
    ).join(', ');
    const albumLink = document.querySelector('main a[href*="/album/"]');
    const albumName = albumLink ? (albumLink.textContent || '').trim() : '';
    const albumArt = getFallbackArt();
    const header = document.querySelector('main section') || document.querySelector('main');
    const durationMs = findDurationInContainer(header);

    return normalizeWebTrack({
      id,
      uri: `spotify:track:${id}`,
      name,
      artists,
      albumName,
      albumArt,
      durationMs,
    });
  }

  function extractTrackFromElement(el) {
    if (!el || typeof el.closest !== 'function') return null;

    const row = el.closest('[data-testid="tracklist-row"]');
    if (row) {
      return extractTrackFromRow(row);
    }

    const link = el.closest('a[href*="/track/"]');
    if (link) {
      const href = link.getAttribute('href') || link.href || '';
      const id = extractTrackIdFromHref(href);
      if (id) {
        const card = link.closest('[data-testid="card"], article, li') || link.parentElement;
        const name = (link.textContent || link.getAttribute('aria-label') || '').trim();
        const artists = card
          ? getUniqueLinkTexts(card, 'a[href*="/artist/"]').join(', ')
          : '';
        const img = card ? card.querySelector('img') : null;
        return normalizeWebTrack({
          id,
          uri: `spotify:track:${id}`,
          name,
          artists,
          albumName: '',
          albumArt: (img && img.src) || '',
          durationMs: 0,
        });
      }
    }

    return extractTrackFromCurrentPage();
  }

  function stopEvent(event) {
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
  }

  async function sendJamAction(action, track, triggerBtn = null, defaultLabel = '+Jam') {
    if (!track) {
      showToast('Could not read track details.', true);
      return;
    }
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await ipcRenderer.invoke('spotify-web:jam-action', {
        action,
        track,
      });
      if (!res || !res.ok) {
        showToast((res && res.error) || 'Could not update Jam.', true);
        return;
      }
      const labelName = (res.track && res.track.name) || track.name || 'track';
      if (action === 'play-now') {
        showToast(`Playing "${labelName}" in Jam`);
      } else {
        showToast(`Added "${labelName}" to Jam`);
      }
      if (triggerBtn) {
        triggerBtn.classList.add('ds-jam-added');
        triggerBtn.textContent = '✓';
        setTimeout(() => {
          triggerBtn.classList.remove('ds-jam-added');
          triggerBtn.textContent = defaultLabel;
        }, 1200);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Jam action failed.', true);
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  function injectRowButtons() {
    const rows = document.querySelectorAll('[data-testid="tracklist-row"]');
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.querySelector(`.${ROW_BTN_CLASS}`)) continue;
      if (!row.querySelector('a[href*="/track/"]')) continue;

      const cells = row.querySelectorAll('[role="gridcell"]');
      if (cells.length === 0) continue;
      const lastCell = cells[cells.length - 1];

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = ROW_BTN_CLASS;
      btn.textContent = '+Jam';
      btn.title = 'Add to Jam queue';

      btn.addEventListener('pointerdown', stopEvent, true);
      btn.addEventListener('mousedown', stopEvent, true);
      btn.addEventListener(
        'click',
        (event) => {
          stopEvent(event);
          const freshTrack = extractTrackFromRow(row);
          sendJamAction('queue-add', freshTrack, btn, '+Jam');
        },
        true
      );

      const moreBtn = lastCell.querySelector('[data-testid="more-button"]');
      if (moreBtn && moreBtn.parentNode) {
        moreBtn.parentNode.insertBefore(btn, moreBtn);
      } else {
        lastCell.appendChild(btn);
      }
    }
  }

  function injectTrackPageActionButton() {
    const trackId = extractTrackIdFromHref(window.location.pathname);
    if (!trackId) return;
    const actionBar = document.querySelector('[data-testid="action-bar-row"]');
    if (!actionBar || actionBar.querySelector(`.${ACTION_BTN_CLASS}`)) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = ACTION_BTN_CLASS;
    btn.textContent = '+ Add to Jam';
    btn.title = 'Add this track to Jam queue';

    btn.addEventListener('pointerdown', stopEvent, true);
    btn.addEventListener('mousedown', stopEvent, true);
    btn.addEventListener(
      'click',
      (event) => {
        stopEvent(event);
        const freshTrack = extractTrackFromCurrentPage();
        sendJamAction('queue-add', freshTrack, btn, '+ Add to Jam');
      },
      true
    );

    actionBar.appendChild(btn);
  }

  function closeSpotifyContextMenu() {
    const evt = new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(evt);
  }

  function createMenuItem(label, action, track) {
    const li = document.createElement('li');
    li.className = 'ds-jam-menu-item';
    li.setAttribute('role', 'presentation');
    li.setAttribute(MENU_MARKER_ATTR, '1');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ds-jam-menu-btn';
    btn.setAttribute('role', 'menuitem');
    btn.textContent = label;

    btn.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
    btn.addEventListener('mousedown', (e) => e.stopPropagation(), true);
    btn.addEventListener(
      'click',
      (event) => {
        stopEvent(event);
        closeSpotifyContextMenu();
        sendJamAction(action, track);
      },
      true
    );

    li.appendChild(btn);
    return li;
  }

  function injectContextMenuItems() {
    if (!jamJoined || !lastMenuTrack) return;
    if (Date.now() - lastMenuTrack.at > MENU_TRACK_MAX_AGE_MS) return;

    const menu = document.querySelector(
      '#context-menu ul[role="menu"], [data-testid="context-menu"] [role="menu"]'
    );
    if (!menu || menu.querySelector(`[${MENU_MARKER_ATTR}="1"]`)) return;

    const snapshotTrack = lastMenuTrack.track;
    const playItem = createMenuItem('Play Now in Jam', 'play-now', snapshotTrack);
    const addItem = createMenuItem('Add to Jam Queue', 'queue-add', snapshotTrack);

    menu.insertBefore(playItem, menu.firstChild);
    menu.insertBefore(addItem, menu.firstChild);
  }

  function syncDom() {
    rafScheduled = false;
    injectStyles();
    injectRowButtons();
    injectTrackPageActionButton();
    injectContextMenuItems();
  }

  function scheduleSync() {
    if (rafScheduled) return;
    rafScheduled = true;
    window.requestAnimationFrame(syncDom);
  }

  function recordMenuTarget(event) {
    const track = extractTrackFromElement(event.target);
    if (track) {
      lastMenuTrack = { track, at: Date.now() };
      if (event.type === 'contextmenu') {
        ipcRenderer.send('spotify-web:context-track', track);
      }
      scheduleSync();
    } else if (event.type === 'contextmenu') {
      ipcRenderer.send('spotify-web:context-track', null);
    }
  }

  document.addEventListener('contextmenu', recordMenuTarget, true);
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      if (
        target &&
        typeof target.closest === 'function' &&
        target.closest('[data-testid="more-button"]')
      ) {
        recordMenuTarget(event);
      }
    },
    true
  );

  ipcRenderer.on('spotify-web:jam-status', (_event, status) => {
    setJamJoined(Boolean(status && status.joined));
  });

  ipcRenderer
    .invoke('spotify-web:get-jam-status')
    .then((status) => {
      setJamJoined(Boolean(status && status.joined));
    })
    .catch(() => {});

  const startObserver = () => {
    syncDom();
    const observer = new MutationObserver(scheduleSync);
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver, { once: true });
  } else {
    startObserver();
  }
}

initSpotifyWebJam();
