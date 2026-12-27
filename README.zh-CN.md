<h1 align="center">T3 Agent Translate</h1>

<p align="center"><strong>在 T3 Code 用中文提问，让编程智能体用英文工作，再用中文读回复。</strong></p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/">项目主页</a> ·
  <a href="https://jia-ss.github.io/t3-agent-translate/#demo">交互示例</a> ·
  <a href="#接入步骤">快速安装</a> ·
  <a href="https://github.com/JIA-ss/t3-agent-translate/releases/latest">下载</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/"><img src="docs/assets/terminals.webp" width="780" alt="两台复古终端通过纸飞机交换中英文消息"></a>
</p>

<p align="center">
  <a href="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml"><img alt="协议测试" src="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml/badge.svg?branch=main"></a>
  &nbsp; <a href="https://github.com/JIA-ss/t3-agent-translate/releases/tag/v0.4.3">v0.4.3</a> &nbsp; · &nbsp; Node.js 24+ &nbsp; · &nbsp; <a href="LICENSE">MIT</a>
</p>

## 一轮对话，两种语言

插件运行在 [T3 Code](https://t3.codes) 所在的电脑上。你可以沿用现有的登录和 CLI，选择本地或云端翻译服务。默认把中文译成英文，另支持日、韩、德、法、西、葡、俄七种语言。回复统一显示为简体中文。

| 对话 | 你在 T3 看到的 | 智能体收到或发出的 |
| --- | --- | --- |
| 提问 | 只检查 `main.ts`，不要修改文件。 | Only inspect `main.ts`. Do not modify any files. |
| 回复 | 我在 `main.ts` 里发现了一个未使用的变量。文件未改动。 | I found an unused variable in `main.ts`. No files were changed. |

这是预设示例。[切换智能体语言](https://jia-ss.github.io/t3-agent-translate/#demo)可以对照文件名和操作限制。

> [!IMPORTANT]
> **翻译服务会收到对话正文。** 启用上下文后，还可能发送历史原文和摘要。项目规则、工具结果、文件和审批仍有各自的传输路径。敏感对话建议选用本地翻译服务，切勿粘贴密钥。[查看行为和限制](#行为和限制)

## 选择入口

| 已安装的 CLI | 在 T3 中使用的命令 | 翻译范围 |
| --- | --- | --- |
| Codex | `bin/t3-codex-translate.mjs` | App Server 的提问、追问、回复、计划及部分历史回放 |
| Claude Code | `bin/t3-claude-translate.mjs` | 实验性支持。Agent SDK 的双向 stream-json、公开正文、明确标记的进度说明和成功结果 |
| Antigravity | `bin/agy` | 实验性支持。ACP 的文本输入、消息片段和更新 |

官方 CLI 继续负责登录、调用模型、计费和执行工具。插件不改变编程模型的请求地址。本项目独立开发，与 T3 和各模型厂商没有隶属关系。

## 接入步骤

在运行 T3 的 macOS 或 Linux 主机上准备 Node.js 24+ 和要使用的 CLI。无需安装 npm 依赖。建议先用独立的测试入口和虚构消息试用。

### 1. 获取插件

[下载并解压最新版本](https://github.com/JIA-ss/t3-agent-translate/releases/latest)，在解压目录中打开终端。也可以从源码安装。

```sh
git clone https://github.com/JIA-ss/t3-agent-translate.git
cd t3-agent-translate
```

### 2. 创建私有配置

以下以 Codex 为例。将 `command -v codex` 换成 `command -v claude` 或 `command -v agy` 可查找其他 CLI。

```sh
command -v codex
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/t3-agent-translate"
mkdir -p "$config_dir"
chmod 700 "$config_dir"
test -e "$config_dir/config.json" || cp config.example.json "$config_dir/config.json"
```

编辑新建的 `config.json`。在 `executables` 中仅保留要用的入口，填入原始 CLI 的绝对路径。翻译插件的路径留给 T3 设置。

### 3. 选择翻译服务

下例使用 [DeepSeek API](https://api-docs.deepseek.com/zh-cn/)。翻译使用非思考模式，另计 API 费用。请把密钥单独放在仓库外的私有文件中，文件权限设为 `0600`。

```json
{
  "executables": {
    "codex": "/absolute/path/to/codex"
  },
  "translator": {
    "baseUrl": "https://api.deepseek.com",
    "model": "deepseek-flash",
    "apiKeyFile": "/absolute/path/to/your/translation-key",
    "modelLanguage": "en",
    "timeoutMs": 12000
  }
}
```

<details>
<summary><strong>使用本地兼容服务</strong></summary>

如果使用本机运行的兼容服务，将 `translator` 改成下列配置，并填写实际已加载的模型名。

```json
{
  "baseUrl": "http://127.0.0.1:11434/v1",
  "model": "your-local-model",
  "modelLanguage": "en",
  "timeoutMs": 12000
}
```

</details>

<details>
<summary><strong>凭据、接口和可选语言</strong></summary>

- 也可通过 `T3_TRANSLATE_CONFIG` 指定配置文件绝对路径。不设 `apiKeyFile` 时可通过 `T3_TRANSLATE_API_KEY` 提供翻译密钥。桌面应用未必能读取终端环境变量。不要把编程智能体的订阅凭据交给翻译服务。
- 程序会在 `baseUrl` 后追加 `/chat/completions`。除本机回环地址外必须使用 HTTPS。兼容服务须返回非流式结果且 `finish_reason` 为 `stop`。
- 输出固定为简体中文。中文输入的目标语言可选 `en`、`ja`、`ko`、`de`、`fr`、`es`、`pt`、`ru`。无汉字的输入按目标语言原文放行。语言检查是启发式的，不能保证语义或语种完全准确。

</details>

### 4. 离线检查并连接 T3

以下命令只检查配置，不调用模型。选择与你的 CLI 对应的一条运行。

```sh
node bin/doctor.mjs doctor codex
node bin/doctor.mjs doctor claude
node bin/doctor.mjs doctor antigravity
```

打开 T3 的 **设置 → 提供方**，选择使用本机 CLI 的实例，将 **Command / 命令** 指向检查程序输出的绝对路径。保留原登录方式和配置目录，确保 T3 的 PATH 能找到 Node.js。待当前任务完成后再重启相应智能体。恢复时改回原来的命令并重新启动智能体。Antigravity 入口是本项目的 `bin/agy`，配置文件里的 `antigravity` 必须指向另外一份真实的官方 CLI。

手机连接相同的 T3 主机并选择相同的提供方后，预期使用主机处理后的对话。已在 390×844 的 T3 隔离网页中配对、发两轮消息并刷新恢复历史，模型接口为本地模拟。没有做手机真机验收。其他实例、其他主机和历史记录不会自动切换。

<a id="v040-的保护和检查"></a>

## 高级配置

默认不携带历史。输入翻译失败时会拦截发送。回复翻译失败时会保留模型原文。旧版显示“译文暂不可用”的任务可能已执行，重试前请先检查任务状态。

<details>
<summary><strong>指令校验、历史提交与协议检查</strong></summary>

Codex、Claude Code 和 Antigravity 会检查中文输入里的高风险操作和权限限制。插件先用本地规则识别明显丢失的英文否定和只读要求，再让已配置的翻译端用一次独立请求核对原文与候选译文。这次核对只包含替换过字面量的当前句对，不携带历史。核对服务不可用、结果不确定或不一致会拦截发送并返回 `-32009`。它会增加部分请求的延迟和费用，同一模型也可能两次判断都错。它不代替操作审批。直接放行的目标语言原文不会二次翻译。

发送被拒的 `turn/start`、`turn/steer` 和 ACP `session/prompt` 不再提前写进翻译历史。Codex 以 CLI 收件回执为准，后续运行失败不代表输入被拒。ACP 和 Claude Code 的流式回答可以引用本轮临时输入。ACP 收到成功 RPC 回执、Claude Code 收到顶层成功 result 后才持久化。连接意外中断可能丢失未确认的这一轮。Claude 明确标记为公开进度的片段会单独翻译，不携带签名或上下文。普通思考摘要、工具参数和审批事件按原协议转发，不进入翻译历史。出现在普通正文中的引用仍算正文。

在根配置中设 `"checkCompatibility": true` 可让新启动的各个入口先在临时目录检查协议，失败则停止启动。Codex 检查生成的 App Server 协议结构。Claude Code 检查 stream-json、部分消息及建议开关。Antigravity 仅检查 ACP 初始化能力，无法验证账户登录或云端模型列表。也可手动执行以下命令。

```sh
npm run compat -- codex
npm run compat -- claude
npm run smoke:claude
npm run compat -- antigravity
npm run usage
```

</details>

<details>
<summary><strong>中文输入建议、用量统计与费用估算</strong></summary>

以下为可选的 `translator` 字段，合并到已有翻译配置中。请使用单独的私有统计目录，避免多个翻译模型混用一份计价数据。

```json
{
  "context": { "compaction": "follow", "maxChars": 48000 },
  "suggestions": "direct",
  "usageDir": "/absolute/private/usage",
  "rates": { "currency": "CNY", "input": 1, "cacheHit": 0.02, "output": 4 },
  "peakRates": { "currency": "CNY", "input": 2, "cacheHit": 0.04, "output": 8 }
}
```

- Codex 的 `direct` 模式在主机上接管匹配的 T3 输入框下一句建议，直接向翻译端请求中文草稿。仅在已启用历史、当前进程观察到对应轮次完成时使用最近最多 6 条已遮蔽的对话正文，合计上限 4,000 个字符单位。不会带上工具、历史摘要或系统规则，不调用工作模型做这次采样。未发送的建议不写入历史，失败、超时、取消或没有可用上下文时不显示。默认 `translate` 保留 T3 采样并翻译该建议。其他采样和流式请求不接管。T3 更换模板可能导致匹配失效。
- Claude Code 使用同一套建议生成逻辑。只有主机明确传入开启的 `--prompt-suggestions` 并启用历史和 `direct` 时，才将此开关设为 `false` 并在成功结果之后单独发出中文草稿。关闭的开关保持不变。其他情况下，若 CLI 发出原生建议，只翻译其显示文本。以 T3 实际传递的选项为准。
- `npm run smoke:claude` 需要已安装的 Claude Code CLI，在临时目录中使用 [官方 CLI 参数](https://code.claude.com/docs/en/cli-reference) 和本地模拟端点运行，不读取账户密钥。它不验证订阅、真实模型质量和 T3 账号授权。
- `usageDir` 开启独立 SQLite 汇总，按 UTC 日期、入口和请求类型记录请求数、服务请求失败、累计耗时及翻译端报告的 token 数。另用 `validation` 汇总本地校验重试和拒收次数，以便区分翻译接口故障。不会把对话、凭证和会话标识写入统计库。未上报的数据标作缺失。缓存命中率只使用有完整输入及命中数据的请求。翻译历史库与统计库分开。
- 单价按百万 token 配置。`rates` 和 `peakRates` 分别给出同一批请求按两套价格计算的估值。以上为 [DeepSeek Flash 人民币单价示例](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)，请随官方价格更新。不会推断节假日、自动对账或统计工作模型的账单。

</details>

<a id="按会话使用原文上下文"></a>

<details>
<summary><strong>会话历史、压缩与重启恢复</strong></summary>

三个入口共用一套处理逻辑。为了避免升级后自动把旧消息发送给翻译服务，未配置时默认关闭。在 `translator` 对象中加入 `"context": true` 即可启用内存模式。需要在重启后续接时，可在同一位置改用以下配置，填写独立的私有目录。

```json
{
  "context": {
    "compaction": "follow",
    "maxChars": 48000,
    "stateDir": "/absolute/private/directory/for-translation-history"
  }
}
```

- 翻译请求由固定指令、按时间排列的用户和 AI 历史原文、本次目标语言和待翻译文本组成。上一轮译文仅用于本地显示和回放。已经是目标语言的正文也可能随下一条发送。代码、路径等占位符第一次生成后保持不变。
- 不缓存结构化工具记录、系统指令、思考过程和图片。Claude 支持的内嵌图片会直接交给 Claude CLI，不发给翻译服务。其他不支持的附件仍会拦截。用户粘贴或 AI 引用到普通正文中的日志、代码等属于正文，不能保证自动识别。
- 默认采用本地裁剪。没有配置 `compaction` 或设置为 `"local"` 时，默认按 12,000 个历史单位筛选近期原文和术语，不发起摘要请求。单位是 UTF-16 长度加每条 8 个单位。当前消息另有 32,000 单位限制。
- 如上设为 `"follow"` 后，优先跟随智能体的压缩完成通知。收到可用的原生文字摘要就直接用作后续翻译的参考。新摘要替换旧摘要，只给翻译器用，不写回工作模型。
- 收到成功通知但没有可用摘要时，在下一次处理本会话实时正文前，由已配置的翻译模型（如 DeepSeek Flash）用上一份参考和本轮积累的占位处理后原文生成摘要。不发送历史译文、工具原始载荷或图片。多一次调用，输出上限为 1,024 token。单独的兜底上限默认为 48,000 个历史单位，已有 `maxChars` 设置优先。
- 生成摘要失败会在本地裁剪，不会放行翻译失败的原文。压缩后缓存前缀可能改变。已处理的近期事件会去重。有并发进程正在压缩时，新输入可能暂时被拦截。若上一次被中断，超时后再次处理消息会回到本地裁剪。
- 有可靠会话标识才使用上下文。缺失标识、切换提供方或新分支可能从空历史开始。恢复时优先查本地缓存，未命中的旧句可单句重译，不重复追加到当前上下文。语言或占位符校验失败时只拿当前句重译一次，网络及鉴权失败不重试。
- 内存模式最多保留 128 个会话。指定 `stateDir` 后，SQLite 明文保存占位处理的原文、译文及启用的摘要，按提供方、会话、端点、模型、语言和翻译凭据隔离。目录权限设为 0700，数据库为 0600。每次打开数据库会清理超过 30 天无更新的历史。每个会话的额外回放区最多保留 512 条且正文合计不超过 128 KiB。停止外挂后可删除独立的状态目录清空历史。

### 三个入口的压缩信号

| 入口 | 获取方式 |
|---|---|
| Codex | [App Server](https://learn.chatgpt.com/docs/app-server) 的 `contextCompaction` 完成事件通常只有标记。不会读内部会话文件或转发加密压缩项。 |
| Claude Code | 仅在跟随模式下为当前 SDK 进程添加 [PostCompact](https://code.claude.com/docs/en/hooks#postcompact) 回调，读取 `compact_summary`。保留其他钩子，不改全局配置。仅有完成标记时可触发回退。 |
| Antigravity | 在运行时支持 [ACP 压缩事件](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-compaction) 时接收完成状态及可选的摘要文本或分片。没有通知时依靠长度上限。 |

**隐私提示。** 原生摘要可能包含智能体对文件、工具和日志的转述。程序会拒绝可疑载荷，遮蔽可识别的代码、路径等，但无法保证自然语言完全脱敏。不能外发这些信息时，选择本地裁剪或本地翻译服务。

</details>

## 行为和限制

- 普通输入翻译失败、受保护内容校验失败或遇到不支持的附件时，停止发送。Codex 和 ACP 返回本地错误。Claude 对普通输入返回本地拒绝结果，执行期间的带标识追问使用拒绝事件，不会借此结束原任务。先检查任务状态再重试。
- Claude Code 会话能识别 T3 子任务的完成、失败、取消和中断通知，也支持一条消息带多份结果。任务标识只在本机处理。某份结果无法安全翻译时，Claude 会收到 T3 自带的 `task_status` 读取指引，通知不会丢失。通过工具读取的结果不经过翻译，可能是中文。中文任务标题会省略。
- 输入被拦截时会说明原因，例如疑似密钥、代码块未结束或内容过长，提示中不包含原文。
- Codex 按段落或完整消息输出，ACP 合并相邻文本片段，Claude 等完整文本块。公开回复翻译失败时保留原文。Claude 会尝试合并两次译文中通过校验的段落，仍未通过的段落保留原文。只有完整通过校验的译文才会写入翻译历史。相同的最终结果直接复用已显示的内容。翻译可能增加等待时间，影响同一个进程中的其他消息。工具参数、权限请求和推理信息不翻译。
- 对代码块、行内代码、路径、网址和数字做占位保护。文本包含中文代码、混合上下文或疑似密钥时可能被拦截。模型公开回复中本来就包含的内容可能原样出现在屏幕上。检测范围有限，切勿输入密钥。模型译文会影响实际任务，重要操作应保留确认环节。
- 发给模型的指令仍要求占位符按原顺序各出现一次。仅在显示中文回复时，允许同一段行内文字中的代码、名称和数值按中文语序换位，例如把“remove X from Y”译成“从 Y 删除 X”。实时显示和历史回放都按各自的标记还原。标记缺失、重复或陌生仍会被拦截，换位不能跨过原文中的换行、表格或链接分隔符、网址等。数值范围、对应的版本号和倍率会分组保护。这些校验无法保证语义完全正确。
- 仅在指定独立状态目录时写入本地翻译历史。T3、官方 CLI 和翻译服务各有自己的留存规则。历史回放可能再次请求翻译。自动标题、语音整理、跨提供方迁移等没有全局隔离保证。
- 精简发布包不含测试文件。请在源码目录使用 `npm test` 运行离线回归测试，使用 `npm run stress:context` 进行千轮模拟，使用 `npm run smoke:codex` 和 `npm run smoke:compaction` 验证对话及手动、自动压缩。后两项使用真实 Codex CLI 和本地模拟服务。这些检查都不需要真实 API 密钥。
- 本项目不会修改厂商程序的请求地址，也不代理账号登录。具体授权和使用范围以厂商规则为准。

## 致谢

复用了 [omry/t3-agent-proxy](https://github.com/omry/t3-agent-proxy) 的进程通信和消息分帧代码，并参考 [Nigmat-future/codex-zh-bridge](https://github.com/Nigmat-future/codex-zh-bridge) 的文本保护实现。未引入上游的工作流指令替换、工具描述改写或 HTTP 网关。[Codex Web UI](https://github.com/seo-rii/codex-webui) 提供了界面和工作会话分离的设计参考。具体上游版本及版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
