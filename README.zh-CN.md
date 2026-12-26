# t3-agent-translate

[English](README.md) · [上游项目与许可](THIRD_PARTY_NOTICES.md) · MIT

在运行 T3 Code 的电脑上，把中文问题翻译成英文交给官方编程智能体，再把回复译成中文交给 T3。无需修改 T3 源码。项目处于实验阶段，与 T3 Tools 和各模型厂商没有隶属关系。

**只翻译对话正文。** 项目规则、文件、工具结果、审批、历史交接等仍有各自的传输路径。插件不能保证所有远端请求都不含中文。使用 DeepSeek 等云端翻译服务时，翻译方会收到待翻译的原文。敏感对话建议使用本地模型。

## 接入步骤

在运行 T3 的主机上准备 Node.js 24 或更新版，以及原有的官方命令行程序。无需安装 npm 依赖。先用独立测试配置验证，再决定是否用于日常会话。

```sh
git clone https://github.com/JIA-ss/t3-agent-translate.git
cd t3-agent-translate
command -v codex
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/t3-agent-translate"
mkdir -p "$config_dir"
chmod 700 "$config_dir"
test -e "$config_dir/config.json" || cp config.example.json "$config_dir/config.json"
```

编辑刚复制的 `config.json`。保留需要的入口，将可执行程序的值设为官方程序的绝对路径。不要填写本项目的外挂路径。

以下是使用 [DeepSeek API](https://api-docs.deepseek.com/zh-cn/) 的配置示例。翻译使用非思考模式，另计 API 费用。请把密钥单独放在仓库外的私有文件中，文件权限设为 `0600`。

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

如果使用本机运行的兼容服务，将 `translator` 改成下列配置，并填写实际已加载的模型名。

```json
{
  "baseUrl": "http://127.0.0.1:11434/v1",
  "model": "your-local-model",
  "modelLanguage": "en",
  "timeoutMs": 12000
}
```

- 也可通过 `T3_TRANSLATE_CONFIG` 指定配置文件绝对路径。不设 `apiKeyFile` 时可通过 `T3_TRANSLATE_API_KEY` 提供翻译密钥。桌面应用未必能读取终端环境变量。不要把编程智能体的订阅凭据交给翻译服务。
- 程序会在 `baseUrl` 后追加 `/chat/completions`。除本机回环地址外必须使用 HTTPS。兼容服务须返回非流式结果且 `finish_reason` 为 `stop`。
- 输出固定为简体中文。中文输入的目标语言可选 `en`、`ja`、`ko`、`de`、`fr`、`es`、`pt`、`ru`。无汉字的输入按目标语言原文放行。语言检查是启发式的，不能保证语义或语种完全准确。

使用下表的检查命令。它只做离线配置检查，不调用模型。

| T3 提供方 | 检查命令 | 测试范围 |
| --- | --- | --- |
| Codex CLI | `node bin/doctor.mjs doctor codex` | 本机真实 CLI 接模拟服务，验证连续两轮聊天、历史和故障拦截 |
| Antigravity | `node bin/doctor.mjs doctor antigravity` | ACP 模拟对端，实验性支持 |
| Claude Code | `node bin/doctor.mjs doctor claude` | Agent SDK 双向 stream-json 模拟对端，实验性支持 |

打开 T3 的 **设置 → 提供方**，选择使用本机 CLI 的实例，将 **Command / 命令** 指向检查程序输出的绝对路径。保留原登录方式和配置目录，确保 T3 的 PATH 能找到 Node.js。待当前任务完成后再重启相应智能体。恢复时改回原来的命令并重新启动智能体。Antigravity 入口是本项目的 `bin/agy`，配置文件里的 `antigravity` 必须指向另外一份真实的官方 CLI。

手机连接相同的 T3 主机并选择相同的提供方后，预期使用主机处理后的对话。没有做手机真机验收。其他实例、其他主机和历史记录不会自动切换。

## 行为和限制

- 普通输入翻译失败、受保护内容校验失败或遇到不支持的附件时，停止发送。Codex 和 ACP 返回本地错误。Claude 的输入没有对应 RPC 回执，失败时会结束该连接。先检查任务状态再重试。
- Codex 按段落或完整消息输出，ACP 合并相邻文本片段，Claude 等完整文本块。翻译失败时显示中文提示。翻译可能增加等待时间，影响同一个进程中的其他消息。工具参数、权限请求和推理信息不翻译。
- 对代码块、行内代码、路径、网址和数字做占位保护。文本包含中文代码、混合上下文或疑似密钥时可能被拦截。检测范围有限，切勿输入密钥。模型译文会影响实际任务，重要操作应保留确认环节。
- 插件使用有限的内存缓存，不写会话日志。T3、官方 CLI 和翻译服务各有自己的留存规则。历史回放可能再次请求翻译。自动标题、语音整理、跨提供方迁移等没有全局隔离保证。
- 使用 `npm test` 运行离线回归测试，使用 `npm run smoke:codex` 在临时环境下验证本机 Codex。后一项需要已安装的 Codex CLI。两项都不需要真实 API 密钥。
- 本项目不会修改厂商程序的请求地址，也不代理账号登录。具体授权和使用范围以厂商规则为准。

## 致谢

复用了 [omry/t3-agent-proxy](https://github.com/omry/t3-agent-proxy) 的进程通信和消息分帧代码，并参考 [Nigmat-future/codex-zh-bridge](https://github.com/Nigmat-future/codex-zh-bridge) 的文本保护实现。未引入上游的工作流指令替换、工具描述改写或 HTTP 网关。[Codex Web UI](https://github.com/seo-rii/codex-webui) 提供了界面和工作会话分离的设计参考。具体上游版本及版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
