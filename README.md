# t3-agent-translate

[简体中文](README.zh-CN.md) · [Upstream credits](THIRD_PARTY_NOTICES.md) · MIT

A local translation wrapper for [T3 Code](https://t3.codes). Write a request in Chinese, let your installed coding agent work in English, and read the translated response in Chinese. An independent, experimental project. No T3 fork, new model gateway or account sharing is required.

```text
T3 desktop or phone
       ↕
T3 host → translation wrapper ↔ your translation backend
                ↕
       original agent CLI ↔ its model provider
```

**Scope: chat text only.** This is not a data loss prevention boundary. The agent can independently send project instructions, tool results, files, approval responses or other unmodified context to its provider. T3 may also use separate models for titles, voice cleanup and handoffs. A remote translator receives the text it translates in both directions. Use local inference for sensitive conversations. Read [Security and limitations](#security-and-limitations) before using a real account.

## Adapters

| T3 provider | Command in this checkout | Coverage |
| --- | --- | --- |
| Codex CLI | `bin/t3-codex-translate.mjs` | App Server over stdio. Start, steer, assistant and plan text, and selected replay responses. |
| Antigravity | `bin/agy` | Experimental. ACP text prompts, chunks and message updates. Point T3 at this exact path and specify a **different**, real CLI in the config. |
| Claude Code | `bin/t3-claude-translate.mjs` | Experimental. Agent SDK bidirectional stream-json. Final text blocks and successful result text. |

The wrappers keep the installed agent responsible for sign-in, provider selection, inference, billing and tool execution. There is no change to the agent's base URL. Agent UI text, reasoning, tool messages, permissions and system instructions are outside the translation contract.

## Setup on the host

Use Node.js 24+ and a compatible, installed agent. There are no runtime dependencies. Use the Mac or Linux host running your T3 environment. Start with a separate test provider and synthetic messages.

1. Clone the repository and prepare a private configuration directory.

```sh
git clone https://github.com/JIA-ss/t3-agent-translate.git
cd t3-agent-translate
command -v codex
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/t3-agent-translate"
mkdir -p "$config_dir"
chmod 700 "$config_dir"
test -e "$config_dir/config.json" || cp config.example.json "$config_dir/config.json"
```

2. Edit `config.json`. Use absolute paths to the original binaries. Keep only the providers you use. The sample below uses a running, local OpenAI-compatible chat completions server. Replace the model name with one actually served by your endpoint.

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

3. For [DeepSeek](https://api-docs.deepseek.com/), replace only the `translator` object with the following values. The wrapper disables thinking on the official DeepSeek host. This choice sends translatable text to DeepSeek and may incur translation charges.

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

The wrapper appends `/chat/completions` to the base URL. HTTPS is required except on loopback. No redirects are followed. Custom endpoints must return a non-streaming chat completion with `finish_reason` set to `stop`. Select `en`, `ja`, `ko`, `de`, `fr`, `es`, `pt` or `ru` as the target for Chinese inputs. Non-Han input is assumed to be in the desired language already. Chinese display is fixed. Detection is heuristic, especially when languages share a writing system.

4. Verify setup offline. Use `T3_TRANSLATE_CONFIG` to select another absolute config path if needed.

```sh
node bin/doctor.mjs doctor codex
# Other options: doctor antigravity, doctor claude
```

5. In T3 Code on the same host, open **Settings → Providers**, select the CLI-backed instance and set **Command** to the absolute wrapper path printed by the doctor. Ensure `node` is on that process's PATH. Keep the original login and config folder. A running agent session may need to be restarted after its work finishes. To roll back, restore the previous Command and restart the agent session. The wrapper is for the host's stdio protocol, not a general-purpose interactive CLI.

A phone connected to the same host and using that provider should see the host's translated replies. Other hosts, other providers and old chat records are unaffected. Native mobile behavior has not been verified.

## Conversation context (opt-in)

All three adapters use the same context engine. Put the following field inside `translator` to enable it. Without a `stateDir` it stays in memory. The default for existing installations is `"context": false` to avoid unexpectedly sharing earlier messages.

```json
{
  "context": {
    "maxChars": 12000,
    "stateDir": "/absolute/private/directory/for-translation-history"
  }
}
```

- **What reaches the translator.** A fixed instruction, the masked originals of earlier user and assistant messages in chronological order, and the current text with its target language. Earlier translations are for local display only. Plain messages already in the target language can become reference text on the next call. Structured tool results, reasoning, system instructions, attachments and images are excluded. Text copied into ordinary prose still counts as prose. The wrapper continues to block unsupported attachments.
- **Long chats.** Only the last request label changes position. Historical records keep their roles, text and placeholder identities. At 12,000 history units by default (UTF-16 length plus eight per record), local trimming keeps a recent tail of up to one third of the budget and spends up to one sixth on earlier terminology statements and the opening topic. Selection is heuristic. A separate summarizer is not invoked. The current message is additional and has its own 32,000-unit limit. Prefix caching depends on the provider. Trimming, concurrent requests and cache eviction can reduce hits.
- **Persistence.** Optional SQLite stores masked originals and translations locally in plaintext, partitioned by provider, native session, endpoint, model, language and translator credential. Use a private directory outside repositories (0700 on Unix, database 0600). Inactive sessions older than 30 days are removed when the store opens. A bounded replay archive per session keeps up to 512 displaced records and 128 KiB of their text. Stop the wrapper and remove its dedicated state directory to erase local history. Changing the key or model starts a fresh namespace. Memory mode retains up to 128 sessions.
- **Resume.** A stable provider session ID is required. Missing IDs, forks, portable handoffs and new native sessions may start without context. A cached replay does not append duplicate messages. Unrecognized historical text can be translated on its own without seeding live context. Failed language or placeholder validation with context retries just the current text once. Transport or credential errors do not retry. An invalid result never falls back to the source.

## Security and limitations

- Translation is opt-in. There is no default cloud key and no fallback service. Inbound translation errors, malformed placeholders and unsupported prompt attachments block the translated turn. Codex and ACP return a local RPC error. Claude SDK input failures terminate that connection because there is no per-message error response. Retry only after checking the session.
- Output errors show a Chinese error marker. Codex buffers deltas to paragraph or item completion. ACP groups adjacent text fragments. Claude waits for complete assistant text. Additional latency, different token counts and provider-visible differences are possible. Frame handling is ordered, so slow translations can also delay other messages on a shared CLI.
- Conversation context is opt-in. Only an explicit state directory enables disk persistence. T3, the agent and the translation provider have their own retention policies. Historical text may be translated again during replay. Only ordinary chat messages are covered, and model history managed by the CLI remains separate from the displayed translation. Cross-provider handoffs may include displayed text.
- Code fences, inline code, paths, URLs and numbers receive best-effort placeholder protection. Both placeholders and language checks can reject legitimate input. Messages containing recognized secrets are rejected. This is not comprehensive redaction. Do not paste secrets. Unsupported media or embedded context may require using an unwrapped session. A trusted translator is important because its words can affect what the agent does.
- No global system-prompt changes, account impersonation or attempts to hide the integration. Authentication and use of the installed agents remain subject to each vendor's terms. This project does not certify account eligibility or compatibility with future releases.

## Verification

```sh
npm test
npm run stress:context
npm run smoke:codex
```

The first command runs deterministic tests, including synthetic peers for all three protocols. The offline stress test interleaves two sessions and reopens the local store. The Codex smoke test requires a local `codex` binary. It creates a temporary home and a loopback model and translator, verifies two turns, then simulates translation downtime. It does not use a real API key. On macOS we also observed an isolated T3 Nightly 0.1.18-nightly.20261224.6720 starting the Codex wrapper and Codex CLI 0.178.0. No live provider, cloud translator or mobile acceptance test is claimed.

## Credits

- [omry/t3-agent-proxy](https://github.com/omry/t3-agent-proxy) provided the child-process and framing foundation. Its instruction, policy and tool rewrites are excluded.
- [Nigmat-future/codex-zh-bridge](https://github.com/Nigmat-future/codex-zh-bridge) informed literal protection. This project uses a stdio interface and blocks failed input translations.
- [seo-rii/codex-webui](https://github.com/seo-rii/codex-webui) is a design reference for separating the displayed language from the agent conversation.

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the retained MIT notices.
