# evoplug

evoplug 让 coding agent（编码代理）从用户的纠正里学会做事的方法。它以插件形式挂在宿主上，用户照常在宿主里对话。会话中的用户要求、纠正和工具结果都会被记录。会话结束后，evoplug 在后台复盘，把反复出现的纠正整理成 skill（可复用行为规则）。下一次会话开始时，宿主用自己的界面询问是否采用；采用后，之后的会话会加载这个 skill。

支持七个宿主：Pi、oh-my-pi、Step Code、OpenCode、OpenHands SDK、Claude Code、Codex。当前版本 `0.1.0-alpha.2`，属于 preview。许可证为 Apache-2.0。

## 一次完整的闭环

```mermaid
sequenceDiagram
    participant U as 用户
    participant H as 宿主
    participant K as evoplug 内核
    U->>H: 提出要求，多次纠正
    H-->>K: 原生事件：输入、工具调用、回合边界
    K->>K: 记录输入，Jev 判断纠正、新目标或认可
    K->>K: 工具事件产出事实，测试命令产出验证
    U->>H: 退出会话或关窗口
    K->>K: 复盘会话，生成 skill 候选并做静态检查
    U->>H: 打开新会话或 resume
    H->>U: 原生确认框：名称、依据、内容预览
    U-->>H: 采用
    K->>H: 写入 skill 并读回核对
    H->>H: 之后的会话加载这个 skill
```

1. **记录。** 宿主内的运行时把原生事件交给内核，包括用户输入、工具调用和回合边界。每条用户输入交给 Jev 分类，判断它是纠正、新目标还是对结果的认可。Jev 未配置时，输入仍会记录，只是没有意图分类。
2. **产出事实。** 工具事件会写成 observed、claim 一类事实。写文件会更新产物版本，并让旧的测试事实转为 stale；测试命令在白名单内时，额外写入一次验证。`reproducible_error` 与 `stable_recovery` 读取历史测试事实，文件改写后的 stale 不会抹掉这两个信号。Jev 只做意图分类，不生成内容。
3. **复盘。** 会话结束时开始复盘：宿主发出结束事件，或者宿主进程消失、会话租约过期，都算会话结束。上一次复盘之后出现了新的信号，才会再次复盘。快照截到最后一个稳定边界，没跑完的回合不计入。生成使用宿主自己的模型，以无工具的子进程运行，输入是冻结的证据快照和已有 skill 的正文；同一流程已有 skill 时，生成器输出对它的更新。
4. **检查。** 候选必须通过静态检查才进入待确认队列，检查格式、文件头、目标路径，以及正文和证据里是否含有凭据。发给生成模型的证据也先经过出口过滤，带凭据的片段会被标为 secret 并剔除。
5. **确认。** 下一次交互会话开始时，宿主弹出原生确认框，展示 skill 的名称与用途、新建还是更新、触发复盘的纠正原话，以及内容预览。新会话里的选项是「采用 / 拒绝」；resume 产生候选的那个会话时，选项是「采用 / 还没做完 / 内容不对」。确认框弹出后 300 ms 内收到的按键不算回答，提交输入时多按的回车不会替用户做决定。
6. **写入。** 采用后，内核把 skill 写进宿主原生的 skill 目录，读回核对哈希，下一次会话开始生效。`evolve skills disable` 停止加载，`evolve skills revoke` 彻底撤回，用户自己写的文件不受影响。

默认复盘策略要求 `repeated_correction`、`reproducible_error`、`stable_recovery` 中任意一个成立，并且会话边界已稳定。前一个信号依赖 Jev；后两个来自本地工具事实，所以不配 Jev 也能触发复盘。

## 架构

```mermaid
flowchart LR
    subgraph Host[宿主进程]
        UI[原生界面] --- R[宿主内运行时]
    end
    R <-->|本机 UDS| K[evoplug 内核]
    C[evolve CLI] --> K
    K --> DB[(SQLite + journal)]
    K --> J[Jev 反馈分类]
    K --> F[事实生产与信号检测]
    K --> G[宿主模型<br/>无工具子进程]
    K -->|受管写入| SK[宿主 skill 目录]
```

**宿主内运行时**随 adapter（宿主适配层）分发，由宿主进程加载。它采集原生事件，在 hook（生命周期事件钩子）边界投递确认框，通过本机 UDS 与内核通信。事件归一化、ID 分配和所有写入都在内核里完成。运行时加载时发现内核没有运行，会 detached（与宿主主流程分离）拉起，宿主最多等待约 2 s；拉起失败不影响宿主，下一个 hook 再试。

**内核**是唯一写数据库的进程，负责输入记录、Jev 分类、事实与信号、复盘队列、候选生命周期、授权和受管写入。数据存放在 SQLite 中，所有写入先写 journal 再投影到数据库。进程崩溃后，内核按 journal 重放到可信前缀；某一帧投影失败时停止后续写入，等下次启动再恢复。内核没有连接、没有未过期租约、没有排队 job、没有待处理 outbox 和 pending call、没有 recovery 时，空闲 30 分钟退出。

**adapter** 描述每个宿主的差异，包括事件格式、确认通道、skill 目录、生成命令、宿主会读取的 key 环境变量和兼容版本区间。`attach`（接入宿主并安装运行时产物）时，内核把运行时产物的实现哈希和 adapter 源码比对；宿主版本不在兼容区间时，能力保持 unknown。生成子进程的环境由宿主环境快照加上 adapter 声明的 key 白名单组成，不需要为生成单独配置凭据。

新 home 默认开启八个内部能力：`runtime_probe`、`dispatch_short_circuit`、`evidence_supplement`、`delivery_ttl`、`feedback_ledger`、`experience_retrieval`、`rollback_resolution`、`cli_generation`。面向用户的四个开关默认关闭，见「功能开关」；闭集另有 `fresh_home_admission`、`prompt_reminder` 两个内部默认关闭字段。

兼容版本表只表达项目声明的范围。它不等同于已经逐版本验证的结果。

| 宿主 | 声明兼容范围 | 确认通道 | skill 目录 |
|---|---|---|---|
| Pi | `>=1.2.0 <2.0.0` | 原生对话框 | `<PI_CODING_AGENT_DIR>/skills/evoplug/` |
| oh-my-pi | `>=18.11.3 <19.0.0` | 原生对话框 | `<agent>/skills/` |
| Step Code | `>=0.1.5 <0.2.0` | 原生对话框 | `<STEP_CODING_AGENT_DIR>/skills/evoplug/` |
| OpenCode | `>=2.0.32 <3.0.0` | TUI 插件对话框 | `$XDG_CONFIG_HOME/opencode/skills/evoplug/` |
| OpenHands SDK | `>=1.45.0 <2.0.0` | 无，候选停在待确认 | `$OH_PERSISTENCE_DIR/skills/` |
| Claude Code | `>=2.1.304 <2.2.0` | 通过 MCP elicitation 请求用户确认或输入，随插件自动加载 | `$CLAUDE_CONFIG_DIR/skills/evoplug/skills/` |
| Codex | `>=0.160.1 <0.170.0` | 宿主空闲时的 MCP elicitation，由 `config.toml` 受管区块加载 | `$CODEX_HOME/skills/evoplug/` |

实现中登记的实际测试版本来自各宿主的 `tested_versions` 字段：

| 宿主 | 实际测试版本 |
|---|---|
| Pi | `1.5.2` |
| oh-my-pi | `18.11.3`、`18.12.3` |
| Step Code | `0.1.5` |
| OpenCode | `2.0.32`、`2.1.4` |
| OpenHands SDK | `1.45.0`、`1.56.0` |
| Claude Code | `2.1.326` |
| Codex | `0.160.1` |

这些版本字段和版本矩阵的 targeted 记录分别维护。版本矩阵报告只代表实际输入的 runs 和 hosts，不能据此宣称完整版本矩阵已经跑完。

## 版本矩阵与验收状态

Codex 的实际测试版本登记为 `0.160.1`。现有交付记录将 `0.169.1`、`0.172.0` 的 E2、E4 标为失败；这些记录不能作为当前源码的通过证据。Codex 的 V1 command surface 保留 `unsupported` 基线，adapter 不声明已验证的第三方 native command registration carrier，也不写入未验证的 custom prompt carrier。

Codex 的声明兼容范围仍为 `>=0.160.1 <0.170.0`。`0.172.0` 在声明范围之外，不纳入支持范围，也不纳入实际测试版本登记。

产品测试结果、H/P 验收证据和 release gate 状态分别记录。产品测试注册表可以同时包含 `passed`、`unknown` 和 `not_run`；local source-bound gate 只评估本地产品执行与 local-provider H，不评估 release。release 资格以随包验证报告与 release-evaluation 判定，缺证据保持 `blocked`；效果和成本按 2–3 条 benchmark 的抽样范围验证，不要求全量效果或成本回归。

## 安装

```mermaid
flowchart LR
    A[下载 release 包] --> B[解包]
    B --> C[bin/evolve setup]
    C --> D[打开宿主]
```

从 [Releases](https://github.com/BingoResearch/evoplug/releases) 下载对应宿主的包 `evoplug-0.1.0-alpha.2-<host>.tar.gz`，`<host>` 取 `pi`、`oh-my-pi`、`step-code`、`opencode`、`openhands-sdk`、`claude-code`、`codex`。运行需要 Node `>=24.22.0 <25`。

```sh
tar -xzf evoplug-0.1.0-alpha.2-pi.tar.gz
cd evoplug-0.1.0-alpha.2-pi
bin/evolve setup
```

`setup` 从包内 `MANIFEST.json` 读取宿主 id，完成初始化、宿主接入和运行时产物安装，写入默认位置 `~/.evoplug`。设置 `EVOPLUG_HOME` 时以该目录为准。重复执行是幂等的。交互运行时，`setup` 还会询问是否配置 Jev，默认使用 OpenRouter 的 `openai/gpt-4.1-nano`，key 留空或加 `--skip-jev` 跳过。之后照常打开宿主，内核由运行时按需拉起，不需要单独启动服务。

`runtime_probe` 开启且 `probe.on_attach` 为 true 时，`setup`/`attach` 会运行一次自动生成探针。显式关闭 `runtime_probe`、把 `probe.on_attach` 设为 false，或给 `setup` 加 `--skip-probe`，都会停止这次自动 attach 生成；默认配置保持原行为。`attach` 本身没有 `--skip-probe`，本版不新增 CLI 开关。`doctor --probe generation` 与显式 `configure generation` 是独立显式调用，不受 attach opt-out 影响。

release 资格以随包验证报告与 release-evaluation 判定，缺证据保持 `blocked`。本页对应 `0.1.0-alpha.2`。更早的 `0.1.0-alpha.1` tarball 早于当前源码中的 `setup` 行为和本文档，只能视为 stale 候选；包内命令与本文不一致时，以当前源码重新构建的包为准，不能把旧包当作 release-ready 产物。不重打或替换已提交的 tarball。

升级时解包新版本，在同一个 `EVOPLUG_HOME` 上重新运行 `bin/evolve setup`。它幂等，保留已有数据库、配置和已采用的 skill，并更新宿主登记与运行时产物；不要为升级执行 `--purge`。从源码升级需要重新构建宿主运行时产物，再重新运行 `setup`。

`bin/evolve status` 查看生成、Jev 和确认能力。生成能力应可用；有确认通道的宿主在第一次交互确认后变为可用，OpenHands SDK 保持 unknown；Jev 未配置时显示 `not_configured`。

Jev 负责判断每条用户输入是纠正、新目标还是认可。它是可选项。跳过不影响记录、生成和采用；复盘改由本地测试事实触发，「反复纠正」这条信号不可用。配置命令：

```sh
printf '%s\n' "$JEV_KEY" | bin/evolve setup jev \
  --jev-endpoint https://openrouter.ai/api/v1/chat/completions \
  --jev-model openai/gpt-4.1-nano \
  --jev-key-stdin
```

OpenRouter 的 metadata 没有列出所选模型且没有显式 token 上限时，配置会要求同时提供 `--request-max-tokens N` 和 `--question-max-tokens N`。加 `--skip-probe` 可跳过探测，跳过时不再要求这两个上限，缺少时 profile 带 `acceptance_blocked:limits_unknown` 警告；metadata 仅给出 `metadata:model_not_listed` 警告时，先核对模型 id 与服务端注册名。

key 写入 `$EVOPLUG_HOME/secrets/jev.key`，默认 home 下即 `~/.evoplug/secrets/jev.key`，目录权限 0700，文件权限 0600。更细的步骤、逐宿主差异、故障排查和测试记录见 [安装说明](docs/evoplug-安装说明-2026-11-18.md)，Jev 的协议与参数见 [Jev 配置](docs/evoplug-Jev配置-2026-11-17.md)。

## 命令行

`bin/evolve --help` 列出全部命令；`bin/evolve <命令> --help` 列出该命令的位置参数、可选值和示例。`bin/evolve configure --show` 打印持久化的配置，不含密钥，内核是否在运行不影响结果。全局参数 `--home`、`--json`、`--idempotency-key` 放在命令之后。

`bin/evolve status` 读取 SystemStatus 的 7 个轴：`storage`、`ipc`、`budget`、`outbox`、`config`、`capabilities`、`recovery`，并附带 `jev.status` 返回的 Jev 配置投影。该投影报告 `status`、`credential_kind`、`endpoint_host`，以及适用时的 `key_present`、`key_status`、`key_reason`、`env_name` 和 `hint`。它描述持久化配置，不等同于 `bin/evolve serve` 启动时的运行状态。

`bin/evolve serve` 启动时会输出 `kernel.capability_status`，其中 Jev 使用 `state` 与 `detail`，并在需要时给出 `next_steps`；传输被阻塞时另有 `kernel.jev_transport_blocked`，包含 `reason` 和 `detail`。`bin/evolve setup jev` 返回的 `self_check` 是本次真实分类请求的诊断，`status` 为 `ok`、`skipped`、`failed` 或 `blocked`。`bin/evolve doctor` 是只读检查，逐项报告 home、配置、运行时目录、socket 路径长度、IPC 文件、内核可达性；配置了 `secret:jev` 时还会检查 `secrets/` 目录与 `jev.key` 的权限，只读元数据，不读文件内容。有问题时退出码为 5 表示有警告，1 表示检查失败。

`--json` 时 stdout 只有一个 `rsi.cli/1` 对象；失败时 stderr 只有裸 `ErrorEnvelope`，不会混入额外说明文字。

## 在宿主里使用

| 命令 | 作用 |
|---|---|
| `/evoplug` | 显示 Jev 状态与待确认的候选 |
| `/evoplug pending` | 列出待确认的候选 |
| `/evoplug ask <id>` | 安排某个候选在下一次会话开始时再问一次 |
| `/evoplug jev` | 在宿主内配置 Jev |

| 宿主 | 命令形态 | 说明 |
|---|---|---|
| Pi | `/evoplug`、`/evoplug pending`、`/evoplug ask <id>`、`/evoplug jev` | 原生命令，key 经 stdin 交给 `setup jev` |
| oh-my-pi | 同 Pi | 原生命令 |
| Step Code | 同 Pi | 原生命令 |
| OpenCode | 同 Pi | TUI 插件注册的原生命令 |
| Claude Code | `/evoplug:evoplug`、`/evoplug:pending`、`/evoplug:ask <id>`、`/evoplug:jev` | 查看状态；`ask` 登记下一次会话的询问并写入状态 |
| Codex | 无 native command | 通过 `bin/evolve skills pending`、`bin/evolve skills ask <id>` 查看和安排候选；确认 MCP 由 `config.toml` 受管区块加载 |
| OpenHands SDK | 无 | 没有交互式命令，候选停在待确认队列 |

Claude Code 的插件装在 `$CLAUDE_CONFIG_DIR/skills/evoplug`，启动 `claude` 时按 `evoplug@skills-dir` 自动加载，hooks、斜杠命令和 MCP 确认框一起生效。Codex 的确认 MCP 写在 `$CODEX_HOME/config.toml` 的受管区块，直接运行 `codex` 即可。两家都不需要额外的启动参数。

Codex 没有已验证的第三方 native command 或 custom prompt 入口。查看和安排候选使用终端命令 `bin/evolve skills pending`、`bin/evolve skills ask <id>`；配置 Jev 使用终端命令 `bin/evolve setup jev`。

OpenCode 的 `/evoplug` 由 TUI 插件注册，运行时不要删除 `$XDG_CONFIG_HOME/opencode/evoplug-tui/`。OpenHands SDK 的插件在一次性 hook 进程里运行，没有界面，只采集和判定。

生成 skill 使用宿主自己的登录状态或 key，不需要额外配置凭据。Pi、oh-my-pi、Step Code、OpenCode 的 `/evoplug jev` 会在宿主对话框里读取 key；这些对话框没有掩码，输入时注意周围屏幕。

## 功能开关

四个可选开关默认关闭：

| 开关 | 打开后的能力 |
|---|---|
| `managed_blocks` | attach 登记 memory 与 instructions 受管根，复盘可生成这两类区块 |
| `semantic_judge` | 具名语义歧义交给 Jev 判定 |
| `config_autotune` | 配置自动调优的 `config.trial`、`config.space` 接口，属于 IPC 方法，不作为终端命令 |
| `active_replay` | `replay` 系列命令 |

```sh
bin/evolve features list
bin/evolve features enable managed_blocks
bin/evolve features disable managed_blocks
```

开关写入 `config.json`，下一次内核启动时生效。内核空闲退出后，下次打开宿主会用新配置启动。关闭状态下各子系统的行为：

- `managed_blocks` 关闭时，attach 只登记 skill 根，复盘只生成 skill，memory 与 instructions 候选被静态检查拒绝。
- `semantic_judge` 关闭时，带具名语义歧义的问题不派发 Jev 判定，按 unknown 留在 issue 中，不阻塞复盘与采用；feedback 意图分类不受影响。
- `config_autotune` 关闭时，配置自动调优接口返回 `E_DISABLED`。
- `active_replay` 关闭时，`replay` 系列命令不启用。

## 卸载

```sh
bin/evolve uninstall
```

默认动作：停止内核，detach 已接入的宿主，删除 evoplug 写入的扩展、插件、hook 登记、确认通道文件、运行时产物，并撤销受管根与宿主环境登记。保留已采用的 skill，保留 `$EVOPLUG_HOME` 下的数据库、配置、日志和 key 文件。`$EVOPLUG_HOME` 默认为 `~/.evoplug`。

卸载先读安装记录再动手：记录里的安装根或条目越出 `<home>/install`、记录属于别的 home、或文件存在但解析失败时，命令在停止内核之前就以 `E_UNINSTALL_NONMANAGED` 退出。

`uninstall <host>` 只 detach 指定宿主，包内其余卸载动作照常执行。指定了未接入的宿主按用法错误退出，退出码 2。

| 目标 | 命令 |
|---|---|
| 连同已采用的 skill 一起删除 | `bin/evolve uninstall --remove-skills` |
| 连同 `$EVOPLUG_HOME` 一起删除 | `bin/evolve uninstall --purge` |
| 两者都删 | `bin/evolve uninstall --remove-skills --purge` |
| 只预览将删除的内容 | 加 `--dry-run` |
| 跳过交互确认 | 加 `--yes` |

`--dry-run` 只读：列出会删除的文件与目录，不改动磁盘。带 `--purge` 时给出 `would_purge` 与 `purge_state`；`would_purge` 为 `true` 表示 home 可以删除，命令不会声称已经删除。

`--remove-skills` 只删除 evoplug 写入并登记过、且内容哈希仍与采用时一致的 skill。登记必须是 `object_type = skill`、目标路径为受管 skill 根内的相对路径；用户改过的文件会保留并列入 `refused`，命令以 degraded 退出。

`--purge` 与 `--purge-data` 等价，删除整个 `$EVOPLUG_HOME`，默认即 `~/.evoplug`。删除前先检查：home 是符号链接、不是目录、不像产品 home、或含 evoplug 不认识的条目时拒绝删除，返回 `E_UNINSTALL_NONMANAGED`，需要先手工处理。home 已经不存在时按幂等成功处理，结果里 `purged` 为 `false`，不报错。

### 卸载后检查

打开宿主，确认扩展列表、插件列表、skill 列表和 hook 列表里没有 evoplug。目录或文件不存在即已清除。

| 宿主 | 检查位置 |
|---|---|
| Pi | `<PI_CODING_AGENT_DIR>/extensions/evoplug`、`<PI_CODING_AGENT_DIR>/skills/evoplug` |
| oh-my-pi | `<agent>/extensions/evoplug`、`<agent>/skills/` 下的 evoplug skill |
| Step Code | `<STEP_CODING_AGENT_DIR>/extensions/evoplug`、`<STEP_CODING_AGENT_DIR>/skills/evoplug` |
| OpenCode | `$XDG_CONFIG_HOME/opencode/plugin/evoplug.js`、`plugin/evoplug.runtime/`、`evoplug-tui/`、`skills/evoplug/`，以及 `tui.json` 中指向 evoplug 的条目 |
| OpenHands SDK | `$OH_PERSISTENCE_DIR/plugins/evoplug/`、`$OH_PERSISTENCE_DIR/skills/`、`$HOME/.agents/plugins/rsi-registration.json` |
| Claude Code | `$CLAUDE_CONFIG_DIR/skills/evoplug/`、`$CLAUDE_CONFIG_DIR/settings.json` 中指向该目录的 hook、`$HOME/.claude/sdk/rsi-registration.json` |
| Codex | `$CODEX_HOME/hooks/evoplug/`、`$CODEX_HOME/config.toml` 中的 `codex/mcp-confirm` 受管区块、`$CODEX_HOME/hooks.json` 中的 evoplug 条目、`$CODEX_HOME/evoplug-confirm.config.toml`、`$CODEX_HOME/skills/evoplug/` |

项目级安装过时，还要检查项目目录下的 `.pi`、`.omp`、`.stepcode`、`.opencode`、`.openhands`、`.claude`、`.codex`、`.agents`。卸载不会删除解包出来的 release 目录。

只撤回某一个 skill 时用 `bin/evolve skills disable <id>` 或 `bin/evolve skills revoke <id>`。`disable` 把文件移入受管根下的 `.evoplug-disabled/`，`revoke` 删除 evoplug 管理的文件和空目录。

`bin/evolve skills diff <id>` 显示候选与现有内容的差异。`bin/evolve skills adopt <id> --request <file> --idempotency-key <key>` 用保存的 `write.apply` 请求体写入已校验的候选；常规采用仍走宿主确认框。

## 从源码构建

需要 Node `>=24.22.0 <25` 与 pnpm `12.14.0`。

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` 执行 schema 检查、TypeScript 构建和内核打包。宿主运行时产物单独构建，以 Pi 为例：

```sh
node tools/runtime-artifact/cli.mjs \
  --single-file \
  --host pi \
  --adapter-package adapters/pi \
  --entry adapters/pi/runtime/entry.ts \
  --out dist/release-runtime/pi \
  --force --mode interactive --config-space user
```

七个宿主要分别构建到 `dist/release-runtime/<host>`，再打包：

```sh
node tools/release-pack/cli.mjs --version 0.1.0-alpha.2 --out release/
```

在源码目录直接安装时没有包内 `MANIFEST.json`，需要显式给宿主和产物目录：

```sh
node apps/cli/dist/main.js setup pi --artifact-dir dist/release-runtime/pi
```

省略 `--artifact-dir` 时，`setup`/`attach` 依次查找 `EVOPLUG_RUNTIME_ARTIFACT_DIR`、已安装布局 `<install>/<version>/runtime/<host>`。该环境变量可以指向单个产物根，根下含 `manifest.json`；也可以指向按宿主 id 分目录的父目录。两处都没有产物时报 `artifact_source_required`。产物必须与当前 adapter 源码同时构建，否则 `attach` 返回 `E_ARTIFACT_MISMATCH`。

CLI 入口是 `apps/cli/dist/main.js`，内核入口是 `apps/kernel/dist/main.js`。

| 路径 | 内容 |
|---|---|
| `apps/kernel` | 内核进程 |
| `apps/cli` | `evolve` 命令行 |
| `packages/*` | 领域包：`core`、`ledger`、`evidence`、`review`、`auth`、`egress`、`storage`、`ipc`、`host-runtime` 等 |
| `adapters/*` | 七个宿主的 adapter 与运行时入口 |
| `schemas/` | 契约 JSON Schema，由 codegen 生成类型与校验器 |
| `migrations/` | SQLite 迁移 |
| `tools/` | schema codegen、依赖边界检查、kernel 打包、运行时产物、release 打包 |

## 已知限制

- `skills resolve` 只做诊断。遇到三方冲突时返回 `pending_manual_merge`，并提示先 `skills disable <id>` 再手工处理；本版不做自动三方合并。
- 子 agent 的来源没有识别。事件里的 origin 最多到 `host_auto` 或 `unknown`，子 agent 的产出与主会话产出不会被区分。
- Edit、patch 一类局部修改之后的文件哈希记为 unknown。只有携带整文件内容的写入能产生 content hash；旧测试事实仍按事件标记转 stale。
- Claude Code 的 tool result 没有原始进程退出码，`exit_code` 记为 null。
- OpenHands SDK 没有确认通道。插件以一次性 hook 进程运行，没有可渲染的界面，候选停在待确认队列，`human_interaction_attested` 保持 unknown。
- Pi、oh-my-pi、Step Code、OpenCode 的 Jev key 输入不掩码。宿主对话框没有密码输入能力，输入时会回显。
- `export` 导出的快照包含会话原文和 prompt 内容，本版没有脱敏选项，分享前需要自行检查。
- OpenCode 不暴露回合边界。插件在下一条用户 prompt 到达时，才为上一轮提交 `session.turn.completed`；会话最后一条 prompt 之后没有新 prompt 时，该轮不产生边界。
- Jev 的 `/messages` 通道按 endpoint 主机选择鉴权头：OpenRouter 主机用 `Authorization: Bearer`，其他主机用 `x-api-key` 加 `anthropic-version: 2023-06-01`。
- 补配 Jev 后，恢复 worker 只补处理尚未入账的输入。已标为 `skipped` 或 `terminal_failed` 的输入不会重试；未配置分类器时写入的 `skipped:unclassified` 也属于这一类。

## 常用命令

| 用途 | 命令 |
|---|---|
| 安装与生命周期 | `setup`、`status`、`doctor`、`uninstall` |
| Jev | `setup jev` |
| 宿主接入 | `attach <host>`、`detach <host>` |
| skill | `skills pending`、`skills show`、`skills ask`、`skills diff`、`skills adopt`、`skills disable`、`skills revoke`、`skills resolve` |
| 功能开关 | `features list`、`features enable <name>`、`features disable <name>` |
| 数据 | `export`、`import`、`gc` |

完整参数见 `bin/evolve --help`。
