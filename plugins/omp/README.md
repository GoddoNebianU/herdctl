# @herdctl/omp-plugin

`herdctl` 的 omp 插件：注入编排策略，并可选用启发式写边界 guard。插件是
`herdctl` CLI 的薄封装，不复制 status / task / prefs / plan 的解析逻辑；
插件被关闭时 CLI 仍是唯一真相。

## 安装（开发期）

```sh
omp plugin link plugins/omp
omp plugin features @herdctl/omp-plugin --enable policy
omp plugin list
omp plugin features @herdctl/omp-plugin
```

`link` 只写 omp 的插件目录；插件本身不会修改你的全局 omp 配置或 herdctl
prefs。`link` 之后 features 可能全关，必须显式 `--enable policy` 打开策略注入；
`guard` 默认关，需要时再加
`omp plugin features @herdctl/omp-plugin --enable guard`。卸载：
`omp plugin uninstall @herdctl/omp-plugin`。

## Features

| feature | 默认 | 作用 |
|---|---|---|
| `policy` | 开 | `session_start` 注入一次紧凑块；每轮 `before_agent_start` 追加 ≤400 字的稳定策略 |
| `guard` | 关 | `tool_call` 启发式写边界；不是安全边界 |

feature 切换注意：omp 19.6 的 `--disable` 从空集合开始，会连带关掉默认开启的
feature。要么显式声明集合：

```sh
omp plugin features @herdctl/omp-plugin --set policy,guard
```

要么在第一次安装时用 spec 声明，例如 `@herdctl/omp-plugin[policy]`。

## 激活条件

`policy` feature 只在 herd 上下文中注入策略块：

- `HERD_AGENT_NAME` 存在（managed worker）；或
- 项目根向上存在 `.herd/` 标记、`plans/default.json`、`.herd/plan.json`；或
- `HERD_PLAN` 指向一个计划文件；或
- 当前目录在 prefs 的 `orchestration.roots` 之下。

`HERD_MODE=off` 关闭策略注入与 guard 写边界判断。

## 策略块

每个块都很小：写入根、worktree/repo、brief 路径、可派发节点、状态摘要与
偏好摘要。偏好只保留 `orchestration.` / `interaction.` / `games.` 命名空间，
跳过任何像密钥的键。没有 CLI 调用失败会抛出；失败只记录 debug 并跳过注入。

## guard

`guard` 是启发式防线，不是安全边界：`bash`/`eval`/`debug` 能绕过路径判断，
同 UID 能改任何自己拥有的文件。真正的隔离靠 worktree、独立用户或 OS 沙箱。
