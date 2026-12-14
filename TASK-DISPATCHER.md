> Archived design note (WP-11). Non-authoritative: superseded by `docs/ORCHESTRATION-V2-RFC.md` and `docs/ORCHESTRATION-V2-CUTOVER.md`. Kept for cited evidence and history.

# 任务委派器（Task Dispatcher）设计

> 状态：P0、P1 与一次性会话生命周期已在 `main` 实现；P2-P3 仍是设计。
> 关系：`PLUGIN-DESIGN.md` 讨论插件边界；本文把“委派”从散文 brief 变成可校验、可调度的任务图。
> 原则：无守护进程（no daemon）、状态落盘、模型不持有 DAG、插件只做接口。

## 0. 结论摘要

1. **计划是唯一真相。** 一个 JSON 文件声明节点、依赖、写范围、产物、验收命令、预算和人工门；编排模型只读它，不把它放在上下文里维护。
2. **P0 回答两个问题，P1 负责推进。** P0 校验“计划是否合法”和“现在哪些节点可以派”；P1 的 `task run` 建/复用 worktree、spawn、等待、跑 checks、原子写状态，并且只在全绿时推进。
3. **写冲突在计划校验时失败，不在运行时打补丁。** 同一 worktree 单写者；无依赖关系的写范围重叠直接判计划非法。
4. **完成不是模型说了算。** 节点 `done` 必须有 checks；`reviewer`/`human_approve` 门由 verifier、reviewer 或人关闭。P0 用警告暴露“无 checks 的 done”。
5. **状态与计划分离。** 计划是人工编写的契约；运行状态在 P1 落到中心目录的 `state/<project>.json`，原子写，不回写计划文件。
6. **插件只提供工具和注入，不拥有调度。** 插件被禁用时，CLI 仍然可以校验、查看和推进计划。

## 1. 目标与非目标

### 1.1 目标

- 用 JSON 描述一个可验证的任务图：节点、依赖、角色、写范围、worktree、产物、checks、预算、门、失败策略。
- 在派发前做确定性校验：字段、唯一 id、依赖存在性、自依赖、环、写冲突、预算合法性。
- 计算就绪节点：依赖全部 `done`、失败/跳过正确传播、同一 worktree 只有一个写者。
- 提供无状态、无守护进程的 CLI：`plan validate|graph`、`task next|list|show`。
- 让编排模型的上下文只保留“下一步派谁”和“失败原因”，而不是整张图。
- 为 P1 的 spawn/check/worktree 与 P2 的插件工具留出稳定契约。

### 1.2 非目标

| 非目标 | 原因 |
|---|---|
| 守护进程 / 常驻 scheduler | 一个编排者、少量节点；进程内调用 CLI 足够。daemon 会引入重启、日志、锁、部署成本。 |
| 数据库 / 消息队列 | 计划与状态是文件；`rename` 原子写足够，且可读可审计。 |
| 模型在上下文里维护 DAG | 上下文会压缩、漂移、无法校验；计划文件才是真相。 |
| P0 自动 spawn/tmux/worktree | 先稳定“合法性 + 就绪”语义，再谈执行；否则调试面过大。 |
| 插件拥有调度逻辑 | 插件可被 `--no-extensions`、`plugin disable` 关闭；调度必须在 CLI。 |
| 安全沙箱 | `write_scope` 是协作边界，不是权限边界；真正的隔离靠 worktree/独立用户/bwrap（见 `PLUGIN-DESIGN.md` §4）。 |
| 自动删除 worktree/branch | 未提交、未合并的工作会丢；清理必须显式、可审计。 |

### 1.3 分层位置

| 层 | 机制 | 本设计 |
|---|---|---|
| 1 CLI/OS 硬约束 | 参数、文件、进程、原子写 | `plan`/`task` 的校验、退出码、P1 的原子状态写 |
| 2 插件 hook/tool | 默认生效、可禁用 | `herd_plan`/`herd_next`/`herd_report`/`herd_verify`、节点契约注入、写边界 guard |
| 3 skill/文档 | 模型自觉 | brief 模板、编排策略、人工门说明 |

P0 只落在第 1 层；P2 才把“每个会话自动发生”的部分放进第 2 层。

## 2. 计划 schema v1

默认路径是中心目录的 `plans/default.json`（见 §9），或用 `--file PATH` / `HERD_PLAN` 覆盖。

```json
{
  "version": 1,
  "project": "herdctl task dispatcher",
  "defaults": {
    "role": "implement",
    "gate": "auto",
    "worktree": ".",
    "on_fail": "block",
    "budget": {
      "max_turns": 40,
      "max_minutes": 45,
      "max_tokens": 150000,
      "stop_after": 2
    }
  },
  "nodes": [
    {
      "id": "scope",
      "title": "Audit CLI and test conventions",
      "role": "research",
      "needs": [],
      "read_scope": ["src/", "test/"],
      "artifacts": ["notes/scope.md"],
      "budget": { "max_minutes": 15 },
      "gate": "auto"
    },
    {
      "id": "plan-model",
      "title": "Implement the plan model",
      "role": "implement",
      "needs": ["scope"],
      "worktree": ".",
      "branch": "task-dispatcher",
      "write_scope": ["src/plan.ts", "src/scope.ts"],
      "artifacts": ["src/plan.ts", "src/scope.ts"],
      "checks": [
        { "name": "unit", "run": "bun test test/plan.test.ts test/scope.test.ts" }
      ],
      "parallel_group": "p0",
      "gate": "auto"
    }
  ]
}
```

### 2.1 顶层字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `version` | `1` | 是 | schema 版本；当前只接受 `1`。 |
| `project` | string | 是 | 非空项目名，只用于显示。 |
| `defaults` | object | 否 | 节点字段的默认值；不写出节点时生效。 |
| `nodes` | array | 是 | 非空节点数组。 |

未知字段在顶层、`defaults`、节点、`budget`、`checks` 内一律报错，防止拼写错误被静默忽略。

### 2.2 节点字段

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string | 必填 | `[a-z0-9][a-z0-9._-]{0,63}`；计划内唯一。 |
| `title` | string | 必填 | 非空，用于显示和 brief。 |
| `role` | enum | `defaults.role` | `research`/`design`/`implement`/`verify`/`review`/`integrate`；没有默认值时必填。 |
| `needs` | string[] | `[]` | 依赖节点 id；必须存在、不能自依赖、不能成环、不能重复。 |
| `write_scope` | string[] | `[]` | 该节点声明写入的路径；非空即“写者”。 |
| `read_scope` | string[] | `[]` | 只读参考范围；不参与冲突判断，供 brief/插件使用。 |
| `worktree` | string | `defaults.worktree` 或 `"."` | worktree 标签/路径；比较前做 `./`、`//`、尾斜杠归一化。 |
| `branch` | string | 无 | 预期分支；P0 只记录，不创建。 |
| `artifacts` | string[] | `[]` | 预期产物路径；P1 失败报告/验收用来定位。 |
| `checks` | object[] | `[]` | `{ "name"?: string, "run": string }`；`run` 非空。 |
| `budget` | object | 继承 | 见 §2.3；按字段与 `defaults.budget` 合并。 |
| `gate` | enum | `defaults.gate`/`auto` | `auto`/`human_approve`/`reviewer`。 |
| `parallel_group` | string | 无 | 并行批次提示，**不是锁**；真正的约束是依赖与写范围。 |
| `on_fail` | enum | `defaults.on_fail`/`block` | `retry`/`block`/`skip`；见 §7。 |
| `status` | enum | `pending` | `pending`/`running`/`done`/`failed`/`blocked`/`skipped`；初始状态，P1 起被运行状态覆盖。 |

`role` 是语义标签，不决定写权限；`write_scope` 才决定一个节点是否是写者。`research`/`review` 节点如果声明了 `write_scope`，仍按写者参与“一 worktree 一写者”。

### 2.3 `defaults` 与 `budget`

`defaults` 允许的键：`role`、`gate`、`worktree`、`on_fail`、`budget`。节点上显式写的值覆盖默认值；`budget` 逐字段合并。

| budget 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `max_turns` | 正整数 | 无 | 单次尝试的最大回合数。 |
| `max_minutes` | 正整数 | 无 | 单次尝试的墙钟上限。 |
| `max_tokens` | 正整数 | 无 | 单次尝试的 token 上限。 |
| `stop_after` | 正整数 | `1` | 最大尝试次数；达到后不再重试。 |

`stop_after = 1` 表示不重试。`on_fail: "retry"` 但 `stop_after < 2` 会产生警告（配置实际无效）。

### 2.4 路径语法

`write_scope` / `read_scope` 的条目必须是 worktree 相对路径，禁止绝对路径、`~`、`..` 段和反斜杠。

| 写法 | 含义 |
|---|---|
| `src/plan.ts` | 精确路径：只声明这个文件。 |
| `src/` | 目录前缀：`src` 下的任意深度。 |
| `.` | worktree 根：与任意路径重叠。 |
| `src/**` | glob：`src` 本身及任意深度（`**` 可匹配零段）。 |
| `src/*.ts` | glob：`src` 直接子层级的 `.ts`。 |
| `src/**/test.ts` | glob：`src` 下任意层级的 `test.ts`。 |
| `src/?.ts` | glob：单字符文件名。 |

**后缀 `/` 是目录前缀的唯一标记。** 裸 `src` 是精确路径，不会覆盖 `src/cli.ts`；要覆盖目录请写 `src/` 或 `src/**`。这是刻意选择：如果裸路径一律当前缀，`src/foo.ts` 会被当作目录，和 `src/**/test.ts` 产生假冲突。支持 `*`、`**`、`?`；不支持字符类 `[...]`，方括号按字面处理。

重叠判断是逐段做 glob 交集（见 `src/scope.ts`），不是字符串前缀比较：`src/*.ts` 与 `src/*.md` 不重叠，`src/*.ts` 与 `src/cli.ts` 重叠，`src/a/**` 与 `src/b/**` 不重叠。

### 2.5 角色

| role | 典型用途 | 写入 |
|---|---|---|
| `research` | 只读调研、现状审计 | 默认无；除非显式 `write_scope` |
| `design` | 写设计文档/接口草案 | 通常是文档 |
| `implement` | 实现代码与测试 | 是 |
| `verify` | 跑 checks、端到端验证 | 通常只写验证报告 |
| `review` | 代码/设计审查、给出裁决 | 默认无 |
| `integrate` | 汇总、合并、最终一致性检查 | 视任务；通常是最后串行节点 |

### 2.6 门

| gate | 关闭条件 | 说明 |
|---|---|---|
| `auto` | checks 全绿 | 机器可判定。 |
| `reviewer` | 一个 `verify`/`review` 节点或指定 reviewer 记录通过 | 不能由实现者自证。 |
| `human_approve` | 人显式标记 | 发布、合并、破坏性动作。 |

门只影响 `done` 的关闭，不影响节点是否 ready。P0 不执行门；P1 的 `task report`/`task mark` 强制执行。

## 3. 状态机与就绪规则

### 3.1 存储状态与派生状态

节点有 6 个存储状态；P0 的 `pending` 会派生 3 种就绪状态（`ready`/`waiting`/`blocked`/`skipped` 中的前三个与跳过）：

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running: dispatch (P1)
  running --> done: checks green + gate
  running --> failed: checks red / budget stop
  pending --> blocked: dependency failed or blocked
  pending --> skipped: dependency skipped
  failed --> pending: retry under stop_after
  failed --> skipped: on_fail skip
  blocked --> pending: human clears the cause
```

P0 不写任何状态。`blocked`/`skipped` 可以由计划文件里显式写出，也可以由依赖推导；`task list` 显示的是“派生后的有效状态”，`task show` 同时显示存储的 `status` 和 `state`。

### 3.2 就绪算法

按拓扑层级从依赖到下游计算，避免“派生 blocked 不传播”的漏洞：

1. 存储状态不是 `pending` 的节点，直接采用其存储状态。
2. 对 `pending` 节点，按顺序判断：
   - 任一依赖的有效状态是 `failed` 或 `blocked` → 派生 `blocked`。
   - 否则任一依赖是 `skipped` → 派生 `skipped`。
   - 否则并非全部依赖都是 `done` → `waiting`，原因列出未完成依赖。
   - 否则成为 `ready` 候选。
3. 写者闸门：按计划顺序扫描 `ready` 候选。同一 worktree 内：
   - 已有存储状态为 `running` 的写者 → 该候选改为 `waiting`。
   - 已有更早的 `ready` 写者 → 该候选改为 `waiting`（`single writer per worktree`）。
4. `ready` 列表 = 有效状态为 `ready` 的节点，按计划顺序输出。

规则总结：

- **依赖全部 `done`** 才可能 ready；`failed`/`blocked` 不推进，`skipped` 向下游传播。
- `pending` 与 `running` 都视为“未完成”，下游只会 `waiting`，不会提前 blocked。
- 读节点（`write_scope` 为空）不受写者闸门限制，可并行。
- 不同 worktree（归一化后字符串不同）的写者可同时 ready；是否真的是不同仓库由人保证。
- `parallel_group` 只做输出分组/批次提示，不做互斥；互斥由写范围和依赖表达。

### 3.3 为什么在 CLI 计算而不是让模型算

- 模型看不到全部节点时无法判断环和跨节点冲突。
- 同一份计划在不同轮次由不同模型/会话读取，需要一致答案。
- 校验必须能失败并给出退出码，供 CI、脚本、插件复用。
- 模型只接收“当前节点的契约”和“ready 列表”，上下文随节点数增长的是文件，不是 token。

## 4. 并行与写冲突

### 4.1 硬规则

1. **同一 worktree 单写者。** 任意时刻至多一个写节点在运行或位于 ready 列表。没有依赖关系的两个写者即使范围不重叠，也串行（防止构建、生成物、锁文件互相踩）。
2. **写范围重叠且无依赖关系 → 计划非法。** 同一 worktree 内，两个写者的 `write_scope` 有交集，且彼此都不是对方的祖先（传递依赖），校验失败。要让它们串行，就加依赖；要真正并行，就换 worktree。
3. **只读节点可并行。** `write_scope` 为空的节点不占写者名额；它们可以同时 ready。
4. **不同 repo/worktree 可并行。** `worktree` 归一化后不同即视为不同写域；P1 会为每个 worktree 单独建目录/分支。
5. **集成节点最后串行。** `integrate` 节点通常 `needs` 所有实现/验证节点，写范围覆盖最终合并面；依赖关系让它自然排在最后。
6. **P0 不创建 worktree、不持锁。** 它只校验声明；真正的目录创建和互斥在 P1/P2。

### 4.2 为什么冲突是错误而不是警告

- 警告会被忽略；错误会让 `plan validate` 退出非 0，CI 和派发器都不会带着冲突计划继续。
- 运行期再判断“谁先写”需要全局状态和抢占逻辑，容易产生竞态；计划期用依赖把顺序写死更简单。
- 冲突通常说明计划本身没想清楚：两个节点为什么要改同一批文件？答案要么是拆分范围，要么是加依赖，要么是分 worktree。

### 4.3 冲突检测的边界

- `worktree` 只是标签比较，不解析符号链接、不检查目录是否存在；P1 创建 worktree 时会用真实路径再校验一次。
- 空 `write_scope` 不参与冲突；一个“只读”节点如果实际上通过 bash 写文件，校验器不知道，插件 guard 也只能软限制。
- glob 交集是保守的静态判断，不做文件系统枚举；它不会漏掉显然的重叠，但对极端模式可能多报。多报时用更精确的路径或拆节点解决。

## 5. 验收门

### 5.1 完成的条件

一个节点从 `running` 变成 `done`，P1 必须依次满足：

1. **进程正常结束**，且没有声明中的未完成产物。
2. **`checks` 全绿**：每条 `run` 以 0 退出；记录命令、退出码、耗时、日志路径/哈希。
3. **门关闭**：
   - `auto`：checks 足够。
   - `reviewer`：一个独立的 `verify`/`review` 节点或 reviewer 记录裁决；实现者不能给自己签字。
   - `human_approve`：人显式批准。
4. **状态写成功**：原子写中心 `state/<project>.json`，包含证据；失败则节点保持 `running`/`failed`，不能“口头 done”。

P0 只做静态检查：`status: "done"` 但 `checks` 为空的节点会产生警告 `done_without_checks`。这不是强制，但会在 `plan validate` 中持续可见。

### 5.2 为什么模型不能自证完成

- 模型可以在没有运行测试的情况下写“已完成”；这不是恶意，而是常见的 optimistic completion。
- 同一模型既实现又验收时，会倾向于复用错误的假设。
- 让 checks 和 reviewer 节点承担证明责任，实现者的输出只是候选结果。

### 5.3 证据落点（P1）

```text
<root>/runs/<project>/<node>/<attempt>/
  BRIEF.md           # 节点契约、写范围、产物、checks、停止条件
  checks.json        # name, command, exitCode, startedAt, durationMs, log
  01-<check>.stdout.log
  01-<check>.stderr.log
  failure.md         # 仅失败时
```

`task verify` 写到同一 attempt 的 `verify/` 子目录，避免覆盖运行证据。

`<root>` 是中心状态目录（见 §9.1）。`state/<project>.json` 只存摘要和路径，不把完整日志塞进状态或模型上下文。

## 6. 预算与停止

- `max_turns` / `max_minutes` / `max_tokens` 限制**单次尝试**。
- `stop_after` 限制**尝试次数**，默认 1（不重试）。
- 触发任一预算上限时：停止该节点进程，标记 `failed`，写失败报告，**保留 worktree**，不自动删除、不自动新建。
- `on_fail: "retry"` 且 `attempts < stop_after` 才允许下一次尝试；每次尝试独立计预算。
- 超过 `stop_after` 仍失败 → 按 `on_fail` 处理（`block` 或 `skip`），永不无限重试。
- 预算不是“建议”：P1 的 dispatcher 在启动下一轮前检查剩余预算；插件可从 provider footer 读取用量并写入 `herd_report`（P2）。
- 预算耗尽不是“模型继续想想”的理由；人工可以显式增加预算后重新入队。

P0 只校验预算字段是正整数并合并默认值；不度量、不停止。

## 7. 失败语义

### 7.1 三种失败状态

| 状态 | 含义 | 下游 |
|---|---|---|
| `failed` | 节点实际执行过并失败（checks 红、进程崩溃、预算耗尽） | 依赖它的节点派生 `blocked` |
| `blocked` | 节点无法开始，因为依赖失败/被阻塞，或人工标记 | 继续向下游传播 `blocked` |
| `skipped` | 节点被有意跳过，或依赖被跳过 | 向下游传播 `skipped` |

### 7.2 `on_fail`

| 值 | 行为 |
|---|---|
| `retry` | 在 `stop_after` 内重试；用尽后转 `failed`，下游 `blocked`。 |
| `block`（默认） | 不再自动重试；节点 `failed`，下游 `blocked`，等待人工。 |
| `skip` | 节点转 `skipped`，整条下游分支转 `skipped`；用于“可选增强”分支。 |

`on_fail: "retry"` 不是无限重试；`stop_after` 和预算共同设上限。

### 7.3 隔离与接管

- 每个写节点在自己的 worktree（P1）和 `write_scope` 内工作；失败不污染其他节点的工作树。
- 失败报告包含：节点 id、尝试次数、最后一条失败 check、日志路径、预算用量、当前分支/commit、未提交文件列表。
- 人工接管路径：读 `task show <id>` 和失败报告 → 修正计划/代码 → 显式 `task mark <id> pending`（P1）重新入队，或 `on_fail` 改为 `skip`。
- 不在失败时自动删除 worktree/branch；避免丢失未提交工作。

## 8. CLI 面

### 8.1 命令

| 命令 | P0 行为 |
|---|---|
| `herdctl plan validate [--file PATH] [--json]` | 解析并校验；文本模式错误到 stderr，JSON 模式输出 `{ok, file, project, nodes, errors, warnings}`。 |
| `herdctl plan graph [--file PATH] [--mermaid]` | 按拓扑层级打印；`--mermaid` 输出 `graph TD`。 |
| `herdctl task next [--file PATH] [--json]` | 输出所有 ready 节点；JSON 是节点数组（含 `state: "ready"`）。 |
| `herdctl task list [--file PATH] [--json]` | 每个节点的存储状态 + 派生状态 + 依赖摘要。 |
| `herdctl task show <id> [--file PATH] [--json]` | 单节点完整契约、直接 dependents、ready 原因。 |
| `herdctl task mark <id> <status>` | **P1**；P0 明确报错。 |

默认计划：`${HERD_STATE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/herdctl/orchestration}/plans/default.json`。`HERD_PLAN` 或 `--file` 可指向任意路径，包括仓库内 `plans/` 下需要版本化的计划。

### 8.2 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功；计划合法或命令正常完成。 |
| 1 | 计划非法、文件不存在/不可读、参数/用法错误、未知节点/动作。 |

P0 不区分“校验失败”和“用法错误”的码（都用 1），因为调用方通常只需要“不要继续”。P1 若需要，可在 JSON 的 `errors[].code` 上区分。

### 8.3 输出示例

```text
$ herdctl plan validate
ok: 6 node(s), project "herdctl task dispatcher"
file: ~/Code/FOSS/herdctl-dispatch/examples/plan.json

$ herdctl task next
ready: 1
ID      ROLE      GATE  WORKTREE  TITLE
scope   research  auto  .         Audit CLI, args and test conventions

$ herdctl task next --json
[
  {
    "id": "scope",
    "title": "Audit CLI, args and test conventions",
    "role": "research",
    "needs": [],
    "write_scope": [],
    "read_scope": ["src/", "test/"],
    "worktree": ".",
    "branch": null,
    "artifacts": ["notes/scope.md"],
    "checks": [],
    "budget": { "max_turns": 40, "max_minutes": 15, "max_tokens": 150000, "stop_after": 2 },
    "gate": "auto",
    "parallel_group": null,
    "on_fail": "block",
    "status": "pending",
    "state": "ready"
  }
]
```

```text
$ herdctl plan graph
plan "herdctl task dispatcher": 6 node(s), 6 level(s)
file: ~/Code/FOSS/herdctl-dispatch/examples/plan.json
level 0
  scope              research   pending Audit CLI, args and test conventions
level 1
  design             design     pending Write TASK-DISPATCHER.md
...
```

`plan graph --mermaid` 使用合成的 `n0`、`n1` 作为 Mermaid id，标签保留节点 id、标题和状态；节点 id 里的 `-`/`.` 不会破坏语法。

### 8.4 P1 CLI（已实现）

```text
herdctl task run [--file PATH] [--max-parallel N] [--dry-run]
                 [--stop-after N] [--reset-state] [--json]
herdctl task verify <id> [--mark-done] [--json]
herdctl task report <id> [--status S] [--error TEXT] [--json]
herdctl task mark <id> <status> [--force] [--json]
herdctl task logs <id> [--attempt N] [--json]
herdctl task status [--json]
```

`task run` 是一次性命令，不是 daemon：读取/初始化状态，取 ready 节点，按 worktree 锁与 `--max-parallel` 选批，建/复用 worktree，写 brief，spawn tmux omp，等 idle，跑 checks 与 artifacts，全绿才 `done`，然后继续下一批。会话名稳定为 `hctl-<project-slug>-<node>`。

runner 通过 `spawnAgent({ ephemeral: true })` 启动节点：命令带 `HERD_AUTO_EXIT=1` 和 `HERD_AGENT_NAME`，并在 `<root>/sessions/<session>.json` 写 marker。加载了 `hooks/herdctl-idle.ts` 的 worker 在终止回合自行退出，单命令 tmux 会话随之消失。runner 不依赖这个钩子：节点 `done`、`failed`、`blocked` 或超时后都会调用 `kill-session` 并删除 marker，作为双保险。因此失败/超时不会留下 idle session，下一批不会撞上旧的 `hctl-*` 会话。`reap` 只兜底手工或旧会话，不参与 `task run` 的正常生命周期。

- `--max-parallel` 默认 1；同一 worktree 永不并行。`--stop-after N` 在完成 N 个节点尝试后停止。
- `--dry-run` 只打印将建/复用的 worktree、会话、brief 和 checks；不写状态、不建 worktree、不 spawn。
- `--reset-state` 丢弃现有状态（含 attempts/checks），用于计划变更后重新开始。
- `task report` 接受 `pending|running|failed|blocked|skipped`，拒绝 `done`；`task mark` 在缺少全部绿色 checks 证据时标记 `done` 必须 `--force`。
- `task verify` 只跑 checks 与 artifacts 并写证据，除非 `--mark-done` 且全绿，否则不改状态。

#### 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功；dry-run 正常完成；verify 全绿；mark/report 写入成功。 |
| 1 | 用法/参数错误、计划非法、状态损坏或计划 hash 变更、缺失节点。 |
| 2 | 运行或 verify 中有节点失败（红色 check、缺失产物、预算超时）。 |
| 3 | 被阻塞：worktree 锁被占用、worktree 无法创建、gate 需要人工/评审。 |

#### 失败与预算

- 每次尝试独立计 `max_minutes`（墙钟，从 spawn 前开始）；超时只 kill 本节点自己 spawn 的 tmux session，标 `failed` 并写 `failure.md`。
- `max_turns`/`max_tokens` 仍未强制执行（P2 从 provider footer 上报）；`stop_after` 控制尝试次数。
- `on_fail`：`retry` 在 `stop_after` 内回到 `pending` 并重新入队；`block` 转 `failed`；`skip` 转 `skipped`。下游按 §3 派生 `blocked`/`skipped`。
- 没有 checks 且没有 artifacts 的节点永远不能由 runner 标 `done`；只能走 `task mark`。
- `gate: reviewer|human_approve` 的节点在 checks 全绿后停在 `blocked`，等待独立验证或人工 `task mark`。
- 失败不删除 worktree/branch；证据保留在 `<root>/runs/<project>/<node>/<attempt>/`。

### 8.5 P0/P1 分期

- **P0（已实现）**：`validate`、`graph`、`next`、`list`、`show`；只读。
- **P1（已实现）**：状态 overlay、`task run/verify/report/mark/logs/status`、check runner、worktree 创建/复用、每节点 brief、锁、失败报告、预算超时、dry-run。
- **P2**：插件工具、`session_start` 契约注入、写边界 guard、turns/tokens 预算上报。
- **P3**：集成/合并队列、多仓库、`watch` 前台循环、通知与清理。

## 9. 文件与锁

### 9.1 文件布局

```text
${HERD_STATE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/herdctl/orchestration}/
  plans/
    default.json       # 无 --file/HERD_PLAN 时的默认计划
  state/
    <slug>.json        # P1：运行状态 overlay（项目名 slug 化）
  locks/
    <worktree>-<hash>.lock/  # P1：每 worktree 一个 mkdir 锁
  runs/<project>/<node>/<n>/ # P1：brief、checks 日志与失败报告
  STATUS.md
  current.json
```

计划、状态和日志都放在用户级中心目录，默认不进入任何仓库，因此不需要 gitignore。解析顺序：`--file PATH` > `HERD_PLAN` > `<root>/plans/default.json`。`HERD_STATE_DIR` 覆盖 `<root>`，否则尊重 `XDG_DATA_HOME`，最后回退 `$HOME/.local/share`。

需要版本化、团队共享的计划放仓库 `plans/`（示例：`examples/plan.json`），但必须用 `--file` 显式指定；herdctl 不会扫描仓库。旧版 `.herd/plan.json` 只作为显式 `--file` 的兼容路径，不再读取也不会创建。计划、状态、日志默认都不提交。

### 9.2 计划与状态分离

- 计划文件是契约和初始状态；`status` 字段可以作为快照/测试的起点。
- P1 起，运行状态存中心 `state/<project>.json`，按节点 id 覆盖：
  - `status`、`attempts`、`startedAt`/`endedAt`
  - `checks[]`（命令、退出码、日志路径、哈希）
  - `budgetUsed`（turns/minutes/tokens）
  - 实际 `worktree`/`branch`/`commit`
  - `failureReport`
- 读取时 overlay 覆盖计划的 `status`；删除状态文件即回到计划初始状态。
- **不回写 `plan.json`。** 计划是人工文件，回写会丢失格式、制造无意义 diff、让多分支合并冲突。

### 9.3 原子写与并发

- 写状态：同目录临时文件 + `rename`（与 `src/prefs.ts` 相同的模式）；读者只会看到旧文件或新文件，不会看到半个 JSON。
- 写者锁（P1）：`locks/<normalized-worktree>-<hash>.lock/` 用 `mkdir` 原子获取，`lock.json` 内含 pid、host、time、node、worktree。同一 worktree 同时只允许一个节点；不同 worktree 可并行。获取时若 pid 在本机不存在或超过 TTL（默认 4 小时），回收并打印警告；节点结束（含失败/重试）后释放。
- 读命令（`validate`/`graph`/`next`/`list`/`show`/`status`）不取锁：它们只读一个已完整落盘的文件。
- 多编排者同时写同一计划不是支持场景；锁用于把“读-改-写”串行化，而不是分布式共识。
- 任何写失败都必须返回非 0，不得留下“看起来成功”的状态。
- 计划 hash 存在状态文件内；计划变更后 runner 默认拒绝继续，`--reset-state` 才丢弃旧状态。损坏状态不崩溃：`readState` 返回可恢复错误，读命令忽略并警告，写命令要求 `--reset-state`。

## 10. 插件接口

插件不实现图算法，只薄封装 CLI，并把节点契约注入会话。所有工具在插件被禁用时都可由 CLI 替代。

### 10.1 工具

| 工具 | 参数 | 返回 | 写入 |
|---|---|---|---|
| `herd_plan` | `{ node?: string }` | 计划摘要；指定 `node` 时返回该节点完整契约、依赖状态、ready 原因 | 否 |
| `herd_next` | `{}` | ready 节点数组（含 id/title/role/gate/worktree/needs） | 否 |
| `herd_report` | `{ node, status, checks?, artifacts?, summary? }` | 新状态与下一次可派节点 | 是（P1 `task report`/`mark`） |
| `herd_verify` | `{ node, verdict: "pass"|"fail", evidence }` | 门状态 | 是（reviewer/human 门） |

- `herd_plan`/`herd_next` 只调用 CLI 的 `--json` 输出，不复制校验逻辑。
- `herd_report` 拒绝把 `done` 直接写给带 checks 的节点；必须先报告 checks 结果。
- `herd_verify` 只允许非实现者会话或人类调用；实现者自证返回错误。
- 所有输出截断（例如 8 KiB），完整日志落盘并返回路径。

### 10.2 会话启动时注入节点契约

当 worker 由 dispatcher 启动时，环境变量：

```text
HERD_PLAN=/path/plans/default.json
HERD_NODE=plan-model
HERD_AGENT_NAME=hcr-plan
HERD_ROLE=implement
HERD_WRITE_ROOTS=/path/.herd-worktrees/repo/hcr-plan
```

插件在 `session_start` 读取计划与节点、缓存契约并激活工具；`before_agent_start` 把契约块追加到 system prompt（`session_start` 本身不能替换 system prompt，见 `PLUGIN-DESIGN.md` §3.4）。注入的是当前节点，不是整张图：

```text
<herd-node v="1" id="plan-model" role="implement" gate="auto">
Plan: /path/plans/default.json (project "herdctl task dispatcher")
Needs: scope (done)
Write only: src/plan.ts, src/scope.ts in worktree .
Checks: unit -> bun test test/plan.test.ts test/scope.test.ts
Budget: turns 40, minutes 45, tokens 150000, stop_after 2
On success: call herd_report with check results; do not claim done yourself.
</herd-node>
```

注入内容来自计划文件，不来自模型记忆；计划变化时下一次会话自然拿到新契约。

### 10.3 写边界 guard

- `write_scope` 非空：`write`/`edit`/`ast_edit` 的目标路径必须落在某个 scope 内；否则 `block`。
- `write_scope` 为空且 role 是 `research`/`review`：写工具整体 block，`bash`/`eval`/`task` 按角色限制（软边界）。
- 目录前缀（`src/`）与 glob 由同一套 `src/scope.ts` 判断；不使用正则拼接。
- guard 是启发式，不是安全边界：`bash`、`python -c`、`sed -i` 等可以绕过；真正的隔离见 `PLUGIN-DESIGN.md` §4。guard 被关闭时，计划校验和 CLI 仍然有效。
- 实现者不能修改 `plan.json`；只有编排者/人推进状态。插件对 `plan.json` 的写操作直接 block。

### 10.4 插件禁用时的降级

- `omp --no-extensions`、`plugin disable`、项目 override 都会关掉工具和注入。
- 此时 CLI 仍是唯一真相：`herdctl task next --json`、`task show <id>` 可用；brief 文件写明节点契约和 checks。
- 文档/skill 保留为第 3 层 fallback，但不再承担“自动注入”的职责。

## 11. P0/P1/P2/P3 范围与验收

| 阶段 | 范围 | 验收 |
|---|---|---|
| **P0（已实现）** | schema 类型/解析/校验、写冲突、环、就绪计算、`plan validate|graph`、`task next|list|show`、示例计划、单测/CLI 测试 | `bun test` 全绿；`tsc --noEmit` 全绿；`bun run build` 成功；带环计划退出 1；示例计划可校验；`task next --json` 只返回 ready 节点。 |
| **P1 执行（已实现）** | `task run/verify/report/mark/logs/status`、状态 overlay、原子写/锁、check runner、worktree 创建、每节点 brief、失败报告、预算超时、ephemeral 会话生命周期 | `bun test`/`tsc`/`build` 全绿；两节点串行自动推进（`examples/two-node-plan.json`）；checks 失败节点不能 `done`；失败报告含日志路径；节点结束（含超时）后无残留 session 或 marker；损坏状态可恢复；stale lock 可回收；保留 worktree。 |
| **P2 插件** | `herd_plan`/`next`/`report`/`verify`、`session_start` 注入、写 guard、预算上报 | 真实 omp 会话能看到工具；契约块包含正确 `write_scope`/checks；research 越界写被 block；插件禁用后 CLI 路径仍通过。 |
| **P3 集成** | 合并/集成队列、多仓库、前台 `watch`、通知、清理助手 | 集成节点在所有依赖 `done` 后才 ready；跨仓库写者互不阻塞；清理拒绝脏/未合并 worktree。 |

每阶段都必须保持：计划 schema 向后兼容（只加可选字段时升 `version` 需要迁移说明）；P0 的只读命令在任何阶段都不改变计划文件。

## 12. 反例与边界

1. **让模型维护 DAG。** 模型会在压缩后忘记节点、重复派发、用自然语言“补”依赖；计划文件可校验、可 diff、可回放。模型只拿当前节点的契约。
2. **用 Temporal/Airflow。** 它们需要服务、数据库、部署和运维；本场景是一个编排者、几个节点、一个文件。文件 + CLI + 原子 rename 更小、更可审计。等真的需要多机/长时间重试/可观测性时再引入，而不是现在。
3. **把状态写回 `plan.json`。** 计划是人工契约；回写会破坏格式、制造分支冲突、让代码审查看不到真实变更。状态放 overlay。
4. **实现者自己标记 done。** 自证完成是最常见的失败模式；必须由 checks 和独立 reviewer/人关闭。
5. **无限重试。** `retry` 没有上限会烧预算、掩盖系统性错误；`stop_after` 是硬上限。
6. **同一 worktree 多写者。** 即使写范围不重叠，构建缓存、生成文件、锁文件、格式化也可能互相踩；单写者是简单可靠的默认。
7. **把 `parallel_group` 当锁。** 它只是批次提示；真正的安全来自依赖和写范围。不要在两个同组写者之间假设互斥。
8. **把裸目录当前缀。** 裸 `src` 是精确路径；目录写 `src/` 或 `src/**`。否则 `src/foo.ts` 会被误判为目录，产生假冲突。
9. **计划文件跟随每个节点分支。** 计划是编排契约，应留在集成分支/编排工作区；节点分支从计划派生，不要把分叉的计划副本合并回来。
10. **把 `write_scope` 当安全边界。** 它约束协作，不阻止 `bash` 越界；安全需要 bwrap、独立用户、只读挂载。
11. **自动删除 worktree/branch。** 失败时最需要现场；清理必须检查未提交/未合并并显式 force。
12. **校验器用 LLM/正则“大概判断”。** 结构、环、冲突是确定性问题；用 schema + 图算法。路径 glob 用逐段交集，不用字符串前缀。

---

## 附录 A：文件对照

| 文件 | 职责 |
|---|---|
| `src/plan.ts` | 类型、解析、严格校验、环、写冲突、拓扑层级、就绪计算、JSON 序列化 |
| `src/scope.ts` | 路径归一化、glob/前缀解析、写范围重叠 |
| `src/cli.ts` | `plan`/`task` 命令、文本/Mermaid/JSON 输出、退出码 |
| `src/state.ts` | 运行状态、计划 hash、原子写、状态 overlay |
| `src/locks.ts` | 每 worktree 的 mkdir 锁、stale 回收、锁列表 |
| `src/runner.ts` | `runPlan`/`verifyNode`、批调度、worktree、brief、等待、checks、证据 |
| `src/spawn.ts` | tmux + omp 启动（`spawn` 与 runner 共用；`--ephemeral` 注入 `HERD_AUTO_EXIT=1` 并写 marker） |
| `src/session.ts` | ephemeral 命令构造与 `<root>/sessions/<name>.json` marker 读写 |
| `src/reap.ts` | 空闲会话选择与关闭（当前会话/多窗口/`--keep` 永不误杀） |
| `src/wait.ts` | 状态轮询等待（`wait` 与 runner 共用） |
| `test/scope.test.ts` | glob/前缀重叠边界 |
| `test/plan.test.ts` | schema、环、重复 id、未知依赖、写冲突、菱形就绪、门控、警告、示例计划 |
| `test/plan-cli.test.ts` | 退出码、JSON 输出、默认路径、`show/list/next` |
| `test/runner.test.ts` | 注入 fake spawn/wait/check 的调度、重试、超时、锁、状态与 dry-run |
| `test/task-runtime.test.ts` | `task run/verify/mark/report/logs/status` 参数与退出码 |
| `test/reap.test.ts` | reap 选择/执行、ephemeral 命令与 marker、钩子自退、单命令会话消失 |
| `examples/plan.json` | 可校验的示例计划 |
| `examples/two-node-plan.json` | 两节点串行 demo：`produce` 写 `demo/a.txt`，`consume` 依赖它并写 `demo/b.txt` |

## 附录 B：验证命令

```bash
bun test
bunx tsc --noEmit
bun run build
bun run src/cli.ts plan validate --file examples/plan.json
bun run src/cli.ts plan graph --file examples/plan.json --mermaid
bun run src/cli.ts task next --file examples/plan.json --json
bun run src/cli.ts task run --file examples/plan.json --dry-run
bun run src/cli.ts task status --file examples/plan.json --json
bun run src/cli.ts task run --file examples/two-node-plan.json --dry-run
bun run src/cli.ts reap --dry-run
```

带环计划：在临时文件里构造 `a -> b -> c -> a`，`plan validate` 退出 1，文本模式 stderr 包含 `dependency cycle`，`--json` 的 `errors[0].code` 为 `cycle`。
