import path from 'node:path';
import { probeCompatibility } from './compat.mjs';
import { ReviewError } from './guard.mjs';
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
// Name the cause without quoting any part of the message.
const reasons = {
  'possible secret': '未发送：消息里疑似包含密钥或密码，为避免发给翻译服务已拦截。请把它存到本机文件，再告诉我文件路径。',
  'protected text contains Han characters': '未发送：代码、路径或链接里包含中文，无法安全翻译。请去掉反引号，或把这段内容存到文件后发送路径。',
  'incomplete fence': '未发送：代码块没有正确结束。请补全 ``` 后重试。',
  'embedded media unsupported': '未发送：消息正文里包含内嵌媒体数据。请改用附件发送。',
  'text too long': '未发送：单条消息超过 32000 个字符。请分段发送，或存到文件后发送路径。',
};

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
  if (provider === 'antigravity' && args[0] === 'usage') return 'probe';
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
  const raw = adapters[provider]({
    translate, failureText, directSuggestion: settings.directSuggestion, sessionHint: settings.sessionHint,
  });
  const adapter = provider === 'antigravity' ? groupChunks(raw) : raw;
  // Keep original text and user echoes provisional until the CLI accepts the RPC.
  // ACP responds at the end of the turn. Flush its streamed output before settling.
  const pending = new Map();
  return {
    close() {
      raw.close?.();
      pending.clear();
      translate.close();
    },
    async rewriteInput(msg) {
      try {
        const codex = provider === 'codex' && ['turn/start', 'turn/steer'].includes(msg.method);
        const acp = provider === 'antigravity' && msg.method === 'session/prompt';
        if (!codex && !acp) return await adapter.input(msg);
        const scope = codex ? msg.params?.threadId : msg.params?.sessionId;
        if (msg.id == null || pending.has(msg.id) || pending.size >= 128)
          throw new Error('Invalid or duplicate RPC');
        const draft = [];
        const save = [];
        const result = await translate.atomic(scope, () => adapter.input(msg, (fn) => save.push(fn)), draft);
        pending.set(msg.id, { scope, draft, save, method: msg.method });
        return result;
      } catch (error) {
        const review = error instanceof ReviewError;
        const reason = review ? '未发送：无法确认译文保留了操作范围和授权限制。请重新表述。' : (reasons[error?.message] ?? blocked);
        if (provider === 'claude') return raw.rejectInput(msg, reason);
        if (msg.id == null) throw new Error('input blocked');
        return new LocalReply({
          ...(msg.jsonrpc === '2.0' ? { jsonrpc: '2.0' } : {}),
          id: msg.id,
          error: {
            code: review ? -32009 : -32008,
            message: reason,
          },
        });
      }
    },
    async rewriteOutput(msg) {
      const rpc = msg.method == null && pending.get(msg.id);
      const response = await adapter.output(msg);
      if (rpc && ('error' in msg || 'result' in msg)) {
        pending.delete(msg.id);
        const r = msg.result;
        const accepted =
          !msg.error &&
          !!r &&
          (rpc.method === 'turn/start'
            ? !!r.turn?.id && !['failed', 'interrupted'].includes(r.turn.status)
            : rpc.method === 'turn/steer'
              ? !!r.turnId
              : ['end_turn', 'max_tokens', 'max_turn_requests'].includes(r.stopReason));
        if (accepted) for (const save of rpc.save) save();
        try {
          await translate.settle(rpc.scope, rpc.draft, accepted);
        } catch {
          // The CLI has already acted. Never lose its acknowledgment or send twice.
          process.stderr.write('t3-agent-translate: could not save confirmed dialogue.\n');
        }
      }
      return response;
    },
  };
}

// The official CLI offers this switch specifically for optional draft generation.
// Respect a disabled switch and never alter unrelated launch flags.
export function claudeSuggestionArgs(args) {
  const i = args.findIndex((a) => a === '--prompt-suggestions' || a.startsWith('--prompt-suggestions='));
  if (i < 0) return null;
  const next = args[i + 1],
    inline = args[i].includes('=');
  const arg = inline ? args[i].slice(args[i].indexOf('=') + 1) : next;
  if (!inline && (arg === undefined || arg.startsWith('--')))
    return [...args.slice(0, i), '--prompt-suggestions', 'false', ...args.slice(i + 1)];
  if (!['true', '1', 'yes', 'on'].includes(arg)) return null;
  return [...args.slice(0, i), '--prompt-suggestions', 'false', ...args.slice(i + (inline ? 1 : 2))];
}

export async function launch(provider) {
  try {
    const args = process.argv.slice(2);
    const mode = invocation(provider, args);
    const config = await loadConfig();
    const executable = await executablePath(config, provider);
    if (mode === 'chat' && config.checkCompatibility === true) {
      const report = await probeCompatibility(provider, executable);
      if (!report.ok) {
        process.stderr.write('t3-agent-translate: incompatible CLI. Run the compat check before retrying.\n');
        process.exitCode = 1;
        return;
      }
    }
    const prepare =
      mode === 'chat'
        ? async () => {
            const settings = await translationConfig(config.translator);
            if (provider === 'claude') {
              const i = args.findIndex((arg) => arg === '--session-id' || arg === '--resume');
              if (i >= 0 && /^[0-9a-f-]{36}$/i.test(args[i + 1])) settings.sessionHint = args[i + 1];
            }
            const translated =
              provider === 'claude' && settings.suggestions === 'direct' && settings.context
                ? claudeSuggestionArgs(args)
                : null;
            const adapter = createAdapter(provider, { ...settings, directSuggestion: !!translated });
            return translated ? { ...adapter, args: translated } : adapter;
          }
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
