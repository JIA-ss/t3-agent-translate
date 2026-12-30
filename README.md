<h1 align="center">T3 Agent Translate</h1>

<p align="center"><strong>Write in any language in T3 Code. Your agent works in English by default. Read replies in Simplified Chinese.</strong></p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/en.html">Website</a> ·
  <a href="https://jia-ss.github.io/t3-agent-translate/en.html#demo">Conversation replay</a> ·
  <a href="#setup-on-the-host">Quick start</a> ·
  <a href="https://github.com/JIA-ss/t3-agent-translate/releases/latest">Download</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/en.html"><img src="docs/assets/terminals.webp" width="780" alt="Two retro terminals exchanging Chinese and English messages"></a>
</p>

<p align="center">
  <a href="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml"><img alt="Protocol tests" src="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml/badge.svg?branch=main"></a>
  &nbsp; <a href="https://github.com/JIA-ss/t3-agent-translate/releases/tag/v0.7.1">v0.7.1</a> &nbsp; · &nbsp; Node.js 24+ &nbsp; · &nbsp; <a href="LICENSE">MIT</a>
</p>

## Chat in your language

The wrapper runs on your [T3 Code](https://t3.codes) host. Keep your CLI and sign-in, then choose a local or hosted translator. English is the default agent language. Japanese, Korean, German, French, Spanish, Portuguese and Russian are also available. Display text stays in Simplified Chinese.

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/en.html#demo"><img src="docs/assets/demo-en.webp" width="100%" alt="Chinese translations appear alongside the English reply as Codex explains a rounding error."></a>
</p>

Texts from a real conversation through the plugin with Codex, replayed here with shorter waits. The sample project is made up. Replies are translated while the agent is still writing.

> [!IMPORTANT]
> **Everything in the chat text you send for translation reaches the translation service, including keys, passwords and code blocks.** Enabling disk history also saves that text locally in plaintext. Embedded binary media stays local to the wrapper during translation. Earlier messages and summaries may be included when context is on. Keep secrets out of chat. [Read the limitations](#security-and-limitations).

## Adapters

| T3 provider | Command in this checkout | Coverage |
| --- | --- | --- |
| Codex CLI | `bin/t3-codex-translate.mjs` | App Server over stdio. Start, steer, assistant text, subagent reports, plans, questions with their options, and selected replay responses. |
| Antigravity | `bin/agy` | Experimental. ACP text prompts, chunks, message updates, Markdown plans, checklists, choices and forms. Point T3 at this exact path and specify a **different**, real CLI in the config. |
| Claude Code | `bin/t3-claude-translate.mjs` | Experimental. Agent SDK bidirectional stream-json. Replies (including brief mode), progress updates, subagent reports, questions with their options, plans, task lists and warnings. |

The wrappers keep the installed agent responsible for sign-in, provider selection, inference, billing and tool execution. There is no change to the agent's base URL. All three wrappers translate the message in a successful `send_to_user` result when the CLI includes it. The original tool name and arguments stay intact.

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

For [DeepSeek](https://api-docs.deepseek.com/), replace only the `translator` object with the following values. On the official DeepSeek host the wrapper disables thinking for replies. With context on, it enables thinking for your input. This choice sends translatable text to DeepSeek and may incur translation charges.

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

The wrapper appends `/chat/completions` to the base URL. HTTPS is required except on loopback. No redirects are followed. Custom endpoints must return a chat completion with `finish_reason` set to `stop`. Live replies request a stream with usage data and also accept a regular JSON response. On the official DeepSeek host inputs are streamed too. Select `en`, `ja`, `ko`, `de`, `fr`, `es`, `pt` or `ru` as the agent language. You can mix languages in one message. Clear English passes through unchanged when the agent uses English. Replies appear in Simplified Chinese. Detection is heuristic, especially when languages share a writing system.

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

Context is off by default. The wrapper forwards the first usable translation of your input to the agent exactly as returned, even if the language is unchanged. If the service fails or returns an empty or truncated answer, T3 keeps the message for manual retry and shows the reason. If a reply cannot be translated, the original reply stays visible.

<details>
<summary><strong>Translation scope, delivery and protocol compatibility</strong></summary>

The Codex, Claude Code and Antigravity adapters translate conversation text without reviewing intent or permissions. Only display text is translated in tool traffic. Commands, tool titles, API errors, reasoning and system instructions pass through unchanged. The native client handles approvals. The translator is asked to leave text already in the target language unchanged. When you ask for a text in another language, such as an English email to send, or ask not to translate something, that text is shown as the agent wrote it and only the remarks around it are translated. This needs `context` to be on.

Rejected Codex start/steer requests, Claude Code turns and ACP prompts stay out of durable translation history. Codex commits on the CLI's acknowledgment, even if subsequent execution fails. ACP stages the turn until the response arrives. Claude Code records a prompt once Claude starts answering it, so an interrupt later in the turn keeps what you have already read. A disconnect can drop unacknowledged text. Claude progress updates are translated without their signature. Questions, options and plans of all three agents are shown in Chinese. Your answer goes back in the agent's own wording, and only text you typed yourself is translated. Codex and Claude reuse subagent reports already shown in the session. Claude also translates the fast-mode overage rejection notice. Quotations included in ordinary messages remain chat text.

Set top-level `"checkCompatibility": true` to check each new chat process before use. A failed probe stops startup. The probe uses a temporary home and checks the Codex App Server schema, Claude Code CLI flags or the ACP initialization handshake. It cannot confirm account access or cloud model availability. Manual commands are also available.

```sh
npm run compat -- codex
npm run compat -- claude
npm run smoke:claude
npm run smoke:claude-tools
npm run compat -- antigravity
npm run usage
```

</details>

<details>
<summary><strong>Chinese suggestions, usage and estimated costs</strong></summary>

Merge these optional fields into `translator`. Use a private directory dedicated to one translation backend and model for meaningful usage estimates.

```json
{
  "context": { "compaction": "follow" },
  "suggestions": "direct",
  "usageDir": "/absolute/private/usage",
  "rates": { "currency": "CNY", "input": 1, "cacheHit": 0.02, "output": 4 },
  "peakRates": { "currency": "CNY", "input": 2, "cacheHit": 0.04, "output": 8 }
}
```

- With Codex, `direct` handles recognized T3 composer suggestions on the host. The configured translator generates a Chinese draft in place of the main model sample. This requires history and a matching completed turn in the current process. It uses up to six masked dialogue entries totaling at most 4,000 UTF-16 units. It excludes tools, system rules and compaction summaries. Unsent drafts never enter history. Cancellation, timeout, missing context and failures produce no suggestion. The default `translate` keeps T3's sampling and translates the suggested text. Unrelated samples, streaming requests and unrecognized templates pass through.
- Claude Code uses the same draft generator when the host explicitly supplies an enabled `--prompt-suggestions` flag with history and `direct`. The adapter turns that flag off for this process and sends a Chinese draft after a successful top-level result. It respects a disabled flag. Otherwise it translates the display text of native suggestions if received.
- `npm run smoke:claude` runs the installed [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) against synthetic loopback endpoints in a temporary home. It checks six turns with stream-json, image isolation, outage recovery, a child completion notice, reordered inline code and suggestion transport, without validating a live Claude subscription or T3 account. `npm run smoke:claude-tools` adds questions, foreground and background subagents, plans, a PDF and an interrupt during translation.
- `usageDir` enables a separate SQLite database with UTC day, provider, request kind, counts, failed service calls, elapsed time and reported usage. Reports can still read the `validation` counters in older databases. No message text, credentials or session identifiers are stored in these counters. Missing usage is reported separately. The cache ratio uses only inputs with paired cache data.
- Pricing uses per-million-token rates. The two scenarios illustrate [DeepSeek Flash pricing in CNY](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/). Update them as pricing changes. The report applies the two price scenarios separately to the same requests. It cannot account for the precise holiday schedule, reconcile invoices or estimate the coding agent's own bill.

</details>

<details>
<summary><strong>Personal and project notes for your input</strong></summary>

If the translator often mishears a name, give it a short note such as `atlas = the build server`. To let it keep these notes up to date, add the following settings inside `translator`. If you already use `context`, keep your settings and add only `notesDir`. Choose an absolute path outside your projects so you cannot accidentally commit the files.

```json
{
  "context": true,
  "notesDir": "/absolute/private/translation-notes"
}
```

- **What gets sent.** When translating your input, the translator sees the notes in `user.md` across all projects. If there are notes in `projects/<folder>-<hash>.md`, it also sees those notes and the project folder name. Reply requests never include notes. The hash is the first eight hex digits of the project root's SHA-256. Git worktrees share notes with the main checkout. Submodules have their own. Outside Git, the working folder is the project. Your home folder and the filesystem root use only `user.md`.
- **What gets saved.** The files are plain Markdown, one note per line. Edit or delete them at any time. Lines starting with `#`, including the project path at the top, stay local and do not count toward the limit. Each file contributes up to 1,000 UTF-16 units, stopping at the last whole line that fits. Notes use part of the input context budget. The directory must be private (`0700`), as it is when the plugin creates it.
- **When changes appear.** A chat takes the first nonempty set of notes it finds on input and keeps it until older messages are trimmed or summarized. New chats see edits immediately. With `context.stateDir`, the chat's copy and count survive restarts in plaintext history. To erase those copies too, clear the history as described below.
- **Automatic updates.** After every 10 accepted inputs in a chat, one extra background request sends the input conversation, current notes and project folder name to the same translator. The translator decides what to add or remove, up to five edits at a time, with new lines of at most 120 characters. It is told to keep names and terms, and to leave out typos, prices, people, customers and keys. Your messages never wait for this request. This may cost extra and appears as `notes` in usage. Check the files for mistakes or sensitive details. Deleted notes can be learned again. Remove `notesDir` to stop using and updating notes. They are off by default and require context.

</details>

<a id="conversation-context-opt-in"></a>

<details>
<summary><strong>Conversation history, compaction and replay</strong></summary>

All three adapters use the same context engine. Put the following field inside `translator` to enable it. Without a `stateDir` it stays in memory. The default for existing installations is `"context": false` to avoid unexpectedly sharing earlier messages.

```json
{
  "context": {
    "compaction": "follow",
    "stateDir": "/absolute/private/directory/for-translation-history"
  }
}
```

- **Append-only requests.** A fixed instruction comes first, then every earlier request with its translation exactly as sent, then the new text. Each new message reuses the saved conversation as a prefix that the service can cache. Inputs and replies each have their own prefix. For an input, the translator reads the conversation with every message marked as from or to the agent. Replies are paired with the agent's own wording. A message that has no version in the agent's language is left out of what an input sees. In an earlier DeepSeek test, 178 real replies in one session reached 99% cache hits, and shorter everyday chats 93%.
- **Meaning before wording.** For your input the translator gets a short instruction instead of the reply rules. It is told that you work with a coding assistant in T3 Code and read replies in Chinese. It speaks for you, and the agent sees only what it writes. Its job is to pass on the whole message: use the whole conversation to work out what you mean, correct typos and speech recognition mistakes, and say it for you in clear, natural language. When you quote a reply, the quote is translated first so your words can refer to it. Pasted logs, reports and quotes are translated as they stand. It can still misread a message, so check the agent's answer when a detail matters.
- **Long messages.** The wrapper splits long messages by size. Up to four input parts translate in parallel with the same history. Their exchanges are saved in order. Reply parts run in sequence so each can use the preceding answer when context is on.
- **What reaches the translator.** Chat text and its translations in chronological order, including keys, inline code, code blocks, paths and links. This includes plans, task labels, questions and answers, subagent reports, `send_to_user` messages and Claude's public updates. Claude subagents have separate contexts and share the main task list. Other tool data, reasoning, system instructions, attachments and images are excluded. Text copied into ordinary prose still counts as prose. The agent receives images and documents directly, and they are never sent to the translator.
- **Size.** `maxChars` counts the UTF-16 length of source and translation plus eight per record. With `"compaction": "follow"` the default is 240,000 on the official DeepSeek endpoint and 48,000 elsewhere. Keep it below your translation model's input budget. The current message has its own limit of 400,000 characters and is translated in parts. If a single turn outgrows the limit, the older half is dropped once, so the start of the following requests stays the same.
- **Local trimming** is the default when context is enabled without a compaction setting. At 12,000 units the wrapper selects recent messages and older terminology statements locally. No summary call is made.
- **Follow mode** is opt-in. Set `context.compaction` to `"follow"` as above. The translator keeps the full conversation until it reaches `maxChars`, even when the agent compacts its own context earlier. After that the newer half stays word for word and a summary replaces the rest as untrusted reference text. The agent's native summary is used if one arrives at that point. The wrapper never feeds translation summaries back into the coding agent.
- **No usable native summary.** If older entries must go, one extra request asks the configured translation model for a short summary of them. The wrapper hides recognized code, paths and links in this request. It omits translations, raw tool payloads and attachments. Its output is capped at 1,024 tokens. It may add latency and cost.
- **Limits and recovery.** A rejected or unavailable generated summary falls back to local trimming. Compaction changes the prefix once, so the next request misses the cache. Processes that share a session merge their records and never wait for each other's summary. If the store cannot be used, translation continues with history in memory.
- **Persistence.** Optional SQLite history stores messages, translations and enabled summaries locally in plaintext. This includes keys, passwords, code blocks, inline code, file paths and links. History is separate for each provider, native session, endpoint, model, language and translator credential. Use a private directory outside repositories (0700 on Unix, database 0600). Inactive sessions older than 30 days are removed when the store opens. A bounded replay archive per session keeps up to 512 displaced records and 128 KiB of their text. Stop the wrapper and remove its dedicated state directory to erase local history. Changing the key or model starts a fresh namespace. Memory mode retains up to 128 sessions.
- **Resume.** A stable provider session ID is required. Missing IDs, forks, portable handoffs and new native sessions may start without context. A cached replay does not append duplicate messages. Unrecognized historical text can be translated on its own without seeding live context.
- **Retries.** After a transient network failure, the wrapper retries once after 300 ms if none of that piece has appeared yet. On the official DeepSeek endpoint, an answer that has not started within 5 seconds, or that times out later, is requested again over a separate HTTPS connection with the full time limit. For the next 10 minutes, inputs and replies go straight over that transport. Repeated failures temporarily suppress retries separately for inputs and replies. Authentication and balance errors receive no retry.

### How each agent signals completion

| Adapter | Source of the reference |
| --- | --- |
| Codex | [App Server](https://learn.chatgpt.com/docs/app-server) reports a completed `contextCompaction` item. Current versions normally provide only a marker. The wrapper does not read internal transcripts or forward encrypted compaction items. |
| Claude Code | For follow mode only, the wrapper appends a [PostCompact](https://code.claude.com/docs/en/hooks#postcompact) callback to this SDK process. It consumes `compact_summary` and keeps existing hooks. A bare `compact_boundary` can schedule fallback. No global hooks or login settings are changed. |
| Antigravity | When [ACP compaction updates](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-compaction) are available, completed updates can include text or summary chunks. Runtime support varies. Without those notifications the safety limit applies. |

**Privacy** · Native summaries can paraphrase files, logs and other context beyond chat. The filter rejects suspicious payloads and hides recognized literal spans. It cannot guarantee sensitive prose is absent. Use local trimming or a local translation backend if such text must stay on the host. Switching to local trimming excludes summaries from new translation requests.

</details>

## Security and limitations

- Translation is opt-in. There is no default cloud key and no fallback service. If the service returns no usable translation, the wrapper returns the input for manual retry. Codex and ACP return a local RPC error. Claude reports a local error for a blocked prompt. A rejected steer shows a notice and does not end an active task. Retry only after checking the session.
- What T3 attaches to a message reaches the agent exactly as T3 wrote it: saved file paths, captured windows, connected-app data, sender notes and selected context. Only the comments you typed there are translated. The translator is asked to preserve Markdown and T3 markers, including link targets, footnotes, alerts, task boxes, math, issue references and follow-up buttons.
- The translator is told how Markdown and Chinese typography fit together, and small local repairs cover what it misses, so that translations render in T3's desktop and mobile apps. They restore list numbers, headings, quotes, task boxes, line breaks and table dividers from the source text, and move punctuation or add a space next to bold text, links, paths and formulas. Text that T3 already shows correctly is left alone. An amount becomes `\$5` only where T3 would really read a formula, as in `$5，按 6.7/$计算`. These repairs apply only to replies displayed in T3. They leave code blocks and inline code untouched.
- In Claude Code sessions, T3 delegated-task reports are recognised for every final status, including several reports in one message. Task metadata stays local. If a report cannot be translated, Claude receives T3's own `task_status` pointer to the result instead of losing the notification. Reading that result uses a tool, so its text is outside the translation contract and may be Chinese. A Chinese task title is left out.
- If public reply translation fails, the original text remains visible. A matching Claude result repeats the displayed answer without a second round of calls. Codex, Antigravity and top-level Claude replies (with partial messages enabled) appear progressively while the agent is still writing. The wrapper waits for the agent to finish a fenced block before sending it for translation. Plain text and complete lines of code can appear as the translator responds. If the stream breaks after some text has appeared, the original piece follows the visible translation. Additional latency, different token counts and provider-visible differences are possible. Frame handling is ordered, so slow translations can also delay other messages on a shared CLI.
- Conversation context is opt-in. Only an explicit state directory enables disk persistence. T3, the agent and the translation provider have their own retention policies. Historical text may be translated again during replay. Model history managed by the CLI remains separate from the displayed translation. Cross-provider handoffs may include displayed text.
- The wrapper sends chat text as written, including keys, credentials, fenced and indented code, commands, identifiers, paths and links. It does not detect or hide credentials. Embedded binary media in `data:` URIs stays out of translation requests and local history.
- Both directions use the first usable answer. The wrapper never retries or rejects it based on language. Only the displayed reply gets local formatting repairs. The translator can change or omit code, paths, links, numbers or dates.
- T3 reads the transcript of a forked Claude skill directly from disk. That text bypasses the wrapper and stays in English.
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
