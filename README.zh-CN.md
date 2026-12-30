<h1 align="center">T3 Agent Translate</h1>

<p align="center"><strong>在 T3 Code 用任意语言提问。智能体默认用英文工作，回复显示为简体中文。</strong></p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/">项目主页</a> ·
  <a href="https://jia-ss.github.io/t3-agent-translate/#demo">对话回放</a> ·
  <a href="#接入步骤">快速安装</a> ·
  <a href="https://github.com/JIA-ss/t3-agent-translate/releases/latest">下载</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/"><img src="docs/assets/terminals.webp" width="780" alt="两台复古终端通过纸飞机交换中英文消息"></a>
</p>

<p align="center">
  <a href="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml"><img alt="协议测试" src="https://github.com/JIA-ss/t3-agent-translate/actions/workflows/test.yml/badge.svg?branch=main"></a>
  &nbsp; <a href="https://github.com/JIA-ss/t3-agent-translate/releases/tag/v0.7.1">v0.7.1</a> &nbsp; · &nbsp; Node.js 24+ &nbsp; · &nbsp; <a href="LICENSE">MIT</a>
</p>

## 用熟悉的语言对话

插件运行在 [T3 Code](https://t3.codes) 所在的电脑上。你可以沿用现有的登录和 CLI，选择本地或云端翻译服务。输入可以混用多种语言。智能体默认用英文工作，另支持日、韩、德、法、西、葡、俄七种语言。回复统一显示为简体中文。

<p align="center">
  <a href="https://jia-ss.github.io/t3-agent-translate/#demo"><img src="docs/assets/demo-zh.webp" width="100%" alt="Codex 用英文解释舍入错误时，左侧陆续显示对应的中文译文。"></a>
</p>

文字取自插件和 Codex 的一次真实对话，回放时缩短了等待。示例项目是虚构的。智能体还在写，译文就已经陆续出现。

> [!IMPORTANT]
> **送翻译的聊天正文会全部发给翻译服务，包括密钥、密码和代码块。** 开启磁盘历史后，这些文字也会以明文保存在本机。内嵌二进制媒体不发给翻译服务。启用上下文后，还可能发送历史原文和摘要。请勿粘贴真实密钥。[查看行为和限制](#行为和限制)

## 选择入口

| 已安装的 CLI | 在 T3 中使用的命令 | 翻译范围 |
| --- | --- | --- |
| Codex | `bin/t3-codex-translate.mjs` | App Server 的提问、追问、回复、子智能体报告、计划、选项提问及部分历史回放 |
| Claude Code | `bin/t3-claude-translate.mjs` | 实验性支持。Agent SDK 的双向 stream-json。翻译回复（含简洁模式）、进度说明、子智能体报告、提问和选项、计划、任务列表及警告 |
| Antigravity | `bin/agy` | 实验性支持。ACP 的文本输入、消息片段、更新、Markdown 计划、步骤清单、选项和表单 |

官方 CLI 继续负责登录、调用模型、计费和执行工具。插件不改变编程模型的请求地址。三个入口都会翻译 CLI 在 `send_to_user` 成功结果中返回的消息，保留工具名和原始参数。本项目独立开发，与 T3 和各模型厂商没有隶属关系。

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

下例使用 [DeepSeek API](https://api-docs.deepseek.com/zh-cn/)。回复使用非思考模式。开启上下文后，翻译你的输入时会使用思考模式。API 费用另计。请把密钥单独放在仓库外的私有文件中，文件权限设为 `0600`。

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
- 程序会在 `baseUrl` 后追加 `/chat/completions`。除本机回环地址外必须使用 HTTPS。兼容服务返回的 `finish_reason` 须为 `stop`。实时回复会请求带用量统计的流式结果，也兼容普通 JSON 响应。使用 DeepSeek 官方接口时，输入也采用流式请求。
- 输出固定为简体中文。智能体的工作语言可选 `en`、`ja`、`ko`、`de`、`fr`、`es`、`pt`、`ru`。工作语言为英文时，明显是英文的输入会原样通过。输入语言识别是启发式的，不能保证语义或语种完全准确。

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

默认不携带历史。插件将翻译服务对输入返回的首个有效回答原样发给智能体，即使语言没有变化。服务报错、返回空内容或回答被截断时，原消息留在 T3 供手动重试，并提示原因。回复翻译失败时显示原文。

<details>
<summary><strong>翻译边界、历史提交与协议检查</strong></summary>

Codex、Claude Code 和 Antigravity 入口只翻译对话正文，不审核意图或判断权限。工具调用中只翻译面向用户的文字。命令、工具标题、API 错误、推理信息和系统指令原样通过，操作审批仍由原生客户端负责。插件会要求翻译服务保留已经是目标语言的文字。你要求智能体写外文内容（例如要发出去的英文邮件），或说明某段不要翻译时，这段文字按智能体的原文显示，只翻译它周围的说明。此功能需要开启 `context`。

发送被拒的 `turn/start`、`turn/steer` 和 ACP `session/prompt` 不再提前写进翻译历史。Codex 以 CLI 收件回执为准，后续运行失败不代表输入被拒。ACP 和 Claude Code 的流式回答可以引用本轮临时输入。ACP 收到成功 RPC 回执后才持久化。Claude Code 在 Claude 开始回答时保存提问，之后中断这一轮，已经看到的内容仍会保留。连接意外中断可能丢失未确认的这一轮。Claude 的进度说明翻译后不携带签名。三个入口的提问、选项和计划都显示为中文。你的选择会换回智能体的原始措辞再送回，只有你自己输入的文字需要翻译。Codex 和 Claude 会复用会话中已显示的子智能体报告译文。Claude 还会翻译快速模式超额用量被拒的通知。出现在普通正文中的引用仍算正文。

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
- `usageDir` 开启独立 SQLite 汇总，按 UTC 日期、入口和请求类型记录请求数、服务请求失败、累计耗时及翻译端报告的 token 数。仍可读取旧统计库中的 `validation` 计数。不会把对话、凭证和会话标识写入统计库。未上报的数据标作缺失。缓存命中率只使用有完整输入及命中数据的请求。翻译历史库与统计库分开。
- 单价按百万 token 配置。`rates` 和 `peakRates` 分别给出同一批请求按两套价格计算的估值。以上为 [DeepSeek Flash 人民币单价示例](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)，请随官方价格更新。不会推断节假日、自动对账或统计工作模型的账单。

</details>

<details>
<summary><strong>翻译输入时参考个人和项目笔记</strong></summary>

如果翻译器总是听错某个名字，可以记一笔，比如 `atlas 是构建服务器`。在 `translator` 中加入以下配置，翻译器也会自动更新笔记。如果已经启用 `context`，保留原有配置，只加 `notesDir` 即可。请填写项目目录以外的绝对路径，避免误把笔记提交到仓库。

```json
{
  "context": true,
  "notesDir": "/absolute/private/translation-notes"
}
```

- **哪些内容会发给翻译器？** 翻译你的输入时，翻译器会同时参考所有项目共用的 `user.md` 和当前项目的 `projects/<文件夹名>-<哈希值>.md`。有项目笔记时还会附上项目文件夹名。翻译回复时不会附上笔记。哈希值取项目根目录绝对路径的 SHA-256 前 8 位十六进制数。同一个 Git 仓库的各个工作树共用笔记，子模块单独记录。不在 Git 仓库里时，当前工作目录就是项目目录。在用户主目录或文件系统根目录下工作时，只用个人笔记。
- **怎么编辑？** 笔记是明文 Markdown 文件，每行一条，可以直接修改或删除。以 `#` 开头的注释（包括首行的项目路径）只留在本机，不占字数。每个文件最多取 1,000 个 UTF-16 单位，只取放得下的完整行。笔记会占用输入的上下文额度。目录必须只有你自己能访问（`0700`），由插件创建时就是如此。
- **修改后何时生效？** 每个会话在翻译输入时第一次读到非空笔记，就会沿用这份内容，直到旧消息被裁剪或替换成摘要。新会话能直接看到修改。配置了 `context.stateDir` 后，笔记副本和输入计数会随会话历史以明文保存，重启后继续使用。要彻底删除副本，请按下文说明清空历史。
- **自动更新。** 每个会话每收到 10 条已确认的输入，插件会在后台额外请求一次翻译服务，把翻译输入时使用的对话、最新笔记和项目文件夹名发给它，由它决定增删哪些笔记，每次最多 5 条，每条新增笔记不超过 120 个字符。插件会要求它只记名称和术语，不记错别字、价格、人名、客户和密钥。你的消息不会等待这次请求。这次请求可能产生费用，在用量统计中列为 `notes`。请留意笔记中有没有错误或敏感信息。删掉的内容以后可能再次记下来。移除 `notesDir` 即可停用笔记并停止更新。此功能默认关闭，只有开启上下文才生效。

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

- **只追加，不改动前文。** 请求依次是固定指令、之前每一次的请求和译文（与当时发送的完全一致）、本次的新内容。每条新消息都以已保存的对话开头，供翻译服务复用前缀缓存。输入和回复各用一套前缀。翻译输入时，翻译器读到的是整段对话，每条消息都标明是发给智能体的还是智能体发来的，回复与智能体的原文配对。没有对应语言版本的消息不放进输入的上下文。此前在 DeepSeek 上实测，同一会话连续翻译 178 条真实回复，缓存命中率 99%，日常短对话约 93%。
- **先理解意思，再翻译。** 翻译输入时，插件会告诉翻译器，你在 T3 Code 里和编程助手一起做项目，阅读的是中文回复。翻译器代表你说话，助手只能看到译文，所以它要把整条消息都转达过去。它会结合整段对话理解你想表达的意思，纠正错别字和语音识别错误，再替你用清楚自然的语言说出来。引用某条回复时，会先翻译引用的内容，这样你的话就能对应上。粘贴的日志、报告和引用按原样翻译。它仍可能理解错，涉及关键细节时请留意智能体的回答。
- **长消息。** 插件按长度分段。输入最多同时翻译四段，各段使用相同的历史，按原文顺序保存原文和译文。回复按顺序翻译，开启上下文后每段都能接上前一段的原始回答。
- **发送的内容。** 按时间排列的对话原文和译文，包括密钥、行内代码、代码块、路径和链接。还包括计划、任务标题、提问和回答、子智能体报告、`send_to_user` 消息和 Claude 的公开进度说明。Claude 子智能体有单独的上下文，与主会话共用任务列表。其他工具数据、系统指令、思考过程和图片不发送。图片和文档直接交给智能体，不发给翻译服务。用户粘贴或 AI 引用到普通正文中的日志、代码等随正文一起发送。
- **容量。** `maxChars` 按原文加译文的 UTF-16 长度计算，每条另加 8。`compaction` 为 `"follow"` 时，DeepSeek 官方接口默认 240,000，其他服务默认 48,000。请保持在翻译模型的输入上限以内。当前消息的上限是 400,000 个字符，会分段翻译。单独一轮就超出上限时，一次去掉较早的一半，之后的请求开头保持不变。
- **本地裁剪。** 没有配置 `compaction` 或设置为 `"local"` 时，达到 12,000 个单位后在本地筛选近期原文和术语，不发起摘要请求。
- **跟随模式。** 设为 `"follow"` 后，在达到 `maxChars` 之前始终保留完整对话，即使智能体更早压缩了自己的上下文。达到上限后，保留较新的一半原文，其余部分换成摘要。如果此时智能体给出了原生摘要，就直接使用。摘要只给翻译器用，不写回工作模型。
- **没有可用摘要时。** 需要移除较早内容而智能体没有给出摘要时，由已配置的翻译模型生成一份简短摘要。生成摘要时会遮蔽原文中识别到的代码、路径和链接，不发送译文、工具原始载荷或图片。多一次调用，输出上限为 1,024 token。
- **失败与恢复。** 生成摘要失败时在本地裁剪，不会放行翻译失败的原文。压缩会改变一次前缀，下一次请求因此不命中缓存。多个进程共用一个会话时会合并各自的记录，不会互相等待摘要。历史库无法使用时，改用内存中的历史继续翻译。
- 有可靠会话标识才使用上下文。缺失标识、切换提供方或新分支可能从空历史开始。恢复时优先查本地缓存，未命中的旧句可单句重译，不重复追加到当前上下文。
- **重试。** 遇到短暂网络故障时，如果这段译文还没显示，会在 300 毫秒后重试一次。使用 DeepSeek 官方接口时，如果 5 秒内没有开始返回，或之后超时，会换一条 HTTPS 连接重试，请求内容不变，时限重新完整计算。接下来 10 分钟内，输入和回复翻译都会直接使用这种连接。输入和回复分别计算连续失败次数，暂停回复重试不影响输入。翻译服务密钥失效或余额不足时不重试。
- 内存模式最多保留 128 个会话。指定 `stateDir` 后，SQLite 明文保存原文、译文及启用的摘要，其中包括密钥、密码、代码块、行内代码、路径和链接。历史按提供方、会话、端点、模型、语言和翻译凭据隔离。目录权限设为 0700，数据库为 0600。每次打开数据库会清理超过 30 天无更新的历史。每个会话的额外回放区最多保留 512 条且正文合计不超过 128 KiB。停止外挂后可删除独立的状态目录清空历史。

### 三个入口的压缩信号

| 入口 | 获取方式 |
|---|---|
| Codex | [App Server](https://learn.chatgpt.com/docs/app-server) 的 `contextCompaction` 完成事件通常只有标记。不会读内部会话文件或转发加密压缩项。 |
| Claude Code | 仅在跟随模式下为当前 SDK 进程添加 [PostCompact](https://code.claude.com/docs/en/hooks#postcompact) 回调，读取 `compact_summary`。保留其他钩子，不改全局配置。仅有完成标记时可触发回退。 |
| Antigravity | 在运行时支持 [ACP 压缩事件](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-compaction) 时接收完成状态及可选的摘要文本或分片。没有通知时依靠长度上限。 |

**隐私提示。** 原生摘要可能包含智能体对文件、工具和日志的转述。程序会拒绝可疑载荷，遮蔽可识别的代码、路径等，但无法保证自然语言完全脱敏。不能外发这些信息时，选择本地裁剪或本地翻译服务。

</details>

## 行为和限制

- 翻译服务未能为普通输入返回有效回答时，停止发送。Codex 和 ACP 返回本地错误。Claude 对普通输入返回本地拒绝结果。执行期间的追问被拒时会显示提示，不会结束原任务。先检查任务状态再重试。
- T3 附加在消息里的内容原样转交，包括附件路径、窗口截取、外部应用资料、来源说明和引用的上下文，只翻译你在其中写的评论。插件会要求翻译服务保留 Markdown 和 T3 的专用标记，例如链接地址、脚注、提示块、任务勾选框、公式、议题编号和后续操作按钮。
- 翻译提示词会说明 Markdown 与中文排版如何配合，模型遗漏的部分由本机少量修正补上，译文在 T3 桌面端和手机端都能正常显示。修正会按原文恢复列表编号、标题、引用、任务勾选框、换行和表格分隔行，在粗体、链接、路径和公式旁调整标点或加一个空格。T3 本来就能正确显示的内容不改动。只有 T3 真会把金额当成公式时才写成 `\$5`，例如 `$5，按 6.7/$计算`。这些修正仅用于 T3 显示的回复，不改动代码块和行内代码的内容。
- Claude Code 会话能识别 T3 子任务的完成、失败、取消和中断通知，也支持一条消息带多份结果。任务标识只在本机处理。某份结果无法翻译时，Claude 会收到 T3 自带的 `task_status` 读取指引，通知不会丢失。通过工具读取的结果不经过翻译，可能是中文。中文任务标题会省略。
- 输入翻译失败时会说明原因，例如翻译服务不可用、账户余额不足、密钥失效或内容过长，提示中不包含原文。
- Codex、Antigravity 和 Claude Code 主智能体还在写的时候，译文就会逐步显示。围栏代码块等智能体写完后送翻译，普通正文和完整的代码行可以边译边显示。如果中途断流，已显示的译文会保留，后面接上这一段的完整原文。Claude Code 需要 T3 开启部分消息，T3 默认已开启。公开回复翻译失败时保留原文。相同的最终结果直接复用已显示的内容。翻译可能增加等待时间，影响同一个进程中的其他消息。
- 聊天正文里的密钥、凭据、围栏代码块、缩进代码块、行内代码、命令、标识符、路径和链接都会原样发给翻译服务。插件不识别或隐藏凭据。`data:` URI 中的内嵌二进制媒体不会发给翻译服务，也不写入本地历史。
- 输入和回复都采用翻译服务返回的首个有效回答，不因语种重译或拦截。仅在 T3 显示回复时修正排版。翻译服务可能改动或遗漏代码、路径、链接、数字或日期。
- T3 直接从磁盘读取 Claude 分支技能（forked skill）的记录，这部分不经过插件，保持英文。
- 仅在指定独立状态目录时写入本地翻译历史。T3、官方 CLI 和翻译服务各有自己的留存规则。历史回放可能再次请求翻译。自动标题、语音整理、跨提供方迁移等没有全局隔离保证。
- 精简发布包不含测试文件。请在源码目录使用 `npm test` 运行离线回归测试，使用 `npm run stress:context` 进行千轮模拟，使用 `npm run smoke:codex` 和 `npm run smoke:compaction` 验证对话及手动、自动压缩。后两项使用真实 Codex CLI 和本地模拟服务。这些检查都不需要真实 API 密钥。
- 本项目不会修改厂商程序的请求地址，也不代理账号登录。具体授权和使用范围以厂商规则为准。

## 致谢

复用了 [omry/t3-agent-proxy](https://github.com/omry/t3-agent-proxy) 的进程通信和消息分帧代码，并参考 [Nigmat-future/codex-zh-bridge](https://github.com/Nigmat-future/codex-zh-bridge) 的文本保护实现。未引入上游的工作流指令替换、工具描述改写或 HTTP 网关。[Codex Web UI](https://github.com/seo-rii/codex-webui) 提供了界面和工作会话分离的设计参考。具体上游版本及版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
