import path from 'node:path';
import { probeCompatibility } from './compat.mjs';
import { fileURLToPath } from 'node:url';
import { access, constants, realpath } from 'node:fs/promises';
import { createCodex } from './codex.mjs';
import { createClaude } from './claude.mjs';
import { createAntigravity } from './antigravity.mjs';
import { runProcess } from './process.mjs';
import { streamOutput } from './stream.mjs';
import { LocalReply } from './framing.mjs';
import { makeTranslator, failureText, TranslationUnavailable } from './translate.mjs';
import { loadConfig, translationConfig } from './config.mjs';

const adapters = { codex: createCodex, antigravity: createAntigravity, claude: createClaude };
const bins = ['t3-codex-translate.mjs', 't3-claude-translate.mjs', 'agy', 'doctor.mjs'].map((file) =>
  fileURLToPath(new URL('../bin/' + file, import.meta.url))
);
const unavailable = '翻译服务暂不可用，这条输入未发送给模型。原消息保留在 T3，请稍后重试。';
const inputFaults = {
  timeout: '翻译超时，这条输入未发送给模型。原消息保留在 T3，请稍后重试。',
  balance: '未发送：翻译服务的账户余额不足。原消息保留在 T3，请充值后重试。',
  access: '未发送：翻译服务拒绝访问，密钥无效或没有权限。原消息保留在 T3，请检查插件配置后重试。',
};
const blocked = '未发送：翻译服务没有给出完整译文。原消息保留在 T3，请重试。';
// Name the cause without quoting any part of the message.
const reasons = {
  'refused by service': '未发送：翻译服务拒绝翻译其中一段内容。原消息保留在 T3，请换个说法后重试。',
  'text too long': '未发送：单条消息超过 40 万个字符。请分段发送，或存到文件后发送路径。',
};

export function invocation(provider, args) {
  const has = (flag, value) =>
    args.includes(flag + '=' + value) || (args.includes(flag) && args[args.indexOf(flag) + 1] === value);
  if (['--version', '-V', '--help', '-h', 'version', 'help'].includes(args[0])) return 'probe';
  const schema = (flag) =>
    args
      .slice(0, args.includes('--') ? args.indexOf('--') : args.length)
      .some((arg, i) =>
        arg === flag
          ? !!args[i + 1] && !args[i + 1].startsWith('-')
          : arg.startsWith(flag + '=') && arg.length > flag.length + 1
      );
  if (provider === 'codex' && args[0] === 'exec' && schema('--output-schema')) return 'probe';
  if (
    provider === 'claude' &&
    args[0] === '-p' &&
    schema('--json-schema') &&
    (has('--output-format', 'json') ||
      (has('--input-format', 'stream-json') && has('--output-format', 'stream-json')))
  )
    return 'probe';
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
    translate,
    failureText,
    directSuggestion: settings.directSuggestion,
    sessionHint: settings.sessionHint,
    partialMessages: settings.partialMessages,
  });
  const stream = streamOutput(provider, raw);
  const interrupted = (msg) => msg.request?.subtype === 'interrupt' || ['turn/interrupt', 'session/cancel'].includes(msg.method);
  // Keep original text and user echoes provisional until the CLI accepts the RPC.
  // ACP responds at the end of the turn. Flush its streamed output before settling.
  const pending = new Map();
  // A start or fork names the new chat only in its response.
  const opening = new Map();
  const opens = provider === 'codex'
    ? ['thread/start', 'thread/resume', 'thread/fork']
    : ['session/new', 'session/load', 'session/resume', 'session/fork'];
  return {
    urgentInput(msg) {
      // Only Claude can withdraw a prompt that is still being translated. For
      // the others a stop must stay behind the prompt it stops.
      if (interrupted(msg)) stream.cancel();
      return raw.urgentInput?.(msg);
    },
    flushOutput: stream.flush,
    cancelOutput: stream.cancel,
    // Claude finishes accepted work by itself after the end of its input.
    ...(provider === 'claude' ? { drainMs: 30000 } : {}),
    abort() {
      stream.cancel();
      translate.abort();
    },
    close() {
      stream.cancel();
      raw.close?.();
      pending.clear();
      opening.clear();
      translate.close();
    },
    async rewriteInput(msg) {
      if (interrupted(msg) ||
          (provider === 'claude' && msg.type === 'user' && msg.message?.role === 'user' && !msg.tool_use_result))
        stream.cancel();
      try {
        if (translate.cwd && msg.id != null && opens.includes(msg.method)) {
          if (opening.size >= 512) opening.delete(opening.keys().next().value);
          const { cwd, threadId, sessionId } = msg.params ?? {};
          opening.set(msg.id, { cwd, id: msg.method.endsWith('/fork') ? undefined : threadId ?? sessionId });
        }
        const codex = provider === 'codex' && ['turn/start', 'turn/steer'].includes(msg.method);
        const acp = provider === 'antigravity' && msg.method === 'session/prompt';
        if (!codex && !acp) return await raw.input(msg);
        const scope = codex ? msg.params?.threadId : msg.params?.sessionId;
        if (msg.id == null || pending.has(msg.id) || pending.size >= 128)
          throw new Error('Invalid or duplicate RPC');
        const draft = [];
        const save = [];
        const result = await translate.atomic(scope, () => raw.input(msg, (fn) => save.push(fn)), draft);
        pending.set(msg.id, { scope, draft, save, method: msg.method });
        return result;
      } catch (error) {
        const reason =
          error instanceof TranslationUnavailable
            ? (inputFaults[error.reason] ?? unavailable)
            : Object.hasOwn(reasons, error?.message)
              ? reasons[error.message]
              : blocked;
        if (provider === 'claude') return raw.rejectInput(msg, reason);
        if (msg.id == null) throw new Error('input blocked');
        return new LocalReply({
          ...(msg.jsonrpc === '2.0' ? { jsonrpc: '2.0' } : {}),
          id: msg.id,
          error: {
            code: -32008,
            message: reason,
          },
        });
      }
    },
    async rewriteOutput(msg, emit) {
      if (msg.method == null && opening.has(msg.id)) {
        const ref = opening.get(msg.id);
        opening.delete(msg.id);
        const r = msg.result;
        if (r && !msg.error) {
          const chat = r.thread ?? r.session;
          translate.cwd(chat?.id ?? r.threadId ?? r.sessionId ?? ref.id, chat?.cwd ?? r.cwd ?? ref.cwd);
        }
      }
      const rpc = msg.method == null && pending.get(msg.id);
      const response = emit || provider === 'antigravity' ? await stream.output(msg, emit) : await raw.output(msg);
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

// A fork gets a new session ID, so the resumed one says nothing about it.
export function claudeSession(args) {
  const value = (flag) => {
    const i = args.findIndex((arg) => arg === flag || arg.startsWith(flag + '='));
    const id = i < 0 ? '' : args[i] === flag ? args[i + 1] : args[i].slice(flag.length + 1);
    return /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
  };
  return value('--session-id') ?? (args.includes('--fork-session') ? undefined : value('--resume'));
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
              settings.sessionHint = claudeSession(args);
              settings.partialMessages = args.includes('--include-partial-messages');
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
      report(code) {
        process.stderr.write('t3-agent-translate: ' + String(code).replaceAll('_', ' ') + '.\n');
      },
    });
  } catch {
    process.stderr.write(
      't3-agent-translate: cannot start provider. Verify command, configuration and key with the offline doctor.\n'
    );
    process.exitCode = 1;
  }
}
