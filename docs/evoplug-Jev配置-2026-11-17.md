# evoplug Jev 配置

Jev 是 evoplug 用来判断用户输入意图的小模型服务。每条用户输入交给 Jev 分类：纠正、新目标、认可或其他。分类结果参与「反复纠正」这一条复盘触发信号。

Jev 只做分类。它不生成 skill 内容，也不直接改写模型上下文。

Jev 是可选组件。跳过它不影响记录、生成和采用；复盘改由本地测试事实触发，「反复纠正」信号不可用。

## 1 配置入口

```mermaid
flowchart LR
    A[终端 bin/evolve setup jev] --> C[写入 Jev profile 与凭据]
    B[宿主内 /evoplug jev] --> C
    C --> D[发一条真实分类请求自检]
    D --> E[status 显示 configured 或具体错误]
```

先执行安装，让 `~/.evoplug` 完成初始化。`bin/evolve setup` 交互运行时会顺带询问是否配置 Jev，默认值与本节的 endpoint、model 相同；加 `--skip-jev` 或把 key 留空即跳过。

```sh
bin/evolve setup
```

也可以单独配置 Jev：

```sh
printf '%s\n' "$JEV_KEY" | bin/evolve setup jev \
  --jev-endpoint https://openrouter.ai/api/v1/chat/completions \
  --jev-model openai/gpt-4.1-nano \
  --jev-key-stdin
```

`setup jev` 要求显式给出 `--jev-endpoint` 和 `--jev-model`，交互与非交互运行都一样。默认值只出现在普通 `setup` 的交互流程里：那里回车采用 OpenRouter 的 `/api/v1/chat/completions` 和 `openai/gpt-4.1-nano`。

Pi、oh-my-pi、Step Code、OpenCode 也可以在宿主内执行 `/evoplug jev`。流程是依次输入 endpoint、model、key，key 经 stdin 交给同一个 `setup jev`。宿主对话框没有掩码，key 输入时会回显。

Claude Code 通过插件命名空间提供 `/evoplug:jev`，该入口给出终端配置命令，Jev 在终端配置。Codex 没有已验证的 native command 或 custom prompt 入口（`native_command=false`、`prompt_entrypoint=false`），只在终端用 `bin/evolve setup jev` 配置。

## 2 参数

| 参数 | 说明 |
|---|---|
| `--jev-endpoint URL` | 服务地址，包含协议路径 |
| `--jev-model ID` | 模型 id，写法与服务端一致 |
| `--jev-key-stdin` | 从 stdin 读 key，写入 `$EVOPLUG_HOME/secrets/jev.key` |
| `--credential-env NAME` | 改为引用环境变量 `NAME`，配置记录 `env:NAME` |
| `--request-max-tokens N` | 单次请求的 token 上限 |
| `--question-max-tokens N` | 单个判定问题的 token 上限 |
| `--wire feedback_json` | 按原生 typed JSON 协议发送，用于非 `/chat/completions`、`/messages` 路径 |
| `--skip-probe` | 跳过 provider metadata 探测 |

`--jev-key-stdin` 与 `--credential-env` 只能选一个。key 不能放在 argv、日志或会话里。stdin 只接受单行，去掉末尾换行；空值、超长和包含换行的值会被拒绝。

模型探测行为：

- OpenRouter 地址会探测模型 metadata，取服务端给出的上限。探测失败时配置失败，`--endpoint` 字段返回 `metadata_unreachable`、`metadata_http_<状态码>` 或 `metadata_json`，附带的 `next_action` 指向检查网络或加 `--skip-probe`。加 `--skip-probe` 可绕过探测，跳过时不再要求这两个上限，缺少时 profile 带 `acceptance_blocked:limits_unknown` 警告。
- 探测成功但模型 id 不在服务端列表里时，记 `metadata:model_not_listed` 警告，不阻止配置；先核对模型 id 拼写与服务端注册名。若 metadata 没有列出该模型且未提供两个显式上限，配置会要求同时给出 `--request-max-tokens N` 和 `--question-max-tokens N`；提供后可继续配置。
- 非 OpenRouter 地址探测失败时回退到默认上限 16384 / 8192，并记一条 `metadata_unavailable:default_limits` 警告。

`--question-max-tokens` 要覆盖判定状态、问题正文和输出预留。判定问题较长时用 8192，避免 shard 因 `exceeds_question` 被拒。该值不能大于 `--request-max-tokens`，否则以 `not_above_request_max_tokens` 拒绝。

## 3 协议由 URL 路径决定

Jev 按 endpoint 的路径选择线协议，不看主机名。

```mermaid
flowchart TD
    U[endpoint] --> P{路径}
    P -->|以 /chat/completions 结尾| O[OpenAI Chat Completions 请求体]
    P -->|以 /messages 结尾| A[Anthropic Messages 请求体]
    P -->|其他路径| T[原生 typed JSON 协议]
```

| 路径 | 请求体 | 响应读取 |
|---|---|---|
| `.../chat/completions` | `model`、`messages`、`response_format={"type":"json_object"}` | `choices[0].message.content` |
| `.../messages` | `model`、`max_tokens`、`system`、`messages` | `content` 里的文本块 |
| 其他 | `rsi.feedback_intent_request/1` 原样 JSON | 直接按 `rsi.feedback_intent_response/1` 解析 |

endpoint 必须写到完整协议路径。只写域名或根路径会被拒绝，返回 `full_path_required`。带用户信息、查询串或片段也会被拒绝，分别返回 `no_userinfo`、`no_query`、`no_fragment`：这些部分不会被持久化，静默丢弃会藏起拼错的 endpoint。其他路径按原生 typed JSON 协议处理，需要显式加 `--wire feedback_json`；普通聊天服务不适用。

鉴权按 endpoint 主机选择。`/chat/completions` 使用 `Authorization: Bearer <key>`；`/messages` 在 OpenRouter 主机上用 Bearer，其他主机改用 `x-api-key` 加 `anthropic-version: 2023-06-01`。

Chat Completions 通道会发送 `response_format`。服务不支持该字段时自检失败，换服务或换成支持 JSON 输出的模型。

允许访问的主机从 endpoint 推导，写入 profile。serve 不需要额外加 `--jev-allowed-host`。

## 4 接入示例

### 4.1 OpenRouter

```sh
printf '%s\n' "$OPENROUTER_KEY" | bin/evolve setup jev \
  --jev-endpoint https://openrouter.ai/api/v1/chat/completions \
  --jev-model openai/gpt-4.1-nano \
  --jev-key-stdin
```

`openai/gpt-4.1-nano` 是文档示例。选模型时优先考虑能稳定输出 JSON、延迟在 15 s 内的型号。免费或 reasoning 模型经常超出预算。

### 4.2 OpenAI 兼容服务

适用于实现 `/chat/completions` 的网关、vLLM、Ollama 和多数自建服务。

```sh
printf '%s\n' "$SERVICE_KEY" | bin/evolve setup jev \
  --jev-endpoint https://<服务地址>/v1/chat/completions \
  --jev-model <模型 id> \
  --jev-key-stdin
```

要点：

- endpoint 写到 `/chat/completions` 为止，不要只写域名。
- 路径前缀由服务决定，常见的是 `/v1`，也有服务不带版本前缀。
- 模型 id 必须与服务端注册的名字完全一致。
- 本地服务用 `http://127.0.0.1:<port>/v1/chat/completions` 这类地址，允许主机按 loopback 处理。

### 4.3 Anthropic Messages 兼容服务

```sh
printf '%s\n' "$SERVICE_KEY" | bin/evolve setup jev \
  --jev-endpoint https://<服务地址>/v1/messages \
  --jev-model <模型 id> \
  --jev-key-stdin
```

请求体按 Anthropic Messages 组织。非 OpenRouter 主机发送 `x-api-key` 与 `anthropic-version: 2023-06-01`；OpenRouter 主机发送 Bearer。

## 5 key 的两种方式

### 5.1 key 文件

默认方式。`setup jev --jev-key-stdin` 把 key 写到 `$EVOPLUG_HOME/secrets/jev.key`。未设置 `EVOPLUG_HOME` 时是 `~/.evoplug/secrets/jev.key`。
目录权限 0700，文件权限 0600。持久化 service profile 里记为 `secret:jev`。内核读取 key 后只在请求头里使用，不回显、不写入日志。

手工放置 key：

```sh
export EVOPLUG_HOME="${EVOPLUG_HOME:-$HOME/.evoplug}"
mkdir -p "$EVOPLUG_HOME/secrets"
chmod 700 "$EVOPLUG_HOME/secrets"
printf '%s' "$JEV_KEY" > "$EVOPLUG_HOME/secrets/jev.key"
chmod 600 "$EVOPLUG_HOME/secrets/jev.key"
```

文件不存在、为空或当前用户不可读时，`status` 的 Jev 仍显示配置存在，但 `key_present` 为 false、`key_status` 为 `missing`；`setup jev` 的自检返回 `skipped`，原因 `credential_unavailable`。

目录或文件对组或其他用户可读时，`key_status` 为 `permissions`，`key_reason` 为 `key_file_permissions`，`hint` 给出 chmod 命令。内核拒绝读取权限过宽的 key，按 `blocked` 处理，不会把一份泄露的副本当作受保护的 key 使用。手工放置时保持目录 0700、文件 0600。

### 5.2 环境变量

适合 CI、容器和临时测试。config 里记为 `env:NAME`，内核从自己的进程环境读取。

```sh
export EVOPLUG_JEV_KEY='<key>'
printf '%s\n' "$EVOPLUG_JEV_KEY" | bin/evolve setup jev \
  --jev-endpoint https://openrouter.ai/api/v1/chat/completions \
  --jev-model openai/gpt-4.1-nano \
  --credential-env EVOPLUG_JEV_KEY
```

这条路径不会写 key 文件。之后启动内核的进程必须带同名环境变量。宿主自动拉起内核时，变量要在启动宿主的终端里已经 export。

`status` 对这种 profile 给出 `credential_kind: env` 与 `env_name`，不给 `key_present`、`key_status`，因为 key 文件不是它使用的凭据。`status` 只报告持久化配置投影和变量名，不报告变量的值。启动 `bin/evolve serve` 时，内核会在变量缺失或为空的情况下输出 `kernel.capability_status`，其中 Jev 为 `state: blocked`、`detail: credential_env_missing`，并给出 `next_steps`；同时输出 `kernel.jev_transport_blocked`，其中包含 `reason` 和 `detail`。`setup jev` 返回的 `self_check` 是本次真实分类请求的诊断，状态可能为 `ok`、`skipped`、`failed` 或 `blocked`。

`setup jev` 不接受同时给 key 和 `--credential-env`，一次只能登记一种来源。

宿主运行中也可以直接执行 `setup jev`，不需要先退出宿主。配置由正在运行的内核写入；换 key 或换 endpoint 后，内核的下一条 Jev 请求就使用新配置，无需重启。key 仍经 stdin 写入 `secrets/jev.key`，不进入进程参数。

## 6 自检

配置结束时发一条真实分类请求，验证三件事：

- 网络可达，鉴权通过。
- 返回结构符合 `rsi.feedback_intent_response/1`。
- 延迟在 15 s 预算内。

自检结果是诊断信息，失败不会回滚已经写入的 key 和 profile。`setup jev` 的返回里有 `self_check`，取值为 `ok`、`skipped`、`failed` 或 `blocked`。

请求失败重试规则：429 按指数退避重试，最多 10 次，单次退避上限 10 s。每次尝试单独计 15 s 超时。

## 7 跳过与补配

安装时跳过 Jev 不影响主流程：

| 项目 | 状态 |
|---|---|
| 记录用户输入与工具调用 | 正常 |
| 产出本地事实与测试验证 | 正常 |
| 生成 skill 候选 | 正常，使用宿主自己的模型 |
| 确认与写入 | 正常 |
| 输入意图分类 | 不可用，输入标为 `skipped:unclassified` |
| 「反复纠正」触发信号 | 不可用 |
| `status` 的 Jev | `not_configured` |

没有 Jev 时，`reproducible_error` 与 `stable_recovery` 仍可作为复盘信号。默认策略要求三个信号中任意一个成立，并且会话边界稳定；后两个信号来自本地工具事实。

之后随时可以补配：

```sh
bin/evolve setup jev \
  --jev-endpoint https://openrouter.ai/api/v1/chat/completions \
  --jev-model openai/gpt-4.1-nano \
  --jev-key-stdin < key.txt
```

补配后，恢复 worker 会补处理尚未入账的输入。已经标为 `skipped` 或 `terminal_failed` 的输入不会重试，其中包含未配置分类器时写入的 `skipped:unclassified`。需要重新分类这些输入时，只能在新会话里重新表达。

补配后重新打开宿主，`status` 从 `not_configured` 变为 `configured`。

## 8 排障

| 现象 | 检查 |
|---|---|
| `status` 显示 `not_configured` | 没有配置或配置时跳过了 Jev。运行 `bin/evolve setup jev`；支持宿主内配置的宿主也可以用 `/evoplug jev` |
| 自检 `self_check` 为 `skipped`，原因 `credential_unavailable` | key 文件不存在、为空或不可读，或环境变量在 serve 进程里没有值。重写 key 文件或检查启动内核的环境 |
| `status` 的 Jev 显示 `configured`，但 `key_status` 为 `missing` | profile 已存在，但 `secret:jev` 对应的 key 文件不存在或为空。重写 `secrets/jev.key`，再启动 `bin/evolve serve` 检查 `kernel.capability_status` |
| `status` 的 Jev 显示 `configured`，但 `key_status` 为 `permissions` | `secrets/` 或 `jev.key` 对组或其他用户可读。按 `hint` 执行 `chmod 700 secrets`、`chmod 600 secrets/jev.key`，再启动 `bin/evolve serve` 检查 `detail` |
| `serve` 输出 `kernel.capability_status`，Jev 的 `state` 为 `blocked`、`detail` 为 `credential_env_missing` | profile 引用 `env:NAME`，但 serve 进程环境里 `NAME` 为空。在启动宿主的终端里 export 后重开宿主，或改用 key 文件 |
| `serve` 输出 `kernel.capability_status`，Jev 的 `state` 为 `blocked`、`detail` 为 `persisted_endpoint_invalid` | 持久化的 endpoint 不能直接拼接，通常来自带查询串或用户信息的地址。重新执行 `setup jev` 覆盖 profile |
| `serve` 输出 `kernel.jev_transport_blocked` | 查看其中的 `reason` 和 `detail`，按 `kernel.capability_status.next_steps` 执行配置、补充凭据或修复 endpoint |
| `setup jev` 报 `metadata_unreachable`、`metadata_http_<状态码>` 或 `metadata_json` | OpenRouter 主机的模型列表探测失败。按 `next_action` 检查网络、代理和 endpoint 根地址；确认服务可用后重试，或加 `--skip-probe` 跳过探测并显式给出两个上限 |
| 探测后出现 `metadata:model_not_listed` 警告 | 配置已写入，但模型 id 不在服务端列表里。核对模型 id 拼写与服务端注册名 |
| 鉴权失败 | key 与服务不匹配。OpenRouter key 以 `sk-or-` 开头，其他服务按各自格式核对 |
| 返回结构不合法 | 模型不能稳定输出 JSON，或服务忽略了 `response_format`。换模型或换服务 |
| 请求超时 | reasoning 或免费模型延迟不稳定。换非 reasoning 模型，或降低输出长度 |
| 429 | 服务限流。Jev 已按指数退避重试 10 次；持续 429 时换模型或提高配额 |
| 配置后请求发到了错误的路径 | endpoint 必须是 http(s) URL，并写到 `/chat/completions` 或 `/messages` 的完整路径。只写域名或根路径返回 `full_path_required`；带用户信息、查询串或片段分别返回 `no_userinfo`、`no_query`、`no_fragment`。其他路径需要 `--wire feedback_json`，普通聊天服务不适用 |
| `self_check` 为 `blocked` | 允许主机、凭据或传输被策略拦住。检查 endpoint 主机是否与 profile 一致 |
| `setup jev` 报 `E_CONFLICT`，提示内核占用 `kernel.lock` | 宿主自动拉起的内核还持有写锁，且本次 IPC 没有连上。按提示退出宿主，或执行提示里的 `kill <pid>` 后重试 |
| 判定问题被拒 `exceeds_question` | `--question-max-tokens` 太小。提高到 8192 或按服务上限调整 |

一次分类只发一条短请求，费用按所选模型的输入、输出单价计算。
