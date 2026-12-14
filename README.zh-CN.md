# herdctl

[English](README.md) | [简体中文](README.zh-CN.md)

![ci](https://github.com/GoddoNebianU/herdctl/actions/workflows/ci.yml/badge.svg)

面向 [omp](https://omp.sh) agent 的计划驱动编排工具。

`herdctl` 把一个 JSON 计划变成受监督的工作：一个守护进程持有 SQLite 事件日志，调度器把节点租约给独立 git worktree 中的 attempt，omp RPC transport 运行 agent，最后由节点自己的 checks 与封存证据决定是否完成。模型可以汇报进度，但不能把自己标记为完成。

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
- **可恢复执行。** 租约带栅栏，attempt 有记录；崩溃后未归属的 attempt 只会重新排队一次，不会复制已终结任务。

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
herdctl wait --timeout 900

# 读取直接查 SQLite；守护进程负责审批与合并队列
herdctl up
herdctl status --project "herdctl two-node demo"
herdctl task show produce
herdctl down
```

`herdctl run` 自包含：启动内嵌 host、注册计划、排空调度器后关闭。`status`、`wait`、`task` 读取、`audit` 与 `stats` 以只读方式直接打开 SQLite 存储，因此无论守护进程是否存在都能工作，从不打开守护进程 socket，也不会改动存储文件。`herdctl up` 把同一个 host 作为守护进程运行，审批与集成就不依赖 runner 进程。调度器只有一个所有者：守护进程运行时 `run` 以 3 退出。

长计划通过随包发布的 `herd-run` 启动（`herd-run <name> <plan.json> [minutes]
[parallel]`）：它持有 tmux 会话、带时间戳的日志，以及在同一计划项目仍有活跃任务而 run 约三分钟没有子进程时停止的 stall guard。它需要 `tmux` 与 Bun；省略 `minutes`（或传 `-`）使用配置的 settle 上限。包装脚本不会自动加 `--auto-approve`：需要显式设置 `HERD_AUTO_APPROVE=1`。不要在 foreground 用 `herdctl run` 跑长计划。

### 审批

`gate: human_approve` 的节点停在 `awaiting_approval`。人工用绑定任务、attempt、动作、范围与身份的单一用途令牌决定：

```bash
herdctl up
herdctl wait                     # 结算时有一个节点等待审批
herdctl approve verify --yes --by "$USER"
```

令牌只打印一次，日志里只写它的 SHA-256。默认 900 秒过期，只能使用一次。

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

- `leased` 与 `running` 由 attempt epoch 栅栏保护；陈旧报告或租约被拒绝，不会应用。
- `verifying` 表示 agent 已停；接下来运行 checks、产物与范围检查。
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
| `audit` | 安全事件：capability、approval、guard、scope、sandbox、secret（无需守护进程） |
| `stats` | 事件计数、追加速率、库与日志大小、保留策略、偏差（无需守护进程） |
| `gc` | 删除过期的终结 worktree 与证据；清理 git worktree 元数据 |
| `doctor` | 主机、守护进程与存储检查；`--invariants` 失败即退出 2 |
| `ship` | 补 LICENSE/README/.gitignore，提交并发布到 GitHub |
| `pages` | 添加并部署 GitHub Pages workflow |
| `prefs` | 查看或编辑持久偏好 |
| `instructions` | 生成新编排会话的引导 |

每个命令都支持 `--help`。

### 执行器

| `--executor` | 行为 |
| --- | --- |
| `omp`（默认） | 启动 `omp --mode rpc`，发送节点 brief，执行预算并等待结算 |
| `scripted` | 确定性的无 agent 执行器，用于测试与 dry-run |
| `none` | 拒绝并以 3 退出；只报告 |

`--auto-approve`（或 `HERD_AUTO_APPROVE=1`）把自动批准标志传给 omp。默认失败关闭：未处理的权限请求让 attempt 失败。

### 校验者

`gate: reviewer` 节点在未配置校验者时失败关闭：`--verifier agent:reviewer` 或 `--verifier human:alice`（或 `HERD_VERIFIER`），且校验者必须不同于产生者。

### 隔离与威胁模型

`herdctl` 用 git worktree、计划写范围、capability manifest、启发式命令 guard 与封存证据约束工作，但**当前不实施 OS 隔离**：bwrap 探测仅供参考，agent 与 checks 都不会在 bwrap 内运行。Checks 使用白名单环境变量，但保留 `HOME`/`PATH`，并以守护进程用户身份拥有完整文件系统权限。请把计划和 agent 当作可信本地代码；需要硬隔离时使用独立用户或 OS 沙箱。范围校验会在 checks 前后各做一次快照，因此 checks 写入的文件同样受 write_scope 约束。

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
| `HERD_CHECK_TIMEOUT_MS` | 单个 check 超时毫秒数（默认 600000；正整数） |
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

保留策略：事件永久保留，产物在被引用期间保留。`herdctl gc [--dry-run]` 删除超过 30 天的终结 worktree（脏 worktree 跳过）与超过 90 天的证据；可用 `--worktree-days` 与 `--log-days` 覆盖窗口。attempt 分支保留给合并队列作为候选。`task cleanup <node>` 显式删除某个已结束 attempt 的 worktree。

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

新的编排者可以只跑一条命令，而不必先加载 skill：

```bash
herdctl instructions
herdctl instructions --json
```

它打印委派与演进原则、当前合并偏好与关键命令。只读，不调用模型，也不会创建偏好文件。

## 编排策略

编排者负责规划、路由、监控与校验，不写产品代码。实现作为计划节点由守护进程执行；进程内的 `task` 子代理只用于只读侦察、评审或很小的同步检查。固定重复流程留在 CLI（`prefs`、`ship`、`pages`、`instructions`）。编排者从不自改源码或策略。

用户用自然语言引导；报告结果（改了什么、什么能用、风险、选择、下一步），而不是实现细节。如果计划有风险或与证据矛盾，直接指出并给出具体替代；用户仍坚持时，执行而不再争论。把这一切当作要被度量与修订的默认值，而不是铁律。

短小可调整的版本见 [ORCHESTRATION.md](ORCHESTRATION.md)，内部结构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## Skill

仓库附带一个 omp skill，教编排者唯一存在的工作流。omp 在 `~/.omp/agent/skills` 发现用户 skill：

```bash
mkdir -p ~/.omp/agent/skills
ln -sfn "$PWD/skill/herdctl" ~/.omp/agent/skills/herdctl
omp render-system | grep herdctl
```

## 开发

```bash
bun install
bun test
bunx tsc --noEmit
bun run build
```

`bun test` 覆盖事件存储、调度器及其恢复路径、transport 与预算、校验与证据、策略与审批、合并队列、守护进程与 RPC、CLI，以及通过 scripted 执行器的双节点 dogfood。CI 在每次推送时运行 typecheck、测试与编译构建。

## 许可证

MIT。见 [LICENSE](LICENSE)。
