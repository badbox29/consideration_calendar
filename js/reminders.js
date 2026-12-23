'use strict';
/*
 * Works out what is due on a day, and which days should send a notification.
 * Nothing here reads the clock, the page or storage: the caller passes the day.
 *
 * Days are 'YYYY-MM-DD' strings. A reminder repeats every year:
 *   { id, person, type, label, month, day, year, notice, updatedAt }
 *   label   the reason, for type 'custom'
 *   year    when it began, or 0 if not given
 *   notice  days of advance notice, or 0
 *
 * A contact with nudges on has { nudge: the day that was turned on, every: days,
 * or 0 for the usual period }.
 */
const Reminders = (() => {
  const TYPES = {
    birthday:    'Birthday',
    anniversary: 'Anniversary',
    work:        'Work anniversary',
    loss:        'Anniversary of a loss',
    custom:      'Custom',
  };
  const NOTICES = { 0: 'On the day only', 1: '1 day before', 3: '3 days before', 7: '1 week before', 14: '2 weeks before', 30: '30 days before' };
  const PERIODS = { 7: '1 week', 14: '2 weeks', 30: '30 days', 60: '60 days', 90: '90 days', 180: '180 days' };
  const HORIZON = 399;    // days ahead to schedule, so opening the app once a year is enough
  const LINGER  = 2;      // days a reminder stays listed after its date

  // ── Days ────────────────────────────────────────────────────────
  // Counted in UTC, where every day is 24 hours long.
  const number = key => { const [y, m, d] = key.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
  const add = (key, days) => new Date((number(key) + days) * 864e5).toISOString().slice(0, 10);
  const gap = (from, to) => number(to) - number(from);
  const daysIn = (month, year) => new Date(Date.UTC(year, month, 0)).getUTCDate();
  function todayIn(timeZone, now = Date.now()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(now).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }

  // ── Yearly dates ────────────────────────────────────────────────
  // February 29 falls on February 28 in years without one.
  function inYear(r, year) {
    const day = Math.min(r.day, daysIn(r.month, year));
    return `${year}-${String(r.month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  function next(r, from) {
    const year = Number(from.slice(0, 4)), date = inYear(r, year);
    return date >= from ? date : inYear(r, year + 1);
  }
  function valid({ month, day, year }) {
    return month >= 1 && month <= 12 && day >= 1 && day <= daysIn(month, year || 2024);   // 2024 has a February 29
  }

  const title = (r, name) => ({
    birthday: `${name}’s birthday`, anniversary: `${name}’s anniversary`, work: `${name}’s work anniversary`,
    loss: `${name}: anniversary of a loss`,
  }[r.type] ?? `${name}: ${r.label}`);
  function age(r, date) {
    const n = r.year ? Number(date.slice(0, 4)) - r.year : 0;
    if (n < 1) return '';
    return r.type === 'birthday' ? `Turns ${n}` : `${n} ${n === 1 ? 'year' : 'years'}`;
  }

  // ── Nudges ──────────────────────────────────────────────────────
  // Counted from the last check-in, or from the day nudges were turned on. If
  // nobody checks in, it comes around again after the same period.
  function nudge(contact, checkins, usual) {
    if (!contact.nudge) return null;
    let last = '';
    for (const c of Object.values(checkins)) if (c.person === contact.id && c.day > last) last = c.day;
    return { last, since: last || contact.nudge, every: contact.every || usual };
  }

  /* data   { contacts, checkins, reminders }
   * usual  the usual nudge period in days, or 0 while nudges are off
   * Each item: { key, kind: 'today' | 'soon' | 'past' | 'nudge', person, day, ... }.
   * The key changes when an item deserves fresh attention, such as when the
   * day itself comes after its advance notice. */
  function due(data, today, usual) {
    const items = [];
    for (const r of Object.values(data.reminders)) {
      if (!data.contacts[r.person]) continue;
      const day = next(r, today), away = gap(today, day);
      const base = { reminder: r, person: r.person };
      if (away <= r.notice) items.push({ ...base, kind: away ? 'soon' : 'today', day, away, key: `${r.id}:${day}:${away ? 'soon' : 'day'}` });
      const past = next(r, add(today, -LINGER));
      if (past < today) items.push({ ...base, kind: 'past', day: past, away: gap(today, past), key: `${r.id}:${past}:day` });
    }
    for (const contact of usual ? Object.values(data.contacts) : []) {
      const n = nudge(contact, data.checkins, usual);
      if (!n) continue;
      const since = gap(n.since, today);
      if (since < n.every) continue;
      const day = add(n.since, since - since % n.every);
      items.push({ kind: 'nudge', person: contact.id, day, since, last: n.last, key: `nudge-${contact.id}:${day}:day` });
    }
    return items.sort((a, b) => a.day.localeCompare(b.day));
  }

  // The days to send a notification on, and nothing about why.
  function sendDays(data, today, usual) {
    const days = new Set(), end = add(today, HORIZON);
    const include = day => { if (day >= today && day <= end) days.add(day); };
    for (const r of Object.values(data.reminders)) {
      if (!data.contacts[r.person]) continue;
      const year = Number(today.slice(0, 4));
      for (let y = year; y <= year + 2; y++) {   // notice for a January date falls in December
        const day = inYear(r, y);
        include(day);
        if (r.notice) include(add(day, -r.notice));
      }
    }
    for (const contact of usual ? Object.values(data.contacts) : []) {
      const n = nudge(contact, data.checkins, usual);
      if (!n) continue;
      const passed = Math.max(1, Math.ceil(gap(n.since, today) / n.every));
      for (let day = add(n.since, passed * n.every); day <= end; day = add(day, n.every)) include(day);
    }
    return [...days].sort();
  }

  // The next few dates after the ones already listed as due.
  function upcoming(data, today, count) {
    return Object.values(data.reminders).filter(r => data.contacts[r.person])
      .map(r => ({ reminder: r, person: r.person, day: next(r, today) }))
      .filter(i => gap(today, i.day) > i.reminder.notice)
      .sort((a, b) => a.day.localeCompare(b.day)).slice(0, count);
  }

  return { TYPES, NOTICES, PERIODS, add, gap, todayIn, inYear, next, valid, title, age, nudge, due, sendDays, upcoming };
})();
