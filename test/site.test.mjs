import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from '../site/build.mjs';

const docs = new URL('../docs/', import.meta.url);
const { pages, all } = build();

test('the published homepage matches its sources', () => {
  for (const [file, html] of Object.entries(pages))
    assert.equal(readFileSync(new URL(file, docs), 'utf8'), html, `${file} is out of date, run: npm run site`);
});

test('every page language has the same texts', () => {
  const shape = (value) =>
    value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape(value[key])])) : typeof value;
  const optional = ({ languageNames, ...text }) => text;
  const [, first] = all[0];
  for (const [code, text] of all) assert.deepEqual(shape(optional(text)), shape(optional(first)), code);
});

test('files and sections the pages refer to exist', () => {
  for (const [file, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /undefined|\[object/, file);
    const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id));
    for (const [, target] of html.matchAll(/(?:src|href|poster)="([^"]+)"/g)) {
      if (target.startsWith('#')) assert.ok(ids.has(target.slice(1)), `${file}: ${target}`);
      else if (target !== './' && !target.startsWith('https:')) assert.ok(existsSync(new URL(target, docs)), `${file}: ${target}`);
    }
  }
  const css = readFileSync(new URL('assets/site.css', docs), 'utf8');
  for (const [, font] of css.matchAll(/url\(([^)]+)\)/g)) assert.ok(existsSync(new URL('assets/' + font, docs)), font);
});
