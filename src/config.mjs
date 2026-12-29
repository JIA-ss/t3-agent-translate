import path from 'node:path';
import { homedir } from 'node:os';
import { readFile, stat } from 'node:fs/promises';

export const languages = Object.freeze({
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  de: 'German',
  fr: 'French',
  es: 'Spanish',
  pt: 'Portuguese',
  ru: 'Russian',
});
// DeepSeek reads far more and bills repeated context at a fraction.
function historyOptions(value, deepseek) {
  if (value === undefined || value === false) return null;
  if (value !== true && (!value || typeof value !== 'object' || Array.isArray(value)))
    throw Error('invalid context');
  const { compaction = 'local', maxChars = compaction === 'local' ? 12000 : deepseek ? 240000 : 48000, stateDir } = value;
  if (!['local', 'follow'].includes(compaction)) throw Error('invalid compaction mode');
  if (!Number.isInteger(maxChars) || maxChars < 1024 || maxChars > 250000) throw Error('invalid maxChars');
  if (stateDir !== undefined && (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)))
    throw Error('use an absolute stateDir');
  return { maxChars, stateDir, compaction };
}

export function translatorSettings(value, key) {
  if (!value || !value.baseUrl || typeof value.model !== 'string' || !value.model.trim())
    throw new Error('translator not configured');
  const url = new URL(value.baseUrl);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    (!local && url.protocol !== 'https:') ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw new Error('unsafe endpoint');
  const { model, modelLanguage = 'en', timeoutMs = 12000 } = value;
  if (
    !Object.hasOwn(languages, modelLanguage) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 250 ||
    timeoutMs > 60000
  )
    throw new Error('invalid translator settings');
  if ((!local && !key?.trim()) || (key && /[\r\n]/.test(key)))
    throw new Error('invalid translation credential');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  if (value.suggestions !== undefined && !['direct', 'translate'].includes(value.suggestions))
    throw Error('invalid suggestion mode');
  if (
    value.usageDir !== undefined &&
    (typeof value.usageDir !== 'string' || !path.isAbsolute(value.usageDir))
  )
    throw Error('use an absolute usageDir');
  if (value.notesDir !== undefined && (typeof value.notesDir !== 'string' || !path.isAbsolute(value.notesDir)))
    throw Error('use an absolute notesDir');
  const deepseek = url.origin === 'https://api.deepseek.com';
  return {
    usageDir: value.usageDir,
    notesDir: value.notesDir,
    suggestions: value.suggestions ?? 'translate',
    url: url.toString(),
    context: historyOptions(value.context, deepseek),
    key,
    model,
    modelLanguage,
    timeoutMs,
    local,
    deepseek,
  };
}

export async function loadConfig() {
  const configPath =
    process.env.T3_TRANSLATE_CONFIG ||
    path.join(
      process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'),
      't3-agent-translate',
      'config.json'
    );
  if (!path.isAbsolute(configPath)) throw new Error('absolute configuration path required');
  const value = JSON.parse(await readFile(configPath, 'utf8'));
  if (!value?.executables || !value.translator || 'apiKey' in value.translator)
    throw new Error('invalid config');
  return value;
}

export async function translationConfig(value) {
  let key = process.env.T3_TRANSLATE_API_KEY;
  if (value.apiKeyFile) {
    if (!path.isAbsolute(value.apiKeyFile)) throw new Error('use an absolute API key file');
    const info = await stat(value.apiKeyFile);
    if (!info.isFile() || info.size > 4096 || (process.platform !== 'win32' && info.mode & 0o077))
      throw new Error('API key file permissions');
    key = (await readFile(value.apiKeyFile, 'utf8')).trim();
  }
  return translatorSettings(value, key);
}
