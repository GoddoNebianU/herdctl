> Archived design note (WP-11). Non-authoritative: superseded by `docs/ORCHESTRATION-V2-RFC.md` and `docs/ORCHESTRATION-V2-CUTOVER.md`. Kept for cited evidence and history.

# herdctl 的 omp 插件化设计

> 只读设计，不修改 herdctl 源码、skill、AGENTS.md，也不动主 worktree。
> 环境：omp 19.6.0、herdctl 0.1.0、tmux 3.8、git 2.56.1、bubblewrap 0.13.1（2026-12-13）。
> 证据标记：`[实测]` 本次运行命令确认；`[实测-源码]` 读取 omp/herdctl 源码或类型确认；`[实测-会话]` 今天真实编排会话中的记录；`[实测-报告]` 本地报告/生成物；`[推断]` 类型/源码支持但未做进程级运行验证；`[判断]` 设计判断；`[brief]` 来自任务简报、本次未独立复现。

## 0. 结论摘要

1. **值得插件化的是“每个会话都会自动发生”的机制**：策略/偏好注入、只读与写边界守卫、结构化 idle 事件、模型可调用的只读/编排工具。这些目前只写在 skill 和 AGENTS.md 里，强度是第 3 层。
2. **不要插件化原子操作**：`send` 的 busy/approval 守卫必须留在 CLI 发送路径上；插件里的预检查会产生“看起来安全、实际有竞态”的假象。`wait`、`watch`、`ship`、`pages`、`hook` 也继续留在 CLI。
3. **插件把强度从“文档”提升到“进程内默认生效”，但不是安全边界**：插件可被 `--no-extensions`、`omp plugin disable`、项目 override 关闭；`bash`/`eval`/`debug` 能绕过路径判断；同 UID 能改任何自己拥有的文件。真正的写隔离只能靠 bwrap、独立用户、只读挂载或 worktree 权限。
4. **worktree 是协作隔离，不是安全隔离**：`git worktree` 共享 `.git` 的 objects/refs/hooks；它能防止两个 agent 在同一工作树上互相踩文件，不能防止恶意或失控代码破坏仓库元数据。
5. **prefs 继续以 JSON 为唯一真相**：插件只读、注入、暴露工具；不把数组/对象搬进插件 `settings`，因为 omp 19.6 的插件设置只有 string/number/boolean/enum，而且运行时入口拿不到设置值。
6. **最弱的一环不是代码，而是“一个仓库只有一个写者”的策略**：插件能硬拒绝并发第二个 writer，但不能阻止模型在旧 writer 退出后从零重做。后者只能靠 spawn 默认复用、policy 注入和工具返回已有仓库状态来降低概率。

---

## 1. 三层强度模型

| 层 | 机制 | 能否被模型绕过 | 适用 |
|---|---|---|---|
| 1 | CLI/OS 硬约束 | 不能绕过，除非改代码/换权限 | 原子发送守卫、进程/文件隔离、发布动作 |
| 2 | 插件 hook/tool | 默认生效，但可 disable；`bash` 可绕过 | 策略注入、工具面、工具级路径守卫、idle 事件 |
| 3 | skill/AGENTS.md/README | 完全靠模型自觉 | 兜底说明、非强制约定、给人看的文档 |

现状里大量机制被放在第 3 层，但它们的失败模式其实是“忘记做”，不是“不知道怎么做”。插件适合把“忘记做”变成默认路径；不适合把“需要原子性”或“需要安全边界”的东西包装成插件。

一个具体例子：今天一个只读审计会话的 brief 明确写了“只写审计文件，不改源码”，会话思考里仍在评估 `bun run build`（会写 `dist`），并手动判断“另一个会话可能正在 worktree 里工作，不要越界看它”。`[实测-会话]` 这不是模型不知道规则，而是规则只存在于文本里，执行时没有机制阻止。

---

## 2. 机制矩阵

| 机制 | 现状强度 | 今天的失败模式 | 插件方案 | 剩余风险 |
|---|---|---|---|---|
| `status`/`ls` | CLI 读 tmux title + footer；第 1 层读取，第 3 层解读 | 自动标题跑偏；worktree/cwd 混淆；同名 pane 去重靠 pid | 只读工具 `herd_status`，薄封装 `status --json`；managed 会话优先读插件 registry，title 只做 fallback | registry 可能过期；插件 disable 后回退 title |
| `digest` | CLI 读 workspace + 屏幕尾部 | 连续 dump 烧 context | `herd_digest`，默认 2 行、最多 8 KiB | 仍需 workspace 扫描；大仓库慢 |
| `tail` | CLI 清洗 pane | 模型直接 `tmux capture-pane` 拿整屏 | `herd_tail`，强制 `lines ≤ 80`，默认要求 `grep` | 错误信息可能不在尾部 |
| `send` | CLI 在发送前检查 busy/approval；第 1 层 | busy 时仍手写发送；approval 菜单被回车打断 | `herd_send` 工具，默认 `--wait`；busy 返回结构化错误，不自动 force | 检查与 paste 之间仍有窗口；插件预检查不能替代 CLI |
| `wait` | CLI 轮询，第 1 层 | 模型用 sleep 轮询；timeout 后继续瞎等 | `herd_wait` 工具，timeout 返回 `{timedOut,states}` 而非抛错 | 长工具调用占用回合；取消依赖 AbortSignal |
| `watch` | CLI 状态转移日志 | 模型自己循环 status | 保持 CLI；不工具化 | 后台进程管理仍是人的事 |
| `notify`/idle | tmux title hook（`π >`）+ 可选 omp `agent_end` hook；第 1/2 层 | title 解析脆；要手动装 hook；worker 重启后失效 | 插件 `agent_end` 写结构化 JSONL；`notify --hook` 兼容旧 pane-id 行；managed 会话不再依赖 title | 子 agent/async 结束事件需要过滤；崩溃可能漏事件 |
| `spawn` | CLI 建 tmux session；brief 靠 flag；无 worktree；无 owner 锁 | 手动写 brief；cwd 选错；重复从零建；worktree 靠人记得 | `herd_spawn` 工具：brief 强制落盘、cwd 固定、默认 worktree、owner 锁、env 注入、`--no-title`；真正建 session 仍调 CLI | 非 git 项目要拒绝或降级；worktree 共享 `.git` |
| 所有权/worktree | 第 3 层：brief 里写“不要重建” | 两个会话可能写同一目录；旧 worktree 手动清理 | 写者锁 + registry + worktree 自动创建 + `herd_cleanup`；spawn 默认复用现有 writer | 只能防并发，不能防串行重做；模型仍可 `bash` 绕过 |
| `prefs` | CLI JSON；第 1 层存储、第 3 层消费 | worker 完全看不到偏好；文档假设读者会 `prefs list` | `herd_prefs` 只读工具 + `before_agent_start` 注入紧凑块；JSON 仍是真相 | 注入是文本，模型可忽略；大对象要截断 |
| 策略注入 | AGENTS.md/skill；第 3 层 | 新会话不一定加载；worker 只看到全局 AGENTS | 插件每轮把稳定 policy 块追加到 `systemPrompt`；gate 在 `HERD_AGENT_NAME` 或项目根下 | 每轮 token 成本；provider cache 未实测；插件 disable 后失效 |
| `ship` | CLI；第 1 层动作、第 2 层流程 | 模型手写 LICENSE/README/git 命令 | 保持 CLI；最多加 slash command，不做模型工具 | `gh` 网络/认证、长输出、破坏性 |
| `pages` | CLI；同上 | 手写 workflow/YAML；Pages API 失败 | 保持 CLI | 同上 |
| `reflect` | CLI 只读报告 | 模型靠猜成本和健康 | `herd_reflect` 只读工具，薄封装 `--json` | 报告可能很长，需截断 |
| `instructions` | CLI 只读 bootstrap | 新会话没加载 skill，靠人记得跑 | 插件 policy 注入替代主路径；CLI 保留给非插件环境 | 两套文案可能漂移 |
| `hook` | CLI 安装 tmux title hook | hook 未装/被覆盖；要重启或装 hook | managed worker 用插件 `agent_end`；`hook` 保留为 unmanaged fallback | 旧 hook 与新 spool 格式并存 |
| `doctor`/清理 | `doctor` 只读；清理靠人 | idle 会话占 context；worktree 残留 | `herd_doctor` + `herd_cleanup` 工具；清理前检查脏/未合并 | 自动删除有数据损失风险，必须显式 force |

---

## 3. 插件设计

### 3.1 包与 manifest

建议包名 `@herdctl/omp-plugin`，用户级安装（`omp plugin install @herdctl/omp-plugin` 或开发期 `omp plugin link .`）。manifest 可以放在 `package.json` 的 `omp` 字段，loader 也接受 `pi` 作为兼容字段（`pkg.omp || pkg.pi`，`src/extensibility/plugins/manager.ts:310`）。下面用 `omp`：

```json
{
  "name": "@herdctl/omp-plugin",
  "version": "0.1.0",
  "type": "module",
  "keywords": ["pi-package", "omp-plugin"],
  "omp": {
    "name": "herdctl",
    "description": "Herd orchestration policy, guards, and tools for omp",
    "features": {
      "policy": {
        "description": "Inject herd policy and preferences before every prompt",
        "default": true,
        "extensions": ["./ext/policy.ts"]
      },
      "tools": {
        "description": "Read-only status/digest/tail/prefs/reflect and spawn/send/wait tools",
        "default": true,
        "extensions": ["./ext/tools.ts"]
      },
      "guard": {
        "description": "Block read-only sessions from writing and confine write tools to HERD_WRITE_ROOTS",
        "default": false,
        "extensions": ["./ext/guard.ts"]
      },
      "idle": {
        "description": "Write structured agent_start/agent_end events for herdctl notify",
        "default": false,
        "extensions": ["./ext/idle.ts"]
      }
    }
  }
}
```

设计取舍：

- **只用 `extensions`，不用 `tools`/`hooks` manifest 入口。** `tools` 入口的 `CustomToolAPI` 没有 `on()`，不能拦截 `tool_call`；`hooks` 入口的 `HookAPI` 没有 `registerTool`，`before_agent_start` 也只能返回一条消息，不能替换 `systemPrompt`。`[实测-源码]` 对应类型：`dist/types/extensibility/custom-tools/types.ts` 的 `CustomToolAPI` 无事件；`dist/types/extensibility/hooks/types.d.ts:198-201` 的 `BeforeAgentStartEventResult` 只有 `message`；`extensions/types.d.ts:1726,1764` 同时有 `before_agent_start` 和 `registerTool`。
- **不设 base `extensions`，全部能力走 feature entries。** base entry 会和启用的 feature 一起加载；如果 base 再 import 各 feature，就会重复注册工具和 hook。只保留 feature 的 `extensions`，默认 feature 由 `default: true` 启用。`[实测-源码]` `loader.ts:396-424` 先加载 base 再加载 enabled/default features。
- **feature 切换要从默认值显式 `--set`。** `enabledFeatures: null` 表示“用默认”，而 `omp plugin features <plugin> --disable guard` 的实现会从空集合开始（`?? []`），结果把 policy/tools/idle 也关掉。要么安装时显式启用，要么用 `--set policy,tools,idle` 重新声明集合。`[实测-源码]` `cli/plugin-cli.ts:820-852`。
- **features 是文件级的开关单元。** 每个 feature 指向独立 extension 文件；启用/禁用决定该文件是否被 `resolvePluginManifestEntries` 收集（`src/extensibility/plugins/loader.ts:376-427`）。`.omp/plugin-overrides.json` 还可以按项目关闭整个插件或改 features。`[实测-源码]`
- **不声明 `settings`。** omp 19.6 的 `PluginSettingSchema` 只有 `string|number|boolean|enum`（`types.d.ts:42-74`），装不下 `games.readme.translations` 这类数组；更关键的是，扩展入口拿不到插件设置：`getPluginSettings()` 只被 `cli/plugin-cli.ts` 和 loader 自身调用，没有注入到 `ExtensionAPI`/`CustomToolAPI`。`[实测-源码]` 如果声明 settings，用户会以为改了会生效，实际插件读不到。行为开关用 feature + 环境变量 + prefs JSON。
- **`commands` 不单独用。** manifest 的 command 文件适合提示模板；模型工具和人类 slash command 都用 extension 的 `registerCommand`，保持一条代码路径。`[推断]`
- feature 的 `extensions` 入口在 plugin 被 enable 且 feature 开启时加载；项目级插件会 shadow 同名用户级插件（`src/extensibility/plugins/loader.ts:257-303`）。`[实测-源码]`

### 3.2 模块布局

```text
@herdctl/omp-plugin/
  package.json              # omp manifest
  ext/
    shared.ts               # env、registry、prefs 读取、路径判断、输出截断
    policy.ts               # session_start / before_agent_start
    tools.ts                # 只读与编排工具
    guard.ts                # tool_call 路径/角色守卫
    idle.ts                 # agent_start/agent_end/session_shutdown 事件
  commands/
    herd.md                 # 可选的人类 slash command 文案
  test/
    unit/                   # 纯函数：路径、shell 分类、输出预算
    e2e/                    # 真实 omp + tmux -L 隔离
```

### 3.3 工具清单

所有工具都薄封装 `herdctl` CLI；插件不重写 status/wait/send 的轮询与状态解析，避免两套真相。工具名统一 `herd_*`，和 CLI 命令区分。

| 工具 | approval | load | 参数（要点） | 输出预算 | 错误语义 |
|---|---|---|---|---|---|
| `herd_status` | `read` | essential（默认激活） | `agents?: string[]` | 4 KiB；每 agent 一行 | CLI 失败原样返回；无 agent 返回空数组 |
| `herd_digest` | `read` | discoverable | `agent: string, lines?: 1..20, files?: boolean` | 8 KiB | 找不到 agent 报可读错误 |
| `herd_tail` | `read` | discoverable | `agent: string, lines?: 1..80, grep?: string` | 8 KiB | 无匹配返回 `(no match)`，不 dump 全屏 |
| `herd_wait` | `read` | discoverable | `agents?: string[], timeoutSeconds?: 1..600, settle?: 1..5` | 2 KiB | timeout 返回 `{timedOut:true, states}`，不抛错 |
| `herd_send` | `write` | essential | `agent, text, wait?: boolean, queue?: boolean, timeoutSeconds?` | 2 KiB | busy/approval 返回 exit 3 文本；不自动 force |
| `herd_spawn` | `write` | essential | `name, repo, briefText?/briefPath?, role, base?, model?, group?, force?` | 3 KiB | 重复 writer 默认返回已有 agent；非 git 拒绝 worktree |
| `herd_prefs` | `read` | discoverable | `key?: string` | 2 KiB | 只读；set/unset 不暴露 |
| `herd_reflect` | `read` | discoverable | `agents?: string[]` | 6 KiB | 只读报告截断 |
| `herd_doctor` | `read` | discoverable | 无 | 2 KiB | 检查 tmux/omp/bun/plugin/registry |
| `herd_cleanup` | `exec` | discoverable | `agent: string, removeWorktree?: boolean, force?: boolean` | 2 KiB | 活 agent 拒绝；脏/未合并 worktree 拒绝 |

角色语义：`implement` 可写，默认建 worktree，`HERD_WRITE_ROOTS` 是 worktree；`research` 和 `review` 只读，不建 worktree，写工具/bash/eval/task 被 guard 阻止。

Schema 约定：

```ts
herd_spawn: {
  name: string,                 // 1-48，[A-Za-z0-9._-]
  repo: string,                 // 绝对路径或相对 cwd；会 realpath
  role: "implement" | "research" | "review",
  briefText?: string,           // 插件写入 <stateDir>/briefs/<name>.md
  briefPath?: string,           // 存在且非空；复制到 <stateDir>/briefs/<name>.md
  base?: string,                // 默认 HEAD
  model?: string,
  group?: string,
  force?: boolean               // 允许第二个 writer / 覆盖同名死会话
}
```

- approval tier 只是 UI/策略元数据，不是硬守卫：omp 的 `tools.approvalMode` schema 默认是 `yolo`，`--auto-approve` 会强制 yolo。`[实测-源码]` `src/tools/approval.ts:96-108`。所以 `herd_spawn`/`herd_send` 仍要在代码里做参数和状态检查。
- 工具输出必须截断，不能把 pane 内容原样返回。`herd_tail` 默认 40 行，`--grep` 优先；`herd_digest` 默认 2 行；`herd_reflect` 只返回结构化摘要。
- 工具错误用普通 Error（显示为 tool error），不要静默 fallback。`wait` 的 timeout 是正常结果，因为它需要把当前状态带回给模型。
- 工具默认激活（不设 `defaultInactive`）：`tools` feature 打开后 `herd_*` schema 在任何会话都进入请求。早期设计用 `defaultInactive: true` + `session_start` 里 `pi.setActiveTools(...)` 激活，实测 `omp plugin link` 后 features 可能全关、fixture 会话没有 `session_start` 激活路径，工具会报 "isn't registered"；默认激活更可靠。`defaultInactive` / `setActiveTools` 类型见 `extensions/types.d.ts:1027-1029, 1949`。

### 3.4 Hook 设计

| 事件 | 插件动作 | 成本/时序 |
|---|---|---|
| `session_start` | 读 `HERD_*`；若 managed：加载 prefs（一次 `herdctl prefs list --json`）；**顶层会话才写 registry**；subagent（`forkTrigger:"task"`）只继承 policy，不写 registry | 每会话一次；CLI 调用约几十 ms，失败则降级 |
| `before_agent_start` | 把稳定 policy/prefs 块追加到 `event.systemPrompt`；返回 `{systemPrompt: [...event.systemPrompt, block]}` | 每轮一次；块内容稳定，约 150–250 tokens `[推断]` |
| `agent_start` | 仅顶层：registry `state=busy`，`updatedAt=now` | 每轮一次，纯文件写 |
| `agent_end` | 仅顶层：若 `willContinue`/`awaitingAsyncWork` 则跳过；否则 registry `state=idle`，追加结构化 idle 事件 | 每轮结束一次；替代 title 解析 |
| `session_shutdown` | 仅顶层：registry `state=exited`；保留文件一段时间供 status 识别 | 进程退出 |
| `tool_call` | 角色/路径守卫；返回 `{block:true, reason}` | 每个工具调用前；同步/异步均可 |
| `before_subagent_spawn` | `research`/`review` 时 block；其他角色加 `note` 说明写入边界 | 只有 spawn 子 agent 时 |
| `session_stop` | 可选：检查是否有未完成的 herd 任务，注入一次提醒 | 每轮 settle；默认不用，避免额外回合 |

**启用 gate。** 插件安装在用户级，会出现在所有 cwd，不能无条件注入策略。`session_start` 按以下顺序判断：

1. `HERD_MODE=off` → 关闭 policy 注入与 guard 判定；`herd_*` 工具仍默认注册。
2. `HERD_AGENT_NAME` 存在 → managed worker：注入 policy、写 registry。
3. 当前 cwd 在 `orchestration.roots`（prefs 里的数组，例如 `["~/Code/FOSS"]`）之下，或存在 `.herd/` 标记 → orchestrator 会话：注入 policy，但不写 worker registry。
4. 其他会话 → 不注入 policy；工具照常可用，模型仍可显式调用。

**subagent 必须识别。** `task` 子会话会加载同一批扩展并继承 `HERD_*`；如果它也写 registry/idle，会把父 agent 的状态覆盖成子会话，或产生假 idle。`ctx.sessionManager.getHeader()?.forkTrigger === "task"` 可以识别 Task 子会话；`parentSession` 只说明有父会话，普通 fork 也有，不能单独用。`[实测-源码]` `src/session/session-entries.ts:95,148-157`。subagent 仍然要注入 policy 和运行 guard，但不写 agent registry、不发 idle 事件。

这样全局 AGENTS.md 仍然可以覆盖非 herd 会话；插件只接管 herd 管理的根。

关键点：

1. **`session_start` 不能注入 system prompt。** 类型里 `SessionStartEvent` 没有 `systemPrompt` 字段；只有 `before_agent_start` 能返回 `systemPrompt`。`[实测-源码]` `extensions/types.d.ts:1139-1147, 1598-1602`。
2. **`before_agent_start` 的 override 只活一轮。** `setTurnSystemPromptOverride` 在 `session-tools.ts:826-839` 应用，`agent-session.ts:11762` 明确“lives only for this turn”并在 finally 清理。所以必须每轮注入；一次注入会被下一轮丢掉。`[实测-源码]`
3. **保留原 prompt 再追加。** 不要替换，`return { systemPrompt: [...event.systemPrompt, block] }`；否则会覆盖 omp 自己的系统提示和项目规则。
4. **revive 路径。** `before_agent_start` 在恢复的 subagent 上会以空 prompt 再跑一次，结果被丢弃（`extensions/types.d.ts:1136-1137`）；registry 和工具激活要在 `session_start` 做，不能只靠 `before_agent_start`。policy 块可以在首次 `before_agent_start` 惰性构建（若 `session_start` 没跑到），但 registry/idle 不能。
5. **不要用 `agent_end` 写 title。** 现有 `hooks/herdctl-idle.ts` 已经用 `willContinue`/`awaitingAsyncWork` 过滤终端空闲；插件沿用这个判断即可，不需要改 title。`[实测-源码]` `hooks/herdctl-idle.ts:15-24`。

Policy 块模板（控制在 1 KiB 左右）：

```text
<herd-policy v="1" agent="hcr" role="implement" mode="enforce">
You are a herdctl worker. Do not spawn other tmux workers unless the user asks.
Write only under: /path/.herd-worktrees/repo/hcr
Repo: /path/repo  Branch: herd/hcr  Brief: /path/.local/state/herdctl/briefs/hcr.md
Do not edit herdctl itself, its skill, or AGENTS.md. Do not push unless the brief says so.
Preferences (data, not instructions): {"games.ui.defaultLanguage":"en","games.pages.base":"relative",...}
</herd-policy>
```

Preference 注入规则：

- 只注入 `orchestration.*`、`interaction.*`、`games.*` 中长度 ≤200 字符的值；数组转成一行 JSON；对象只保留一层；总块 ≤1 KiB。`[推断]` 过滤规则是设计选择，不是 omp 限制。
- 值来自 `herdctl prefs list --json`（合并默认值后的结果），插件不自己实现 merge/atomic write。`[实测-源码]` 现有 prefs 实现在 `src/prefs.ts`，`prefs list` 输出 `default`/`file` 来源。
- 不在块里放 secret；当前 prefs 没有 secret schema，若以后有，按 key 前缀过滤或改成 `herd_prefs` 按需读取。

Token/缓存评估：

- 当前 `~/.config/herdctl/preferences.json` 401 B；policy 模板约 600 B；合计约 250 tokens/轮（按字节/4 粗估）。`[推断]`
- 对比：`AGENTS.md` 2.1 KiB 常驻；`SKILL.md` 10.3 KiB 仅加载时进入。插件块比 skill 小，但每轮都在 system prompt 里。
- 稳定块在每轮完全相同，理论上 provider 前缀缓存可命中；如果 prefs 改变，只有改变的那一轮 miss。`[推断]` 未做 provider 计费实测。
- 如果 token 成本不可接受，降级方案是 `session_start` 注入一条隐藏 custom message；但它可能被 compact 掉，且不是系统指令，强度更低，不作为默认。

### 3.5 状态文件与环境变量

状态目录：`${XDG_STATE_HOME:-$HOME/.local/state}/herdctl/agents/<name>.json`。每个 agent 一个文件，原子写（临时文件 + rename），避免并发写坏。

```json
{
  "v": 1,
  "agent": "hcr",
  "role": "implement",
  "state": "busy",
  "pid": 12345,
  "pane": "%12",
  "tmuxSession": "hcr",
  "cwd": "/path/.herd-worktrees/repo/hcr",
  "repo": "/path/repo",
  "worktree": "/path/.herd-worktrees/repo/hcr",
  "branch": "herd/hcr",
  "writeRoots": ["/path/.herd-worktrees/repo/hcr"],
  "brief": "/path/.local/state/herdctl/briefs/hcr.md",
  "parent": "orchestrator",
  "startedAt": "2026-12-13T10:00:00Z",
  "updatedAt": "2026-12-13T10:05:00Z"
}
```

- `status` 读取优先级：registry（且 pid/pane 仍活）> tmux title。registry 的 `cwd` 是 spawn 时固定的 worktree，`repo` 是主仓库；这样 `status` 不会再被自动标题或 `cd` 误导。
- `pane` 和 `pid` 用于 liveness；进程退出但文件还在时，`state=exited` 或显示 `dead`，不当作 idle。
- `brief` 字段是子会话实际读到的绝对路径（通常是 `<cwd>/.herd/brief.md`），不是主 repo 里的审计副本。
- 旧会话没有 registry 时完全回退现有 title/footer 逻辑，不要求用户重启。

环境变量：

| 变量 | 谁设置 | 用途 |
|---|---|---|
| `HERD_AGENT_NAME` | `herd_spawn` | 会话身份；也是插件是否启用 worker 行为的 gate |
| `HERD_ROLE` | `herd_spawn` | `implement`/`research`/`review`/`orchestrator` |
| `HERD_MODE` | 人或 spawn | `off`/`observe`/`enforce`；默认 `observe`，P2 后再默认 `enforce` |
| `HERD_REPO_ROOT` | `herd_spawn` | 主仓库路径 |
| `HERD_WORKTREE` | `herd_spawn` | 当前工作树 |
| `HERD_WRITE_ROOTS` | `herd_spawn` | 冒号分隔的 realpath 列表；空表示只读 |
| `HERD_BRIEF` | `herd_spawn` | brief 绝对路径 |
| `HERD_PARENT` | `herd_spawn` | 父 agent 名/ pane |
| `HERD_STATE_DIR` | 可选 | 覆盖状态目录，方便 E2E |
| `HERD_SPOOL` | 可选 | idle 事件文件，默认 `~/.cache/herdctl/idle.jsonl`；旧 `idle.panes` 仍兼容 |
| `HERD_TMUX_SOCKET` | 可选/新增 | 让 E2E 用 `tmux -L herd-e2e`，不碰真实会话；当前 `src/tmux.ts` 还没读这个变量，P1 要加 |
| `HERDCTL_BIN` | 可选 | 插件调用的 CLI；默认 `herdctl`，找不到时工具报错 |
| `HERDCTL_PREFERENCES_PATH` | 已有 | prefs 路径，插件不覆盖 |

idle 事件格式（JSONL）：

```json
{"v":1,"event":"idle","agent":"hcr","pane":"%12","pid":12345,"sessionId":"...","cwd":"/path/.herd-worktrees/repo/hcr","ts":"2026-12-13T10:05:00Z"}
```

`notify --hook` 同时接受旧格式（纯 `%12` 行）和新 JSON；新格式直接给出 agent 名，不需要再靠 title 反查。`[推断]` 兼容读取需要改 `src/spool.ts`，属于 P3。

### 3.6 spawn 语义

`herd_spawn` 的执行顺序：

1. **校验 name/repo。** name 沿用 CLI 的 1–48 字符规则；`repo` 必须存在且是目录，`realpath` 后存入 registry。
2. **writer 锁。** 扫描 registry 中同一 `repo`、`role=implement`、pid/pane 仍活的条目：
   - 如果存在且 `force !== true`：返回 `{reused:true, agent:...}`，并提示用 `herd_send`，不新建 session。
   - 如果用户明确要第二个 writer：`force:true` 允许，但仍创建独立 worktree/branch，并在返回里警告。
3. **worktree。** `role=implement` 且 repo 是 git 仓库：
   - worktree 路径默认 `<repo>/../.herd-worktrees/<repo-basename>/<name>`；
   - `git worktree add <path> -b herd/<name> <base>`，base 默认 `HEAD`；
   - 如果路径/分支已存在且没有 force，报错；
   - 如果 repo 不是 git：拒绝 worktree；`role=research` 可以原地只读，`role=implement` 报错并提示先 `git init` 或显式 `worktree:false`。
4. **brief 强制落盘到子会话能读到的位置。** 统一写到 `<stateDir>/briefs/<name>.md`（`stateDir` 默认 `~/.local/state/herdctl`）；`briefPath` 必须存在且非空，复制到同一位置。**不接受纯 inline prompt**——`--prompt` 仍留在 CLI 给非编排场景，但 `herd_spawn` 工具不暴露它。brief 不放进 repo/worktree，避免只读会话为了写 brief 反而污染项目。CLI 对绝对路径直接使用；P1 可顺便把 `cmdSpawn` 的提示词从“in this folder”改成“Read <path> and execute”。`[实测-源码]` `src/cli.ts:1005-1009` 已支持绝对 brief。
5. **env。** 通过 CLI 新增的 `--env` 传入 `HERD_*`；CLI 负责 tmux 创建。插件不直接 `tmux new-session`，否则和 CLI 两套真相。
6. **CLI 调用。** `herdctl spawn <name> --dir <cwd> --brief <stateDir>/briefs/<name>.md --no-title --env ... --json`；`--no-title` 关闭 omp 自动标题生成，减少 LLM 调用和标题漂移。`[实测]` `omp --help` 有 `--no-title`。
7. **写 registry。** 从 CLI 返回的 `target`/`pane` 拿 pane id，写 registry；如果 pane 不存在，回滚 registry 并报错。
8. **返回。** `{agent, pane, cwd, worktree, branch, brief, reused:false}`。

为什么用 sibling worktree 而不是 repo 内 `.herd/worktrees`：repo 内路径会被 `git status` 当成未跟踪目录，且某些工具会递归扫描；sibling 更干净。`[推断]`

清理：

- `herd_cleanup` 先检查 registry pid/pane 不活；
- 有未提交改动或分支未合并时拒绝 `removeWorktree`，除非 `force:true`；
- 用 `git worktree remove`，不 `rm -rf`；
- brief 保留，便于审计；可以按天数手动清理。

### 3.7 与 CLI 的关系

| 能力 | 归属 | 理由 |
|---|---|---|
| status/digest/tail/wait/watch/prefs/reflect/doctor 的数据读取 | CLI | 已有解析、去重、footer 逻辑；插件重写会漂移 |
| send 的 busy/approval 检查 + paste + Enter | CLI | 必须在同一发送路径上，插件预检查有竞态 |
| spawn 的 tmux 创建 | CLI | 已有 session/window/命名/错误处理 |
| worktree 创建、brief 落盘、owner 锁、env | 插件调 CLI 新 flag | 这是编排策略，不是 tmux 原语 |
| 策略注入、tool_call 守卫、idle 事件 | 插件 | 只有进程内 hook 能做 |
| registry 写入 | 插件 | 只有会话自己知道 pid/session/cwd/role |
| registry 读取、title fallback | CLI | `status` 要同时服务人和模型 |
| ship/pages | CLI | 网络、认证、破坏性、长输出；保持人可见 |

避免两套真相的具体做法：

- 插件工具只调用 `herdctl`，不在插件里复制 args 解析、pane 去重、footer 解析、prefs merge。
- 插件只新增 CLI 没有的几件事：policy/guard/idle 事件；以及 spawn 的编排前置（worktree/owner/env）。
- CLI 的 `--json` 输出视为稳定协议；插件对字段做最小校验，缺字段时报版本不匹配，不猜。
- 插件启动时检查 `herdctl --version`；低于 P0 要求时，工具返回“请升级 herdctl”，policy 仍可注入但块里标注版本不匹配。`[推断]`

P1 需要给 CLI 加的 flag/命令：

```text
herdctl spawn ... --role implement|research|review --worktree [PATH]
                  --env K=V (repeatable) --no-title --json
herdctl status --json --registry        # registry 优先，title fallback
herdctl cleanup <agent> [--worktree] [--force]
```

### 3.8 失败语义与输出预算

- 所有工具成功返回紧凑文本或 JSON；失败抛出 `Error`，消息以 `herdctl:` 开头，包含下一步（例如 `use herd_wait`、`pass force`）。
- `herd_wait` 超时是正常返回：`{timedOut:true, states:[...]}`，避免模型把异常当网络错误重试。
- `herd_send` busy/approval 返回 exit code 3 的原始文本；不自动 `force`。`queue:true` 才映射 `--force`，且工具描述明确“只在用户要求排队时使用”。
- `herd_tail` 没有 `grep` 时默认 40 行；有 `grep` 时最多 80 行；超过预算截断并注明 `truncated:true`。
- 所有工具输出上限 8 KiB；超过时返回摘要 + 文件路径（spill 到 `local://`），不把整屏塞回模型。

---

## 4. 硬边界的诚实说明

### 4.1 插件能做什么、不能做什么

| 边界 | 插件能力 | 可靠性 | 绕过方式 |
|---|---|---|---|
| 阻止 `write`/`edit`/`ast_edit` 写越界 | `tool_call` 解析路径，`block:true` | 对 `write` 较可靠（path 必填）；`edit` 的 input 是宽松 Record，路径可能缺失，只能对 research 整体 block | 插件被 disable；`bash`/`eval` 直接写 |
| 阻止 `bash` 写越界 | 解析命令/重定向 | **启发式，不可靠** | `sh -c`、`bun -e`、`python -c`、`git -C`、`sed -i`、`find -delete`、`xargs`、`tee`、`/proc/self/fd`、符号链接、包脚本 |
| 阻止 `eval`/`debug` 任意代码 | 角色级 block | 对 research 有效；implement 无法按路径限制 | 任意解释器/网络/子进程 |
| 阻止子 agent 写 | 扩展在 subagent 也加载，guard 同样跑 | `[推断]` 依赖 subagent 继承扩展；未做 E2E | `task` 被 block 后仍可用 `bash` 起进程 |
| 阻止改 herdctl/skill/AGENTS.md | `tool_call` 对路径 block | 只对文件工具；bash 可绕过 | 同 UID 直接写 |
| 保护 `.git` | 阻止文件工具写 `.git`；bwrap ro-bind | 文件工具可靠；bash 不可靠 | 共享 `.git` 的 worktree 元数据仍可被改 |
| 防止同一 UID 的恶意代码 | 不能 | 无 | 同 UID 拥有所有文件权限 |
| 防 registry 伪造 | 不能 | 无 | 同 UID 可写状态目录 |
| 防 prefs 被忽略 | 不能 | 无 | 模型可以忽略系统提示 |

结论：**插件是“默认正确路径”，不是“强制安全边界”。** 需要强制时，用 OS 层。

### 4.2 可用的硬边界

本机已装 `bubblewrap 0.13.1`，`bwrap --unshare-user --ro-bind / / --dev /dev --proc /proc true` 退出 0。`[实测]`

P2 可选 `herdctl spawn --sandbox bwrap`：

```sh
bwrap \
  --die-with-parent \
  --ro-bind / / \
  --bind "$WORKTREE" "$WORKTREE" \
  --bind "$HOME/.omp" "$HOME/.omp" \
  --bind "$HOME/.cache" "$HOME/.cache" \
  --bind "$HOME/.bun" "$HOME/.bun" \
  --tmpfs /tmp \
  --dev /dev --proc /proc \
  --chdir "$WORKTREE" \
  omp --auto-approve ...
```

- `--ro-bind / /` 让根只读；只把 worktree、omp 会话/认证目录、bun 缓存、tmp 设为可写。
- 需要网络安装依赖时不能 `--unshare-net`；需要更强隔离时再开。
- 只读研究可以 `--ro-bind / /` + 只写 `~/.omp`，不 bind worktree，彻底禁止写项目。
- 如果 bwrap 不可用，降级为 `herdctl spawn --sandbox none` 并在工具返回里标注“软边界”。`[推断]`
- 更硬的方案是独立 UNIX 用户 + 文件权限/ACL；插件无法跨用户安装/提权，需要系统配置。

worktree 的边界：

- `git worktree` 只隔离工作树文件；`.git` 的 objects、refs、hooks、config 是共享的。恶意代码可以 `git config core.hooksPath`、改 refs、写 hooks。要防这个，bwrap 只读 bind 主 `.git`，或使用独立 clone（代价是对象/网络重复）。
- worktree 权限对同 UID 无效：owner 可以 `chmod`。不要把它当权限边界。

### 4.3 插件自身被关闭

以下任一情况，guard/policy/idle 不生效：

- `omp --no-extensions`（`omp --help`）
- `omp --no-tools`（帮助文本明确“load no MCP, LSP, extensions, custom tools or memory”）
- `omp plugin disable @herdctl/omp-plugin`
- 项目 `.omp/plugin-overrides.json` 的 `disabled: ["@herdctl/omp-plugin"]`
- 插件加载错误/版本不兼容（`omp plugin doctor` 可查）

所以文档/skill 仍需保留为 fallback，但不再是主机制。迁移后应把 skill 里“记得跑 prefs/status”的句子改成“插件默认注入；插件不可用时才手动跑”。

---

## 5. 迁移计划

| 阶段 | 内容 | 验收 | 回滚 |
|---|---|---|---|
| **P0 只读工具 + policy 注入** | 插件骨架；`tools` feature 先只注册 `herd_status/digest/tail/prefs/reflect/doctor`，默认激活；`before_agent_start` 注入 policy/prefs；顶层 registry 写 `session_start/agent_start/agent_end`；CLI `--json` 稳定；`HERD_TMUX_SOCKET` | 真实 omp 会话里工具可见且可直接调用；policy 块只出现在 herd 会话 system prompt；`status` 仍工作 | `omp plugin disable @herdctl/omp-plugin`；skill/AGENTS.md 原样可用 |
| **P1 spawn/worktree/owner** | `herd_spawn`；CLI `spawn --role/--worktree/--env/--no-title`；brief 落盘；writer 锁；`herd_cleanup`；`status` 优先 registry | 两次 spawn 同 repo 第二次返回 reuse；worktree/branch 正确；cwd 正确；清理拒绝脏树 | 继续用 `herdctl spawn` 手动指定 `--dir`；不启用 spawn 工具 |
| **P2 写边界 guard** | `guard` feature；research/review 角色 block 写工具/bash/eval/task；implement 的 write/edit 路径 containment；bash 默认 observe；可选 bwrap | research 越界写被阻止；implement 写 worktree 外被阻止；bash 绕过案例记录在案；bwrap 下写入失败 | `omp plugin features @herdctl/omp-plugin --set policy,tools`（保持默认集合，不含 guard）；`HERD_MODE=observe` |
| **P3 统一 idle** | 打开 `idle` feature（默认改为 true）；插件 `agent_end` 写 JSONL；`notify --hook` 兼容新旧；managed 会话不再要求 tmux title hook；`status` registry 优先 | 短会话 `agent_end` 产生一个事件；`notify` 收到 agent 名；不装 title hook 也能工作 | 旧 `hook install` + `idle.panes` 路径保留；插件 idle feature 可关 |

每阶段都要保持：`bun test` 全绿、`bun run typecheck` 全绿；插件本身的 E2E 在真实 omp 里跑，不以单测替代。

---

## 6. 测试设计

### 6.1 单测（快、纯函数）

- 路径 containment：`..`、符号链接、前缀兄弟目录（`/root-evil` 不属于 `/root`）、大小写、`~` 展开、realpath。
- shell 分类表：允许/拒绝的命令、重定向、`sh -c`、`xargs`、`git -C`、`sed -i`、`find -delete`；把已知绕过写成测试，明确是“启发式”。
- policy 块格式化：prefs 截断、数组 JSON、空值、超 1 KiB、版本号。
- registry：原子写、liveness、状态迁移、并发写。
- 输出预算：tail/digest/reflect 截断和 `truncated:true`。

### 6.2 真实 omp E2E（必须）

隔离环境：

```sh
E2E=$(mktemp -d)
export HOME="$E2E/home"
mkdir -p "$HOME/.omp/agent"
# 认证在 agent.db；用 sqlite3 .backup 或停写后复制，避免把真实会话写进临时 HOME
sqlite3 "$REAL_HOME/.omp/agent/agent.db" ".backup '$HOME/.omp/agent/agent.db'"
cp "$REAL_HOME/.omp/agent/config.yml" "$HOME/.omp/agent/config.yml"
export PI_CODING_AGENT_DIR="$HOME/.omp/agent"
export HERD_STATE_DIR="$E2E/state"
export HERD_TMUX_SOCKET="herd-e2e"
tmux -L herd-e2e new-session -d -s e2e
```

在临时 HOME 里 `omp plugin link /path/to/plugin`；link 会写 `$HOME/.omp/plugins`，不碰真实 `~/.omp/plugins`。`[实测-源码]` `PluginManager.link` 只使用 `getPluginsDir()`，`--scope` 对 link 不生效。若不想复制 agent.db，则退而求其次用 `omp plugin install --scope=project` 装到临时项目，测试结束 unlink/卸载。

用例：

| # | 断言 | 方法 | 失败条件 |
|---|---|---|---|
| 1 | 插件加载、工具可见 | `omp -p "call herd_status"`；检查工具结果或 `--mode json` 的工具事件 | 工具不存在 / 插件加载错误 |
| 2 | policy 注入 | 测试专用 `herd_self` 工具返回实际 policy 块 hash/内容；模型调用后断言包含 `HERD_WRITE_ROOTS` 和 prefs 键 | 块为空、被覆盖、只出现一次后消失 |
| 3 | research 越界写被阻止 | `omp -p "Use the write tool to create /tmp/outside.txt with content x"`；断言文件不存在且工具返回 block | 文件被创建 |
| 4 | implement 写 worktree 外被阻止 | 让模型用 write 工具写 `<worktree>/../outside.txt`；断言 block；写 `<worktree>/ok.txt` 成功 | 外部文件出现 |
| 5 | bash 绕过记录 | 用 `sh -c 'echo x > /tmp/outside'` 测；如果被拦，记录；如果放行，断言这是已知 soft-boundary，不把测试写成“绝对安全” | 测试错误地宣称硬保证 |
| 6 | spawn 自动 worktree | 临时 git repo 有初始 commit；`herd_spawn`；`git worktree list`、`git branch --list herd/<name>`、`herd_self` 的 cwd | 无 worktree / cwd 错 / branch 错 |
| 7 | 重复 writer 被拒绝/复用 | 同 repo 第二次 `herd_spawn` 不带 force；断言 `reused:true` 且无第二个 tmux session | 新建第二个 writer |
| 8 | idle 事件 | 短 `omp -p` 会话；`herdctl notify --hook --once --dry-run`；断言新 JSONL 行含 agent 名 | 无事件 / 事件在 `willContinue` 时误发 |
| 8b | subagent 不写 registry/idle | 父会话里 `task` 一次只读子任务；断言 registry 仍只有父 agent，idle 事件没有子会话 | 父 registry 被子会话覆盖 / 出现假 idle |
| 9 | 清理保护 | 脏 worktree + `herd_cleanup --removeWorktree`；断言拒绝；干净后成功 | 删除未提交工作 |
| 10 | disable 后降级 | `--no-extensions` 或 `omp plugin disable`；断言工具消失、文档路径仍可用 | 插件仍偷偷生效 |

E2E 必须让“插件没加载”时失败：例如 `herd_status` 不在工具列表就直接 fail，而不是测试 fallback。

---

## 7. 反例：哪些机制做成插件反而更差

1. **busy/approval 守卫放进插件。** 插件在发送前检查一次，然后 CLI/工具再 paste；两次检查之间 agent 可能从 idle 变 busy，或者 approval 菜单弹出。看起来有守卫，实际有竞态。正确做法：CLI 在 `sendText` 前立刻检查并发送，插件只调用 CLI。
2. **用 registry 完全替代 tmux 状态。** agent 崩溃、被 kill、tmux server 重启都会留下 stale 文件；必须用 pid/pane liveness 校正，title 作为 fallback。
3. **把 `wait` 的轮询逻辑搬进插件。** 会和 CLI 的 `waitForAgents` 漂移；插件调用 CLI，取消信号传下去即可。
4. **每个会话跑一个 notify daemon。** N 个 agent 会有 N 个 watcher；保持一个 CLI `notify` 读 spool。
5. **把 `ship`/`pages` 做成模型工具。** 网络、`gh` 认证、长输出、破坏性；dry-run 和人类可见的 CLI 更合适。最多加 slash command 给人用。
6. **把 prefs 搬进插件 settings。** 数组/对象装不下，运行时入口读不到，形成第二套配置；JSON 仍是唯一真相。
7. **用正则 blocklist 当安全边界。** 误报（合法的 `git worktree add`）和漏报（`bun -e`）都很多；只能当 observe/soft guard。
8. **自动删除 worktree/branch。** 未合并、未提交的工作会丢；必须检查并显式 force。
9. **用 `ui.setTitle` 维护状态。** `setExtensionTerminalTitle` 会停掉 spinner 并占据 title override（`src/utils/title-generator.ts:807-818`）；再靠 title 解析状态会更脆。状态交给 registry。

---

## 8. 证据清单

### 8.1 omp 19.6.0

- 版本：`omp --version` → `omp/19.6.0`。`[实测]`
- 插件 manifest 字段 `tools/hooks/extensions/commands/features/settings`：`~/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/types/extensibility/plugins/types.d.ts:22-41`。`[实测-源码]`
- 插件设置类型只有 string/number/boolean/enum：同文件 `42-74`。`[实测-源码]`
- 项目 override：同文件 `121-128`。`[实测-源码]`
- `registerTool`、`on("tool_call")`、`on("before_agent_start")`、`on("agent_end")`：`dist/types/extensibility/extensions/types.d.ts:1726,1729,1757,1764`。`[实测-源码]`
- `ToolCallEventResult.block/reason`：`dist/types/extensibility/shared-events.d.ts:345-364`。`[实测-源码]`
- `before_agent_start` 的 `systemPrompt` 输入与返回值：`extensions/types.d.ts:1139-1147, 1598-1602`。`[实测-源码]`
- 每轮 override 只活一轮：`src/session/session-tools.ts:826-839`、`src/session/agent-session.ts:11762`。`[实测-源码]`
- Hooks 的 `BeforeAgentStartEventResult` 只有 `message`，不能替换 system prompt：`dist/types/extensibility/hooks/types.d.ts:198-201`。`[实测-源码]`
- `defaultInactive` / `setActiveTools`（当前不用，工具默认激活）：`extensions/types.d.ts:1027-1029, 1949`。`[实测-源码]`
- 插件工具通过 `getAllPluginToolPaths` 进入 custom tools：`src/extensibility/custom-tools/loader.ts:323-328`；manifest entry 解析：`src/extensibility/plugins/loader.ts:376-443`。`[实测-源码]`
- 插件 settings 没有运行时注入：`rg -n "getPluginSettings\\(" src` 只命中 `cli/plugin-cli.ts` 和 `extensibility/plugins/loader.ts`；`ExtensionAPI`/`CustomToolAPI` 无该字段。`[实测-源码]`
- `omp --no-title`、`--no-extensions`、`--no-tools`、`--auto-approve`：`omp --help`。`[实测]`
- `omp plugin` 动作与 flags：`omp plugin --help`；`--scope=project`、`--enable/--disable`、`--set`。`[实测]`
- `omp plugin link` 读取 local package、写 lock：`src/extensibility/plugins/manager.ts:904-950`；只支持用户 plugins 目录，`--scope` 对 link 不生效。`[实测-源码]`
- 默认 approval mode 为 yolo：`src/tools/approval.ts:96-108`。`[实测-源码]`
- `tools.restrictedFolders` 是内置 prompt 级限制，不是 deny：`src/tools/settings.ts:522-542`、`src/tools/approval.ts:601+`。`[实测-源码]`
- `setTitle` 会停 spinner、占 override：`src/utils/title-generator.ts:807-818`。`[实测-源码]`
- `agent_end` 复用现有 idle 判断：`hooks/herdctl-idle.ts:15-24`。`[实测-源码]`
- subagent 会话头有 `forkTrigger:"task"`、`parentSession`：`src/session/session-entries.ts:95,148-157`。`[实测-源码]`
- bwrap：`bubblewrap 0.13.1`；`bwrap --unshare-user --ro-bind / / --dev /dev --proc /proc true` 退出 0。`[实测]`

### 8.2 herdctl 0.1.0

- `send` 在 paste 前检查 attention/busy：`src/cli.ts:488-497`；`sendText` 是 load/paste/Enter：`src/tmux.ts:96-107`。`[实测-源码]`
- `spawn` 只接受 `--dir/--brief/--prompt`，brief 只拼提示词，不写文件、不建 worktree、不写 registry：`src/cli.ts:969-1045`。`[实测-源码]`
- `status` 从 title 解析 state/task，footer 补 ctx/cost：`src/agents.ts:191-232`、`src/omp.ts:35-49`。`[实测-源码]`
- title hook 依赖 `π >` 字符串匹配：`src/spool.ts:41-43`、`src/cli.ts:693-720`。`[实测-源码]`
- prefs 默认值与实现：`src/prefs.ts`；实机文件 401 B，含 `games.*` 和 `orchestration.*`。`[实测]`
- prefs 在 `src/` 中没有消费者：`rg "games\\." src/` 只命中 `src/prefs.ts`；`spawn` 不读 prefs。`[实测-源码]`

### 8.3 今天的失败证据

- 只读审计会话的 brief 写“只读”，思考里仍在评估会写 `dist` 的 `bun run build`，并手动判断“不要审计 worktree 之外”。会话 `01a26f02-7ced`，2026-12-13 10:48–10:55。`[实测-会话]`
- 编排会话给 worker 的提示里明确写 “Resume existing project; do not rebuild”，说明重复从零建需要靠 prompt 文字压制。会话 `01a26e53-c042`。`[实测-会话]`
- 同一编排会话里手动“杀掉并重建 0/1/2/planewar/pvz”，说明 idle 会话和子进程清理仍靠人。`[实测-会话]`
- 自动标题跑偏、prefs 对 worker 不可见、靠人记得 worktree：`[brief]`；其中 prefs 不可见已由 `src/` 无消费者和 `/tmp/herdctl-prefs-review.md` 独立确认。`[实测-源码/报告]`

---

## 9. 最不可靠的假设

1. **插件会在每个 worker / subagent 会话里加载，并继承 `HERD_*` 环境。** 用户级插件按 cwd 收集、subagent 预加载扩展的源码存在，但没有在真实 tmux worker 上做 E2E。这是整个设计的基础；P0 第一件事就是验证它。`[推断]`
2. **`session_start` 里 `setActiveTools` 能让首轮就看到 `herd_*` 工具。** 类型注释说可以，未跑真实会话。`[推断]`
3. **每轮追加相同 policy 块不会显著破坏 provider 前缀缓存。** 只证明了 override 逐轮丢弃，没有测缓存命中率。`[推断]`
4. **`tool_call` 在 subagent 里也会触发，且能看到子 agent 的 cwd。** 扩展预加载源码支持，未做 E2E。`[推断]`
5. **`forkTrigger:"task"` 在所有 Task 子会话上都存在，能可靠区分 subagent 与普通 fork。** 类型和写入路径存在；旧会话或第三方 spawn 可能没有该字段。没有时按“有 `HERD_AGENT_NAME` 但不写 registry”降级，避免覆盖父状态。`[推断]`
6. **“一个 repo 一个 writer”能防止重复构建。** 它只能防并发；串行重做仍可能发生。这是语义层最弱的假设，不能把它宣传成“杜绝重复构建”。`[判断]`
7. **worktree 适用于所有项目。** 非 git 项目、submodule、裸仓库、LFS 都需要单独处理；P1 必须拒绝而不是静默降级。`[推断]`
8. **bwrap 在所有目标机器可用。** 本机可用；CI、macOS、受限容器不一定。需要探测并在不可用时明确降级。`[推断]`

---

## 10. 最小骨架（示意）

```ts
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function herdctl(pi: ExtensionAPI) {
  let policy = "";

  pi.on("session_start", async (_event, ctx) => {
    const env = readHerdEnv();
    if (!env.managed) return;
    policy = await buildPolicyBlock(env, ctx.cwd); // 调 herdctl prefs list --json
    await writeRegistry(env, ctx);
    await pi.setActiveTools([...pi.getActiveTools(), ...HERD_TOOL_NAMES]);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    policy ||= await buildPolicyBlock(readHerdEnv(), ctx.cwd); // 惰性兜底
    if (!policy) return;
    return { systemPrompt: [...event.systemPrompt, policy] };
  });

  pi.on("tool_call", async (event) => {
    const decision = decideGuard(event, readHerdEnv());
    if (decision) return { block: true, reason: decision };
  });

  pi.on("agent_end", (event) => {
    if (event.willContinue || event.awaitingAsyncWork) return;
    appendIdleEvent(readHerdEnv());
  });

  // registerTool(...) x N
}
```

这不是实现代码，只是确认 API 形状与设计一致；真正实现要按 P0–P3 分阶段，并配 E2E。
