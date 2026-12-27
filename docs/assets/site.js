const byId = (id) => document.getElementById(id);

// Page language. A deliberate choice is remembered, so the start page stops
// following the browser's language.
for (const select of document.querySelectorAll('[data-page-language]')) {
  select.addEventListener('change', () => {
    try {
      localStorage.setItem('page-language', select.selectedOptions[0].dataset.code);
    } catch {}
    location.href = select.value + location.hash;
  });
}

// Agent language: the headline, the blue screen and the example follow it.
const keys = [...document.querySelectorAll('[name="agent"]')];
function show(key) {
  key.checked = true;
  byId('work').textContent = key.dataset.work;
  const glyph = byId('glyph');
  glyph.textContent = key.dataset.screen;
  glyph.classList.remove('switching');
  void glyph.offsetWidth;
  glyph.classList.add('switching');
  for (const [target, tag, value] of [
    [document.querySelector('[data-masked]'), 'mark', '⟦53cf1bf09b_0⟧'],
    [document.querySelector('[data-final]'), 'code', 'src/price.ts'],
  ]) {
    const file = document.createElement(tag);
    file.textContent = value;
    const [before, after] = key.dataset.request.split('{file}');
    target.lang = key.value;
    target.replaceChildren(before, file, after);
  }
}
// One tour through all languages after loading. Any choice ends it.
let tour = null;
const stop = () => clearInterval(tour);
for (const key of keys) key.addEventListener('change', () => (stop(), show(key)));
document.querySelector('.keyboard').addEventListener('pointerdown', stop);
document.querySelector('.keyboard').addEventListener('focusin', stop);
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  let turn = 0;
  tour = setInterval(() => {
    if (document.hidden) return;
    turn += 1;
    show(keys[turn % keys.length]);
    if (turn >= keys.length) stop();
  }, 1700);
}

// Demo: the agent's text follows the film, and each step jumps to its moment.
const film = byId('film');
const log = byId('log');
const steps = [...log.children];
function follow() {
  const now = steps.findLastIndex((step) => film.currentTime >= Number(step.dataset.at));
  steps.forEach((step, i) => {
    step.classList.toggle('past', i < now);
    if (step.classList.toggle('now', i === now) && log.scrollHeight > log.clientHeight && log.dataset.at !== String(i)) {
      log.dataset.at = i;
      log.scrollTo({ top: step.offsetTop - log.offsetTop - 10 });
    }
  });
}
film.addEventListener('play', () => log.classList.add('playing'));
film.addEventListener('ended', () => log.classList.remove('playing'));
film.addEventListener('timeupdate', follow);
film.addEventListener('seeking', follow);
steps.forEach((step) =>
  step.querySelector('button').addEventListener('click', () => {
    const start = () => (film.currentTime = Number(step.dataset.from) + 0.01);
    if (film.readyState) start();
    else film.addEventListener('loadedmetadata', start, { once: true });
    film.play();
  })
);
document.querySelector('[data-play]').addEventListener('click', () => film.play());

// Install command
const commands = document.querySelectorAll('[data-cli]');
const copied = byId('copied');
for (const button of commands) {
  button.addEventListener('click', () => {
    for (const other of commands) other.setAttribute('aria-pressed', String(other === button));
    copied.textContent = '';
    byId('command').textContent = 'node bin/doctor.mjs doctor ' + button.dataset.cli;
  });
}
byId('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(byId('command').textContent);
    copied.textContent = copied.dataset.done;
  } catch {
    copied.textContent = copied.dataset.failed;
  }
});
