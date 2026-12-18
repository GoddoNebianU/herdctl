# herdctl

[English](README.md) | [简体中文](README.zh-CN.md)

![ci](https://github.com/GoddoNebianU/herdctl/actions/workflows/ci.yml/badge.svg)

面向 [omp](https://omp.sh) agent 的计划驱动编排工具。

`herdctl` 负责持久的编排面，把 agent 侧交给 `omp`。它把一个 JSON 计划变成受监督的工作：一个守护进程持有哈希链 SQLite 事件日志，调度器把节点租约给独立 git worktree 中的 attempt，omp RPC transport 运行 agent，最后由节点自己的 checks、封存证据与 write-scope gate 决定是否完成。agent 的 RPC 结果只是声明，不是完成。

```text
$ herdctl status
PROJECT          NODE     STATE      ATTEMPT  UPDATED
herdctl          scope    succeeded  0        3m
herdctl          design   succeeded  0        2m
herdctl          build    running    0        12s
herdctl          verify   queued     0        12s
```

## 为什么

一个编排 agent 监督多个编码 agent 时需要三样终端窗口给不了的东西：唯一真相、受控上下文、可信完成。

- **唯一真相。** 每次状态变化都是哈希链日志中的一个事件；任务投影和所有读取命令都由日志推导。
- **受控上下文。** `status` 每个任务一行；`task next` 是就绪集合；`task show` 是一个契约。不会把 agent 输出倒进编排上下文。
- **可信完成。** checks 在 attempt worktree 中有超时地运行，证据封存为锚定日志的 manifest，产物按内容寻址，门（`auto`、`reviewer`、`human_approve`）决定结果。
- **可恢复执行。** 租约带栅栏，attempt 有记录；重启后仅在尝试次数有余量时重新排队，已完成节点不会重复执行。

## 与 omp 的分工

- **omp 拥有 agent 侧：** `omp --mode rpc` 子进程，来自 `prompt_result` 与 `session_settled` 的 RPC 完成信号，approval-mode 标志，以及 sessions、skills 与 context。
- **herdctl 拥有持久编排面：** plan DAG 校验、调度器租约与 attempt worktree、封存 checks/证据与 write-scope gate、用于 `human_approve` 与 merge/push 动作的单一用途审批令牌、哈希链事件日志、合并队列、`gc`、`ship`、`pages` 与 `herd-run`。

审批授权直接校验绑定 task、attempt、action、scope 与 identity 的令牌；日志只存令牌哈希。

## 安装

需要 Bun 1.2+ 与 git。仅默认执行器需要 `omp`。

```bash
git clone https://github.com/GoddoNebianU/herdctl.git
cd herdctl
bun install
bun link          # 把 herdctl 与 herd-run 放进 PATH
herdctl doctor
```

或构建独立二进制：

```bash
bun run build
./dist/herdctl doctor
```

## 快速开始

```bash
# 运行前先校验计划
herdctl plan validate --file examples/two-node-plan.json
herdctl plan graph --file examples/two-node-plan.json --mermaid

# 执行：worktree、omp attempt、checks、证据、门
herdctl run --file examples/two-node-plan.json --max-parallel 2

# 另一个终端观察与等待
herdctl status
herdctl wait

# 读取直接查 SQLite；守护进程负责审批与合并队列
herdctl up
herdctl status --project "herdctl two-node demo"
herdctl task show produce
herdctl down
```

`herdctl run` 自包含：启动内嵌 host、注册计划、排空调度器后关闭。`status`、`wait`、`task` 读取、`audit` 与 `stats` 以只读方式直接打开 SQLite 存储，因此无论守护进程是否存在都能工作，从不打开守护进程 socket，也不会改动存储文件。`herdctl up` 把同一个 host 作为守护进程运行，审批与集成就不依赖 runner 进程。调度器只有一个所有者：守护进程运行时 `run` 以 3 退出。

长计划通过随包发布的 `herd-run` 启动（`herd-run <name> <plan.json> [minutes]
[parallel]`）：它持有 tmux 会话、带时间戳的日志，以及在同一计划项目仍有活跃任务而 run 在 stall 窗口内没有子进程时停止的 stall guard。它需要 `tmux` 与 Bun；省略 `minutes`（或传 `-`）使用配置的 settle 上限。包装脚本不会自动加 `--auto-approve`：需要显式设置 `HERD_AUTO_APPROVE=1`。不要在 foreground 用 `herdctl run` 跑长计划。

### 长任务的恢复和复核

每个计划使用独立的 `project` 名称。中断或审批后，在原仓库重新运行同一份计划。`run` 只调度和恢复该项目，保留已完成节点。修改计划后需要新的项目名。每个节点默认只尝试一次，允许中断后重试时把 `budget.stop_after` 设为至少 2。若还希望自动重试执行器标为可重试的错误，同时设置 `on_fail` 为 `retry`。

每次尝试都有独立的工作树。上游在 `artifacts` 中声明交付文件，下游在 `needs` 中声明直接依赖。[两节点示例](examples/two-node-plan.json)的下游 agent 和检查命令都可以读取 `"$HERD_INPUTS/produce/demo/a.txt"`。每次尝试使用独立副本，系统根据上游记录的 SHA-256 校验内容。代码变更仍需单独合并。

独立任务完成后，前置任务失败返回 2，等待审批返回 3。下游保留可恢复状态。运行报告的 `reasons` 和 `awaitingApproval` 字段列出原因和待审批节点。

使用 `herdctl task verify consume --file examples/two-node-plan.json` 只读复核事件链、清单哈希、检查日志和输入输出产物。可用 `--attempt N` 指定历史尝试，编号从 0 开始。缺少证据、没有对应的验收事件或校验失败时返回 2。复核不会执行计划中的命令，也不会代替人工审批。

### 审批

`gate: human_approve` 的节点停在 `awaiting_approval`。人工用绑定任务、attempt、动作、范围与身份的单一用途令牌决定：

```bash
herdctl up
herdctl wait                     # 结算时有一个节点等待审批
herdctl approve verify --yes --by "$USER"
```

令牌只打印一次，日志里只写它的 SHA-256。按请求的 TTL 过期，只能使用一次。

### 合并队列

队列把候选合并进目标分支，在独立 worktree 里运行合并后 checks，只有 checks 通过且审批绑定条目、目标、候选提交与动作之后才移动目标引用：

```bash
herdctl integrate enqueue --project demo --target main \
  --candidate refs/heads/feature --reason "ship feature"
herdctl integrate prepare i1                 # 合并 + checks，不动引用
herdctl integrate approve i1 --for merge --yes --by "$USER"
herdctl integrate apply i1 --token "<token>"
herdctl integrate push i1 --remote origin --token "<token>"
```

`integrate status` 会显示冲突候选的清单（文件、stage、hunk）以及审批将携带的范围。`integrate revert` 在回退令牌下把目标移回记录的合并前提交。任何命令都没有强制标志。

如果目标分支在干净的 worktree 中被检出，合并队列会把该 worktree 同步到新 tip；已检出但脏的目标会被阻塞（`target_checked_out_dirty`），不会被覆盖。

## 计划

计划是一份 JSON：项目、默认值、节点。

```json
{
  "version": 1,
  "project": "demo",
  "defaults": { "role": "implement", "gate": "auto", "on_fail": "block" },
  "nodes": [
    {
      "id": "produce",
      "title": "写入 demo/a.txt",
      "write_scope": ["demo/"],
      "artifacts": ["demo/a.txt"],
      "checks": [{ "name": "a-exists", "run": "test -f demo/a.txt" }]
    },
    {
      "id": "consume",
      "title": "读取 demo/a.txt 并写入 demo/b.txt",
      "needs": ["produce"],
      "read_scope": ["demo/"],
      "write_scope": ["demo/b.txt"],
      "checks": [{ "run": "test -f demo/b.txt" }]
    }
  ]
}
```

| 字段 | 含义 |
| --- | --- |
| `id` | 节点 id，计划内唯一；任务 id 是 `<project>/<id>` |
| `needs` | 依赖；全部 succeeded 后节点就绪 |
| `role` | `research`、`design`、`implement`、`review`、`verify`、`integrate` |
| `write_scope` / `read_scope` | 路径范围；同一 worktree 的写范围重叠会让计划非法 |
| `worktree` / `branch` | attempt 运行位置；一个 worktree 只有一个写者 |
| `artifacts` | attempt 之后校验的文件（存在性与哈希） |
| `checks` | 决定完成的命令；没有 checks 的节点必须靠审批完成 |
| `budget` | `max_turns`、`max_minutes`、`max_tokens`、`stop_after`；省略时默认使用 limits 块 |
| `gate` | `auto`、`reviewer`、`human_approve` |
| `parallel_group` | 可同时运行的节点提示 |
| `on_fail` | 依赖方的 `block`、`retry`、`skip` |

`plan validate` 拒绝环、未知依赖、重复 id、写冲突与非法预算。默认计划位于
`${HERD_STATE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/herdctl/orchestration}/plans/default.json`；
`--file` 与 `HERD_PLAN` 可覆盖。

## 任务状态

```text
proposed → queued → leased → running → verifying → succeeded
                                   ↘ awaiting_approval → succeeded
              ↘ failed / canceled / blocked / skipped
```

- `leased` 与 `running` 由 attempt epoch 栅栏保护；旧 epoch 或租约的陈旧事件会被拒绝，不会应用。
- `verifying` 表示 omp 已通过 `prompt_result` 与 `session_settled` 结算 attempt；接下来运行 checks、产物与 write-scope gate。
- 只有校验通过或门被批准才写入 `succeeded`。
- `failed` 带 code 与 message；`task retry` 以 attempt + 1 重开。
- `task cancel` 停止活跃 attempt 并标记 canceled。

## 命令

| 命令 | 用途 |
| --- | --- |
| `up`、`down` | 启动/停止持有事件日志与 RPC socket 的守护进程 |
| `run` | 用配置的执行器端到端运行一个计划 |
| `plan validate`、`plan graph` | 校验计划；打印层级或 Mermaid 图 |
| `task next`、`list`、`status`、`show` | 就绪集合、契约与投影状态（只读存储） |
| `task logs` | 某节点的证据目录、checks、失败信息与文件 |
| `task retry`、`task cancel` | 重新打开终结任务；停止活跃 attempt（守护进程） |
| `task cleanup` | 删除某个已结束的 attempt worktree（守护进程） |
| `status` | 每个任务一行，直接来自事件存储（无需守护进程） |
| `wait` | 阻塞到没有未结算任务（无需守护进程） |
| `approve` | 人工决定；打印单一用途令牌（守护进程） |
| `integrate` | 合并队列：enqueue、prepare、status、list、approve、apply、revert、push、resolve（守护进程） |
| `audit` | 仅审批生命周期事件，不做 write-scope 执行（无需守护进程） |
| `stats` | 事件计数、追加速率、库与日志大小、保留策略、偏差（无需守护进程） |
| `gc` | 删除过期的终结 worktree 与证据；清理 git worktree 元数据 |
| `doctor` | 主机、守护进程与存储检查；`--invariants` 失败即退出 2 |
| `ship` | 补 LICENSE/README/.gitignore，提交并发布到 GitHub |
| `pages` | 添加并部署 GitHub Pages workflow |
| `prefs` | 查看或编辑持久偏好 |
| `instructions` | 打印有效偏好与限制；`--check` 是漂移门 |

每个命令都支持 `--help`。

### 执行器

| `--executor` | 行为 |
| --- | --- |
| `omp`（默认） | 启动 `omp --mode rpc`，发送节点 brief，执行预算，等待 `prompt_result`/`session_settled` |
| `scripted` | 确定性的无 agent 执行器，用于测试与 dry-run |
| `none` | 拒绝并以 3 退出；只报告 |

`--auto-approve`（或 `HERD_AUTO_APPROVE=1`）转发 omp 的自动批准标志；否则由 omp 自己的审批设置生效。Sessions、skills 与 context 归 omp 所有。默认失败关闭：未处理的权限请求让 attempt 失败。

### 校验者

`gate: reviewer` 节点在未配置校验者时失败关闭：`--verifier agent:reviewer` 或 `--verifier human:alice`（或 `HERD_VERIFIER`），且校验者必须不同于产生者。

### 隔离与威胁模型

`herdctl` 用 git worktree、计划写范围、封存证据与 write-scope gate 约束持久工作。它**不提供 OS 隔离**：checks 使用白名单环境变量，但保留 `HOME`/`PATH`，并以守护进程用户身份拥有正常文件系统访问权限。请把计划、agent 与 checks 当作可信本地代码；需要硬边界时使用独立用户或 OS 级隔离。范围校验会在 checks 前后各做一次快照，因此 checks 写入的文件同样受 write_scope 约束。

## 配置

| 变量 | 含义 |
| --- | --- |
| `HERD_STATE_DIR` | 状态根；默认 `${XDG_DATA_HOME:-$HOME/.local/share}/herdctl/orchestration` |
| `HERD_DB` | 事件存储路径；默认 `<状态根>/events.db` |
| `HERD_SOCKET` | 守护进程 socket；默认 `$XDG_RUNTIME_DIR/herdctl/<state-hash>.sock` |
| `HERD_PLAN` | 默认计划路径 |
| `HERD_MAX_AGENTS` / `HERD_MAX_AGENTS_PER_PROJECT` | 租约上限 |
| `HERD_MAX_QUEUE` | 等待任务上限；超出即拒绝提交 |
| `HERD_OMP_BIN`、`HERD_MODEL` | 默认执行器的 omp 二进制与模型 |
| `HERD_VERIFIER` | 默认校验者身份（`kind:id`） |
| `HERD_CHECK_TIMEOUT_MS` | 单个 check 超时毫秒数（正整数） |
| `HERD_SCRIPTED_DELAY_MS` | scripted 执行器延迟 |
| `HERD_EXECUTOR` | 默认 `--executor` |

Checks 还会收到 `HERD_WORKTREE`、`HERD_TASK_ID`、`HERD_ATTEMPT`、`HERD_CHECK` 与 `HERD_CHECK_INDEX`。

## 状态布局

```text
<状态根>/
  events.db[-wal|-shm]     SQLite 事件日志、任务投影与调度表
  evidence/<project>/<node>/<attempt>/
                           BRIEF.md、manifest.json、checks/*.stdout.log
  artifacts/               内容寻址的产物
  runs/<project>/<node>/<attempt>/wt   attempt worktree
  plans/default.json       默认计划
```

socket 目录是 `0700`，socket 文件是 `0600`；同 UID 访问就是边界。事件日志是唯一真相：`doctor --invariants` 校验 schema、SQLite 完整性、哈希链、head 与每任务序列一致性、重放投影、幂等键与孤立引用。

保留策略：事件永久保留，产物在被引用期间保留。`herdctl gc [--dry-run]` 删除超过配置保留窗口的终结 worktree 与证据（脏 worktree 跳过）；可用 `--worktree-days` 与 `--log-days` 覆盖窗口。attempt 分支保留给合并队列作为候选。`task cleanup <node>` 显式删除某个已结束 attempt 的 worktree。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 用法、校验或运行错误 |
| 2 | 节点失败，或 `wait` 超时 |
| 3 | 阻塞、等待审批、准入被拒，或守护进程支持的命令没有可用守护进程 |

## 发布项目

`ship` 是固定的发布流程，编排者不需要在提示词里手写 license、README 或 git 杂务：

```bash
herdctl ship ../my-project --repo my-project --description "一句话" --dry-run
herdctl ship ../my-project --repo my-project --description "一句话"
```

它只补缺失文件：MIT `LICENSE`、最小 README、`.gitignore`（`node_modules`、`dist`、`.DS_Store`、`.antislop-pixel`、`.herd`），从不覆盖已有文件。需要时以 `main` 初始化 git，暂存并提交，然后创建或推送 GitHub 上的 `OWNER/NAME`。

- `--no-push` 在本地提交后停止，不访问 `gh`。
- `--dry-run` 打印计划，不改文件系统、git 或网络。
- `--json` 返回 `{dir, repo, license, readme, gitignore, gitInit, commit, pushed, url}`。
- `--force` 替换冲突的 `origin` 并使用 `--force-with-lease`。
- 没有 `--dry-run` 或 `--no-push` 时，`gh` 必须已安装并认证。

## 部署到 GitHub Pages

`pages` 为 Bun + Vite 项目写入 `.github/workflows/pages.yml`，提交推送，并通过 `gh api` 以 `build_type=workflow` 启用 Pages：

```bash
herdctl pages ../my-project --repo my-project --dry-run
herdctl pages ../my-project --repo my-project
```

workflow 运行 checkout、setup-bun、`bun install --frozen-lockfile`、`bun run build`、`touch dist/.nojekyll`、`configure-pages`、以 `path: dist` 的 `upload-pages-artifact`，以及 `deploy-pages`。触发条件是推送到 `main` 与 `workflow_dispatch`，权限为 `contents: read`、`pages: write`、`id-token: write`，并带 `pages` 并发组。

- 已有 workflow 在 `--force` 前保持不变；结果报告 `exists` 或 `skipped`。
- `--dry-run` 不改文件系统、git 或网络。
- `--no-push` 只本地提交，跳过推送与 Pages API。
- `vite.config.*` 缺少相对 `base` 时给出警告；项目页需要 `base: './'`。它从不改 Vite 配置或游戏代码。
- 目录必须是带 `origin` 的 git 仓库。

## 偏好

`prefs` 是位于 `${XDG_CONFIG_HOME:-$HOME/.config}/herdctl/preferences.json` 的持久策略存储：

```bash
herdctl prefs list
herdctl prefs get games.pages.base
herdctl prefs set games.readme.translations '["zh-CN","ja"]'
herdctl prefs unset games.deploy
herdctl prefs edit
```

默认值合并到用户文件之下，`list` 显示每个值的来源（`default` 或 `file`）与路径。首次使用时以这些默认值创建文件：

```text
orchestration.run.settleMinutes
orchestration.plan.maxTurns
orchestration.plan.maxMinutes
orchestration.roots
change.policy
games.ui.defaultLanguage
games.ui.languageToggle
games.readme.defaultLanguage
games.readme.translations
games.readme.chineseFile
games.deploy
games.pages.base
```

默认计划预算的解析顺序是 `orchestration.plan.maxTurns`、`orchestration.plan.maxMinutes`，然后是内置默认值；plan 或节点的 `budget` 可以覆盖它。有效值请从 `limits` 块读取。

`set` 解析 JSON 标量、数组、布尔与对象；纯文本存为字符串。`unset` 移除用户覆盖并重新显示默认值。写入是原子的，父目录会被创建，未知键保留。`--json` 输出机器可读结果，`--path PATH`（或 `HERDCTL_PREFERENCES_PATH`）可覆盖文件路径。`prefs edit` 打开 `$EDITOR`/`$VISUAL`，都没有时打印路径。

## 引导新会话

随包发布的 skill 是唯一工作流说明。`herdctl instructions` 报告合并后的偏好与有效 `limits` 块（settle 预算、计划预算、监督规则、worktree 模板与 check 超时）：

```bash
herdctl instructions
herdctl instructions --json
herdctl instructions --check
```

只读，不调用模型，也不会创建偏好文件。`limits` 块是执行限制的机器真相；计划或 brief 从不复述它。

`--check` 是漂移门：把 `AGENTS.md` 与随包的 `skill/herdctl/SKILL.md` 同这些限制比较，发现一个问题打印一行并以 1 退出：复述 change policy 而不是指向 `herdctl prefs get change.policy`、与限制矛盾的 settle 或预算数字，或者引用了不存在的偏好键。在规划或启动计划前运行它；红了就修文档，不是修门。`--agents PATH` 与 `--skill PATH` 可覆盖文件；缺失或空文件没有发现。`doctor --invariants` 在 settle 偏好不是正有限数时也会失败。

## 编排策略

随包的 skill 是工作流契约；[ORCHESTRATION.md](ORCHESTRATION.md) 是其短小可调整的策略版本。herdctl 负责持久编排面，把 agent 执行、sessions、skills 与 context 留给 omp。change policy 是偏好而不是散文：运行 `herdctl prefs get change.policy` 并遵循它；不要在这里复述或转述。

执行限制来自 `herdctl instructions --json` 的 `limits` 块。在规划或启动计划前，`herdctl instructions --check` 必须对会话契约与随包 skill 保持绿色；红了意味着修文档。

内部结构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## Skill

herdctl skill 介绍计划执行和故障恢复。omp 从 `~/.omp/agent/skills` 加载用户 skill。

```bash
mkdir -p ~/.omp/agent/skills
ln -sfn "$PWD/skill/herdctl" ~/.omp/agent/skills/herdctl
omp render-system | grep herdctl
```

### 可选的全局配置

链接 skill 后，可以将[通用模板](examples/AGENTS.md)安装到 `~/.omp/agent/AGENTS.md`。模板说明何时使用原生 omp、何时加载 herdctl，不包含个人沟通偏好或自动推送规则。

```bash
herdctl agents install --dry-run
herdctl agents install
herdctl agents update
```

如果文件已有配置，先用 `herdctl agents install --append --dry-run` 预览，再用 `herdctl agents install --append` 追加模板段。个人规则请放在标记之外。升级 herdctl 后，`update` 只会替换未经手动修改的模板段。

安装和更新均支持 `--path FILE` 和 `--dry-run`。使用软链接时，请显式指定目标文件路径。独立二进制文件已内置模板。

## 开发

```bash
bun install
bun test
bunx tsc --noEmit
bun run build
```

`bun test` 覆盖事件存储、调度器及其恢复路径、transport 与预算、校验与证据、审批、合并队列、守护进程与 RPC、CLI，以及通过 scripted 执行器的双节点 dogfood。CI 在每次推送时运行 typecheck、测试与编译构建。

## 许可证

MIT。见 [LICENSE](LICENSE)。
