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

// Keep the complete conversation in the accessibility tree. Each span has a
// fixed place and a reveal time derived from the recorded cumulative lengths.
function pieces(message, english) {
  const steps = JSON.parse(message.dataset.steps);
  const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let index = 0, offset = 0;
  return nodes.flatMap((node) => {
    const parts = [];
    for (const word of english ? node.data.match(/\S+\s*|\s+/g) : node.data) {
      offset += word.length;
      while (index + 1 < steps.length && steps[index][1] < offset) index++;
      const [time, count] = steps[index];
      const [previous, before] = steps[index - 1] || [time, 0];
      // Smooth batched English deltas. Chinese never starts before delivery.
      const at = english ? previous + (time - previous) * (offset - before) / (count - before) : time;
      if (parts.at(-1)?.at === at) parts.at(-1).span.textContent += word;
      else {
        const span = document.createElement('span');
        span.textContent = word;
        parts.push({ span, at });
      }
    }
    node.replaceWith(...parts.map(({ span }) => span));
    return parts;
  });
}

const pair = document.querySelector('.pair');
const playback = byId('playback');
const desktopDraft = pair.querySelector('.out .composer span');
const rows = [...pair.children].map((row) => {
  const [zh, en] = row.querySelectorAll('.message');
  const input = row.classList.contains('in');
  const [start, end, delivery] = row.dataset.times.split(' ').map(Number);
  const source = input ? [] : pieces(en, true);
  const target = input ? [] : pieces(zh, false);
  const arrive = input ? delivery : target[0].at;
  const depart = input ? end : Math.max(start, Math.min(end, arrive - 450));
  return {
    row, zh, en, input, start, end, delivery, source, target, arrive, depart,
    draft: input ? zh.textContent : '',
    label: row.querySelector('.blue b'),
    packet: row.querySelector('.packet'),
    composer: row.querySelector('.composer span'),
  };
});

const longest = rows.reduce((a, b) => a.draft.length > b.draft.length ? a : b);
for (const { composer, draft } of rows) {
  if (composer) composer.parentElement.dataset.space = draft || longest.draft;
}

function setDraft(span, text) {
  if (span.textContent !== text) span.textContent = text;
}

const ramp = (t, length) => Math.min(1, Math.max(0, t / length));
const smooth = (x) => x * x * (3 - 2 * x);
const hold = Math.max(...rows.map((r) => Math.max(r.end, r.delivery))) + 850;
const duration = Math.ceil((hold + 3800) / 50) * 50;
function renderDemo(time) {
  const fade = time === duration ? 1 : smooth(ramp(duration - time, 400));
  let draft = '';
  for (const item of rows) {
    const { row, zh, en, input, start, end, delivery, source, target, label, packet, composer, depart, arrive } = item;
    const first = item === rows[0];
    const begin = first ? -300 : start - (!input && label ? 650 : 0);
    const light = smooth(ramp(time - begin, 300)) * smooth(ramp(Math.max(end, delivery) + 800 - time, 350));
    row.style.setProperty('--light', (first ? Math.max(light, 1 - fade) : light) * 100 + '%');
    const progress = smooth(ramp(time - depart, Math.max(1, arrive - depart)));
    packet.style.opacity = smooth(ramp(time - depart, 120)) * smooth(ramp(arrive - time, 120));
    packet.style.setProperty('--progress', (input ? progress : 1 - progress) * 100 + '%');
    if (input) {
      const typing = first ? Math.max(1 - fade, smooth(ramp(end - time, 150)))
        : smooth(ramp(time - start + 200, 200)) * smooth(ramp(end - time, 150));
      row.style.setProperty('--typing', typing);
      const count = Math.ceil(item.draft.length * ramp(time - start, end - start - 250));
      if (typing && time < end) draft = item.draft.slice(0, count);
      setDraft(composer, typing ? draft : '');
      zh.style.opacity = smooth(ramp(time - end, 220)) * fade;
      label.style.opacity = en.style.opacity = smooth(ramp(time - delivery, 240)) * fade;
    } else {
      if (label) {
        label.style.opacity = smooth(ramp(time - begin, 220)) * fade;
        label.style.setProperty('--working', smooth(ramp(start - time, 200)));
      }
      for (const { span, at } of source) span.style.opacity = smooth(ramp(time - at, 200)) * fade;
      for (const { span, at } of target) span.style.opacity = smooth(ramp(time - at, 320)) * fade;
    }
  }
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
