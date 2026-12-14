# herdctl

[English](README.md) | [简体中文](README.zh-CN.md)

![ci](https://github.com/GoddoNebianU/herdctl/actions/workflows/ci.yml/badge.svg)

为运行在 tmux 中的 [omp](https://omp.sh) agent 提供省 token 的编排。

`herdctl` 让一个 agent 监督多个长期运行的 omp 会话，而无需把整个终端窗格倒进上下文。它从窗格标题读取忙碌/空闲状态，只读末尾几行页脚来获取模型、上下文和费用。一次 `status` 调用每个 agent 一行；`digest` 只在你要求时才补上最近活动和 workspace 状态。

```text
$ herdctl status
AGENT     STATE  TIME  CTX    COST   DIR                TASK
hcr       busy   14m   8.0%   $0.05  hill-climb-racing  🏎️ CLIMB: Build playable Hill Climb Racing
bunny     busy   14m   9.8%   $0.07  bunny-shooter      🐰 BUNNY: Build bunny shooter game
planewar  busy   14m   6.7%   $0.04  plane-war          ✈️ PLANE: Build plane war shmup
pvz       idle   15m   12.8%  $0.08  plants-vs-zombies  🧟 PVZ: Build Plants vs. Zombies
```

没有守护进程、没有 API 调用、没有会话数据库。它只是在 `tmux list-panes`、带小行数预算的 `tmux capture-pane` 和 `tmux send-keys` 之上的一层薄而可审计的封装。

## 为什么

当你并行运行四个或更多编码 agent 时，昂贵的部分不是启动它们，而是查看它们。原始的 `tmux capture-pane` 可能是数百行 TUI 装饰和过期输出。每隔几分钟对每个 agent 都这么做，会烧掉上下文，还掩盖了你唯一需要的信号：它还在干活吗，它停下来了吗，它最后做的事是什么？

`herdctl` 把这一切压缩成每个 agent 几百字节：

- `status --porcelain`，用于轮询循环。
- agent 转为空闲时用 `digest`。
- 只在看起来出问题时用 `tail --grep`。
- 用 `send --wait` 操控它，并恰好阻塞一轮。
- 用 `watch` 输出状态迁移，而不是屏幕内容。

## 工作原理

omp 会在它的 tmux 窗格上画一个小小的状态标题：

| 窗格标题 | 含义 |
| --- | --- |
| `π > 🐰 BUNNY: ...` | 空闲，等待输入 |
| `π ⠇ 🐰 BUNNY: ...` | 忙碌，正在工作 |

其余信息在页脚里：

```text
⠙ 2s · ◒ DeepSeek V4.1 Flash 1017 · 🗑 omp-probe · ◫ 1.4%/1M ⟲ · $0.00
```

`herdctl` 把任何 Braille 旋转帧识别为忙碌，把 `π >` 视为空闲，并从页脚解析已用时间、上下文百分比、模型和费用。如果 omp 改了界面，状态会降级为 `unknown`；其余的一律不猜。

## 安装

需要 Bun 1.2+ 和 tmux。omp 对 CLI 本身是可选的，但状态解析器针对的是它的 TUI。

```bash
git clone https://github.com/GoddoNebianU/herdctl.git
cd herdctl
bun install
bun link          # 把 herdctl 放到 PATH 上
herdctl doctor
```

或者构建一个独立二进制：

```bash
bun run build
./dist/herdctl doctor
```

## 快速开始

```bash
# 现在在跑什么？
herdctl status
herdctl status --porcelain          # 适合管道，无表头
herdctl status games                # "games" 会话中的所有窗口

# 空闲的 agent 刚刚做了什么？
herdctl digest hcr --lines 2

# 只看失败
herdctl tail hcr -n 60 --grep 'error|failed|ENOENT'

# 发送纠正，并等待这一轮结束
herdctl send hcr "Build fails on the wheel constraint. Fix it and run bun run build." --wait

# 阻塞直到四个都空闲（或 10 分钟）
herdctl wait hcr bunny planewar pvz --timeout 600

# 廉价监视：只打印状态迁移
herdctl watch --interval 5 --jsonl /tmp/herd.jsonl

# 事件驱动：安装一次 tmux 空闲标题钩子，然后消费它
herdctl hook install
herdctl notify hcr bunny planewar pvz --hook --to "$TMUX_PANE" --debounce 8

# 回退到轮询（无钩子）
herdctl notify hcr bunny planewar pvz --to "$TMUX_PANE" --debounce 8

# 或者运行任意钩子；消息从 stdin 和 HERDCTL_MESSAGE 到达
herdctl notify hcr bunny --exec 'notify-send herdctl "$HERDCTL_MESSAGE"'

# 发布完成的项目（先 dry-run）
herdctl ship ../my-project --repo my-project --description "One line" --dry-run
herdctl ship ../my-project --repo my-project --description "One line"

# 只读的费用、钩子、通知与发布快照
herdctl reflect

# 添加 GitHub Pages 部署（先 dry-run）
herdctl pages ../my-project --repo my-project --dry-run
herdctl pages ../my-project --repo my-project

# 持久偏好与全新编排器的引导
herdctl prefs list
herdctl instructions
```

### 启动

```bash
herdctl spawn hcr \
  --dir ../hill-climb-racing \
  --brief BRIEF.md \
  --group games

herdctl spawn pvz \
  --dir ../plants-vs-zombies \
  --brief BRIEF.md \
  --group games \
  --model deepseek-chat
```

`--brief` 会发送一段紧凑提示，让 omp 去读取并执行该文件，这样 brief 留在磁盘上，而不是进入父 agent 的上下文。`--group` 把窗口加到已有的 tmux 会话（不存在则创建）。不带 `--group` 时，会创建一个以 agent 命名的新会话。

### 一次性 worker 与会话回收

交互式会话是默认形态，永远不会自行关闭。委派的一次性任务应使用 `--ephemeral`：

```bash
herdctl spawn worker --dir ../project --brief BRIEF.md \
  --hook "$PWD/hooks/herdctl-idle.ts" --ephemeral
```

ephemeral spawn 会注入 `HERD_AUTO_EXIT=1` 和 `HERD_AGENT_NAME`，并在
`${HERD_STATE_DIR:-...}/sessions/<name>.json` 写入标记。空闲钩子看到终止态
`agent_end` 后删除标记，并在 100 ms 后退出 omp。该会话以单条命令启动，因此
tmux 会自动移除它，不留下 idle 窗格。`--ephemeral` 不能与 `--group` 组合。

对已存在或手动启动的会话：

```bash
herdctl reap --dry-run                 # 会关闭哪些？
herdctl reap --idle-minutes 30         # 关闭空闲 30 分钟以上的会话
herdctl reap --keep hcr,pvz            # 永不触碰这些
herdctl reap --json
```

`reap` 只关闭 omp 窗格空闲时间达到阈值、且只有一个窗口的会话。它永不关闭当前
会话，跳过 `--keep` 名称和多窗口会话（后者会带走无关 agent），单个
`kill-session` 失败也不会中断其余操作。编排器必须使用 `spawn --ephemeral`
（或默认使用它的 `herdctl task run`），不能依赖有人记得执行 `reap`。

## 命令

| 命令 | 用途 |
| --- | --- |
| `status`, `ls` | 每个 agent 一行紧凑输出。`--json`、`--porcelain`、`--wide`。 |
| `digest` | 状态、workspace 文件数、最新文件、最近 N 行、错误/提示。 |
| `tail` | 干净的最新输出。`--raw`、`--grep`、`--footer`、`-n`。 |
| `send` | 粘贴文本并按 Enter，带忙碌/审批保护。`--force`、`--file`、`--wait`。 |
| `wait` | 阻塞直到每个选中的 agent 空闲、忙碌或匹配某个正则。 |
| `watch` | 只打印状态迁移；可选 JSONL 日志。 |
| `notify` | 批量处理空闲迁移，把紧凑通知注入空闲目标窗格，或运行钩子。 |
| `hook` | 安装/查看/卸载 tmux `pane-title-changed` 空闲钩子。 |
| `spawn` | 在新的 tmux 会话或窗口中分离启动 omp。`--hook` 加载一个 omp 钩子；`--ephemeral` 在最后一轮后自行关闭。 |
| `reap` | 关闭空闲的单窗口 omp 会话。`--dry-run`、`--idle-minutes`、`--keep`、`--json`；永不关闭当前会话。 |
| `ship` | 发布项目：补齐 LICENSE/README/.gitignore，git init/commit，GitHub create/push。 |
| `pages` | 添加/提交/推送 `.github/workflows/pages.yml`，并以 `build_type=workflow` 启用 Pages。 |
| `reflect` | 只读的费用、钩子/spool、通知与发布报告，附有基于证据的建议。 |
| `prefs` | 列出/读取/设置/删除/编辑持久偏好；写入是原子的。 |
| `instructions` | 只读的全新会话引导：原则、偏好、关键命令。 |
| `plan` | 校验任务计划或打印依赖图。 |
| `task` | 计划就绪状态，以及 `run`、`verify`、`report`、`mark`、`logs`、`status`。 |
| `up`、`down` | 启动/停止 v2 守护进程（Unix socket JSON-RPC）。 |
| `run` | 托管计划执行：默认 v2 内嵌 host，`--engine v1`/`HERD_ENGINE=v1` 回退 v1。 |
| `doctor` | 检查 tmux/omp/bun，统计活跃 agent 与 idle 会话，并提示 `reap`。`--invariants` 失败即停校验事件库；`--dual-run` 在临时库中对比 v1 状态与 v2 投影。 |
| `db` | `import` 把 v1 状态写入事件库，`export` 导出 v1 形状用于回滚。 |
| `stats` | 按类型/项目/任务统计事件数、追加速率、数据库/WAL/日志大小、保留策略与投影漂移。`--apply-caps` 限制外部日志；事件永不删除。 |
| `approve` | 人工审批，签发绑定任务/尝试/动作/范围/身份的一次性 token；只打印一次，日志只存摘要。 |
| `audit` | 查询 v2 安全事件：能力授予/拒绝、审批、guard 阻断、范围越界、沙箱评估与密钥访问。 |

### 托管执行（默认 v2）

`herdctl run` 与 `herdctl task run` 默认走 v2：SQLite 事件日志、带 fencing 的
租约与 attempt worktree、omp RPC 传输、受控 checks、封装证据、内容寻址
artifacts 以及 gate。`HERD_ENGINE=v1`（或 `--engine v1`）是保留一个版本的
回退路径。

```bash
herdctl run --file plan.json --max-parallel 2
herdctl doctor --dual-run --file plan.json --state state/plan.json
herdctl db export --project demo --out state/demo.json   # 回滚
```

读命令（`task next/list/show/status/logs`）默认仍读 v1；设置
`HERD_ENGINE=v2` 后从 `herdctl up` 的守护进程读投影。`task verify/report/mark`
仍写 v1，在 v2 下拒绝（改用 `task.verify` RPC 或 `herdctl approve`）。旧 tmux
命令（`spawn/status/wait/notify/reap`）不变。状态位于
`<state root>/events.db`、`evidence/`、`artifacts/`、`runs/`；中途 kill 后重启
会恢复，且不会重复完成终态任务。详见
`docs/ORCHESTRATION-V2-CUTOVER.md`。

### 任务计划

`plan` 校验 JSON 任务图，`task` 报告就绪状态；从 P1 起同一个图也可以直接执行：

```bash
herdctl plan validate --file examples/plan.json
herdctl task next --file examples/plan.json
herdctl task run --file examples/plan.json --dry-run   # 只打印下一步动作
herdctl task run --file examples/plan.json             # worktree、spawn、checks、状态
herdctl task status --file examples/plan.json

# 两个节点、秒级 checks：produce 写 demo/a.txt，consume 依赖它
herdctl task run --file examples/two-node-plan.json --dry-run
```

默认 v2 下，`task run` 注册计划，为每个节点创建 attempt worktree，启动
`omp --mode rpc` 并发送 brief，等传输层 settle 后运行 `checks`、封装
`artifacts` 证据、校验写入范围并应用 gate；只有绿色 auto gate 或显式审批才会
把节点标为 `done`。`--max-parallel N` 是租约上限，`--max-queue N` 限制排队；
非法宽度直接拒绝，不做静默截断。`--executor scripted|none` 仅供诊断与测试。

`HERD_ENGINE=v1` 时保持旧 runner：创建/复用 worktree，在
`hctl-<project>-<node>` tmux 会话启动 omp，等待空闲，运行 checks/artifacts，
通过后标 `done`。`task verify`、`task mark`（越过红色 checks 需 `--force`）与
`task report` 是 v1 写路径。v1 状态、锁与证据位于 `state/`、`locks/`、`runs/`；
v2 使用 `events.db`、`evidence/`、`artifacts/`、`runs/`。退出码：0 成功，
1 用法/校验错误，2 有节点失败，3 阻塞/锁/未收敛。`--reset-state` 丢弃 v1 状态。

旧 runner 启动的节点是一次性会话（`HERD_AUTO_EXIT=1`，并在
`state-root/sessions/` 写 marker），`done`、`failed`、`blocked` 或
`max_minutes` 超时后由 runner 关闭并删除 marker。`reap` 只兜底手工启动或旧
版本留下的会话。

### 选择器

agent 可以用以下任意方式指定：

- tmux 会话名：`hcr`
- `session:window`：`games:2`
- 窗格 id：`%12`
- 窗口名
- 目录 basename：`hill-climb-racing`
- 任务标题的子串

不带选择器时，`herdctl` 列出所有 omp 窗格并对链接窗口去重（同一个窗格在组会话和独立会话中各显示一次，只计一次）。

## 发布项目

`ship` 是固定的发布流程，这样编排器就不必在提示里手写 license、README 或 git 杂务：

```bash
herdctl ship ../my-project --repo my-project --description "One line" --dry-run
herdctl ship ../my-project --repo my-project --description "One line"
```

它只补缺失的文件：一份 MIT `LICENSE`（2026，所有者）、一份最小 README 脚手架，以及一个覆盖 `node_modules`、`dist`、`.DS_Store`、`.antislop-pixel` 和 `.herd` 的 `.gitignore`。已有文件绝不覆盖。随后在需要时以 `main` 初始化 git，暂存并提交改动，并在 GitHub 上创建或推送 `OWNER/NAME`。

- `--no-push` 在本地提交后停止；不会联系 `gh`。
- `--dry-run` 打印计划，不做任何文件系统、git 或网络改动。
- `--json` 返回 `{dir, repo, license, readme, gitignore, gitInit, commit,
  pushed, url}`。
- `--force` 替换冲突的 `origin`，推送时使用 `--force-with-lease`。
- 不带 `--dry-run` 或 `--no-push` 时，`gh` 必须已安装并完成认证。

## 部署到 GitHub Pages

`pages` 是固定的部署流程。它为 Bun + Vite 项目写出
`.github/workflows/pages.yml`，提交并推送，然后通过 `gh api` 以
`build_type=workflow` 启用 Pages：

```bash
herdctl pages ../my-project --repo my-project --dry-run
herdctl pages ../my-project --repo my-project
```

工作流依次运行 checkout、setup-bun、`bun install --frozen-lockfile`、
`bun run build`、`touch dist/.nojekyll`、`configure-pages`、带 `path: dist`
的 `upload-pages-artifact` 以及 `deploy-pages`。它在推送到 `main` 和
`workflow_dispatch` 时触发，权限为 `contents: read`、`pages: write`、
`id-token: write`，并有一个 `pages` 并发组。

- 已存在的工作流除非加了 `--force` 否则保持不动；结果报告 `exists` 或
  `skipped`。
- `--dry-run` 不做任何文件系统、git 或网络改动。
- `--no-push` 在本地提交，跳过推送和 Pages API。
- 当 `vite.config.*` 没有相对 `base` 时，`pages` 会给出警告；项目页面需要
  `base: './'`。它绝不编辑 Vite 配置或任何游戏代码。
- 该目录必须是带有 `origin` 远端的 git 仓库。

## 偏好

`prefs` 是位于
`${XDG_CONFIG_HOME:-$HOME/.config}/herdctl/preferences.json` 的持久策略存储：

```bash
herdctl prefs list
herdctl prefs get games.pages.base
herdctl prefs set games.readme.translations '["zh-CN","ja"]'
herdctl prefs unset games.deploy
herdctl prefs edit
```

默认值合并在用户文件之下，`list` 报告每个值的来源（`default` 或 `file`）以及路径。首次使用时，文件会以这些默认值创建：

```text
games.ui.defaultLanguage = "en"
games.ui.languageToggle = true
games.readme.defaultLanguage = "en"
games.readme.translations = ["zh-CN"]
games.readme.chineseFile = "README.zh-CN.md"
games.deploy = "github-pages"
games.pages.base = "relative"
```

`set` 解析 JSON 标量、数组、布尔值和对象；裸文本按字符串存储。`unset` 删除用户覆盖，重新显示默认值。写入是原子的，父目录会被创建，未知键会保留。`--json` 返回机器可读结果，`--path PATH`（或 `HERDCTL_PREFERENCES_PATH`）可为测试或替代配置覆盖该文件。`prefs edit` 打开 `$EDITOR`/`$VISUAL`，两者都未设置时打印路径。

## 引导全新会话

新的编排器可以只运行一条命令，而不必先加载 skill：

```bash
herdctl instructions
herdctl instructions --json
```

它打印一份紧凑的委派/演化原则列表、当前合并后的偏好，以及关键命令（`status`、`digest`、`send`、`wait`、`notify --hook`、`ship`、`pages`、`reflect`、`prefs`）。它是只读的，不调用模型，也从不创建偏好文件。

## 反思与演化

`herdctl reflect` 是只读的运行快照。它从不调用模型，也从不修改任何东西：

```bash
herdctl reflect
herdctl reflect hcr --json
```

它报告每个 agent 的费用、上下文和已用时间；重复的链接窗格或共享同一目录的 agent；标题钩子与 spool 的健康状况；来自 `/tmp/herd-game-idle.jsonl` 的最近通知事件；以及每个 agent 目录的发布就绪情况（缺 LICENSE/README、不是 git 仓库、没有 origin）。建议只在证据存在时出现，例如缺少钩子，或一个空闲 agent 仍占用 20% 上下文。

用它来驱动 [ORCHESTRATION.md](ORCHESTRATION.md) 中的演化循环：观察、反思成本与效果、提出一项改进、取得用户批准、委派修改并验证。

## 编排策略

编排器负责路由、规划、监控和验证。实现运行在由 tmux 承载、加载了空闲钩子的具名 omp 会话里；进程内的 `task` 子 agent 只用于只读侦察、评审或很小的同步检查。固定的重复流程留在 CLI 里（`prefs`、`ship`、`pages`、`reflect`、`instructions`）。编排器从不自行修改源码或策略。

用户用自然语言引导；报告结果（改了什么、什么能用、风险、取舍、下一步），而不是实现细节。偏好和引导细节属于内部机制，只在被问到时才说明。如果计划有风险或与证据矛盾，坦率地提出质疑并给出替代方案；如果用户仍然选择，就照做，不再争论。把这一切视为需要度量和修订的默认值，而不是僵化的法则。

简短、可调整的版本见 [ORCHESTRATION.md](ORCHESTRATION.md)。

## 空闲通知

`notify` 把空闲迁移变成一条消息，而无需父进程自己轮询：

```bash
# 每个 tmux server 一次
herdctl hook install

herdctl notify hcr bunny planewar pvz --hook --to "$TMUX_PANE" --debounce 8 \
  --jsonl /tmp/herd.jsonl
```

- `--to` 必须解析到一个 omp 窗格。当子 agent 转为空闲时，`notify` 会先把空闲事件按 `--debounce` 秒聚批，再等目标空闲后才输入。它绝不注入到忙碌的一轮中。
- `--hook` 消费 tmux `pane-title-changed` spool。该钩子仅在 omp 标题变为空闲（`π >`）时追加窗格 id，因此忙碌的旋转帧不会生成进程。它对已经在运行的 agent 有效；无需重启 omp 或重载扩展。
- 不带 `--hook` 时，`notify` 回退为每隔 `--interval` 秒轮询子窗格标题。
- `--initial` 还会报告监视器启动时已经空闲的子 agent。
- `--once` 在首次通知后退出，适合脚本。
- `--dry-run` 打印消息但不发送。
- `--exec CMD` 运行 shell 钩子，而不是向 tmux 输入。消息在 stdin 和 `HERDCTL_MESSAGE` 中；agent 名在 `HERDCTL_AGENTS` 中。

### tmux 标题钩子

```bash
herdctl hook install       # 备份先前的 pane-title-changed 钩子
herdctl hook status
herdctl hook uninstall     # 若存在则恢复先前的钩子
```

生成的钩子是：

```text
if-shell -F "#{m:*π >*,#{pane_title}}" "run-shell -b \"sh .../on-idle-title.sh #{hook_pane}\""
```

`if-shell` 以极低开销过滤每个旋转帧；只有空闲标题才会生成脚本。事件 spool 默认在 `~/.cache/herdctl/idle.panes`；在 `hook install` 和 `notify` 中要一致地传入 `--spool PATH`。

### omp agent_end 钩子（用于新会话）

对于用 `--hook` 启动、或被复制到 `~/.omp/agent/hooks/post/` 的会话，本仓库还附带一个 omp 钩子：

```bash
herdctl spawn hcr --dir ../hill-climb-racing --brief BRIEF.md \
  --hook "$PWD/hooks/herdctl-idle.ts"
```

它仅在终止态 `agent_end` 时发出事件（`willContinue` 和 `awaitingAsyncWork` 会被忽略），并把 `TMUX_PANE` 追加到同一个 spool。这是无头或非 tmux 标题环境下的选项。对于已在运行的 agent，优先使用 tmux 标题钩子。

桌面钩子示例：

```bash
herdctl notify hcr bunny --exec 'notify-send "herdctl" "$HERDCTL_MESSAGE"'
```

通知有意做得很小：一个表头、每个 agent 一行，以及最后一行活动。唤醒后运行 `herdctl digest <name>` 查看详情。

## 退出码

| 代码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 用法或运行时错误 |
| 2 | `wait` 超时 |
| 3 | 因 agent 忙碌或等待审批而拒绝发送 |

## JSON 与脚本

`status --json` 返回完整的 agent 数组：

```json
[
  {
    "name": "hcr",
    "state": "busy",
    "target": "%12",
    "dir": "/home/me/Code/hill-climb-racing",
    "task": "🏎️ CLIMB: Build playable Hill Climb Racing",
    "elapsed": "14m",
    "contextPct": 8.0,
    "contextWindow": "1M",
    "costUsd": 0.05,
    "model": "DeepSeek V4.1 Flash 1017",
    "lastLine": "⎋ Running bun run build"
  }
]
```

轮询循环优先使用 `--porcelain`：

```bash
herdctl status --porcelain | while IFS='|' read -r name state time ctx cost dir task; do
  [ "$state" = idle ] && echo "$name finished: $task"
done
```

`watch --jsonl FILE` 每次状态迁移追加一个 JSON 对象。这是在没有守护进程的情况下长期保留审计轨迹的最廉价方式。

## 技能（Skill）

仓库附带一个 omp skill，教编排器何时使用每条命令。omp 19.x 在 `~/.omp/agent/skills` 发现用户 skill：

```bash
mkdir -p ~/.omp/agent/skills
ln -sfn "$PWD/skill/herdctl" ~/.omp/agent/skills/herdctl
omp render-system | grep herdctl
```

该 skill 强调：轮询用 `status --porcelain`，状态迁移时用 `digest`，失败用 `tail --grep`，单轮操控用 `send --wait`，持久设置用 `prefs`，部署用 `pages`，以及当新会话未加载 skill 时用 `instructions`。

## 设计说明

- **每次调用一个信号。** `status` 读取标题加末尾 18 行，每个 agent 返回一行。`digest` 按需调用。
- **不直接控制进程。** 它从不发送信号。`send` 向 omp 输入框键入文本，完全像人在键盘前操作。`tmux` 仍然是监督者。
- **审批保护。** 当窗格显示 Allow/Deny 菜单或 y/n 提示时，`send` 会拒绝，以免编排器把提示输入到确认对话框里。`--force` 可以覆盖。
- **链接窗格。** tmux 组会话会把同一个窗格显示两次。`status` 按 pid 去重，并优先独立会话。
- **事件来源。** tmux 标题钩子是对 `pane-title-changed` 的守卫：`if-shell` 匹配 `π >`，只有匹配时才生成 spool 写入进程。omp `agent_end` 钩子则是会话以 `--hook` 启动时的原生事件替代方案。两者由同一个消费者读取。
- **TUI 变化。** 解析器刻意做得很小。如果页脚形状变化，未知字段会变成 `undefined`；`doctor` 仍然可用。
- **代码中的固定流程。** `ship` 负责重复的仓库杂务，这样编排器不必花上下文重写 license 或 git 命令。
- **只读反思。** `reflect` 读取费用、钩子、通知和发布状态，不调用模型也不做修改；建议必须有观测到的证据。
- **持久偏好。** `prefs` 把用户文件合并到默认值之上，报告来源，保留未知键，并原子写入。
- **固定部署流程。** `pages` 负责 Pages YAML、commit/push 和 `build_type=workflow` API 调用；它绝不编辑游戏代码。
- **一条命令引导。** `instructions` 是只读的，为全新编排器给出原则、偏好和关键命令，无需加载 skill。

## 开发

```bash
bun install
bun test
bunx tsc --noEmit
bun run build
```

测试套件覆盖标题/页脚解析、TUI 清理、参数解析、shell 引用、workspace 检查、ship 模板与本地 git 流程、reflect 启发式、偏好合并/来源/原子写入行为、Pages 工作流保留与 dry-run 行为，以及 instructions 引导。实机检查使用一次性 tmux 会话，向 omp 发送一个单词的提示。CI 在每次 push 时运行类型检查、测试和编译构建。

## 许可证

MIT。见 [LICENSE](LICENSE)。
