<h1 align="center">T3 Agent Translate</h1>

<p align="center"><strong>Chat in Chinese in T3 Code. Your coding agent works in English. Replies come back in Chinese.</strong></p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/en.html">Website</a> ·
  <a href="https://jia-ss.github.io/t3-agent-translate/en.html#demo">Interactive demo</a> ·
  <a href="#setup-on-the-host">Quick start</a> ·
  <a href="https://github.com/JIA-ss/t3-agent-translate/releases/latest">Download</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/en.html"><img src="docs/assets/terminals.webp" width="780" alt="Two retro terminals exchanging Chinese and English messages"></a>
</p>

<p align="center">
  <a href="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml"><img alt="Protocol tests" src="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml/badge.svg?branch=main"></a>
  &nbsp; <a href="https://github.com/JIA-ss/t3-agent-translate/releases/tag/v0.4.3">v0.4.3</a> &nbsp; · &nbsp; Node.js 24+ &nbsp; · &nbsp; <a href="LICENSE">MIT</a>
</p>

## One conversation, two languages

The wrapper runs on your [T3 Code](https://t3.codes) host. Keep your CLI and sign-in, then choose a local or hosted translator. English is the default agent language. Japanese, Korean, German, French, Spanish, Portuguese and Russian are also available. Display text stays in Simplified Chinese.

| Turn | Your T3 chat | Agent conversation |
| --- | --- | --- |
| Request | 只检查 `main.ts`，不要修改文件。 | Only inspect `main.ts`. Do not modify any files. |
| Reply | 我在 `main.ts` 里发现了一个未使用的变量。文件未改动。 | I found an unused variable in `main.ts`. No files were changed. |

[Switch the language in this preset example](https://jia-ss.github.io/t3-agent-translate/en.html#demo) to compare the filename and the instruction to leave files unchanged.

> [!IMPORTANT]
> **Your translator receives chat text.** Optional context can include earlier messages and summaries. Project rules, tools, files and approvals can reach the agent independently. Use a local translator for sensitive work and keep secrets out of chat. [Read the limitations](#security-and-limitations).

## Adapters

| T3 provider | Command in this checkout | Coverage |
| --- | --- | --- |
| Codex CLI | `bin/t3-codex-translate.mjs` | App Server over stdio. Start, steer, assistant and plan text, and selected replay responses. |
| Antigravity | `bin/agy` | Experimental. ACP text prompts, chunks and message updates. Point T3 at this exact path and specify a **different**, real CLI in the config. |
| Claude Code | `bin/t3-claude-translate.mjs` | Experimental. Agent SDK bidirectional stream-json. Public text, explicitly marked progress updates and successful result text. |

The wrappers keep the installed agent responsible for sign-in, provider selection, inference, billing and tool execution. There is no change to the agent's base URL. Agent UI text, reasoning, tool messages, permissions and system instructions are outside the translation contract.

This independent, experimental project is unaffiliated with T3 and the agent providers.

## Setup on the host

Use Node.js 24+ and an installed agent CLI on the Mac or Linux host running T3. There are no npm dependencies to install. Start with a separate test provider and synthetic messages.

### 1. Get the wrapper

[Download and extract the latest release](https://github.com/JIA-ss/t3-agent-translate/releases/latest) and open a terminal in that folder. To install from source instead, run these commands.

```sh
git clone https://github.com/JIA-ss/t3-agent-translate.git
cd t3-agent-translate
```

### 2. Create a private configuration

The example uses Codex. Run `command -v claude` or `command -v agy` for the other CLIs.

```sh
command -v codex
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/t3-agent-translate"
mkdir -p "$config_dir"
chmod 700 "$config_dir"
test -e "$config_dir/config.json" || cp config.example.json "$config_dir/config.json"
```

### 3. Choose a translation backend

Edit `config.json`. Use absolute paths to the original binaries. Keep only the providers you use. The sample below uses a running, local OpenAI-compatible chat completions server. Replace the model name with one actually served by your endpoint.

```json
{
  "executables": {
    "codex": "/absolute/path/to/codex"
  },
  "translator": {
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "your-local-model",
    "modelLanguage": "en",
    "timeoutMs": 12000
  }
}
```

<details>
<summary><strong>Use DeepSeek instead</strong></summary>

For [DeepSeek](https://api-docs.deepseek.com/), replace only the `translator` object with the following values. The wrapper disables thinking on the official DeepSeek host. This choice sends translatable text to DeepSeek and may incur translation charges.

```json
{
  "baseUrl": "https://api.deepseek.com",
  "model": "deepseek-flash",
  "apiKeyFile": "/absolute/path/to/a/private/key-file",
  "modelLanguage": "en",
  "timeoutMs": 12000
}
```

The key file holds just the translator key. Store it outside the repository with permissions `0600` on Unix. Alternatively set `T3_TRANSLATE_API_KEY` in the host process environment without configuring `apiKeyFile`. No agent sign-in token is needed by the translator. The wrapper removes its own two environment variables from the child environment. Do not use a shared or customer key.

</details>

<details>
<summary><strong>Endpoint requirements and language codes</strong></summary>

The wrapper appends `/chat/completions` to the base URL. HTTPS is required except on loopback. No redirects are followed. Custom endpoints must return a non-streaming chat completion with `finish_reason` set to `stop`. Select `en`, `ja`, `ko`, `de`, `fr`, `es`, `pt` or `ru` as the target for Chinese inputs. Non-Han input is assumed to be in the desired language already. Chinese display is fixed. Detection is heuristic, especially when languages share a writing system.

</details>

### 4. Verify offline and connect T3

Choose the command for your agent. Set `T3_TRANSLATE_CONFIG` to use another absolute config path.

```sh
node bin/doctor.mjs doctor codex
node bin/doctor.mjs doctor claude
node bin/doctor.mjs doctor antigravity
```

In T3 Code on the same host, open **Settings → Providers**, select the CLI-backed instance and set **Command** to the absolute wrapper path printed by the doctor. Ensure `node` is on that process's PATH. Keep the original login and config folder. A running agent session may need to be restarted after its work finishes. To roll back, restore the previous Command and restart the agent session. The wrapper is for the host's stdio protocol, not a general-purpose interactive CLI.

A phone connected to the same host and using that provider should see the host's translated replies. Other hosts, other providers and old chat records are unaffected. Native mobile behavior has not been verified.

<a id="version-04-safeguards-and-diagnostics"></a>

## Advanced settings

Context is off by default. A blocked input stays on the host side of the agent connection. If only the translated reply is missing, check whether the task already ran before you retry.

<details>
<summary><strong>Instruction checks, delivery and protocol compatibility</strong></summary>

For translated Codex, Claude Code and Antigravity inputs, local checks catch clear losses of English negation and read-only limits. For potentially sensitive actions a second request asks the configured translation backend to compare the masked source and proposed translation without history. Uncertain, unavailable or negative verification blocks delivery with `-32009`. This costs extra time and tokens. Both passes can make the same mistake. Keep execution approvals in place. Text that already bypasses translation does not go through the verifier.

Rejected Codex start/steer requests, Claude Code turns and ACP prompts stay out of durable translation history. Codex commits on the CLI's acknowledgment, even if subsequent execution fails. ACP stages the turn until the response arrives. Claude Code waits for a successful top-level result. A disconnect can drop unacknowledged text. Claude progress marked as public narration is translated separately, without its signature or prior conversation. Ordinary reasoning summaries, approvals and tool calls pass through unchanged outside the translation history. Quotations included in ordinary messages remain chat text.

Set top-level `"checkCompatibility": true` to check each new chat process before use. A failed probe stops startup. The probe uses a temporary home and checks the Codex App Server schema, Claude Code CLI flags or the ACP initialization handshake. It cannot confirm account access or cloud model availability. Manual commands are also available.

```sh
npm run compat -- codex
npm run compat -- claude
npm run smoke:claude
npm run compat -- antigravity
npm run usage
```

</details>

<details>
<summary><strong>Chinese suggestions, usage and estimated costs</strong></summary>

Merge these optional fields into `translator`. Use a private directory dedicated to one translation backend and model for meaningful usage estimates.

```json
{
  "context": { "compaction": "follow", "maxChars": 48000 },
  "suggestions": "direct",
  "usageDir": "/absolute/private/usage",
  "rates": { "currency": "CNY", "input": 1, "cacheHit": 0.02, "output": 4 },
  "peakRates": { "currency": "CNY", "input": 2, "cacheHit": 0.04, "output": 8 }
}
```

- With Codex, `direct` handles recognized T3 composer suggestions on the host. The configured translator generates a Chinese draft in place of the main model sample. This requires history and a matching completed turn in the current process. It uses up to six masked dialogue entries totaling at most 4,000 UTF-16 units. It excludes tools, system rules and compaction summaries. Unsent drafts never enter history. Cancellation, timeout, missing context and failures produce no suggestion. The default `translate` keeps T3's sampling and translates the suggested text. Unrelated samples, streaming requests and unrecognized templates pass through.
- Claude Code uses the same draft generator when the host explicitly supplies an enabled `--prompt-suggestions` flag with history and `direct`. The adapter turns that flag off for this process and sends a Chinese draft after a successful top-level result. It respects a disabled flag. Otherwise it translates the display text of native suggestions if received.
- `npm run smoke:claude` runs the installed [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) against synthetic loopback endpoints in a temporary home. It checks six turns with stream-json, image isolation, outage recovery, a child completion notice, reordered inline code, suggestion transport and a guarded input, without validating a live Claude subscription or T3 account.
- `usageDir` enables a separate SQLite database with UTC day, provider, request kind, counts, failed service calls, elapsed time and reported usage. The separate `validation` counters distinguish rejected translations and retries from backend outages. No message text, credentials or session identifiers are stored in these counters. Missing usage is reported separately. The cache ratio uses only inputs with paired cache data.
- Pricing uses per-million-token rates. The two scenarios illustrate [DeepSeek Flash pricing in CNY](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/). Update them as pricing changes. The report applies the two price scenarios separately to the same requests. It cannot account for the precise holiday schedule, reconcile invoices or estimate the coding agent's own bill.

</details>

<a id="conversation-context-opt-in"></a>

<details>
<summary><strong>Conversation history, compaction and replay</strong></summary>

All three adapters use the same context engine. Put the following field inside `translator` to enable it. Without a `stateDir` it stays in memory. The default for existing installations is `"context": false` to avoid unexpectedly sharing earlier messages.

```json
{
  "context": {
    "compaction": "follow",
    "maxChars": 48000,
    "stateDir": "/absolute/private/directory/for-translation-history"
  }
}
```

- **What reaches the translator.** A fixed instruction, the masked originals of earlier user and assistant messages in chronological order, and the current text with its target language. Earlier translations are for local display only. Plain messages already in the target language can become reference text on the next call. Structured tool results, reasoning, system instructions, attachments and images are excluded. Text copied into ordinary prose still counts as prose. Claude can pass supported inline images directly to its CLI without sending them to the translator. Other unsupported attachments are blocked.
- **Local trimming** is the default when context is enabled without a compaction setting. At 12,000 history units (UTF-16 length plus eight per record), the wrapper selects recent messages and older terminology statements locally. No summary call is made. The current message has its own limit of 32,000 units.
- **Follow mode** is opt-in. Set `context.compaction` to `"follow"` as above. The trigger is an observed completion, never just a typed slash command. A usable native summary becomes untrusted reference text in the translator's next requests. A later summary replaces it. The wrapper never feeds translation summaries back into the coding agent.
- **No usable native summary.** A completion marker queues one extra request to the configured translation model, such as DeepSeek Flash, when the next live text is processed. This call uses the previous reference and this session's masked originals, without display translations, raw tool payloads or attachments. Its output is capped at 1,024 tokens. It may add latency and cost. A separate 48,000-unit default safety limit covers missing signals. Keep `maxChars` below your translation model's input budget. Existing explicit limits still apply.
- **Limits and recovery.** A rejected or unavailable generated summary falls back to local trimming. A successful compaction changes the prefix, so cache hits may drop. The session tracks recent event identifiers and saves completed summaries independently of the next translation. A concurrent summary writer may temporarily block that session. After an interrupted attempt, the next operation following the timeout trims locally.
- **Persistence.** Optional SQLite stores masked originals, translations and enabled summaries locally in plaintext, partitioned by provider, native session, endpoint, model, language and translator credential. Use a private directory outside repositories (0700 on Unix, database 0600). Inactive sessions older than 30 days are removed when the store opens. A bounded replay archive per session keeps up to 512 displaced records and 128 KiB of their text. Stop the wrapper and remove its dedicated state directory to erase local history. Changing the key or model starts a fresh namespace. Memory mode retains up to 128 sessions.
- **Resume.** A stable provider session ID is required. Missing IDs, forks, portable handoffs and new native sessions may start without context. A cached replay does not append duplicate messages. Unrecognized historical text can be translated on its own without seeding live context. Failed language or placeholder validation with context retries just the current text once. Transport or credential errors do not retry. Rejected user input never reaches the agent. For replies, the wrapper preserves the original text if translation fails.

### How each agent signals completion

| Adapter | Source of the reference |
| --- | --- |
| Codex | [App Server](https://learn.chatgpt.com/docs/app-server) reports a completed `contextCompaction` item. Current versions normally provide only a marker. The wrapper does not read internal transcripts or forward encrypted compaction items. |
| Claude Code | For follow mode only, the wrapper appends a [PostCompact](https://code.claude.com/docs/en/hooks#postcompact) callback to this SDK process. It consumes `compact_summary` and keeps existing hooks. A bare `compact_boundary` can schedule fallback. No global hooks or login settings are changed. |
| Antigravity | When [ACP compaction updates](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-compaction) are available, completed updates can include text or summary chunks. Runtime support varies. Without those notifications the safety limit applies. |

**Privacy** · Native summaries can paraphrase files, logs and other context beyond chat. The filter rejects suspicious payloads and hides recognized literal spans. It cannot guarantee sensitive prose is absent. Use local trimming or a local translation backend if such text must stay on the host. Switching to local trimming excludes summaries from new translation requests.

</details>

## Security and limitations

- Translation is opt-in. There is no default cloud key and no fallback service. Inbound translation errors, malformed placeholders and unsupported prompt attachments block the translated turn. Codex and ACP return a local RPC error. Claude reports a local error for a blocked prompt. A rejected steer with a prompt identifier uses a refusal event to avoid ending an active task. Retry only after checking the session.
- In Claude Code sessions, T3 delegated-task reports are recognised for every final status, including several reports in one message. Task metadata stays local. If a report cannot be translated safely, Claude receives T3's own `task_status` pointer to the result instead of losing the notification. Reading that result uses a tool, so its text is outside the translation contract and may be Chinese. A Chinese task title is left out.
- If public reply translation fails, the original text remains visible. Claude can combine independently validated paragraphs from the existing retry. A paragraph that still fails is shown in its original language. Only fully validated translations enter history. A matching Claude result repeats the displayed answer without a second round of calls. Codex buffers deltas to paragraph or item completion. ACP groups adjacent text fragments. Claude waits for complete assistant text. Additional latency, different token counts and provider-visible differences are possible. Frame handling is ordered, so slow translations can also delay other messages on a shared CLI.
- Conversation context is opt-in. Only an explicit state directory enables disk persistence. T3, the agent and the translation provider have their own retention policies. Historical text may be translated again during replay. Only ordinary chat messages are covered, and model history managed by the CLI remains separate from the displayed translation. Cross-provider handoffs may include displayed text.
- Code fences, inline code, paths, URLs and numbers receive best-effort placeholder protection. Both placeholders and language checks can reject legitimate input. Inputs containing recognized secrets are rejected. The original text of a public reply may still be visible on screen, including any secrets the agent printed. This is not comprehensive redaction. Do not paste secrets. Unsupported media or embedded context may require using an unwrapped session. A trusted translator is important because its words can affect what the agent does.
- Outgoing instructions require every placeholder exactly once in source order. For Chinese display only, inline code, names and measurements can change order within a span of prose. For example, “remove X from Y” can become “从 Y 删除 X”. Live replies and cached history restore each literal by its own key. Missing, duplicated or unfamiliar keys still fail validation. Line breaks, table and link delimiters, and fixed literals such as URLs separate spans. Ranges and corresponding version and multiplier pairs stay together. These checks cannot guarantee semantic accuracy.
- No global system-prompt changes, account impersonation or attempts to hide the integration. Authentication and use of the installed agents remain subject to each vendor's terms. This project does not certify account eligibility or compatibility with future releases.

## Verification

Run these commands from a source checkout. The compact release archive omits test fixtures.

```sh
npm test
npm run stress:context
npm run smoke:codex
npm run smoke:compaction
```

The first command runs deterministic tests, including synthetic peers for all three protocols. The offline stress test interleaves two sessions and reopens the local store. The two smoke tests require a local `codex` binary. The compaction test exercises manual and automatic compaction with synthetic usage counts. The chat smoke test checks the regular conversation path. It creates a temporary home and a loopback model and translator, verifies two turns, then simulates translation downtime. It does not use a real API key. On macOS we also observed an isolated T3 Nightly 0.1.18-nightly.20261224.6720 starting the Codex wrapper and Codex CLI 0.178.0. Separate macOS checks used synthetic chats with the installed Codex and Antigravity CLIs and a live translation backend. A 390×844 paired T3 web client also passed a two-turn reload test with loopback endpoints. These tests do not establish behavior on a physical phone or verify live Claude account access.

## Credits

- [omry/t3-agent-proxy](https://github.com/omry/t3-agent-proxy) provided the child-process and framing foundation. Its instruction, policy and tool rewrites are excluded.
- [Nigmat-future/codex-zh-bridge](https://github.com/Nigmat-future/codex-zh-bridge) informed literal protection. This project uses a stdio interface and blocks failed input translations.
- [seo-rii/codex-webui](https://github.com/seo-rii/codex-webui) is a design reference for separating the displayed language from the agent conversation.

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the retained MIT notices.
