<h1 align="center">T3 Agent Translate</h1>

<p align="center"><strong>在 T3 Code 用任意语言提问。智能体默认用英文工作，回复显示为简体中文。</strong></p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/">项目主页</a> ·
  <a href="https://jia-ss.github.io/t3-agent-translate/#demo">演示视频</a> ·
  <a href="#接入步骤">快速安装</a> ·
  <a href="https://github.com/JIA-ss/t3-agent-translate/releases/latest">下载</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/"><img src="docs/assets/terminals.webp" width="780" alt="两台复古终端通过纸飞机交换中英文消息"></a>
</p>

<p align="center">
  <a href="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml"><img alt="协议测试" src="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml/badge.svg?branch=main"></a>
  &nbsp; <a href="https://github.com/JIA-ss/t3-agent-translate/releases/tag/v0.5.0">v0.5.0</a> &nbsp; · &nbsp; Node.js 24+ &nbsp; · &nbsp; <a href="LICENSE">MIT</a>
</p>

## 用熟悉的语言对话

插件运行在 [T3 Code](https://t3.codes) 所在的电脑上。你可以沿用现有的登录和 CLI，选择本地或云端翻译服务。输入可以混用多种语言。智能体默认用英文工作，另支持日、韩、德、法、西、葡、俄七种语言。回复统一显示为简体中文。

| 对话 | 你在 T3 看到的 | 智能体收到或发出的 |
| --- | --- | --- |
| 提问 | 只检查 `main.ts`，不要修改文件。 | Only inspect `main.ts`. Do not modify any files. |
| 回复 | 我在 `main.ts` 里发现了一个未使用的变量。文件未改动。 | I found an unused variable in `main.ts`. No files were changed. |

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/#demo"><img src="docs/assets/demo.webp" width="620" alt="T3 Code 对话录屏：用中文提了两个要求，回复都是中文"></a>
</p>

这是 T3 Code 配合插件和 Codex 的实录，等待时间已剪短。[项目主页](https://jia-ss.github.io/t3-agent-translate/#demo)会同步显示智能体收到和写出的英文原文。

> [!IMPORTANT]
> **翻译服务会收到对话正文，包括行内代码、路径和链接。** 围栏代码块和缩进代码块不会发给翻译服务。启用上下文后，还可能发送历史原文和摘要。项目规则、工具结果、文件和审批仍有各自的传输路径。敏感对话建议选用本地翻译服务，切勿粘贴密钥。[查看行为和限制](#行为和限制)

## 选择入口

| 已安装的 CLI | 在 T3 中使用的命令 | 翻译范围 |
| --- | --- | --- |
| Codex | `bin/t3-codex-translate.mjs` | App Server 的提问、追问、回复、计划、选项提问及部分历史回放 |
| Claude Code | `bin/t3-claude-translate.mjs` | 实验性支持。Agent SDK 的双向 stream-json。翻译回复、进度说明、子智能体报告、提问和选项、计划及警告 |
| Antigravity | `bin/agy` | 实验性支持。ACP 的文本输入、消息片段、更新、计划、选项和表单 |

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
- 输出固定为简体中文。智能体的工作语言可选 `en`、`ja`、`ko`、`de`、`fr`、`es`、`pt`、`ru`。工作语言为英文时，明显是英文的输入会原样通过。语言检查是启发式的，不能保证语义或语种完全准确。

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

默认不携带历史。翻译服务不可用时，输入留在 T3 供手动重试，插件不会把未翻译的正文发给模型，也不会自动补发。回复翻译失败时显示原文。翻译账户余额不足或密钥失效时，插件会直接说明原因。

<details>
<summary><strong>翻译边界、历史提交与协议检查</strong></summary>

Codex、Claude Code 和 Antigravity 入口只翻译对话正文，不审核意图或判断权限。命令、工具调用和审批事件原样通过，操作审批仍由原生客户端负责。插件会要求翻译服务保留已经是目标语言的文字。

发送被拒的 `turn/start`、`turn/steer` 和 ACP `session/prompt` 不再提前写进翻译历史。Codex 以 CLI 收件回执为准，后续运行失败不代表输入被拒。ACP 和 Claude Code 的流式回答可以引用本轮临时输入。ACP 收到成功 RPC 回执后才持久化。Claude Code 在 Claude 开始回答时保存提问，之后中断这一轮，已经看到的内容仍会保留。连接意外中断可能丢失未确认的这一轮。Claude 的进度说明翻译后不携带签名。三个入口的提问、选项和计划都显示为中文。你的选择会换回智能体的原始措辞再送回，只有你自己输入的文字需要翻译。同一份子智能体报告在 T3 各处显示同一份译文。普通思考摘要、工具参数和其他审批事件按原协议转发，不进入翻译历史。出现在普通正文中的引用仍算正文。

在根配置中设 `"checkCompatibility": true` 可让新启动的各个入口先在临时目录检查协议，失败则停止启动。Codex 检查生成的 App Server 协议结构。Claude Code 检查 stream-json、部分消息及建议开关。Antigravity 仅检查 ACP 初始化能力，无法验证账户登录或云端模型列表。也可手动执行以下命令。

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
<summary><strong>中文输入建议、用量统计与费用估算</strong></summary>

以下为可选的 `translator` 字段，合并到已有翻译配置中。请使用单独的私有统计目录，避免多个翻译模型混用一份计价数据。

```json
{
  "context": { "compaction": "follow" },
  "suggestions": "direct",
  "usageDir": "/absolute/private/usage",
  "rates": { "currency": "CNY", "input": 1, "cacheHit": 0.02, "output": 4 },
  "peakRates": { "currency": "CNY", "input": 2, "cacheHit": 0.04, "output": 8 }
}
```

- Codex 的 `direct` 模式在主机上接管匹配的 T3 输入框下一句建议，直接向翻译端请求中文草稿。仅在已启用历史、当前进程观察到对应轮次完成时使用最近最多 6 条已遮蔽的对话正文，合计上限 4,000 个字符单位。不会带上工具、历史摘要或系统规则，不调用工作模型做这次采样。未发送的建议不写入历史，失败、超时、取消或没有可用上下文时不显示。默认 `translate` 保留 T3 采样并翻译该建议。其他采样和流式请求不接管。T3 更换模板可能导致匹配失效。
- Claude Code 使用同一套建议生成逻辑。只有主机明确传入开启的 `--prompt-suggestions` 并启用历史和 `direct` 时，才将此开关设为 `false` 并在成功结果之后单独发出中文草稿。关闭的开关保持不变。其他情况下，若 CLI 发出原生建议，只翻译其显示文本。以 T3 实际传递的选项为准。
- `npm run smoke:claude` 需要已安装的 Claude Code CLI，在临时目录中使用 [官方 CLI 参数](https://code.claude.com/docs/en/cli-reference) 和本地模拟端点运行，不读取账户密钥。它不验证订阅、真实模型质量和 T3 账号授权。`npm run smoke:claude-tools` 另外检查提问、前台和后台子智能体、计划、PDF 附件，以及翻译途中的中断。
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
    "stateDir": "/absolute/private/directory/for-translation-history"
  }
}
```

- **只追加，不改动前文。** 请求依次是固定指令、之前每一次的请求和译文（与当时发送的完全一致）、本次的新内容。每次请求都以上一次的全部内容开头，支持前缀缓存的服务只按全价计算新增部分。此前在 DeepSeek 上实测，同一会话连续翻译 178 条真实回复，缓存命中率 99%，日常短对话约 93%。
- **例外。** 特别长的消息会分段同时翻译，之后的请求按顺序带上各段。重译出错的段落时不带上下文。
- **发送的内容。** 按时间排列的对话原文和译文，包括行内代码、路径和链接。计划、提问和回答也包含在内，Claude 还包括进度说明和子任务报告。Claude 子智能体有单独的上下文。结构化工具记录、系统指令、思考过程和图片不发送。图片和文档直接交给智能体，不发给翻译服务。用户粘贴或 AI 引用到普通正文中的日志、代码等属于正文，不能保证自动识别。
- **容量。** `maxChars` 按原文加译文的 UTF-16 长度计算，每条另加 8。`compaction` 为 `"follow"` 时，DeepSeek 官方接口默认 240,000，其他服务默认 48,000。请保持在翻译模型的输入上限以内。当前消息的上限是 400,000 个字符，会分段翻译。单独一轮就超出上限时，一次去掉较早的一半，之后的请求开头保持不变。
- **本地裁剪。** 没有配置 `compaction` 或设置为 `"local"` 时，达到 12,000 个单位后在本地筛选近期原文和术语，不发起摘要请求。
- **跟随模式。** 设为 `"follow"` 后，智能体压缩自己的上下文时，如果这份历史还不到 `maxChars` 的四分之一，就保持不变，缓存继续有效。否则保留最新的四分之一原文，其余部分换成智能体的原生摘要。摘要只给翻译器用，不写回工作模型。
- **没有可用摘要时。** 需要移除较早内容而智能体没有给出摘要时，由已配置的翻译模型生成一份简短摘要。生成摘要时会遮蔽原文中识别到的代码、路径和链接，不发送译文、工具原始载荷或图片。多一次调用，输出上限为 1,024 token。
- **失败与恢复。** 生成摘要失败时在本地裁剪，不会放行翻译失败的原文。压缩会改变一次前缀，下一次请求因此不命中缓存。多个进程共用一个会话时会合并各自的记录，不会互相等待摘要。历史库无法使用时，改用内存中的历史继续翻译。
- 有可靠会话标识才使用上下文。缺失标识、切换提供方或新分支可能从空历史开始。恢复时优先查本地缓存，未命中的旧句可单句重译，不重复追加到当前上下文。某一段没有通过语言、数字或原文保留校验时，单独重译该段，仍不通过则逐行处理。短暂的网络故障重试一次。密钥和余额问题不重试。
- 内存模式最多保留 128 个会话。指定 `stateDir` 后，SQLite 明文保存原文、译文及启用的摘要，其中包括行内代码、路径和链接。历史按提供方、会话、端点、模型、语言和翻译凭据隔离。目录权限设为 0700，数据库为 0600。每次打开数据库会清理超过 30 天无更新的历史。每个会话的额外回放区最多保留 512 条且正文合计不超过 128 KiB。停止外挂后可删除独立的状态目录清空历史。

### 三个入口的压缩信号

| 入口 | 获取方式 |
|---|---|
| Codex | [App Server](https://learn.chatgpt.com/docs/app-server) 的 `contextCompaction` 完成事件通常只有标记。不会读内部会话文件或转发加密压缩项。 |
| Claude Code | 仅在跟随模式下为当前 SDK 进程添加 [PostCompact](https://code.claude.com/docs/en/hooks#postcompact) 回调，读取 `compact_summary`。保留其他钩子，不改全局配置。仅有完成标记时可触发回退。 |
| Antigravity | 在运行时支持 [ACP 压缩事件](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-compaction) 时接收完成状态及可选的摘要文本或分片。没有通知时依靠长度上限。 |

**隐私提示。** 原生摘要可能包含智能体对文件、工具和日志的转述。程序会拒绝可疑载荷，遮蔽可识别的代码、路径等，但无法保证自然语言完全脱敏。不能外发这些信息时，选择本地裁剪或本地翻译服务。

</details>

## 行为和限制

- 普通输入翻译失败或受保护内容校验失败时，停止发送。Codex 和 ACP 返回本地错误。Claude 对普通输入返回本地拒绝结果。执行期间的追问被拒时会显示提示，不会结束原任务。先检查任务状态再重试。
- T3 附加在消息里的内容原样转交，包括附件路径、窗口截取、外部应用资料、来源说明和引用的上下文，只翻译你在其中写的评论。Markdown 和 T3 的专用标记保持原样，例如链接地址、脚注、提示块、任务勾选框、公式、议题编号和后续操作按钮。
- 翻译提示词会说明 Markdown 与中文排版如何配合，模型遗漏的部分由本机少量修正补上，译文在 T3 桌面端和手机端都能正常显示。修正会按原文恢复列表编号、标题、引用、任务勾选框、换行和表格分隔行，在粗体、链接、路径和公式旁调整标点或加一个空格。T3 本来就能正确显示的内容不改动。只有 T3 真会把金额当成公式时才写成 `\$5`，例如 `$5，按 6.7/$计算`。发给智能体的内容和你输入的消息不加这些空格和转义。
- Claude Code 会话能识别 T3 子任务的完成、失败、取消和中断通知，也支持一条消息带多份结果。任务标识只在本机处理。某份结果无法翻译时，Claude 会收到 T3 自带的 `task_status` 读取指引，通知不会丢失。通过工具读取的结果不经过翻译，可能是中文。中文任务标题会省略。
- 输入翻译失败时会说明原因，例如翻译服务不可用、账户余额不足、密钥失效或内容过长，提示中不包含原文。
- Codex 按段落或完整消息输出，ACP 合并相邻文本片段，Claude 等完整文本块。公开回复翻译失败时保留原文。重译后仍未通过校验的行保留原文。只有完整通过校验的译文才会写入翻译历史。相同的最终结果直接复用已显示的内容。翻译可能增加等待时间，影响同一个进程中的其他消息。工具参数、API 错误和推理信息不翻译。
- 对话中的行内代码、命令、标识符、路径和链接会原样发给翻译服务。围栏代码块和缩进代码块不发送。识别到的凭据不会发给翻译服务或写入翻译历史，即使它们出现在链接或行内代码中。检测无法覆盖所有格式，请勿粘贴真实密钥。
- 插件会核对译文中的代码、路径、链接、数字和日期。发现遗漏或改动时，会单独重译这一段。最后一次尝试才用占位符替换这些内容。校验无法保证语义完全准确。
- T3 直接从磁盘读取 Claude 分支技能（forked skill）的记录，这部分不经过插件，保持英文。
- 仅在指定独立状态目录时写入本地翻译历史。T3、官方 CLI 和翻译服务各有自己的留存规则。历史回放可能再次请求翻译。自动标题、语音整理、跨提供方迁移等没有全局隔离保证。
- 精简发布包不含测试文件。请在源码目录使用 `npm test` 运行离线回归测试，使用 `npm run stress:context` 进行千轮模拟，使用 `npm run smoke:codex` 和 `npm run smoke:compaction` 验证对话及手动、自动压缩。后两项使用真实 Codex CLI 和本地模拟服务。这些检查都不需要真实 API 密钥。
- 本项目不会修改厂商程序的请求地址，也不代理账号登录。具体授权和使用范围以厂商规则为准。

## 致谢

复用了 [omry/t3-agent-proxy](https://github.com/omry/t3-agent-proxy) 的进程通信和消息分帧代码，并参考 [Nigmat-future/codex-zh-bridge](https://github.com/Nigmat-future/codex-zh-bridge) 的文本保护实现。未引入上游的工作流指令替换、工具描述改写或 HTTP 网关。[Codex Web UI](https://github.com/seo-rii/codex-webui) 提供了界面和工作会话分离的设计参考。具体上游版本及版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
