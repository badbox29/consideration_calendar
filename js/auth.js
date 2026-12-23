'use strict';
/*
 * Accounts: guest (this device only), token, or Google.
 *
 * No Worker address, key or client ID is built in. The person types their
 * Worker's address into the app, and the Google client ID comes from that Worker.
 *
 * What the Worker learns about a token account is a fingerprint of the token
 * and a signing key derived from it. Neither reveals the token.
 *
 * Auth.init(host) takes:
 *   account()          { authMethod, userToken, workerUrl, linkedGoogle }
 *   onSignedIn(patch)  apply those fields to this device's account and sync
 *   openModal(id), closeModal(id), toast(text)
 */
const Auth = (() => {
  const HMAC_SALT   = 'consideration-hmac-v1';   // must match worker.js; never change after deployment
  const SIGNING_KEY = 'consideration_google_signing_key';
  const MODAL       = 'modal-account';

  let host;
  const el  = id => document.getElementById(id);
  const enc = new TextEncoder();
  const hex  = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

  // ── Token accounts ──────────────────────────────────────────────
  const newToken = () => b64u(crypto.getRandomValues(new Uint8Array(16)));   // 128 bits
  const validToken = t => /^[A-Za-z0-9_-]{22}$/.test(t);

  async function accountId({ authMethod, userToken }) {
    if (authMethod === 'google') return userToken;
    return 'c1' + b64u(await crypto.subtle.digest('SHA-256', enc.encode('consideration-account-v1:' + userToken)));
  }

  async function signingKey({ authMethod, userToken }) {
    if (authMethod === 'google') return getGoogleKey();
    const material = await crypto.subtle.importKey('raw', enc.encode(userToken), 'HKDF', false, ['deriveBits']);
    return hex(await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(HMAC_SALT), info: enc.encode('account-signing-key') }, material, 256));
  }

  function getGoogleKey() { try { return localStorage.getItem(SIGNING_KEY) || ''; } catch { return ''; } }
  function setGoogleKey(k) { try { k ? localStorage.setItem(SIGNING_KEY, k) : localStorage.removeItem(SIGNING_KEY); } catch {} }

  // ── Requests ────────────────────────────────────────────────────
  // Every storage request is signed over its method, path, account, time and body.
  async function signedHeaders(account, method, url, body) {
    const secret = await signingKey(account);
    if (!secret) return {};
    const timestamp = String(Date.now());
    const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(body)));
    const message = [method, new URL(url).pathname, await accountId(account), timestamp, hash].join('\n');
    const material = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(HMAC_SALT), info: enc.encode('request-signing') },
      material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return { 'X-Timestamp': timestamp, 'X-Signature': b64u(await crypto.subtle.sign('HMAC', key, enc.encode(message))) };
  }

  // Resolves to { ok, status, data }. Status 0 means the Worker wasn't reached.
  async function request(base, method, path, { body, account } = {}) {
    const url = base + path, text = body ? JSON.stringify(body) : '';
    try {
      const headers = account ? await signedHeaders(account, method, url, text) : {};
      if (body) headers['Content-Type'] = 'application/json';
      const res = await fetch(url, { method, headers, body: body ? text : undefined, signal: AbortSignal.timeout(20000) });
      return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
    } catch { return { ok: false, status: 0, data: {} }; }
  }

  const failure = r => r.data.error || (r.status ? `The Worker answered with an error (HTTP ${r.status}).` : 'Could not reach the Worker.');

  async function profile(account, method, envelope) {
    return request(account.workerUrl, method, `/storage/${encodeURIComponent(await accountId(account))}/profile`, { account, body: envelope });
  }

  // What the Worker needs for notifications, which is not encrypted.
  // route: 'notify' to save (PUT) or stop (DELETE), 'test' to send one (POST).
  async function notify(account, method, route, body) {
    return request(account.workerUrl, method, `/storage/${encodeURIComponent(await accountId(account))}/${route}`, { account, body });
  }

  async function register(account) {
    return request(account.workerUrl, 'POST', '/auth/register', { body: { id: await accountId(account), signingKey: await signingKey(account) } });
  }

  async function revokeEverywhere(account) {
    const r = await request(account.workerUrl, 'POST', '/auth/revokekeys', { account, body: { id: account.userToken } });
    if (r.ok) setGoogleKey('');
    return r.ok;
  }

  // ── Worker address ──────────────────────────────────────────────
  // https only, except for a Worker running on this computer during testing.
  function cleanWorkerUrl(text) {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(text.trim()) ? text.trim() : 'https://' + text.trim());
      const local = ['localhost', '127.0.0.1'].includes(u.hostname);
      if (u.username || u.password || !(u.protocol === 'https:' || (local && u.protocol === 'http:'))) return '';
      return (u.origin + u.pathname).replace(/\/+$/, '');
    } catch { return ''; }
  }

  // Checks an address and that this site is allowed to use it.
  // Resolves to { url, googleClientId }, or throws a message to show.
  async function connect(text) {
    const url = cleanWorkerUrl(text);
    if (!url) throw new Error('Enter your Worker’s address. It starts with https://');
    const r = await request(url, 'GET', '/auth/config');
    if (!r.ok || typeof r.data.googleClientId !== 'string') {
      throw new Error(`Could not connect. Check the address, and that the Worker’s ALLOWED_ORIGINS includes ${location.origin}`);
    }
    return { url, googleClientId: r.data.googleClientId };
  }

  // ── Google ──────────────────────────────────────────────────────
  // Google's script is loaded only when someone chooses Google sign-in.
  let gis;
  function loadGoogle() {
    gis ??= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.onload = resolve;
      s.onerror = () => { gis = null; s.remove(); reject(new Error('Could not load Google sign-in. Check your connection or content blocker.')); };
      document.head.append(s);
    });
    return gis;
  }

  // Draws Google's button, and calls back with each ID token it produces.
  async function googleButton(container, clientId, onToken) {
    if (!clientId) throw new Error('This Worker has no GOOGLE_CLIENT_ID, so Google sign-in is off. Use a token instead.');
    await loadGoogle();
    google.accounts.id.initialize({ client_id: clientId, auto_select: false, callback: r => onToken(r.credential) });
    container.replaceChildren();
    google.accounts.id.renderButton(container, { size: 'large', text: 'continue_with', ux_mode: 'popup', width: Math.min(container.offsetWidth || 280, 400) });
  }

  // The ID token is used once and never stored. What stays on this device is
  // the signing key the Worker returns for it.
  // expectedId: when signing back in, refuse a different Google account, so two
  // people's calendars can't be mixed together.
  async function finishGoogle(url, idToken, expectedId = '') {
    const r = await request(url, 'POST', '/auth/google', { body: { idToken } });
    if (!r.ok) throw new Error(failure(r));
    if (expectedId && r.data.id !== expectedId) throw new Error('That’s a different Google account. Choose the one this calendar uses, or switch accounts in Settings.');
    signedInWithGoogle(url, r.data);
  }

  function signedInWithGoogle(workerUrl, { id, profile: linkedGoogle, signingKey: key }) {
    setGoogleKey(key);
    host.closeModal(MODAL);
    host.onSignedIn({ authMethod: 'google', userToken: id, workerUrl, linkedGoogle });
  }

  // ── Setup screens ───────────────────────────────────────────────
  function screen(title, html, back) {
    el('account-title').textContent = title;
    el('account-body').innerHTML = html
      + '<p id="account-status" class="status" role="status"></p>'
      + `<button type="button" class="quiet wide" id="account-back">${back ? 'Back' : 'Not now'}</button>`;
    el('account-back').onclick = back || (() => host.closeModal(MODAL));
    host.openModal(MODAL);
  }
  function status(text, bad = false) {
    const s = el('account-status');
    if (s) { s.textContent = text; s.classList.toggle('error', bad); }
  }
  // Runs one step with its button disabled, and shows what went wrong.
  function step(id, busy, fn) {
    el(id).onclick = async () => {
      el(id).disabled = true;
      status(busy);
      try { await fn(); } catch (e) { status(e.message, true); }
      if (el(id)) el(id).disabled = false;
    };
  }
  const workerField = () => `
    <label for="account-worker">Worker address</label>
    <input id="account-worker" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false"
      placeholder="https://your-worker.workers.dev" value="${escapeHtml(host.account().workerUrl)}">
    <p class="hint">Saved in this browser only.</p>`;

  function showSetup() {
    screen('Sync your calendar', `
      <p>Do you already use this calendar on another device?</p>
      <button type="button" class="primary wide" id="account-existing">Yes, load my account</button>
      <button type="button" class="quiet wide" id="account-new">No, create an account</button>
      <p class="hint">Without an account, everything stays in this browser. Entries already here come with you.</p>`);
    el('account-existing').onclick = showLoad;
    el('account-new').onclick = showCreate;
  }

  function showCreate() {
    screen('Create an account', `${workerField()}
      <button type="button" class="primary wide" id="account-token">Use a token</button>
      <button type="button" class="quiet wide" id="account-google">Use Google</button>`, showSetup);
    step('account-token', 'Connecting…', async () => {
      const { url } = await connect(el('account-worker').value);
      const account = { authMethod: 'token', userToken: newToken(), workerUrl: url, linkedGoogle: null };
      const r = await register(account);
      if (!r.ok) throw new Error(failure(r));
      host.closeModal(MODAL);
      host.onSignedIn(account);
    });
    step('account-google', 'Connecting…', async () => {
      const w = await connect(el('account-worker').value);
      await showGoogle('Sign in with Google', w, showCreate);
    });
  }

  function showLoad() {
    screen('Load your account', `${workerField()}
      <label for="account-token-input">Token from your other device</label>
      <input id="account-token-input" class="mono" autocomplete="off" autocapitalize="off" spellcheck="false">
      <button type="button" class="primary wide" id="account-token">Load with token</button>
      <button type="button" class="quiet wide" id="account-google">Sign in with Google</button>`, showSetup);
    step('account-token', 'Looking for your account…', async () => {
      const userToken = el('account-token-input').value.trim();
      if (!validToken(userToken)) throw new Error('That doesn’t look like a full token. Copy it from Settings on your other device.');
      const { url } = await connect(el('account-worker').value);
      const account = { authMethod: 'token', userToken, workerUrl: url, linkedGoogle: null };
      const r = await profile(account, 'GET');
      if (r.status === 410) throw new Error('This account has moved to Google. Use Sign in with Google.');
      if (r.status === 401) throw new Error('No account was found for that token on this Worker.');
      // 404: registered, but the first device hasn't synced yet. That's fine.
      if (!r.ok && r.status !== 404) throw new Error(failure(r));
      host.closeModal(MODAL);
      host.onSignedIn(account);
    });
    step('account-google', 'Connecting…', async () => {
      const w = await connect(el('account-worker').value);
      await showGoogle('Sign in with Google', w, showLoad);
    });
  }

  async function showGoogle(title, { url, googleClientId }, back, { intro = '', onToken } = {}) {
    if (!googleClientId) throw new Error('This Worker has no GOOGLE_CLIENT_ID, so Google sign-in is off. Use a token instead.');
    screen(title, `<p>${escapeHtml(intro || 'Continue with the Google account you want this calendar tied to.')}</p><div id="google-button"></div>`, back);
    try {
      await googleButton(el('google-button'), googleClientId, async idToken => {
        status('Signing in…');
        try { await (onToken || (t => finishGoogle(url, t)))(idToken); } catch (e) { status(e.message, true); }
      });
    } catch (e) { status(e.message, true); }
  }

  // Signing back in after "sign out on all devices", or after this token account
  // was moved to Google elsewhere. Entries on this device are left alone.
  async function showReauth() {
    const a = host.account();
    const expected = a.userToken.startsWith('google:') ? a.userToken : '';
    screen('Sign in again', '<p>Your entries are safe on this device. Sign in with Google to start syncing again.</p>');
    try {
      const w = await connect(a.workerUrl);
      await showGoogle('Sign in again', w, null, {
        intro: 'Your entries are safe on this device. Sign in with Google to start syncing again.',
        onToken: t => finishGoogle(w.url, t, expected),
      });
    } catch (e) { status(e.message, true); }
  }

  // Token → Google. One way: the token stops working afterwards.
  async function showUpgrade() {
    const a = { ...host.account() };
    const intro = 'This moves your account to Google sign-in for good. Your token stops working, and your other devices will be asked to sign in with Google. Your passphrase stays the same.';
    screen('Move to Google sign-in', `<p>${intro}</p>`);
    try {
      const w = await connect(a.workerUrl);
      await showGoogle('Move to Google sign-in', w, null, {
        intro,
        onToken: async idToken => {
          const r = await request(w.url, 'POST', '/auth/migrate', { account: a, body: { idToken, id: await accountId(a) } });
          if (!r.ok) throw new Error(failure(r));
          signedInWithGoogle(w.url, r.data);
        },
      });
    } catch (e) { status(e.message, true); }
  }

  return {
    init(h) { host = h; },
    connect, profile, notify, register, revokeEverywhere, setGoogleKey, getGoogleKey,
    showSetup, showReauth, showUpgrade,
  };
})();
