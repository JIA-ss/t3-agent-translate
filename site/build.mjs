// Builds the project homepage: one template, one text file per language.
//   npm run site
// To add a language, copy a file in site/locales, translate it, give it its own
// "file" name and run this again. Headlines use a cut-down pixel font, so run
// site/fonts.py as well if they contain new characters.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const json = (path) => JSON.parse(read(path));
const site = 'https://jia-ss.github.io/t3-agent-translate/';
const repo = 'https://github.com/JIA-ss/t3-agent-translate';
const order = ['zh-CN', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'pt', 'ru'];

export const escape = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// The little Markdown that chat text on this page contains.
const inline = (text) =>
  escape(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
const message = (lang, text, steps) => {
  const data = steps ? ` data-steps="${JSON.stringify(steps)}"` : '';
  return `<div class="message" lang="${lang}"${data}><p>${inline(text)}</p></div>`;
};

// The coiled cable of the illustration, drawn as a loop that moves along.
export function coil(turns, vertical = false) {
  const [step, radius, steps] = [15, 12, 14];
  const points = [];
  for (let i = 0; i <= turns * steps; i++) {
    const angle = (i / steps) * 2 * Math.PI;
    const along = 16 + (angle / (2 * Math.PI)) * step - 9 * Math.sin(angle);
    const across = 16 - radius * Math.cos(angle);
    points.push((vertical ? [across, along] : [along, across]).map((n) => n.toFixed(1)).join(' '));
  }
  const length = Math.round(32 + turns * step);
  const [width, height] = vertical ? [32, length] : [length, 32];
  const path = 'M' + points.join('L');
  return `<svg class="coil" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true"><path d="${path}" stroke="#a33308" stroke-width="8" /><path d="${path}" stroke="#f0601f" stroke-width="5.5" /></svg>`;
}

const icon = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 4v16l13-8z" /></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M8 8h12v12H8zM16 8V4H4v12h4" /></svg>',
  github:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 .6a11.7 11.7 0 0 0-3.7 22.8c.6.1.8-.2.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.5-1.4-1.3-1.7-1.3-1.7-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.4-1.3-5.4-5.8 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.2-3.2 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.9 0c2.2-1.5 3.2-1.2 3.2-1.2.7 1.7.3 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.5-2.7 5.5-5.3 5.8.4.4.8 1.1.8 2.2v3.2c0 .4.2.7.8.6A11.7 11.7 0 0 0 12 .6Z" /></svg>',
};

const clis = [
  ['codex', 'Codex', false],
  ['claude', 'Claude Code', true],
  ['antigravity', 'Antigravity', true],
];

// Give requests time to type and compress tool waits. Within each reply,
// apply one clock to both streams, including any progress messages.
function exchanges(messages) {
  const turns = [];
  for (const message of messages) {
    if (message.kind === 'in') turns.push({ request: message, replies: [] });
    else turns.at(-1).replies.push(message);
  }
  // Reserve about eleven seconds of the loop for streamed replies.
  let writing = 0;
  for (const turn of turns) {
    turn.start = turn.replies[0].steps.en[0][0];
    turn.finish = Math.max(...turn.replies.map(({ steps }) => steps.zh.at(-1)[0]));
    writing += turn.finish - turn.start;
  }
  const scale = Math.round(10800 / Math.max(1, writing) * 100) / 100;
  let cursor = 250;
  const rows = [];
  for (const { request, replies, start, finish } of turns) {
    const send = cursor + Math.min(3500, 300 + request.zh.length * 65);
    const receive = send + Math.min(1000, (request.steps.en[0][0] - request.steps.zh[0][0]) * 1.5);
    rows.push({ ...request, times: [cursor, send, receive] });

    const write = receive + Math.min(1300, start - request.steps.en[0][0]);
    const at = (ms) => Math.round(write + (ms - start) * scale);
    for (const { en, zh, steps } of replies) {
      const left = zh.split('\n\n'), right = en.split('\n\n');
      // If the translation regrouped the paragraphs, keep the message together.
      const count = left.length === right.length ? left.length : 1;
      let a = 0, b = 0;
      for (let i = 0; i < count; i++) {
        const chinese = count === 1 ? zh : left[i];
        const english = count === 1 ? en : right[i];
        const slice = (list, offset, text) => {
          const result = [];
          for (const [ms, length] of list) {
            if (length <= offset) continue;
            const prefix = text.slice(0, length - offset);
            result.push([at(ms), prefix.replace(/`|\*\*/g, '').length]);
            if (prefix.length === text.length) break;
          }
          return result;
        };
        const source = slice(steps.en, b, english);
        const target = slice(steps.zh, a, chinese);
        rows.push({
          kind: 'out', zh: chinese, en: english, continued: i > 0, source, target,
          times: [source[0][0], source.at(-1)[0], target.at(-1)[0]],
        });
        a += chinese.length + 2;
        b += english.length + 2;
      }
    }
    cursor = at(finish) + 1100;
  }
  return rows;
}

function replay(messages, text) {
  const rows = exchanges(messages);
  const composer = `<div class="composer" aria-hidden="true" lang="zh-CN">
                    <span></span><svg viewBox="0 0 24 24"><path d="M12 19V5m-6 6 6-6 6 6" /></svg>
                  </div>`;
  return rows.map(({ kind, zh, en, times, continued, source, target }, i) => `<li class="exchange ${kind}" data-times="${times.join(' ')}">
              <div class="machine cream">
                <h3><i></i>${escape(text.you)}</h3>
                <div class="tube">
                  ${message('zh-CN', zh, target)}${kind === 'in' || i === rows.length - 1 ? '\n                  ' + composer : ''}
                </div>
              </div>
              <div class="wire" aria-hidden="true">
                ${coil(3)}
                <svg class="packet" viewBox="0 0 24 18"><rect x="1" y="1" width="22" height="16" rx="3"/><path d="M2 3l10 7 10-7"/></svg>
              </div>
              <div class="machine blue">
                <h3><i></i>${escape(text.agent)}</h3>
                <div class="tube">${continued ? '' : '<b>' + escape(text[kind]) + '</b>'}
                  ${message('en', en, source)}
                </div>
              </div>
            </li>`).join('\n            ');
}

function page(lang, text, all, agent, demo) {
  const setup = `${repo}/blob/main/${text.docs}#${text.setupAnchor}`;
  const release = repo + '/releases/latest';
  const links = (line, ...urls) => escape(line).replace(/\{([^}]+)\}/g, (_, label) => `<a href="${urls.shift()}">${label}</a>`);
  const names = text.languageNames ?? text.languages;
  const switcher = (id) =>
    `<label class="page-language" for="${id}"><span class="sr">${text.nav.language}</span><select id="${id}" data-page-language>${all
      .map(([code, other]) => `<option value="${other.file === 'index.html' ? './' : other.file}" data-code="${code}"${code === lang ? ' selected' : ''}>${other.name}</option>`)
      .join('')}</select></label>`;
  const url = site + (text.file === 'index.html' ? '' : text.file);
  const line2 = escape(text.hero.line2).replace('{language}', `<em id="work">${text.languages.en}</em>`);
  const phrase = (value) => inline(value);
  return `<!doctype html>
<!-- Generated by site/build.mjs from site/locales/${lang}.json. Edit those files and run: npm run site -->
<html lang="${lang}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escape(text.title)}</title>
    <meta name="description" content="${escape(text.description)}" />
    <meta name="theme-color" content="#8da6f5" />
    <meta property="og:type" content="website" />
    <meta property="og:title" content="${escape(text.title)}" />
    <meta property="og:description" content="${escape(text.description)}" />
    <meta property="og:image" content="${site}assets/social.png" />
    <meta property="og:url" content="${url}" />
    <meta name="twitter:card" content="summary_large_image" />
    <link rel="canonical" href="${url}" />
${all.map(([code, other]) => `    <link rel="alternate" hreflang="${code}" href="${site}${other.file === 'index.html' ? '' : other.file}" />`).join('\n')}
    <link rel="alternate" hreflang="x-default" href="${site}en.html" />
    <link rel="icon" href="assets/mark.svg" type="image/svg+xml" />${
      text.file === 'index.html'
        ? `
    <script>
      // First visit to the address without a language: open the reader's own.
      try {
        const known = ${JSON.stringify(Object.fromEntries(all.map(([code, other]) => [code.split('-')[0], other.file]))).replace(/"/g, "'")};
        const own = navigator.languages.map((code) => code.split('-')[0]).find((code) => known[code]) || 'en';
        if (!localStorage.getItem('page-language') && !document.referrer.startsWith(location.origin) && own !== 'zh')
          location.replace(known[own] + location.hash);
      } catch {}
    </script>`
        : ''
    }
    <link rel="stylesheet" href="assets/site.css" />
    <script src="assets/site.js" defer></script>
  </head>
  <body>
    <a class="skip" href="#main">${text.nav.skip}</a>
    <div class="sky">
      <header class="wrap">
        <a class="brand" href="${text.file === 'index.html' ? './' : text.file}"><img src="assets/mark.svg" width="34" height="34" alt="" />T3 Agent Translate</a>
        <nav aria-label="${text.nav.label}">
          <a class="wide" href="#demo">${text.nav.demo}</a>
          <a class="wide" href="#privacy">${text.nav.privacy}</a>
          <a class="wide" href="#install">${text.nav.install}</a>
          <a class="wide" href="${repo}/blob/main/${text.docs}">${text.nav.docs}</a>
          ${switcher('page-language')}
          <a class="repo" href="${repo}" aria-label="GitHub">${icon.github}</a>
        </nav>
      </header>
      <section class="hero wrap" id="main">
        <h1><span>${escape(text.hero.line1)}</span> <span>${line2}</span></h1>
        <div class="intro">
          <p>${escape(text.hero.lead)}</p>
          <div class="actions">
            <a class="key red" href="#install">${text.hero.install}</a>
            <a class="key" href="#demo" data-play>${icon.play}${text.hero.watch}</a>
          </div>
        </div>
      </section>
      <div class="stage">
        <img src="assets/terminals-blank.webp" width="1774" height="887" fetchpriority="high" alt="${escape(text.hero.alt)}" />
        <span class="screen you" aria-hidden="true">中</span>
        <span class="screen agent" id="glyph" aria-hidden="true">A</span>
      </div>
      <fieldset class="keyboard wrap">
        <legend>${text.hero.pick}</legend>
        ${Object.keys(agent)
          .map(
            (code) =>
              `<label class="key"><input type="radio" name="agent" value="${code}" data-work="${escape(text.languages[code])}" data-screen="${agent[code].screen}" data-request="${escape(agent[code].request)}"${code === 'en' ? ' checked' : ''} /><span>${names[code]}</span></label>`
          )
          .join('\n        ')}
      </fieldset>
    </div>
    <main>
      <section class="night" id="demo">
        <div class="wrap">
          <div class="demo-head">
            <div class="heading">
              <h2>${escape(text.demo.title)}</h2>
              <p>${escape(text.demo.lead)}</p>
            </div>
            <button hidden class="key" id="playback" data-play-label="${escape(text.demo.play)}" data-pause-label="${escape(text.demo.pause)}">
              ${icon.play}<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M5 4h5v16H5zm9 0h5v16h-5z"/></svg>
              <span></span>
            </button>
          </div>
          <ol class="pair">
            ${replay(demo, text.demo)}
          </ol>
          <p class="note">${escape(text.demo.note)}</p>
        </div>
      </section>
      <section class="wrap phones">
        <div class="heading">
          <h2>${escape(text.phone.title)}</h2>
          <p>${escape(text.phone.lead)}</p>
          <p class="note">${escape(text.phone.note)}</p>
        </div>
        <div class="handsets">
          <img src="assets/phone-light.webp" width="780" height="1688" loading="lazy" alt="${escape(text.phone.alts[0])}" />
          <img src="assets/phone-dark.webp" width="780" height="1688" loading="lazy" alt="${escape(text.phone.alts[1])}" />
        </div>
      </section>
      <section class="pale" id="privacy">
        <div class="wrap">
          <div class="heading">
            <h2>${escape(text.privacy.title)}</h2>
            <p>${escape(text.privacy.lead)}</p>
          </div>
          <div class="route">
            <ol>
              <li><b>${text.privacy.steps[0]}</b><p lang="zh-CN">${phrase('只检查 `src/price.ts`，不要修改文件。')}</p></li>
              <li><b>${text.privacy.steps[1]}</b><p lang="zh-CN">${phrase('只检查 `src/price.ts`，不要修改文件。')}</p></li>
              <li><b>${text.privacy.steps[2]}</b><p lang="en" data-final>${agent.en.request.replace('{file}', '<code>src/price.ts</code>')}</p></li>
            </ol>
            <div class="ledger">
              <table>
                <thead><tr>${text.privacy.table.map((cell) => `<th scope="col">${cell}</th>`).join('')}</tr></thead>
                <tbody>
                  ${text.privacy.rows
                    .map(([what, ...cells], row) => `<tr><th scope="row">${what}</th>${cells.map((cell, i) => `<td${i === 0 && row > 0 ? ' class="kept"' : ''}>${cell}</td>`).join('')}</tr>`)
                    .join('\n                  ')}
                </tbody>
              </table>
              <p class="note">${escape(text.privacy.note)}</p>
            </div>
          </div>
        </div>
      </section>
      <section class="wrap install" id="install">
        <div class="heading">
          <h2>${escape(text.install.title)}</h2>
          <p>${escape(text.install.lead)}</p>
          <p><a href="${setup}">${text.install.guide}</a></p>
        </div>
        <ol class="steps">
          <li><p>${links(text.install.steps[0], release)}</p></li>
          <li>
            <p>${links(text.install.steps[1], setup)}</p>
            <div class="command">
              <div class="tabs" role="group" aria-label="CLI">
                ${clis.map(([id, name, trial], i) => `<button type="button" data-cli="${id}" aria-pressed="${i === 0}">${name}${trial ? `<small>${text.install.experimental}</small>` : ''}</button>`).join('\n                ')}
              </div>
              <div class="line"><code id="command">node bin/doctor.mjs doctor codex</code><button type="button" id="copy" aria-label="${escape(text.install.copy)}">${icon.copy}</button></div>
              <span id="copied" role="status" data-done="${escape(text.install.copied)}" data-failed="${escape(text.install.copyFailed)}"></span>
            </div>
          </li>
          <li><p>${escape(text.install.steps[2])}</p></li>
        </ol>
      </section>
      <section class="wrap faq">
        <h2>${escape(text.faq.title)}</h2>
        <div>
          ${text.faq.items.map(([question, answer], i) => `<details${i === 0 ? ' open' : ''}><summary>${escape(question)}</summary><p>${escape(answer)}</p></details>`).join('\n          ')}
        </div>
      </section>
    </main>
    <footer>
      <div class="wrap">
        <p>${escape(text.footer.note)}</p>
        <a href="${repo}/releases">${text.footer.releases}</a>
        <a href="${repo}/issues">${text.footer.issues}</a>
        <a href="${repo}/blob/main/LICENSE">MIT</a>
      </div>
    </footer>
  </body>
</html>
`;
}

export function build() {
  const files = readdirSync(new URL('site/locales/', root)).map((name) => name.replace('.json', ''));
  const codes = [...order, ...files.filter((code) => !order.includes(code)).sort()];
  const all = codes.map((code) => [code, json(`site/locales/${code}.json`)]);
  const agent = json('site/agent.json');
  const demo = json('site/demo.json');
  const pages = Object.fromEntries(all.map(([code, text]) => [text.file, page(code, text, all, agent, demo)]));
  return { pages, all };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { pages } = build();
  for (const [file, html] of Object.entries(pages)) writeFileSync(new URL('docs/' + file, root), html);
  console.log('Wrote ' + Object.keys(pages).join(', '));
}
