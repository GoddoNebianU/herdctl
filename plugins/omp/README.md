# @herdctl/omp-plugin

`herdctl` 的 omp 插件：默认注入编排策略，提供只读/编排工具，可选写边界
guard 与结构化 idle 事件。插件是 `herdctl` CLI 的薄封装，不复制 status /
wait / send / prefs / plan 的解析逻辑；插件被关闭时 CLI 仍是唯一真相。

## 安装（开发期）

```sh
omp plugin link plugins/omp
omp plugin features @herdctl/omp-plugin --enable policy,tools,idle
omp plugin list
omp plugin features @herdctl/omp-plugin
```

`link` 只写 omp 的插件目录；插件本身不会修改你的全局 omp 配置或 herdctl
prefs。`link` 之后 features 可能全关，必须显式 `--enable` 打开
`policy,tools,idle`；`guard` 默认关，需要时再加
`omp plugin features @herdctl/omp-plugin --enable guard`。卸载：
`omp plugin uninstall @herdctl/omp-plugin`。

## Features

| feature | 默认 | 作用 |
|---|---|---|
| `policy` | 开 | `session_start` 注入一次紧凑块；每轮 `before_agent_start` 追加 ≤400 字的稳定策略 |
| `tools` | 开 | 注册 `herd_status` / `digest` / `tail` / `prefs` / `reflect` / `plan` / `next` / `spawn` / `send` / `wait` |
| `guard` | 关 | `tool_call` 启发式写边界；不是安全边界 |
| `idle` | 关 | `agent_end` 写 `~/.cache/herdctl/idle.jsonl`，并兼容旧 `idle.panes` |

feature 切换注意：omp 19.6 的 `--disable` 从空集合开始，会连带关掉默认开启的
feature。要么显式声明集合：

```sh
omp plugin features @herdctl/omp-plugin --set policy,tools,guard,idle
```

要么在第一次安装时用 spec 声明，例如 `@herdctl/omp-plugin[policy,tools]`。

## 激活条件

`tools` feature 打开后，`herd_*` 工具在任何会话默认注册且可用，不需要
herd 上下文。`policy` feature 只在 herd 上下文中注入策略块：

- `HERD_AGENT_NAME` 存在（managed worker）；或
- 项目根向上存在 `.herd/` 标记、`plans/default.json`、`.herd/plan.json`；或
- `HERD_PLAN` 指向一个计划文件；或
- 当前目录在 prefs 的 `orchestration.roots` 之下。

`HERD_MODE=off` 关闭策略注入与 guard 写入边界判断，工具仍然注册。

## 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `herd_status` | `agents?` | 每个 agent 一行；不返回原始 JSON |
| `herd_digest` | `agent?`, `lines?` 1..20, `files?` | 状态 + workspace + 近期活动 |
| `herd_tail` | `agent`, `lines?` 1..80, `grep?` | 没有 `grep` 时必须显式给 `lines`；默认 40 行 |
| `herd_prefs` | `key?` | 只读；`key` 存在时等价 `prefs get` |
| `herd_reflect` | `agents?` | 只读成本/上下文/hook 报告 |
| `herd_plan` | `node?`, `file?` | 计划摘要，或单节点契约 |
| `herd_next` | `file?` | ready 节点（id/title/role/gate/worktree/needs） |
| `herd_spawn` | `name`, `repo?`, `briefText?`/`briefPath?`, `role`, `base?`, `model?`, `group?` | brief 强制落盘；CLI 缺少 P1 flag 时返回 `{ok:false,code:"unimplemented",missing:[...]}` |
| `herd_send` | `agent`, `text`, `wait?`, `queue?`, `timeoutSeconds?` | 默认 `--wait`；只有 `queue:true` 才加 `--force` |
| `herd_wait` | `agents?`, `timeoutSeconds?` 1..600, `settle?` 1..5 | 超时返回 `{ok:true,timedOut:true,states:[...]}`，不抛错 |

约定：

- 失败返回 `{ok:false, code, stderr}`，stdout/stderr 截断，不把整屏塞回上下文。
- 不注册 `ship` / `pages` / `hook` / `watch`；这些留在 CLI。
- 所有输出有字节上限（2–8 KiB），超出截断。

## 环境变量

| 变量 | 用途 |
|---|---|
| `HERD_AGENT_NAME` / `HERD_ROLE` | 会话身份；激活 managed 行为 |
| `HERD_MODE` | `off` / `observe` / `enforce`；`off` 全关 |
| `HERD_WRITE_ROOTS` | 冒号分隔的写根；**设置但为空表示只读**；未设置时用 `HERD_WORKTREE` 或 cwd |
| `HERD_READONLY=1` | guard 拒绝 write/edit/ast_edit，以及明显的 bash 写入 |
| `HERD_WORKTREE` / `HERD_REPO_ROOT` / `HERD_BRIEF` | 注入策略块和 spawn |
| `HERD_STATE_DIR` | 覆盖 brief 落盘目录（默认 `~/.local/state/herdctl`） |
| `HERD_ORCH_DIR` | 覆盖 `STATUS.md` 所在目录（默认 `~/.local/share/herdctl/orchestration`） |
| `HERD_IDLE_LOG` | 结构化 idle JSONL 路径 |
| `HERDCTL_SPOOL` | 旧 `notify --hook` pane spool 路径 |
| `HERDCTL_BIN` | herdctl 可执行文件；默认 `herdctl` |

## guard 的诚实说明

guard 默认关闭，打开后也只是启发式：

- 能拦住 `write`/`edit`/`ast_edit` 的明显越界路径，以及 `bash` 的
  `>`/`>>`、`tee`、`sed -i`、`rm/cp/mv/...`、`git -C <outside>`、
  `find -delete` 等明显写入。
- `sh -c`、`bun -e`、`python -c`、包脚本、符号链接、`--no-extensions`、
  `omp plugin disable` 都能绕过。
- 这不是安全边界。真正隔离靠 worktree、独立用户/权限、只读挂载或 bwrap。

## 验证

```sh
bun test plugins/omp
bunx tsc --noEmit -p plugins/omp
omp plugin link plugins/omp
omp plugin list
omp -p "call herd_status"
```

`omp plugin link` 会写用户级插件目录；CI/临时环境请用临时 `HOME` 或
`PI_CODING_AGENT_DIR`。
