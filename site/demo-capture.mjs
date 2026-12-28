// npm run site && npm run site:demo (Chrome, Node 24+, img2webp)
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const docs = new URL('../docs/', import.meta.url);
const temp = mkdtempSync(join(tmpdir(), 't3-demo-'));
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
  '--user-data-dir=' + temp, 'about:blank',
]);

async function connect() {
  for await (const line of createInterface({ input: chrome.stderr })) {
    const endpoint = line.match(/DevTools listening on ws:\/\/([^/]+)/);
    if (!endpoint) continue;
    const targets = await (await fetch('http://' + endpoint[1] + '/json/list')).json();
    const socket = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let id = 0;
    return async (method, params = {}) => {
      socket.send(JSON.stringify({ method, params, id: ++id }));
      while (true) {
        const [event] = await once(socket, 'message');
        const reply = JSON.parse(event.data);
        if (reply.id !== id) continue;
        if (reply.error) throw Error(reply.error.message);
        return reply.result;
      }
    };
  }
  throw Error('Could not start Chrome');
}

async function capture(send, lang, file) {
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  await send('Emulation.setDeviceMetricsOverride', { width: 880, height: 1100, deviceScaleFactor: 2, mobile: false });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });

  await send('Page.navigate', { url: new URL(file, docs).href });
  const { height, length } = await evaluate(`(async () => {
    if (document.readyState !== 'complete') await new Promise(resolve => window.addEventListener('load', resolve));
    if (document.documentElement.lang !== '${lang}') throw Error('Wrong demo language');
    document.body.replaceChildren(pair);
    document.documentElement.style.background = 'var(--ink)';
    document.body.style.cssText = 'background: var(--ink); padding: 14px 14px 22px';
    pair.style.margin = '0';
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { height: Math.ceil(document.body.getBoundingClientRect().height / 2) * 2, length: duration };
  })()`);
  const args = ['-loop', '0', '-lossless', '-m', '3'];
  const clip = { x: 0, y: 0, width: 880, height, scale: 1 };
  // Split the final hold across the loop so static previews show both sides.
  for (let t = 0; t < length; t += 50) {
    const changed = await evaluate(`(() => {
      elapsed = (${t} + duration - 1500) % duration;
      renderDemo(elapsed);
      const state = pair.innerHTML;
      if (state === window.previousFrame) return false;
      window.previousFrame = state;
      return true;
    })()`);
    const delay = Math.min(50, length - t);
    if (!changed) {
      args[args.length - 2] += delay;
      continue;
    }
    const { data } = await send('Page.captureScreenshot', { clip, optimizeForSpeed: true });
    const path = join(temp, t + '.png');
    writeFileSync(path, data, 'base64');
    args.push('-d', delay, path);
  }
  const output = fileURLToPath(new URL('assets/demo-' + lang.split('-')[0] + '.webp', docs));
  execFileSync('img2webp', [...args.map(String), '-o', output], { stdio: 'inherit' });
}

try {
  const send = await connect();
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('page-language', 'zh-CN')" });
  await capture(send, 'zh-CN', 'index.html');
  await capture(send, 'en', 'en.html');
} finally {
  if (chrome.exitCode === null) {
    chrome.kill();
    await once(chrome, 'exit');
  }
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
