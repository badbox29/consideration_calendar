'use strict';
/*
 * Color theme and light/dark choice, saved in this browser only.
 * Loaded in <head> so that the page is never drawn in the wrong colors first.
 * The colors themselves are in css/styles.css under [data-scheme].
 */
{
  const SCHEMES = [
    ['blush', 'Blush'], ['scrubs', 'Blue Scrubs'], ['pink', 'Pink Scrubs'], ['polestar', 'Polestar'], ['ferrari', 'Ferrari'],
    ['porsche', 'Porsche GT3 RS'], ['bmw', 'BMW M'], ['amg', 'Mercedes-AMG'], ['mclaren', 'McLaren'],
    ['audi', 'Audi RS'], ['volvo', 'Volvo Rally'],
  ];
  const MODES = ['auto', 'light', 'dark'];
  const SCHEME_KEY = 'consideration_look_scheme', MODE_KEY = 'consideration_look_mode';
  const root = document.documentElement;

  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const keep = (key, value) => { try { localStorage.setItem(key, value); } catch {} };

  function apply(scheme, mode) {
    root.dataset.scheme = SCHEMES.some(([id]) => id === scheme) ? scheme : 'blush';
    root.dataset.mode = MODES.includes(mode) ? mode : 'auto';
  }
  apply(read(SCHEME_KEY), read(MODE_KEY));

  // Undecided parts of the design. The first value is the default; to settle one,
  // change it here or drop the switch and the other value's CSS.
  const OPTIONS = { mixed: ['split', 'blue'], checks: ['round', 'square'] };
  for (const [name, values] of Object.entries(OPTIONS)) {
    const saved = read('consideration_look_' + name);
    root.dataset[name] = values.includes(saved) ? saved : values[0];
  }

  document.addEventListener('DOMContentLoaded', () => {
    const schemes = document.getElementById('schemes'), modes = document.getElementById('modes');
    // Each card carries its own data-scheme, so its swatches show that theme.
    schemes.append(...SCHEMES.map(([id, name]) => {
      const card = Object.assign(document.createElement('button'), { type: 'button', className: 'scheme' });
      card.dataset.scheme = id;
      const chips = Object.assign(document.createElement('span'), { className: 'chips' });
      chips.append(...['band', 'bg', 'yes', 'no'].map(c => Object.assign(document.createElement('span'), { className: c })));
      card.append(chips, name);
      return card;
    }));

    function show() {
      for (const b of schemes.children) b.setAttribute('aria-pressed', b.dataset.scheme === root.dataset.scheme);
      for (const b of modes.children) b.setAttribute('aria-pressed', b.dataset.mode === root.dataset.mode);
      document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.getElementById('band')).backgroundColor;
    }
    function choose(scheme, mode) {
      apply(scheme, mode);
      keep(SCHEME_KEY, root.dataset.scheme);
      keep(MODE_KEY, root.dataset.mode);
      show();
    }
    schemes.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) choose(b.dataset.scheme, root.dataset.mode);
    });
    modes.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) choose(root.dataset.scheme, b.dataset.mode);
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', show);
    show();

    for (const group of document.querySelectorAll('[data-option]')) {
      const { option } = group.dataset;
      const mark = () => { for (const b of group.children) b.setAttribute('aria-pressed', b.value === root.dataset[option]); };
      group.addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        root.dataset[option] = b.value;
        keep('consideration_look_' + option, b.value);
        mark();
      });
      mark();
    }
  });
}
