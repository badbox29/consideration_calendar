'use strict';
/*
 * Calendar, contacts, reminders screen, local storage, encryption and sync.
 *
 * App.data is this device's copy, mirrored in localStorage:
 *   authMethod, userToken, workerUrl, linkedGoogle   account; never synced
 *   items       { [id]: { id, type: 'check' | 'x', day, at, comment, person, updatedAt } }
 *   contacts    { [id]: { id, name, relationship, style, nudge, every, updatedAt } }
 *   checkins    { [id]: { id, person, day, at, comment, updatedAt } }, the person reaching out
 *   reminders   { [id]: { id, person, type, label, month, day, year, notice, updatedAt } }, see reminders.js
 *   prefs       { [id]: { id, on, …, updatedAt } }, settings that follow the account
 *   tombstones  { [id]: deletedAt }, so that deletions reach other devices
 * "person" is a contact's id, or '' if none was given. It may name a contact
 * that has since been deleted, which counts as none.
 *
 * Every sync pulls and merges before it pushes, so a device that has been
 * asleep can't write old entries over newer ones.
 */
{
  // Keys share one prefix because other apps may live on the same web address.
  const DATA_KEY  = 'consideration_data_3';
  const OLD_KEYS  = ['consideration_data_2', 'consideration_data'];   // versions 2 and 1
  const DEK_KEY   = 'consideration_data_key';
  const DIRTY_KEY = 'consideration_unsynced';
  const REG_KEY   = 'consideration_registered';

  const APP_VERSION    = '3.1';                    // shown in Settings
  const DATA_VERSION   = 4;                        // raise when older apps would lose newer data
  const E2E_FORMAT     = 'consideration-e2e-v1';   // must match worker.js
  const PBKDF2_ITER    = 600_000;
  const MIN_PASSPHRASE = 10;
  const SYNC_EVERY_MS  = 60_000;
  const PUSH_DELAY_MS  = 1500;
  const TOMBSTONE_DAYS = 180;
  const MAX_COMMENT    = 2000;

  const SAVE_ERROR = 'This browser refused to save that, so it was not recorded.';
  const TYPES = {
    check: { title: 'Someone asked how you were', prompt: 'What did they say?' },
    x: { title: 'Someone just wanted something', prompt: 'What did they want?' },
  };
  const STYLES = { warm: 'Warm', even: 'Even', reserved: 'Reserved', distant: 'Distant' };

  const $ = id => document.getElementById(id);
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const ls = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
    remove(k) { try { localStorage.removeItem(k); } catch {} },
  };

  const guestData = () => ({ authMethod: 'guest', userToken: '', workerUrl: '', linkedGoogle: null, items: {}, contacts: {}, checkins: {}, reminders: {}, prefs: {}, tombstones: {} });
  const App = {
    data: guestData(),
    sync: 'idle',        // idle | busy | ok | offline | failed | locked | signed-out
    syncError: '',
    running: null,       // the sync in progress
    again: false,        // another was asked for meanwhile
    pushTimer: 0,
    lock: null,          // { mode: 'set' | 'enter', remote } while sync waits for a passphrase
    lockDismissed: false,
    notify: { state: '', error: '' },   // what the Worker last said about notifications
    replaceKeyId: null,  // "forgot it": the synced copy that may be overwritten
  };
  const isGuest  = () => App.data.authMethod === 'guest';
  const isGoogle = () => App.data.authMethod === 'google';

  // ── Dates: always the local calendar day ────────────────────────
  const firstOfMonth = d => new Date(d.getFullYear(), d.getMonth(), 1);
  const dayKey = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  const today = () => dayKey(new Date());
  function fromKey(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  const format = (d, options) => d.toLocaleDateString(undefined, options);
  const shortDay = key => format(fromKey(key), { month: 'short', day: 'numeric' });
  const dayName = key => (key === today() ? 'Today' : format(fromKey(key), { weekday: 'long', month: 'long', day: 'numeric' }));

  // ── Merging ─────────────────────────────────────────────────────
  // Each collection has a function that rebuilds a record field by field, so
  // malformed data is dropped and every device writes a record the same way.
  const text = (v, max) => String(v ?? '').slice(0, max);
  const isRecord = r => isObj(r) && typeof r.id === 'string' && Number.isFinite(r.updatedAt);
  const isDay    = v => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);
  const isDated  = r => isRecord(r) && isDay(r.day) && !Number.isNaN(Date.parse(r.at));
  const CLEAN = {
    items: r => (isDated(r) && Object.hasOwn(TYPES, r.type)
      ? { id: r.id, type: r.type, day: r.day, at: r.at, comment: text(r.comment, MAX_COMMENT), person: text(r.person, 64), updatedAt: r.updatedAt } : null),
    contacts: r => (isRecord(r) && text(r.name, 80).trim()
      ? { id: r.id, name: text(r.name, 80).trim(), relationship: text(r.relationship, 60).trim(), style: Object.hasOwn(STYLES, r.style) ? r.style : '',
        nudge: isDay(r.nudge) ? r.nudge : '', every: Object.hasOwn(Reminders.PERIODS, r.every) ? Number(r.every) : 0, updatedAt: r.updatedAt } : null),
    checkins: r => (isDated(r) && r.person
      ? { id: r.id, person: text(r.person, 64), day: r.day, at: r.at, comment: text(r.comment, MAX_COMMENT), updatedAt: r.updatedAt } : null),
    reminders: r => (isRecord(r) && r.person && Object.hasOwn(Reminders.TYPES, r.type) && [r.month, r.day, r.year].every(Number.isInteger) && Reminders.valid(r)
      ? { id: r.id, person: text(r.person, 64), type: r.type, label: text(r.label, 80).trim(), month: r.month, day: r.day, year: r.year, notice: Object.hasOwn(Reminders.NOTICES, r.notice) ? Number(r.notice) : 0, updatedAt: r.updatedAt } : null),
    prefs: r => (isRecord(r) ? { id: r.id, on: r.on === true, ...PREF_FIELDS[r.id]?.(r), updatedAt: r.updatedAt } : null),
  };
  // What a setting holds besides on or off.
  const PREF_FIELDS = {
    nudges: r => ({ days: Object.hasOwn(Reminders.PERIODS, r.days) ? Number(r.days) : 30 }),
    seen: r => ({ keys: (Array.isArray(r.keys) ? r.keys : []).slice(-300).map(k => text(k, 120)) }),
    notify: r => ({ time: text(r.time, 5), tz: text(r.tz, 60), server: text(r.server, 300), topic: text(r.topic, 64), token: text(r.token, 200), url: text(r.url, 300) }),
  };
  const COLLECTIONS = Object.keys(CLEAN);

  // The latest edit of a record wins. A deletion wins over anything older than it.
  function merge(a, b) {
    const oldest = Date.now() - TOMBSTONE_DAYS * 864e5;
    const tombstones = {}, out = { tombstones };
    for (const side of [a, b]) {
      for (const [id, t] of Object.entries(side.tombstones ?? {})) {
        if (t > oldest && t > (tombstones[id] ?? 0)) tombstones[id] = t;
      }
    }
    for (const name of COLLECTIONS) {
      const merged = out[name] = {};
      for (const side of [a, b]) {
        for (const raw of Object.values(side[name] ?? {})) {
          const r = CLEAN[name](raw), have = r && merged[r.id];
          if (!r) continue;
          if (!have || r.updatedAt > have.updatedAt
            || (r.updatedAt === have.updatedAt && JSON.stringify(r) > JSON.stringify(have))) merged[r.id] = r;
        }
      }
      for (const id of Object.keys(merged)) {
        if ((tombstones[id] ?? 0) >= merged[id].updatedAt) delete merged[id];
        else delete tombstones[id];
      }
    }
    return out;
  }
  const synced = d => Object.fromEntries([...COLLECTIONS, 'tombstones'].map(name => [name, d[name] ?? {}]));
  const fingerprint = d => JSON.stringify(Object.values(synced(d)).map(o => Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1))));

  // ── Saving on this device ───────────────────────────────────────
  const save = () => ls.set(DATA_KEY, App.data);
  const sameAccount = d => isObj(d) && d.authMethod === App.data.authMethod && d.userToken === App.data.userToken;

  // Every edit goes through here. Resolves the edit against what other tabs
  // saved, and undoes it if this browser can't store it.
  function commit(edit) {
    const before = synced(App.data);
    const stored = ls.get(DATA_KEY);
    Object.assign(App.data, merge(before, sameAccount(stored) ? stored : {}));
    edit(App.data);
    if (!save()) { Object.assign(App.data, before); return false; }
    markUnsynced();
    render();
    scheduleSync();
    return true;
  }
  // Used inside commit(), so that several changes are saved or undone together.
  function put(d, name, record) {
    const last = Math.max(d[name][record.id]?.updatedAt ?? 0, d.tombstones[record.id] ?? 0);
    d[name][record.id] = { ...record, updatedAt: Math.max(Date.now(), last + 1) };
    delete d.tombstones[record.id];
  }
  function drop(d, name, id) {
    d.tombstones[id] = Math.max(Date.now(), d[name][id]?.updatedAt ?? 0);
    delete d[name][id];
  }

  // Survives closing the page. The number lets a push clear the flag only if
  // nothing changed while it was on its way.
  const unsynced = () => ls.get(DIRTY_KEY) ?? 0;
  const markUnsynced = () => ls.set(DIRTY_KEY, unsynced() + 1);

  // ── Encryption ──────────────────────────────────────────────────
  // Entries are sealed here with a random 256-bit data key (AES-GCM). The data
  // key is itself sealed with a key made from the passphrase, and that sealed
  // copy travels with the data so another device can open it. The passphrase is
  // never stored or sent. This device keeps the data key, so it asks only once.
  const te = new TextEncoder(), td = new TextDecoder();
  const random = n => crypto.getRandomValues(new Uint8Array(n));
  const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  function toB64(buf) {
    let s = '';
    for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
    return btoa(s);
  }
  const getDek = () => { const d = ls.get(DEK_KEY); return d?.key && d.keyId ? d : null; };

  async function passphraseKey(pass, salt, iterations) {
    const material = await crypto.subtle.importKey('raw', te.encode(pass.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  const wrapAad = keyId => te.encode(`${E2E_FORMAT}:key:${keyId}`);
  const dataAad = keyId => te.encode(`${E2E_FORMAT}:data:${keyId}`);

  async function wrapKey(raw, keyId, pass) {
    const salt = random(16), iv = random(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: wrapAad(keyId) }, await passphraseKey(pass, salt, PBKDF2_ITER), raw);
    return { kdf: { name: 'PBKDF2-SHA256', iter: PBKDF2_ITER, salt: toB64(salt) }, wrap: { iv: toB64(iv), ct: toB64(ct) }, wrapAt: Date.now() };
  }
  async function unwrapKey(env, pass) {
    const key = await passphraseKey(pass, fromB64(env.kdf.salt), env.kdf.iter);
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.wrap.iv), additionalData: wrapAad(env.keyId) }, key, fromB64(env.wrap.ct));
  }
  const importDek = dek => crypto.subtle.importKey('raw', fromB64(dek.key), 'AES-GCM', false, ['encrypt', 'decrypt']);

  // Version 1 pages don't check the data version. One that was still open would
  // drop the contacts and every name, then upload what was left. This entry
  // makes version 1 fail while reading, before it uploads: it calls String() on
  // the comment, which throws. Later versions check "v" first, and stop there.
  const V1_GUARD = 'stop-version-1';
  const guard = { id: V1_GUARD, type: 'check', day: '2000-01-01', at: '2000-01-01T00:00:00.000Z', comment: { toString: null, valueOf: null }, updatedAt: 1 };

  async function seal(d, dek) {
    const iv = random(12), data = synced(d);
    data.items = { ...data.items, [V1_GUARD]: guard };
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: dataAad(dek.keyId) }, await importDek(dek), te.encode(JSON.stringify({ v: DATA_VERSION, ...data })));
    return { format: E2E_FORMAT, keyId: dek.keyId, wrapAt: dek.wrapAt, kdf: dek.kdf, wrap: dek.wrap, data: { iv: toB64(iv), ct: toB64(ct) } };
  }
  async function unseal(env, dek) {
    const data = JSON.parse(td.decode(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64(env.data.iv), additionalData: dataAad(env.keyId) }, await importDek(dek), fromB64(env.data.ct))));
    delete data.items?.[V1_GUARD];
    return data;
  }

  // ── Sync ────────────────────────────────────────────────────────
  // One at a time. A request made during a sync runs once more afterwards.
  function syncNow() {
    if (isGuest() || !App.data.workerUrl) return Promise.resolve(false);
    // Signed out, or moved to Google elsewhere: there is nothing to sign with.
    if (isGoogle() && !(App.data.userToken.startsWith('google:') && Auth.getGoogleKey())) { setSync('signed-out'); return Promise.resolve(false); }
    if (App.running) { App.again = true; return App.running; }
    if (App.sync !== 'locked' && App.sync !== 'signed-out') setSync('busy');
    App.running = syncOnce()
      .catch(e => { console.error('Sync failed:', e); setSync('failed', 'Something went wrong while syncing.'); return false; })
      .finally(() => {
        App.running = null;
        if (App.again) { App.again = false; scheduleSync(); }
      });
    return App.running;
  }

  async function syncOnce() {
    const account = { ...App.data }, seq = unsynced();
    // The account may be removed or switched while a request is on its way.
    const current = () => sameAccount(account);

    if (!isGoogle() && ls.get(REG_KEY) !== account.userToken) {
      const r = await Auth.register(account);
      if (!current()) return false;
      if (!r.ok) return syncFailed(r);
      ls.set(REG_KEY, account.userToken);
    }

    const pulled = await Auth.profile(account, 'GET');
    if (!current()) return false;
    if (!pulled.ok && pulled.status !== 404) return syncFailed(pulled);
    const remote = pulled.ok ? pulled.data.value : null;
    // Only ever trust an encrypted copy, whatever the Worker answers.
    if (remote && remote.format !== E2E_FORMAT) return syncFailed({ status: 200, data: { error: 'The Worker returned data this app can’t read.' } });

    let dek = getDek(), mustPush = !remote;
    if (remote && dek?.keyId !== remote.keyId) {
      if (!dek || App.replaceKeyId !== remote.keyId) return needPassphrase('enter', remote);
      mustPush = true;   // "Forgot it?" chose to replace this copy
    } else if (remote) {
      let theirs;
      try { theirs = await unseal(remote, dek); } catch { return syncFailed({ status: 200, data: { error: 'The synced copy is damaged or was changed. Nothing here was touched.' } }); }
      if (!current()) return false;
      if (theirs.v > DATA_VERSION) return syncFailed({ status: 200, data: { error: 'Another device uses a newer version of this app. Reload this page to update.' } });
      // The passphrase was changed on another device.
      if (remote.wrapAt > dek.wrapAt) {
        dek = { ...dek, kdf: remote.kdf, wrap: remote.wrap, wrapAt: remote.wrapAt };
        ls.set(DEK_KEY, dek);
      }
      const before = fingerprint(App.data);
      Object.assign(App.data, merge(App.data, theirs));
      if (fingerprint(App.data) !== before) { save(); render(); }
      // Compared with what the Worker holds, so anything it lost is sent again.
      // A copy from an older version is replaced, which adds the guard above.
      mustPush = theirs.v !== DATA_VERSION || dek.wrapAt > remote.wrapAt || fingerprint(App.data) !== fingerprint(theirs);
    }
    if (!dek) return needPassphrase('set');

    if (mustPush) {
      const pushed = await Auth.profile(account, 'PUT', await seal(App.data, dek));
      if (!current()) return false;
      if (!pushed.ok) return syncFailed(pushed);
      App.replaceKeyId = null;
    }
    await syncNotify(account, pulled.data.notify);
    if (!current()) return false;
    if (unsynced() === seq) ls.remove(DIRTY_KEY); else App.again = true;
    App.lock = null;
    setSync('ok');
    return true;
  }

  // ── Notifications ───────────────────────────────────────────────
  // The Worker can't read the reminders, so it gets only the days to notify on.
  // Every sync compares its copy with the merged data, so a check-in or an edit
  // on any device moves the days, and an out-of-date device can't undo that.
  async function syncNotify(account, theirs) {
    const { on, time, tz, server, topic, token, url } = App.data.prefs.notify ?? {};
    if (!on) {
      if (theirs?.rev) await Auth.notify(account, 'DELETE', 'notify');
      App.notify = { state: '', error: '' };
      return;
    }
    // "Today" is in the chosen timezone, so that all devices agree on the days.
    const wanted = { time, tz, server, topic, token, url, dates: Reminders.sendDays(App.data, Reminders.todayIn(tz), usualPeriod()) };
    const rev = [...new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(JSON.stringify(wanted))))].map(b => b.toString(16).padStart(2, '0')).join('');
    if (theirs?.rev !== rev) {
      const saved = await Auth.notify(account, 'PUT', 'notify', { ...wanted, rev });
      if (!saved.ok) {
        const old = saved.status === 404 && !theirs;
        App.notify = { state: 'failed', error: old ? 'Your Worker needs the new worker.js before it can send notifications.' : saved.data?.error || 'Your Worker couldn’t be reached to update notifications.' };
        return;
      }
    }
    App.notify = { state: 'on', error: theirs?.error ? `The last notification failed. ${theirs.error}.` : '' };
  }

  function syncFailed({ status, data }) {
    if (status === 410) {   // moved to Google on another device
      App.data.authMethod = 'google';
      App.data.linkedGoogle = null;
      save();
      setSync('signed-out');
    } else if (status === 401) {
      ls.remove(REG_KEY);   // a token account registers again next time
      if (isGoogle()) { Auth.setGoogleKey(''); setSync('signed-out'); } else setSync('failed', 'The Worker did not accept this account.');
    } else if (status === 0) setSync('offline');
    else setSync('failed', data?.error || `The Worker answered with an error (HTTP ${status}).`);
    return false;
  }

  // Nothing is uploaded until this device has the data key.
  function needPassphrase(mode, remote = null) {
    App.lock = { mode, remote };
    setSync('locked');
    // Never interrupt someone who is typing in another dialog.
    if (!App.lockDismissed && !document.querySelector('dialog[open]')) openPassphrase(mode);
    return false;
  }

  function scheduleSync() {
    clearTimeout(App.pushTimer);
    if (!isGuest()) App.pushTimer = setTimeout(syncNow, PUSH_DELAY_MS);
  }

  function setSync(state, error = '') {
    App.sync = state;
    App.syncError = error;
    renderSync();
  }

  function renderSync() {
    const text = { idle: 'Sync now', busy: 'Syncing…', ok: 'Synced', offline: 'Offline, will retry', failed: 'Not synced', locked: 'Sync paused', 'signed-out': 'Signed out' };
    $('sync-state').textContent = isGuest() ? 'On this device only' : text[App.sync];
    const banner = isGuest() ? null : {
      failed: [`Your entries are safe here but not syncing. ${App.syncError}`, 'Try again'],
      locked: App.lock?.mode === 'enter' ? ['Enter your passphrase to sync this device.', 'Enter passphrase'] : ['Choose a passphrase to start syncing.', 'Choose passphrase'],
      'signed-out': ['Sign in with Google to keep syncing. Your entries are safe here.', 'Sign in'],
    }[App.sync];
    $('banner').hidden = !banner;
    if (banner) [$('banner-text').textContent, $('banner-button').textContent] = banner;
  }

  // ── DOM helpers. Comments only ever go in as text, never as HTML. ─
  function el(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }
  function icon(type) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg'), use = document.createElementNS(ns, 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#' + type);
    svg.append(use);
    return svg;
  }
  function openModal(id) { if (!$(id).open) $(id).showModal(); }
  function closeModal(id) { $(id).close(); }

  let toastTimer, toastUndo;
  function toast(text, undo = null) {
    clearTimeout(toastTimer);
    toastUndo = undo;
    $('toast-text').textContent = text;
    $('toast-undo').hidden = !undo;
    $('toast').hidePopover();
    $('toast').showPopover();   // reopening puts it above any dialog
    toastTimer = setTimeout(() => $('toast').hidePopover(), undo ? 7000 : 4000);
  }

  function confirmFirst(title, text, action) {
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-ok').textContent = action;
    openModal('modal-confirm');
    return new Promise(resolve => {
      const done = yes => { $('modal-confirm').onclose = null; closeModal('modal-confirm'); resolve(yes); };
      $('confirm-ok').onclick = () => done(true);
      $('confirm-cancel').onclick = () => done(false);
      $('modal-confirm').onclose = () => done(false);   // Escape
    });
  }

  // ── Calendar ────────────────────────────────────────────────────
  let selected = today();             // the day whose entries show, and that the buttons add to
  let view = firstOfMonth(new Date());
  let yearly = false;
  let renderedDay = today();
  let draft = null;                   // see openWrite(); set while the comment screen is open
  let closing = false;

  const entries = () => Object.values(App.data.items);
  function countDays() {
    const days = {};
    for (const e of entries()) (days[e.day] ??= { check: 0, x: 0 })[e.type]++;
    return days;
  }
  // Off unless turned on in Settings. Off only hides check-ins; they stay saved and synced.
  const CHECKINS_PREF = 'show-checkins';
  const showsCheckins = () => App.data.prefs[CHECKINS_PREF]?.on === true;
  // The usual nudge period in days, or 0 while nudges are off. They count from
  // check-ins, so they need those turned on too.
  const usualPeriod = () => (showsCheckins() && App.data.prefs.nudges?.on ? App.data.prefs.nudges.days : 0);
  const kind = c => (c?.check && c.x ? 'both' : c?.check ? 'check' : c?.x ? 'x' : '');

  function render() {
    const now = today(), year = view.getFullYear(), month = view.getMonth();
    // Midnight passed with today selected: move on to the new day.
    if (renderedDay !== now) {
      if (selected === renderedDay && !draft) { selected = now; view = firstOfMonth(new Date()); renderedDay = now; return render(); }
      renderedDay = now;
    }
    const unit = yearly ? 'year' : 'month', focused = document.activeElement?.dataset?.day;
    $('title').replaceChildren(...(yearly ? [String(year)] : [format(view, { month: 'long' }) + ' ', el('small', { textContent: year })]));
    $('prev').setAttribute('aria-label', `Previous ${unit}`);
    $('next').setAttribute('aria-label', `Next ${unit}`);
    $('zoom').textContent = yearly ? 'Month' : 'Year';

    const prefix = dayKey(view).slice(0, yearly ? 5 : 8), counts = countDays();
    const total = { check: 0, x: 0 };
    for (const [day, c] of Object.entries(counts)) if (day.startsWith(prefix)) { total.check += c.check; total.x += c.x; }
    $('sum').replaceChildren(...(total.check + total.x
      ? [el('span', {}, el('i', { className: 'dot' }), `${total.check} asked about you`), el('span', {}, el('i', { className: 'dot x' }), `${total.x} just wanted something`)]
      : [`Nothing recorded this ${unit}`]));

    $('month').hidden = yearly;
    $('year').hidden = !yearly;
    if (yearly) renderYear(year, counts);
    else {
      const cells = Array.from({ length: view.getDay() }, () => el('span'));
      for (let d = 1, last = new Date(year, month + 1, 0).getDate(); d <= last; d++) {
        const key = dayKey(new Date(year, month, d));
        cells.push(dayTile(key, d, counts[key], now));
      }
      $('days').replaceChildren(...cells);
      if (focused) document.querySelector(`[data-day="${focused}"]`)?.focus({ preventScroll: true });
    }
    renderEntries(now);
    renderPeople();
    renderReminders();
    renderPeopleSettings();
  }

  function dayTile(key, number, count, now) {
    const type = kind(count);
    const tile = el('button', { type: 'button', className: `day ${type}${type ? ' full' : ''}${key === now ? ' now' : ''}`, disabled: key > now && !type });
    tile.dataset.day = key;
    tile.setAttribute('aria-pressed', key === selected);
    tile.setAttribute('aria-label', format(fromKey(key), { month: 'long', day: 'numeric' })
      + (type ? `: ${count.check} asked about you, ${count.x} just wanted something` : ''));
    for (const t of Object.keys(TYPES)) {
      if (!count?.[t]) continue;
      const part = el('span', { className: `part ${t}` }, icon(t));
      part.style.setProperty('--n', count[t]);   // its share of a split day
      if (type === 'both' || count[t] > 1) part.append(String(count[t]));
      tile.append(part);
    }
    tile.append(el('b', { textContent: number }));
    return tile;
  }

  function renderYear(year, counts) {
    $('year').replaceChildren(...Array.from({ length: 12 }, (_, m) => {
      const first = new Date(year, m, 1), grid = el('i');
      grid.setAttribute('aria-hidden', 'true');
      for (let i = first.getDay(); i > 0; i--) grid.append(el('u', { className: 'none' }));
      for (let d = 1, last = new Date(year, m + 1, 0).getDate(); d <= last; d++) {
        const c = counts[dayKey(new Date(year, m, d))], dot = el('u', { className: kind(c) });
        if (kind(c) === 'both') dot.style.setProperty('--p', `${100 * c.check / (c.check + c.x)}%`);
        grid.append(dot);
      }
      const button = el('button', { type: 'button' }, format(first, { month: 'short' }), grid);
      button.setAttribute('aria-label', format(first, { month: 'long', year: 'numeric' }));
      button.addEventListener('click', () => { view = first; yearly = false; render(); scrollTo(0, 0); });
      return button;
    }));
  }

  function renderEntries(now) {
    $('dayname').textContent = dayName(selected);
    $('other').hidden = selected === now;
    $('other').firstElementChild.textContent = `Adding to ${shortDay(selected)}`;
    const list = entries().filter(e => e.day === selected).sort((a, b) => a.at.localeCompare(b.at));
    $('list').replaceChildren(...(list.length ? list.map(entryRow) : [el('li', {
      className: 'soft',
      textContent: selected === now ? 'Nothing yet. Tap the check when someone asks how you are and means it. Tap the X when they only want something.' : 'Nothing recorded.',
    })]));
  }

  const contactOf = record => App.data.contacts[record.person] ?? null;

  // One entry or check-in. On a contact's page the name is replaced by the date.
  function recordRow(record, label, time = '') {
    const type = record.type ?? 'out';
    const words = el('div', {}, ...(label ? [el('strong', { textContent: label })] : []));
    if (record.comment || !label) words.append(el('p', { textContent: record.comment || 'No comment', className: record.comment ? '' : 'soft' }));
    const row = el('button', { type: 'button', title: 'Edit' }, el('i', { className: `dot ${type}` }), words, el('time', { textContent: time }));
    row.dataset.record = record.id;
    row.addEventListener('click', () => openWrite({ type, record, from: row }));
    return el('li', {}, row);
  }
  function entryRow(entry) {
    const at = new Date(entry.at);
    return recordRow(entry, contactOf(entry)?.name ?? '',
      dayKey(at) === entry.day ? at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : 'Added later');
  }

  function select(day) { selected = day; render(); }
  function step(n) {
    view = yearly ? new Date(view.getFullYear() + n, view.getMonth(), 1) : new Date(view.getFullYear(), view.getMonth() + n, 1);
    render();
  }

  $('days').addEventListener('click', e => {
    const tile = e.target.closest('.day');
    if (tile) select(tile.dataset.day);
  });
  $('back').addEventListener('click', () => { view = firstOfMonth(new Date()); yearly = false; select(today()); });
  $('prev').addEventListener('click', () => step(-1));
  $('next').addEventListener('click', () => step(1));
  $('zoom').addEventListener('click', () => { yearly = !yearly; render(); });

  // Swipe sideways to change months.
  let touch = null;
  const book = document.querySelector('.book');
  book.addEventListener('touchstart', e => { touch = e.touches.length === 1 ? e.touches[0] : null; }, { passive: true });
  book.addEventListener('touchend', e => {
    if (!touch) return;
    const dx = e.changedTouches[0].clientX - touch.clientX, dy = e.changedTouches[0].clientY - touch.clientY;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) { e.preventDefault(); step(dx < 0 ? 1 : -1); }
  });

  // ── Adding or editing an entry ──────────────────────────────────
  // The pressed shape grows into the page, then shrinks into its day.
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const PAGE = 'inset(0px 0px 0px 0px round 0px)';
  function outline(node, radius) {
    const r = node.getBoundingClientRect();
    return `inset(${Math.max(0, r.top)}px ${innerWidth - r.right}px ${Math.max(0, innerHeight - r.bottom)}px ${r.left}px round ${radius}px)`;
  }
  const isRound = type => type === 'check' && document.documentElement.dataset.checks !== 'square';
  const grow = (from, to, extra) => $('write').animate({ clipPath: [from, to] }, { duration: 340, easing: 'cubic-bezier(.3,.8,.3,1)', ...extra });

  // type: 'check', 'x', or 'out' for your own check-in on a contact.
  // record: the one being edited, or null for a new one.
  function openWrite({ type, record = null, person = record?.person ?? '', from }) {
    if (closing) return;
    const checkin = type === 'out', contact = App.data.contacts[person];
    draft = { type, record, name: checkin ? 'checkins' : 'items', day: record?.day ?? (checkin ? today() : selected), person: contact ? person : '' };
    $('write').className = type;
    $('ask').textContent = checkin ? `You checked in on ${contact?.name ?? 'someone'}` : TYPES[type].title;
    $('when').textContent = checkin ? '' : dayName(draft.day);
    $('who-field').hidden = checkin;
    $('date-field').hidden = $('date').disabled = !checkin;
    $('date').value = draft.day;
    $('date').max = today();
    $('comment-label').textContent = checkin ? 'How did it go?' : TYPES[type].prompt;
    $('who').value = contact?.name ?? '';
    $('comment').value = record?.comment ?? '';
    $('err').textContent = '';
    $('del').hidden = !record;
    renderWho();
    const start = outline(from, isRound(type) ? 95 : 14);
    $('write').showModal();
    (checkin || record ? $('comment') : $('who')).focus();
    if (!reducedMotion.matches) grow(start, PAGE);
  }

  // ── Who was it? ─────────────────────────────────────────────────
  // Typing finds contacts. A name that matches nobody becomes a new contact on OK.
  const fold = s => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  const contacts = () => Object.values(App.data.contacts).sort((a, b) => a.name.localeCompare(b.name));
  const named = name => contacts().filter(c => fold(c.name) === fold(name));

  function renderWho() {
    const typed = fold($('who').value), all = contacts();
    let options = [];
    if (draft.person) options = [];
    else if (typed) options = all.filter(c => fold(c.name).includes(typed)).sort((a, b) => fold(b.name).startsWith(typed) - fold(a.name).startsWith(typed));
    else {   // nothing typed yet: whoever came up most recently
      const last = {};
      for (const e of entries()) if (e.person && e.at > (last[e.person] ?? '')) last[e.person] = e.at;
      options = all.sort((a, b) => (last[b.id] ?? '').localeCompare(last[a.id] ?? ''));
    }
    $('who-options').replaceChildren(...options.slice(0, 8).map(c => {
      const twin = named(c.name).length > 1 && c.relationship;
      const b = el('button', { type: 'button', textContent: twin ? `${c.name}, ${c.relationship}` : c.name });
      b.addEventListener('click', () => { draft.person = c.id; $('who').value = c.name; $('err').textContent = ''; renderWho(); $('comment').focus(); });
      return b;
    }));
    $('who-options').hidden = !options.length;
    $('who-hint').textContent = typed && !draft.person && !named(typed).length ? 'New name. They’ll be added to your contacts.' : '';
  }
  $('who').addEventListener('input', () => { draft.person = ''; renderWho(); });
  $('who').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); $('comment').focus(); }
  });

  async function closeWrite() {
    const target = [...document.querySelectorAll(`[data-record="${draft.saved ?? draft.record?.id}"], [data-day="${draft.day}"]`)]
      .filter(n => n.offsetParent).sort((a, b) => ('day' in b.dataset) - ('day' in a.dataset))[0];
    closing = true;
    try {
      if (target && !reducedMotion.matches) {
        const shrink = grow(PAGE, outline(target, isRound(draft.type) ? 30 : 4), { fill: 'forwards' });
        await shrink.finished;
        $('write').close();
        shrink.cancel();
      }
    } catch { /* interrupted: just close */ }
    if ($('write').open) $('write').close();
    draft = null;
    closing = false;
  }

  const undoable = (message, undo) => toast(message, () => { if (!commit(undo)) toast(SAVE_ERROR); });

  $('entry-form').addEventListener('submit', e => {
    e.preventDefault();
    if (!draft || closing) return;   // a double tap on OK must not save twice
    const { type, name, record } = draft, comment = $('comment').value.trim();
    let { person, day } = draft, added = null;
    if (name === 'checkins') {
      day = $('date').value;
      if (!day || day > today()) { $('err').textContent = 'Choose today or an earlier day.'; return; }
    } else if (!person && $('who').value.trim()) {
      const matches = named($('who').value);
      if (matches.length > 1) { $('err').textContent = 'You have more than one contact with that name. Tap the one you mean.'; return; }
      if (!matches.length) added = { id: crypto.randomUUID(), name: $('who').value.trim().replace(/\s+/g, ' '), relationship: '', style: '' };
      person = (matches[0] ?? added).id;
    }
    const id = record?.id ?? crypto.randomUUID();
    const base = App.data[name][id] ?? record ?? { id, at: new Date().toISOString(), ...(name === 'items' && { type }) };
    const ok = commit(d => {
      if (added) put(d, 'contacts', added);
      put(d, name, { ...base, day, person, comment });
    });
    if (!ok) { $('err').textContent = SAVE_ERROR; return; }
    draft.saved = id;
    if (name === 'items' && !record) { view = firstOfMonth(fromKey(day)); yearly = false; render(); }
    closeWrite();
    if (record) return;
    undoable(name === 'checkins' ? 'Check-in added' : day === today() ? 'Added to today' : `Added to ${shortDay(day)}`, d => {
      drop(d, name, id);
      // Take back a contact this created, unless it has been used since.
      if (added && d.contacts[added.id] && ![...Object.values(d.items), ...Object.values(d.checkins)].some(r => r.person === added.id)) drop(d, 'contacts', added.id);
    });
  });
  $('del').addEventListener('click', () => {
    if (!draft?.record || closing) return;
    const { name } = draft, record = App.data[name][draft.record.id] ?? draft.record;
    if (!commit(d => drop(d, name, record.id))) { $('err').textContent = SAVE_ERROR; return; }
    closeWrite();
    undoable('Deleted', d => put(d, name, record));
  });
  $('cancel').addEventListener('click', () => { if (!closing) closeWrite(); });
  $('write').addEventListener('cancel', e => { e.preventDefault(); if (!closing) closeWrite(); });
  $('comment').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('entry-form').requestSubmit();
  });

  // ── Contacts ────────────────────────────────────────────────────
  let page = 'calendar';     // calendar | contacts | contact | reminders
  let openContact = '';      // id of the contact whose page is open
  let editing = null;        // the contact in the dialog, or null for a new one

  // Views are addresses (#contacts, #contact-…), so the back button works.
  function route() {
    const hash = location.hash.slice(1);
    openContact = hash.startsWith('contact-') ? hash.slice(8) : '';
    page = openContact ? 'contact' : ['contacts', 'reminders'].includes(hash) ? hash : 'calendar';
    if (page === 'contact' && !App.data.contacts[openContact]) { location.replace('#contacts'); return; }
    for (const p of ['calendar', 'contacts', 'contact', 'reminders']) $(`view-${p}`).hidden = $(`head-${p}`).hidden = p !== page;
    for (const t of ['calendar', 'contacts']) {
      if (t === 'calendar' ? page === t : page.startsWith('contact')) $(`tab-${t}`).setAttribute('aria-current', 'page');
      else $(`tab-${t}`).removeAttribute('aria-current');
    }
    if (page === 'reminders') $('open-reminders').setAttribute('aria-current', 'page');
    else $('open-reminders').removeAttribute('aria-current');
    renderPeople();
    renderReminders();
    scrollTo(0, 0);
  }
  addEventListener('hashchange', route);

  const about = c => [c.relationship, c.style && `Usually ${STYLES[c.style].toLowerCase()}`].filter(Boolean).join(' · ');
  const tally = (type, n) => el('span', {}, el('i', { className: `dot ${type}` }), String(n));

  function renderPeople() {
    if (page === 'contact') {
      if (!App.data.contacts[openContact]) { location.replace('#contacts'); return; }   // deleted here or elsewhere
      renderContact(App.data.contacts[openContact]);
    }
    if (page !== 'contacts') return;
    const counts = {};
    for (const e of entries()) if (e.person) (counts[e.person] ??= { check: 0, x: 0 })[e.type]++;
    const list = contacts();
    $('people').replaceChildren(...(list.length ? list.map(c => {
      const n = counts[c.id] ?? { check: 0, x: 0 };
      const row = el('a', { href: `#contact-${c.id}` },
        el('span', {}, el('strong', { textContent: c.name }), el('span', { className: 'soft', textContent: about(c) })),
        el('span', { className: 'tally' }, tally('check', n.check), tally('x', n.x)));
      row.setAttribute('aria-label', `${c.name}. ${about(c)}. ${n.check} asked about you, ${n.x} just wanted something`);
      return el('li', {}, row);
    }) : [el('li', { className: 'soft', textContent: 'No contacts yet. Add someone with + New, or type a name when you tap the check or X.' })]));
  }

  function renderContact(c) {
    const mine = entries().filter(e => e.person === c.id), shown = showsCheckins();
    const out = shown ? Object.values(App.data.checkins).filter(r => r.person === c.id) : [];
    $('check-in').hidden = !shown;
    $('contact-name').textContent = c.name;
    $('contact-about').textContent = about(c);
    const dates = remindersOf(c.id).map(r => {
      const next = Reminders.next(r, today());
      return el('li', {}, [Reminders.title(r, c.name), format(fromKey(next), { month: 'long', day: 'numeric' }), Reminders.age(r, next).toLowerCase()].filter(Boolean).join(' · '));
    });
    const n = usualPeriod() && Reminders.nudge(c, App.data.checkins, usualPeriod());
    if (n) dates.push(el('li', {}, `Nudge after ${Reminders.PERIODS[n.every]} without a check-in`));
    $('contact-dates').replaceChildren(...dates);
    $('contact-dates').hidden = !dates.length;
    const figure = (type, n, label) => el('div', {}, el('b', {}, el('i', { className: `dot ${type}` }), String(n)), label);
    $('figures').replaceChildren(
      figure('check', mine.filter(e => e.type === 'check').length, 'asked about you'),
      figure('x', mine.filter(e => e.type === 'x').length, 'just wanted something'),
      ...(shown ? [figure('out', out.length, 'you checked in')] : []));
    const history = [...mine, ...out].sort((a, b) => b.day.localeCompare(a.day) || b.at.localeCompare(a.at));
    const thisYear = String(new Date().getFullYear());
    const label = day => (day === today() ? 'Today' : format(fromKey(day), { month: 'short', day: 'numeric', ...(day.startsWith(thisYear) ? {} : { year: 'numeric' }) }));
    $('history').replaceChildren(...(history.length ? history.map(r => recordRow(r, label(r.day)))
      : [el('li', { className: 'soft', textContent: 'Nothing recorded with them yet.' })]));
  }

  const remindersOf = id => Object.values(App.data.reminders).filter(r => r.person === id)
    .sort((a, b) => a.month - b.month || a.day - b.day);
  function periodOptions() { return Object.entries(Reminders.PERIODS).map(([days, name]) => new Option(name, days)); }

  // One reminder in the contact dialog. Fixed rows are offered to everyone and
  // are ignored while empty; the others have a type to choose and can be removed.
  function reminderRow(r, fixed = false) {
    const field = (tag, name, label, ...children) => {
      const node = el(tag, { name }, ...children);
      node.setAttribute('aria-label', label);
      return node;
    };
    const months = Array.from({ length: 12 }, (_, m) => new Option(format(new Date(2024, m, 1), { month: 'short' }), m + 1));
    const month = field('select', 'month', 'Month', new Option('Month', ''), ...months);
    const day = field('select', 'day', 'Day', new Option('Day', ''), ...Array.from({ length: 31 }, (_, d) => new Option(d + 1, d + 1)));
    const year = field('input', 'year', 'Year, optional');
    Object.assign(year, { inputMode: 'numeric', maxLength: 4, placeholder: 'Year', autocomplete: 'off' });
    const notice = field('select', 'notice', 'Advance notice', ...Object.entries(Reminders.NOTICES).map(([days, name]) => new Option(name, days)));
    const type = field('select', 'type', 'Type of reminder', ...Object.entries(Reminders.TYPES).map(([id, name]) => new Option(name, id)));
    const label = field('input', 'label', 'Reason');
    Object.assign(label, { maxLength: 80, placeholder: 'What’s the occasion?', autocomplete: 'off' });
    const remove = el('button', { type: 'button', className: 'link', textContent: 'Remove' });
    const row = el('fieldset', { className: 'reminder' },
      fixed ? el('legend', { textContent: Reminders.TYPES[r.type] }) : el('div', { className: 'field-row' }, type, remove),
      label, el('div', { className: 'when' }, month, day, year), notice, el('p', { className: 'hint', textContent: 'In years without a February 29, this falls on February 28.' }));
    row.dataset.id = r.id ?? '';
    row.dataset.type = r.type;
    if (!fixed) row.setAttribute('aria-label', 'Reminder');
    type.value = r.type;
    label.value = r.label ?? '';
    month.value = r.month ?? '';
    day.value = r.day ?? '';
    year.value = r.year || '';
    notice.value = r.notice ?? 0;
    const show = () => {
      label.hidden = type.value !== 'custom';
      notice.hidden = fixed && !month.value && !day.value;
      row.lastChild.hidden = !(month.value === '2' && day.value === '29');
    };
    row.addEventListener('change', show);
    remove.addEventListener('click', () => { row.remove(); $('c-add-reminder').focus(); });
    show();
    return row;
  }

  // The reminders in the dialog, or throws a message to show.
  function readReminders(person) {
    return [...$('c-reminders').children].flatMap(row => {
      const [type, label, month, day, year, notice] = ['type', 'label', 'month', 'day', 'year', 'notice']
        .map(name => row.querySelector(`[name=${name}]`)?.value.trim());
      const fixed = row.querySelector('legend');
      if (fixed && !month && !day && !year) return [];
      const kind = fixed ? row.dataset.type : type;
      const name = Reminders.TYPES[kind].toLowerCase();
      if (kind === 'custom' && !label) throw new Error('Say what the custom reminder is for, or remove it.');
      if (!month || !day) throw new Error(`Choose a month and a day for the ${kind === 'custom' ? `“${label}” reminder` : name}.`);
      if (year && (!/^\d{4}$/.test(year) || Number(year) < 1800 || Number(year) > new Date().getFullYear())) throw new Error(`Enter the ${name} year as four digits, up to this year, or leave it empty.`);
      const r = { id: row.dataset.id || crypto.randomUUID(), person, type: kind, label: kind === 'custom' ? label : '', month: Number(month), day: Number(day), year: Number(year || 0), notice: Number(notice) };
      if (!Reminders.valid(r)) throw new Error(`There is no ${format(new Date(2024, r.month - 1, 1), { month: 'long' })} ${r.day}${r.year ? ` in ${r.year}` : ''}.`);
      return [r];
    });
  }

  function editContact(contact) {
    editing = contact;
    $('contact-title').textContent = contact ? 'Edit contact' : 'New contact';
    $('c-name').value = contact?.name ?? '';
    $('c-relationship').value = contact?.relationship ?? '';
    $('c-style').value = contact?.style ?? '';
    const known = ['Partner', 'Parent', 'Sibling', 'Child', 'Friend', 'Coworker', 'Neighbor', ...contacts().map(c => c.relationship)];
    $('relationships').replaceChildren(...[...new Set(known.filter(Boolean))].map(value => el('option', { value })));
    const saved = contact ? remindersOf(contact.id) : [], rows = [];
    for (const type of ['birthday', 'anniversary']) {   // always offered; any others are added
      const i = saved.findIndex(r => r.type === type);
      rows.push(reminderRow({ type, ...(i < 0 ? {} : saved.splice(i, 1)[0]) }, true));
    }
    $('c-reminders').replaceChildren(...rows, ...saved.map(r => reminderRow(r)));
    $('c-nudge-field').hidden = !usualPeriod();
    $('c-nudge').checked = !!contact?.nudge;
    $('c-every').options[0].text = `Usual period (${Reminders.PERIODS[usualPeriod() || 30]})`;
    $('c-every').value = contact?.every || '';
    $('c-every').hidden = !contact?.nudge;
    $('contact-delete').hidden = !contact;
    $('contact-error').textContent = '';
    openModal('contact-dialog');
  }
  $('c-style').append(new Option('Not set', ''), ...Object.entries(STYLES).map(([value, name]) => new Option(name, value)));
  $('c-every').append(new Option('', ''), ...periodOptions());
  $('c-nudge').addEventListener('change', e => { $('c-every').hidden = !e.target.checked; });
  $('c-add-reminder').addEventListener('click', () => {
    const row = reminderRow({ type: 'custom' });
    $('c-reminders').append(row);
    row.querySelector('select').focus();
  });
  $('new-contact').addEventListener('click', () => editContact(null));
  $('edit-contact').addEventListener('click', () => editContact(App.data.contacts[openContact]));
  $('contact-cancel').addEventListener('click', () => closeModal('contact-dialog'));
  $('check-in').addEventListener('click', e => openWrite({ type: 'out', person: openContact, from: e.currentTarget }));

  $('contact-form').addEventListener('submit', e => {
    e.preventDefault();
    if (!$('contact-dialog').open) return;
    const name = $('c-name').value.trim().replace(/\s+/g, ' '), relationship = $('c-relationship').value.trim();
    if (!name) { $('contact-error').textContent = 'Enter a name.'; return; }
    // Two people can share a name, but then something has to tell them apart.
    if (named(name).some(c => c.id !== editing?.id && fold(c.relationship) === fold(relationship))) {
      $('contact-error').textContent = `You already have ${name}${relationship ? ` (${relationship})` : ''}. Add a relationship or an initial to tell them apart.`;
      return;
    }
    const id = editing?.id ?? crypto.randomUUID(), before = editing ? App.data.contacts[id] ?? editing : {};
    const contact = { ...before, id, name, relationship, style: $('c-style').value };
    if (!$('c-nudge-field').hidden) {
      contact.nudge = $('c-nudge').checked ? before.nudge || today() : '';
      contact.every = Number($('c-every').value);
    }
    let reminders;
    try { reminders = readReminders(id); } catch (err) { $('contact-error').textContent = err.message; return; }
    const ok = commit(d => {
      put(d, 'contacts', contact);
      for (const r of remindersOf(id)) if (!reminders.some(kept => kept.id === r.id)) drop(d, 'reminders', r.id);
      for (const r of reminders) {
        const { updatedAt, ...had } = d.reminders[r.id] ?? {};
        if (JSON.stringify(had) !== JSON.stringify(r)) put(d, 'reminders', r);
      }
    });
    if (!ok) { $('contact-error').textContent = SAVE_ERROR; return; }
    closeModal('contact-dialog');
    if (!editing) location.hash = `contact-${contact.id}`;
  });

  $('contact-delete').addEventListener('click', async () => {
    const contact = editing, count = entries().filter(e => e.person === contact.id).length;
    closeModal('contact-dialog');
    const kept = count ? `${count === 1 ? 'The entry' : `The ${count} entries`} about them will stay in your calendar without a name. ` : '';
    const theirs = () => Object.values(App.data.checkins).filter(r => r.person === contact.id);
    const reminders = remindersOf(contact.id);
    const lost = theirs().length ? `Your check-ins with them${showsCheckins() ? '' : ', which are hidden now,'} will be deleted. ` : '';
    const dates = reminders.length ? 'Their reminders will be deleted.' : '';
    if (!await confirmFirst(`Delete ${contact.name}?`, `${kept}${lost}${dates}`.trim(), 'Delete')) return;
    const checkins = theirs();
    const ok = commit(d => { drop(d, 'contacts', contact.id); for (const r of checkins) drop(d, 'checkins', r.id); for (const r of reminders) drop(d, 'reminders', r.id); });
    if (!ok) { toast(SAVE_ERROR); return; }
    undoable(`Deleted ${contact.name}`, d => { put(d, 'contacts', contact); for (const r of checkins) put(d, 'checkins', r); for (const r of reminders) put(d, 'reminders', r); });
  });

  // ── Reminders screen ────────────────────────────────────────────
  // The dot shows until every item has been seen on some device.
  const ago = n => (n === 1 ? 'Yesterday' : `${n} days ago`);
  const unseen = items => { const seen = new Set(App.data.prefs.seen?.keys); return items.filter(i => !seen.has(i.key)); };

  function reminderItem(item) {
    const name = App.data.contacts[item.person].name, r = item.reminder;
    const heading = r ? Reminders.title(r, name) : `Check in on ${name}`;
    const detail = !r ? (item.last ? `Your last check-in was ${item.since} days ago` : `No check-ins in the ${item.since} days since you turned nudges on`)
      : [{ soon: item.away === 1 ? 'Tomorrow' : `In ${item.away} days`, past: ago(item.away) }[item.kind], Reminders.age(r, item.day)].filter(Boolean).join(' · ');
    const date = fromKey(item.day);
    const tile = r ? el('span', { className: `tile${item.kind === 'today' ? ' now' : ''}` }, el('small', { textContent: format(date, { month: 'short' }) }), String(date.getDate()))
      : el('span', { className: 'tile' }, el('i', { className: 'dot out' }));
    return el('li', {}, el('a', { href: `#contact-${item.person}` }, tile, el('span', {}, el('strong', { textContent: heading }), el('span', { className: 'soft', textContent: detail }))));
  }

  function renderReminders() {
    const now = today(), items = Reminders.due(App.data, now, usualPeriod()), fresh = unseen(items);
    $('open-reminders').classList.toggle('new', fresh.length > 0);
    $('open-reminders').setAttribute('aria-label', fresh.length ? `Reminders, ${fresh.length} new` : 'Reminders');
    if (page !== 'reminders') return;
    const later = Reminders.upcoming(App.data, now, 5);
    const sections = [
      ['Today', items.filter(i => i.kind === 'today'), 'Nothing today.'],
      ['Coming up', items.filter(i => i.kind === 'soon')],
      ['It’s been a while', items.filter(i => i.kind === 'nudge')],
      ['Just passed', items.filter(i => i.kind === 'past')],
      ['Later', later, Object.keys(App.data.reminders).length ? '' : 'Add birthdays, anniversaries and other dates from a contact’s Edit button.'],
    ];
    $('reminder-list').replaceChildren(...sections.flatMap(([title, list, empty]) => (list.length || empty
      ? [el('h2', { textContent: title }), list.length ? el('ul', { className: 'due' }, ...list.map(reminderItem)) : el('p', { className: 'soft', textContent: empty })] : [])));
    $('notify-problem').textContent = App.notify.error;
    if (fresh.length && !document.hidden) {
      // Kept as a list that only grows, so two devices never undo each other.
      const old = Reminders.add(now, -60), kept = (App.data.prefs.seen?.keys ?? []).filter(k => k.split(':')[1] > old);
      commit(d => put(d, 'prefs', { id: 'seen', on: true, keys: [...new Set([...kept, ...items.map(i => i.key)])] }));
    }
  }

  // ── Passphrase ──────────────────────────────────────────────────
  const PASS_TEXT = {
    set: ['Choose a passphrase', 'Your entries are encrypted on this device before they sync, so your Worker can’t read them. You’ll enter this once on each device.', 'Encrypt and sync'],
    enter: ['Enter your passphrase', 'Use the passphrase you chose on your other device.', 'Unlock'],
    change: ['Change passphrase', 'Devices you already use keep working. New devices will need the new passphrase.', 'Change'],
    replace: ['Choose a new passphrase', 'The synced copy will be replaced with what’s on this device. Your other devices will ask for the new passphrase.', 'Replace synced copy'],
  };
  let passMode = 'set';

  function openPassphrase(mode) {
    passMode = mode;
    [$('pass-title').textContent, $('pass-intro').textContent, $('pass-ok').textContent] = PASS_TEXT[mode];
    $('pass-confirm').hidden = mode === 'enter';
    $('pass-forgot').hidden = mode !== 'enter';
    $('pass-1').autocomplete = mode === 'enter' ? 'current-password' : 'new-password';
    $('pass-1').value = $('pass-2').value = $('pass-error').textContent = '';
    $('pass-show').checked = false;
    $('pass-1').type = $('pass-2').type = 'password';
    openModal('modal-passphrase');
    $('pass-1').focus();
  }

  async function submitPassphrase() {
    const mode = passMode, pass = $('pass-1').value;
    if (mode !== 'enter') {
      if (pass.length < MIN_PASSPHRASE) throw new Error(`Use at least ${MIN_PASSPHRASE} characters. A few unrelated words work well.`);
      if (pass !== $('pass-2').value) throw new Error('The two passphrases don’t match.');
    }
    let dek;
    if (mode === 'enter') {
      const env = App.lock?.remote;
      if (env) {
        let raw;
        try { raw = await unwrapKey(env, pass); } catch { throw new Error('That passphrase doesn’t match this account.'); }
        dek = { keyId: env.keyId, key: toB64(raw), kdf: env.kdf, wrap: env.wrap, wrapAt: env.wrapAt };
      }
    } else if (mode === 'change') {
      const old = getDek();
      dek = { ...old, ...await wrapKey(fromB64(old.key), old.keyId, pass) };
    } else {
      const raw = random(32), keyId = crypto.randomUUID();
      dek = { keyId, key: toB64(raw), ...await wrapKey(raw, keyId, pass) };
      if (mode === 'replace') App.replaceKeyId = App.lock?.remote?.keyId ?? null;
    }
    if (dek && !ls.set(DEK_KEY, dek)) throw new Error('This browser refused to save the key.');
    closeModal('modal-passphrase');
    $('pass-1').value = $('pass-2').value = '';
    App.lock = null;
    setSync('idle');
    if (await syncNow()) {
      toast(mode === 'change' ? 'Passphrase changed.'
        : mode !== 'enter' && !isGoogle() ? 'Synced. Your token for other devices is in Settings.' : 'Synced.');
    }
  }

  $('pass-form').addEventListener('submit', async e => {
    e.preventDefault();
    $('pass-ok').disabled = true;
    $('pass-error').textContent = '';
    try { await submitPassphrase(); } catch (err) { $('pass-error').textContent = err.message; }
    $('pass-ok').disabled = false;
  });
  $('pass-show').addEventListener('change', e => { $('pass-1').type = $('pass-2').type = e.target.checked ? 'text' : 'password'; });
  $('pass-later').addEventListener('click', () => closeModal('modal-passphrase'));
  $('modal-passphrase').addEventListener('close', () => { App.lockDismissed = true; });
  $('pass-forgot').addEventListener('click', async () => {
    closeModal('modal-passphrase');
    const go = await confirmFirst('Forgot your passphrase?',
      'It can’t be recovered. You can replace the synced copy with what’s on this device, under a new passphrase.\n\nIf you still have a device that syncs, use it instead: change the passphrase in its Settings. Entries that aren’t on this device will be lost from the synced copy.',
      'Replace synced copy');
    openPassphrase(go ? 'replace' : 'enter');
  });

  // ── Settings ────────────────────────────────────────────────────
  function renderSettings() {
    const d = App.data, g = d.linkedGoogle, token = d.authMethod === 'token';
    $('app-version').textContent = `Version ${APP_VERSION}`;
    $('settings-account').textContent = isGuest() ? 'No account. Everything stays in this browser.'
      : token ? 'Token account.' : `Google account${g?.email ? `: ${g.email}` : ''}.`;
    const show = {
      'settings-token': token, 'settings-setup': isGuest(), 'settings-sync': !isGuest(),
      'settings-upgrade': token, 'settings-passphrase': !isGuest() && (!!getDek() || !!App.lock),
      'settings-signout-all': isGoogle() && !!Auth.getGoogleKey(), 'settings-switch': !isGuest(), 'settings-worker': !isGuest(),
    };
    for (const [id, on] of Object.entries(show)) $(id).hidden = !on;
    $('token-value').textContent = token ? d.userToken : '';
    $('settings-passphrase').textContent = App.lock ? (App.lock.mode === 'enter' ? 'Enter passphrase' : 'Choose passphrase') : 'Change passphrase';
    $('worker-url').value = d.workerUrl;
    $('worker-status').textContent = '';
  }
  function showPanel(id) {
    for (const b of $('settings-tabs').children) {
      b.setAttribute('aria-pressed', b.dataset.panel === id);
      $(b.dataset.panel).hidden = b.dataset.panel !== id;
    }
  }
  function openSettings() { renderSettings(); renderNotify(); showPanel('panel-general'); openModal('settings'); }

  $('settings-tabs').addEventListener('click', e => { if (e.target.dataset.panel) showPanel(e.target.dataset.panel); });

  $('open-settings').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', () => closeModal('settings'));
  $('settings-setup').addEventListener('click', () => { closeModal('settings'); Auth.showSetup(); });
  $('settings-upgrade').addEventListener('click', () => { closeModal('settings'); Auth.showUpgrade(); });
  $('settings-passphrase').addEventListener('click', () => { closeModal('settings'); openPassphrase(App.lock?.mode ?? 'change'); });
  $('show-checkins').addEventListener('change', e => {
    const on = e.target.checked;
    if (!commit(d => put(d, 'prefs', { id: CHECKINS_PREF, on }))) { e.target.checked = !on; toast(SAVE_ERROR); }
  });

  // ── Settings: People ────────────────────────────────────────────
  // May change on another device while Settings is open.
  function renderPeopleSettings() {
    const { on = false, days = 30 } = App.data.prefs.nudges ?? {};
    $('show-checkins').checked = showsCheckins();
    $('show-nudges').checked = on;
    $('show-nudges').disabled = !showsCheckins();
    $('nudge-period').hidden = !usualPeriod();
    $('nudge-days').value = days;
  }
  $('nudge-days').append(...periodOptions());
  function saveNudges() {
    const pref = { id: 'nudges', on: $('show-nudges').checked, days: Number($('nudge-days').value) };
    if (!commit(d => put(d, 'prefs', pref))) { renderPeopleSettings(); toast(SAVE_ERROR); }
  }
  $('show-nudges').addEventListener('change', saveNudges);
  $('nudge-days').addEventListener('change', saveNudges);

  const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const newTopic = () => 'consideration-' + [...random(20)].map(b => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join('');
  let suggestedTopic = '';   // kept until the page closes, so that it doesn't change before it's saved

  function notifyStatus(text, bad = false) {
    $('n-status').textContent = text;
    $('n-status').classList.toggle('error', bad);
  }
  function describeNotify() {
    const p = App.data.prefs.notify;
    if (!p?.on) return notifyStatus('');
    if (App.notify.error) return notifyStatus(App.notify.error, true);
    const [h, m] = p.time.split(':').map(Number);
    notifyStatus(App.notify.state === 'on' ? `On, at ${new Date(2024, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.` : 'Saved. It starts once this device syncs.');
  }
  function renderNotify() {
    const p = App.data.prefs.notify ?? {}, zone = p.tz || deviceZone();
    $('notify-guest').hidden = !isGuest();
    $('notify-form').hidden = isGuest();
    $('n-on').checked = !!p.on;
    $('n-fields').hidden = !p.on;
    $('n-save').hidden = !p.on;
    $('n-time').value = p.time || '09:00';
    let zones = [];
    try { zones = Intl.supportedValuesOf('timeZone'); } catch { /* older browser: offer only this one */ }
    $('n-zone').replaceChildren(...[...new Set([zone, deviceZone(), ...zones])].map(z => new Option(z.replaceAll('_', ' '), z)));
    $('n-zone').value = zone;
    $('n-server').value = p.server || 'https://ntfy.sh';
    $('n-topic').value = p.topic || (suggestedTopic ||= newTopic());
    $('n-token').value = p.token ?? '';
    describeNotify();
  }
  const readNotify = () => ({
    id: 'notify', on: $('n-on').checked, time: $('n-time').value, tz: $('n-zone').value, server: $('n-server').value.trim(),
    topic: $('n-topic').value.trim(), token: $('n-token').value.trim(), url: `${location.origin}${location.pathname}#reminders`,
  });
  // The Worker checks these too. This catches slips before anything is saved.
  function checkNotify(n) {
    if (!n.time) return 'Choose a time.';
    if (!/^https:\/\/[^/\s]+/.test(n.server)) return 'The ntfy server’s address must start with https://';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n.topic)) return 'The topic can only have letters, numbers, - and _.';
    return '';
  }
  async function saveNotify() {
    const n = readNotify(), wrong = n.on && checkNotify(n);
    if (wrong) return notifyStatus(wrong, true);
    if (!commit(d => put(d, 'prefs', n))) return notifyStatus(SAVE_ERROR, true);
    notifyStatus('Saving…');
    clearTimeout(App.pushTimer);
    await App.running;   // that sync may have started before this change
    await syncNow();
    describeNotify();
  }
  $('n-on').addEventListener('change', () => {
    $('n-fields').hidden = $('n-save').hidden = !$('n-on').checked;
    if (App.data.prefs.notify?.on && !$('n-on').checked) saveNotify(); else notifyStatus('');
  });
  $('notify-form').addEventListener('submit', e => { e.preventDefault(); saveNotify(); });
  $('n-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('n-topic').value); toast('Topic copied.'); } catch { toast('Couldn’t copy. Select the topic and copy it by hand.'); }
  });
  $('n-test').addEventListener('click', async () => {
    const n = readNotify(), wrong = checkNotify(n);
    if (wrong) return notifyStatus(wrong, true);
    notifyStatus('Sending…');
    const r = await Auth.notify(App.data, 'POST', 'test', n);
    if (r.ok) return notifyStatus('Test sent. It should reach your ntfy app in a moment.');
    notifyStatus(r.status === 404 ? 'Your Worker needs the new worker.js before it can send notifications.' : r.data.error || 'Couldn’t reach your Worker.', true);
  });

  $('settings-sync').addEventListener('click', manualSync);
  $('token-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(App.data.userToken); toast('Token copied.'); } catch { toast('Couldn’t copy. Select the token and copy it by hand.'); }
  });

  $('worker-save').addEventListener('click', async () => {
    const out = $('worker-status');
    out.classList.remove('error');
    out.textContent = 'Connecting…';
    try {
      const { url } = await Auth.connect($('worker-url').value);
      if (url !== App.data.workerUrl) {
        App.data.workerUrl = url;
        save();
        ls.remove(REG_KEY);
        Auth.setGoogleKey('');   // each Worker issues its own
      }
      $('worker-url').value = url;
      out.textContent = 'Saved.';
      setSync('idle');
      syncNow();
    } catch (e) { out.textContent = e.message; out.classList.add('error'); }
  });

  $('settings-signout-all').addEventListener('click', async () => {
    closeModal('settings');
    if (!await confirmFirst('Sign out on all devices?', 'Every device, including this one, will need to sign in with Google again before it can sync. Entries already on a device stay there.', 'Sign out everywhere')) return;
    if (await Auth.revokeEverywhere(App.data)) { setSync('signed-out'); toast('Signed out on all devices.'); }
    else toast('Couldn’t reach the Worker. Nothing was changed.');
  });

  $('settings-switch').addEventListener('click', async () => {
    closeModal('settings');
    const token = App.data.authMethod === 'token';
    const notified = App.data.prefs.notify?.on ? '\n\nDaily notifications will keep coming. To stop them, turn them off in Settings first.' : '';
    const warning = unsynced() ? '\n\nSome changes here haven’t synced yet and will be lost.' : '';
    if (!await confirmFirst('Remove account from this device?',
      `This clears the calendar from this browser. The synced copy stays on your Worker. ${token ? 'To get back in you’ll need your token and passphrase, so save them first.' : 'To get back in, sign in with Google and enter your passphrase.'}${notified}${warning}`,
      'Remove')) return;
    clearTimeout(App.pushTimer);
    App.data = guestData();
    save();
    for (const k of [DEK_KEY, DIRTY_KEY, REG_KEY]) ls.remove(k);
    Auth.setGoogleKey('');
    App.lock = App.replaceKeyId = null;
    setSync('idle');
    render();
    toast('Account removed from this device.');
  });

  $('backup-download').addEventListener('click', () => {
    const list = entries().sort((a, b) => a.day.localeCompare(b.day) || a.at.localeCompare(b.at)).map(e => ({ ...e, name: contactOf(e)?.name ?? '' }));
    const url = URL.createObjectURL(new Blob([JSON.stringify({ app: 'Consideration Calendar', exportedAt: new Date().toISOString(), entries: list, contacts: contacts(), checkins: Object.values(App.data.checkins), reminders: Object.values(App.data.reminders) }, null, 2)], { type: 'application/json' }));
    el('a', { href: url, download: `consideration-calendar-${today()}.json` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  async function manualSync() {
    closeModal('settings');
    if (App.sync === 'signed-out') return Auth.showReauth();
    if (App.lock) return openPassphrase(App.lock.mode);
    if (await syncNow()) toast('Synced.');
    else if (App.sync === 'offline') toast('Couldn’t reach your Worker. Your entries are safe here.');
  }
  $('sync-state').addEventListener('click', () => (isGuest() ? openSettings() : manualSync()));
  $('banner-button').addEventListener('click', manualSync);

  // ── Start ───────────────────────────────────────────────────────
  Auth.init({
    account: () => App.data,
    openModal, closeModal, toast,
    // Entries made on this device before signing in are kept and synced.
    onSignedIn(account) {
      Object.assign(App.data, account);
      if (!save()) toast('This browser refused to save your sign-in.');
      App.lock = null;
      App.lockDismissed = false;
      setSync('idle');
      syncNow();
    },
  });

  for (const type of Object.keys(TYPES)) $(`add-${type}`).addEventListener('click', e => openWrite({ type, from: e.currentTarget }));
  $('open-how').addEventListener('click', () => openModal('how'));
  $('open-mind').addEventListener('click', () => openModal('mind'));
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => closeModal(b.dataset.close));
  $('toast-undo').addEventListener('click', () => { const undo = toastUndo; $('toast').hidePopover(); undo?.(); });

  // Another tab saved something.
  addEventListener('storage', e => {
    if (e.key !== DATA_KEY && e.key !== null) return;
    const stored = ls.get(DATA_KEY);
    if (!sameAccount(stored)) { location.reload(); return; }
    App.data = { ...App.data, workerUrl: stored.workerUrl, ...merge(App.data, stored) };
    render();
    renderSync();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (unsynced()) syncNow(); return; }
    render();
    syncNow();
  });
  addEventListener('online', syncNow);
  setInterval(() => {
    if (document.hidden) return;
    if (renderedDay !== today()) render();   // midnight passed with the page open
    if (App.sync !== 'locked' && App.sync !== 'signed-out') syncNow();
  }, SYNC_EVERY_MS);

  // January 4, 2026 is a Sunday
  $('week').append(...Array.from({ length: 7 }, (_, i) =>
    el('span', { textContent: format(new Date(2026, 0, 4 + i), { weekday: 'short' }) })));

  let stored = ls.get(DATA_KEY);
  // Bring older data over. It moves to a new key because an older version left
  // open in another tab would save over it without what this version added.
  for (const key of OLD_KEYS) {
    const old = ls.get(key);
    if (!isObj(old)) continue;
    const same = !isObj(stored) || (stored.authMethod === old.authMethod && stored.userToken === old.userToken);
    if (same) stored = { ...old, ...stored, ...merge(old, stored ?? {}) };
    if (!same || ls.set(DATA_KEY, stored)) ls.remove(key);
  }
  if (isObj(stored)) {
    App.data = {
      authMethod: ['token', 'google'].includes(stored.authMethod) ? stored.authMethod : 'guest',
      userToken: String(stored.userToken ?? ''), workerUrl: String(stored.workerUrl ?? ''),
      linkedGoogle: isObj(stored.linkedGoogle) ? stored.linkedGoogle : null, ...merge(stored, {}),
    };
  }
  route();
  render();
  renderSync();
  syncNow();
}
