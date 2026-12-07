# dsh-skills-sync

把本机和一个 GitHub 仓库对齐的 DSH 插件。它管两件不同的事，方向刻意不同：

| 半边 | 方向 | 默认仓库 |
|---|---|---|
| **技能** | 双向：推 + 拉 | `MySkills` |
| **插件** | **单向：只推，绝不拉** | `MyPlugins` |

全程调用你自己的 `git`，所以凭据、代理、镜像（比如 `gh-proxy.com`）的行为和你终端里
完全一致 —— 插件不内置网络栈，也不保存任何 token。

## 六个工具

### 技能（双向）

| 工具 | 作用 | 写什么 |
|---|---|---|
| `skills_sync_status` | 逐技能比对：已同步 / 待推送 / 待拉取 / 两边都改过 | 只读 |
| `skills_sync_push` | 本地技能 → GitHub | 远端仓库 |
| `skills_sync_pull` | GitHub 技能 → 本地第一个技能目录 | 本地磁盘 |

### 插件（单向）

| 工具 | 作用 | 写什么 |
|---|---|---|
| `plugins_sync_status` | 逐插件比对：待发布 / 已同步 / 冲突 / 仅远端存在 | 只读 |
| `plugins_sync_push` | 本地插件项目 → MyPlugins | 远端仓库 |
| `skills_sync_doctor` | 两边一起诊断 | 只读 |

**插件的单向性是硬约束**：`plugins_sync_push` 里没有任何把文件写到本地插件目录的代码
路径。远端的插件本机没有，会被列出来但**不会**被拉下来 —— 否则你删掉的项目会被定时器
悄悄塞回来。

## 判定规则

### 技能：目录整体当指纹

每个技能目录算一个指纹（目录内所有文件的路径 + 内容，忽略 `__pycache__`、
`node_modules`、`.git`、`.venv`）。两侧一致即“已同步”，否则按上次同步基线判断：

| 情况 | 判定 |
|---|---|
| 只有本地有 | 待推送 |
| 只有 GitHub 有（或本地删掉了） | 待拉取 |
| 两边都有、内容不同、只有一边动过 | 自动判定为那一侧的动作 |
| 两边都动过 | **冲突**，不自动覆盖 |

### 插件：本地是源

单向发布时本地就是权威，所以“没发布过”不等于“冲突”：

| 情况 | 判定 |
|---|---|
| 只有本地有 | 待发布 |
| 两边都有、内容不同、**从没从本机发布过** | 待发布（首次发布） |
| 两边都有、内容不同、GitHub 仍等于上次发布的版本 | 待发布（本地动了） |
| 两边都有、内容不同、GitHub 自上次发布后变过 | **冲突**，跳过 |
| 只有 GitHub 有 | 仅记录，**不动本地** |
| 文件在 `pluginSettleSeconds`（默认 30 秒）内刚被改过 | **等待稳定**，本轮不发 |

最后一条是为了防止两种失控：编辑器里存了一半的文件被自动推上去，以及某个正在运行的
进程反复改写自己的文件导致每一轮都产生提交（本机的 `dsh-gamebot-plugin` 就会这样）。
显式点名 `plugins_sync_push names=["x"]` 可以跳过这个等待。

冲突要覆盖得显式传 `force`。

## 安全边界

- **两边都不会删除远端内容**。本地删掉的插件会留在仓库里，要移除得去 GitHub 上删。
- **凭证类文件永不发布**：`.env`、`.npmrc`、`.netrc`、`*.pem`、`*.key` 等即便作者忘了
  `.gitignore` 也不会进仓库，且会在 `plugins_sync_status` 里点名报告，不会静默丢弃。
- `status` 不写任何东西；远端克隆跑完即还原到 `origin/<branch>`。
- `pull` 整体替换本地目标目录（而非合并），避免残留文件让下次比对变成假冲突。
- 技能目录里的 `__pycache__`、虚拟环境、`.git` 不会进仓库。

## 自动同步

`autoSync.enabled: true` 时，**每次 DSH 启动后执行一次**，然后不再做任何事：

```yaml
autoSync:
  enabled: true           # 每次 DSH 启动同步一次
  plugins: true           # 启动时自动发布插件
  skills: false           # 启动时自动推送技能（默认关，拉取永不自动）
  startupDelaySeconds: 20 # 启动后延迟多久执行，避免和窗口绘制抢资源
```

没有循环定时器。仓库只在你改动东西时才会变，后台轮询只会白白干活。

它**只推不拉**，且从不用 `force`：不会在你没看着的时候覆盖别人的提交，也不会把你关掉
会话期间做的改动回退掉。失败只写一行日志，不打断任何东西。

> **注意启动同步的时机。** 启动时刚改过的文件若还在 `pluginSettleSeconds` 窗口内会被跳过，
> 并在 status 里标为"等待稳定"；由于启动同步每次进程只跑一次，这类项目要等到下次启动。
> 想让它们立即发布，显式调用 `plugins_sync_push names=["x"]` 会跳过等待。
## 安装

```bash
# 在 DSH 的 Plugins 页面把本目录作为本地插件添加，或：
dsh plugin add "D:\DeepSeek Work\MyPlugins\dsh-skills-sync"
```

安装后新开一个会话即可用。

## 配置

默认值在 `cordis.patch.yml` 的这一行里：

```yaml
- id: skills-sync
  name: dsh-skills-sync
  config:
    repoUrl: https://gh-proxy.com/https://github.com/Hub-yys/MySkills.git
    branch: main
    localRoots:
      - ~/.dsh/skills
    pluginRepoUrl: https://gh-proxy.com/https://github.com/Hub-yys/MyPlugins.git
    pluginBranch: main
    pluginRoots:
      - D:\DeepSeek Work
      - D:\DeepSeek Work\MyPlugins
    pluginPaths:
      - D:\DeepSeek Work\dsh-gamebot-plugin
    autoSync:
      enabled: true
      plugins: true
      skills: false
      startupDelaySeconds: 20
    pluginSettleSeconds: 30
    cacheDir: ~/.dsh/skills-sync
```

| 字段 | 含义 |
|---|---|
| `repoUrl` / `branch` | 技能仓库与分支 |
| `localRoots` | 本地技能目录，按优先级；**第一个**是 pull 的落地目录 |
| `pluginRepoUrl` / `pluginBranch` | 插件仓库与分支（缺省回落到 `repoUrl`） |
| `pluginRoots` | 搜索本地插件项目的目录 |
| `pluginPaths` | 额外的单个插件目录（可指向插件本身，也可指向一层容器目录） |
| `pluginSettleSeconds` | 文件改动后多久才允许自动发布，默认 30 |
| `autoSync.enabled` | 是否在每次启动时同步一次，默认 `true` |
| `autoSync.startupDelaySeconds` | 启动后延迟多久执行，默认 20 |
| `cacheDir` | 工作克隆与基线，默认 `$DSH_HOME/skills-sync`（两套克隆分开放） |

### 并发安全

启动同步与手动 `plugins_sync_push` 共用同一个工作克隆，因此两者串行执行。否则一个在
`git fetch` 时另一个正把克隆重置到 `origin/<branch>`，会丢提交或推送失败。这条有测试
覆盖（`concurrent callers`），并且确认过去掉锁该测试确实会失败。

**什么算“插件项目”**：目录下的 `package.json` 声明了 `dsh.bundle.patch`，且它指向的
patch 文件确实存在。这是 DSH 能安装一个目录的唯一可靠信号 —— 别的目录（技能、草稿、
普通 npm 包）一律不会被误传。

## 自测

```bash
node test/sync.test.mjs         # 23 项：技能双向（首次推送/幂等/拉取/冲突/误删恢复）
node test/plugin-sync.test.mjs  # 21 项：插件单向（识别/凭证过滤/首次发布/冲突/仅远端/等待稳定）
node test/live-status.mjs       # 对真实技能仓库跑一次只读 status
node test/live-plugins.mjs      # 对真实插件仓库跑一次只读 status
```

## 已知边界

- 技能在本地技能目录**下一层**（`<root>/<skill>/SKILL.md`），仓库根目录是同样的布局；
  更深层的分组目录不会被当成技能。
- 拉下来的技能要**新会话**才会出现在技能目录列表里。
- 只同步技能/插件本身，不同步仓库根目录的 README 等其它文件。
- 自动定时器随插件卸载/重载重置，不做持久化调度。
