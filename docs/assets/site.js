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
  const target = document.querySelector('[data-final]');
  const file = document.createElement('code');
  file.textContent = 'src/price.ts';
  const [before, after] = key.dataset.request.split('{file}');
  target.lang = key.value;
  target.replaceChildren(before, file, after);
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

// Keep every word in the accessibility tree and in its final position.
function words(message) {
  const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes.flatMap((node) => {
    const parts = node.data.match(/\s*\S+\s*|\s+/g).map((word) => {
      const span = document.createElement('span');
      span.textContent = word;
      return span;
    });
    node.replaceWith(...parts);
    return parts;
  });
}

const pair = document.querySelector('.pair');
const playback = byId('playback');
const desktopDraft = pair.querySelector('.out .composer span');
const rows = [...pair.children].map((row) => {
  const [zh, en] = row.querySelectorAll('.message');
  const input = row.classList.contains('in');
  return {
    row, zh, en, input,
    draft: input ? zh.textContent : '',
    parts: input ? [] : [...en.querySelectorAll('li')].map((li) => ({ li, spans: words(li) })),
    label: row.querySelector('.blue b'),
    packet: row.querySelector('.packet'),
    composer: row.querySelector('.composer span'),
  };
});

// Reserve space even when the draft wraps onto another line.
for (const { composer, draft } of rows) {
  if (composer) composer.parentElement.dataset.space = draft || rows[0].draft;
}

function setDraft(span, text) {
  if (span.textContent !== text) span.textContent = text;
}

// Times in ms: start, send or finish writing, delivery, end of highlight.
const timeline = [
  [0, 3000, 3900, 4800],
  [4800, 9100, 10000, 11300],
  [11300, 13000, 13900, 14700],
  [14700, 17100, 18000, 18600],
];
const duration = 22000;
function renderDemo(time) {
  let draft = '';
  rows.forEach(({ row, zh, en, input, parts, label, packet, composer, draft: text }, i) => {
    const [start, send, arrive, end] = timeline[i];
    const active = time >= start && time < end;
    const progress = (time - send) / (arrive - send);
    row.classList.toggle('active', active);
    const moving = progress >= 0 && progress < 1;
    packet.style.opacity = moving ? 1 : 0;
    packet.style.setProperty('--progress', moving ? (input ? progress : 1 - progress) * 100 + '%' : '50%');
    zh.style.opacity = time >= (input ? send : arrive) ? 1 : 0;
    label.style.opacity = time >= (input ? arrive : start) ? 1 : 0;
    if (input) {
      en.style.opacity = time >= arrive ? 1 : 0;
      const count = Math.ceil(text.length * (time - start) / (send - start - 300));
      const typing = active && time < send;
      row.classList.toggle('typing', typing);
      if (typing) draft = text.slice(0, count);
      setDraft(composer, typing ? draft : '');
    } else {
      const write = start + 700;
      row.classList.toggle('working', time >= start && time < write);
      const total = parts.reduce((sum, part) => sum + part.spans.length, 0);
      let count = Math.ceil(total * (time - write) / (send - write - 200));
      for (const { li, spans } of parts) {
        li.style.opacity = count > 0 ? 1 : 0;
        spans.forEach((span, index) => (span.style.opacity = index < count ? 1 : 0));
        count -= spans.length;
      }
    }
  });
  setDraft(desktopDraft, draft);
}

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let playing = !reduced.matches;
let visible = false;
let elapsed = playing ? 0 : duration;
let frame, last;
function tick(now) {
  elapsed = (elapsed + Math.max(0, now - last)) % duration;
  last = now;
  renderDemo(elapsed);
  frame = requestAnimationFrame(tick);
}
function syncDemo() {
  cancelAnimationFrame(frame);
  playback.querySelector('span').textContent = playing ? playback.dataset.pauseLabel : playback.dataset.playLabel;
  playback.classList.toggle('running', playing);
  renderDemo(elapsed);
  if (playing && visible && !document.hidden) {
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
}
function restart() {
  elapsed = 0;
  playing = true;
  syncDemo();
}
playback.hidden = false;
playback.addEventListener('click', () => {
  if (elapsed === duration) return restart();
  playing = !playing;
  syncDemo();
});
document.querySelector('[data-play]').addEventListener('click', restart);
document.addEventListener('visibilitychange', syncDemo);
reduced.addEventListener('change', () => {
  if (reduced.matches) {
    playing = false;
    elapsed = duration;
    syncDemo();
  }
});
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  syncDemo();
}).observe(pair);
syncDemo();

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
