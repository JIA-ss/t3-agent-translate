import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { access, constants, realpath } from 'node:fs/promises';
import { createCodex } from './codex.mjs';
import { createClaude } from './claude.mjs';
import { createAntigravity } from './antigravity.mjs';
import { runProcess } from './process.mjs';
import { groupChunks } from './chunks.mjs';
import { LocalReply } from './framing.mjs';
import { makeTranslator, failureText } from './translate.mjs';
import { loadConfig, translationConfig } from './config.mjs';

const adapters = { codex: createCodex, antigravity: createAntigravity, claude: createClaude };
const bins = ['t3-codex-translate.mjs', 't3-claude-translate.mjs', 'agy', 'doctor.mjs'].map((file) =>
  fileURLToPath(new URL('../bin/' + file, import.meta.url))
);
const blocked = '未发送：翻译失败或消息包含不支持的内容。请检查翻译服务、附件和代码块。';

export function invocation(provider, args) {
  const has = (flag, value) =>
    args.includes(flag + '=' + value) || (args.includes(flag) && args[args.indexOf(flag) + 1] === value);
  if (['--version', '-V', '--help', '-h', 'version', 'help'].includes(args[0])) return 'probe';
  if (provider === 'codex' && args[0] === 'app-server') {
    if (args[1] === '--help') return 'probe';
    if (args.includes('--listen') || args.some((s) => s.startsWith('--listen='))) {
      if (!has('--listen', 'stdio://')) throw new Error('stdio required');
    }
    if (args[1] && !args[1].startsWith('-')) throw new Error('unsupported subcommand');
    return 'chat';
  }
  if (provider === 'antigravity' && args[0] === 'acp') return args.includes('--help') ? 'probe' : 'chat';
  if (provider === 'claude' && has('--input-format', 'stream-json') && has('--output-format', 'stream-json'))
    return 'chat';
  if (['auth', 'login', 'logout', 'models', 'status', 'whoami', 'account'].includes(args[0])) return 'probe';
  throw new Error('Use this command only as a T3 provider executable');
}

export async function executablePath(config, provider) {
  const value = config.executables[provider];
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('executable path required');
  const file = await realpath(value);
  if (bins.includes(file)) throw new Error('recursive executable');
  await access(value, constants.X_OK);
  return value;
}

export function createAdapter(provider, settings, fetchImpl) {
  const translate = makeTranslator({ ...settings, provider }, fetchImpl);
  const raw = adapters[provider]({ translate, failureText });
  const adapter = provider === 'antigravity' ? groupChunks(raw) : raw;
  return {
    close: () => translate.close(),
    async rewriteInput(msg) {
      try {
        const scope =
          provider === 'codex' && ['turn/start', 'turn/steer'].includes(msg.method)
            ? msg.params?.threadId
            : provider === 'antigravity' && msg.method === 'session/prompt'
              ? msg.params?.sessionId
              : undefined;
        return await translate.atomic(scope, () => adapter.input(msg));
      } catch {
        // Claude SDK user messages are notifications without a response id.
        // Terminate instead of leaving the host waiting for a missing reply.
        if (provider === 'claude' || msg.id == null) throw new Error('input blocked');
        return new LocalReply({
          ...(msg.jsonrpc === '2.0' ? { jsonrpc: '2.0' } : {}),
          id: msg.id,
          error: { code: -32008, message: blocked },
        });
      }
    },
    rewriteOutput: (msg) => adapter.output(msg),
  };
}

export async function launch(provider) {
  try {
    const args = process.argv.slice(2);
    const mode = invocation(provider, args);
    const config = await loadConfig();
    const executable = await executablePath(config, provider);
    const prepare =
      mode === 'chat'
        ? async () => createAdapter(provider, await translationConfig(config.translator))
        : undefined;
    const env = { ...process.env };
    delete env.T3_TRANSLATE_API_KEY;
    delete env.T3_TRANSLATE_CONFIG;
    process.exitCode = await runProcess({
      executable,
      args,
      prepare,
      env,
      wrapperPaths: bins,
      report() {
        process.stderr.write('t3-agent-translate: protocol error or blocked input. No fallback.\n');
      },
    });
  } catch {
    process.stderr.write(
      't3-agent-translate: cannot start provider. Verify command, configuration and key with the offline doctor.\n'
    );
    process.exitCode = 1;
  }
}
