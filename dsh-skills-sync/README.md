# dsh-skills-sync

把本地 DeepSeek Harness **用户技能**（`~/.dsh/skills/<skill>/SKILL.md`）和一个 GitHub
技能仓库做**双向同步**的 DSH 插件。

它解决两个方向的问题：

- **推** —— 本地新写/改过的技能上传到 GitHub 的 `MySkills` 仓库（默认目标）
- **拉** —— GitHub 上有、本机没有的技能，检查出来后同步到本地

全程调用你自己的 `git`，所以凭据、代理、镜像（比如 `gh-proxy.com`）的行为和你终端里
完全一致，插件不内置任何网络栈，也不保存 token。

## 四个工具

| 工具 | 作用 | 是否写入 |
|---|---|---|
| `skills_sync_status` | 逐技能比对本地与 GitHub：已同步 / 待推送 / 待拉取 / 两边都改过 | 只读 |
| `skills_sync_push` | 本地技能 → GitHub，自动提交 | 写远端仓库 |
| `skills_sync_pull` | GitHub 技能 → 本地第一个技能目录 | 写本地磁盘 |
| `skills_sync_doctor` | 诊断：git 是否可用、仓库/分支、缓存克隆与本地目录是否存在 | 只读 |

### 判定规则

每个技能目录整体算一个指纹（目录内所有文件的路径 + 内容，忽略 `__pycache__`、
`node_modules`、`.git`、`.venv` 等）。两侧内容一致即“已同步”，否则按上次同步基线判断：

| 情况 | 判定 |
|---|---|
| 只有本地有 | 待推送 |
| 只有 GitHub 有（或本地删掉了） | 待拉取 |
| 两边都有、内容不同、只有一边动过 | 自动判定为那一侧的动作 |
| 两边都动过，或本机从没同步过这一对 | **冲突**，不自动覆盖 |

冲突默认跳过并被报告；确实要一方覆盖时显式传 `force`：`push force=true` 让本地赢，
`pull force=true` 让 GitHub 赢。

### 安全边界

- `push` 永不删除仓库里的技能；它只新增/覆盖被选中的目录并提交。
- `pull` 整体替换本地目标目录（而不是合并），避免残留文件让下次比对变成假冲突。
- `skills_sync_status` 不写任何东西，远端克隆跑完即还原到 `origin/<branch>`。
- 本地技能目录里的 `__pycache__`、虚拟环境、`.git` 不会进仓库。

## 安装

```bash
# 在 DSH 的 Plugins 页面把本目录作为本地插件添加，或：
dsh plugin add "D:\DeepSeek Work\dsh-skills-sync"
```

安装后新开一个会话即可用；已在运行的会话可能需要重启才会列出新工具。

## 配置

默认值写在 `cordis.patch.yml` 的这一行里，按需改：

```yaml
- id: skills-sync
  name: dsh-skills-sync
  config:
    repoUrl: https://gh-proxy.com/https://github.com/Hub-yys/MySkills.git
    branch: main
    localRoots:
      - ~/.dsh/skills
    cacheDir: ~/.dsh/skills-sync
```

| 字段 | 含义 |
|---|---|
| `repoUrl` | 技能仓库地址，任何 git 能推的地址都行（含镜像/代理形式） |
| `branch` | 分支，默认 `main` |
| `localRoots` | 本地技能目录，按优先级排列；**第一个**是 pull 的落地目录 |
| `cacheDir` | 工作克隆与同步基线的位置，默认 `$DSH_HOME/skills-sync` |
| `commitMessage` | 提交信息模板，支持 `{summary}`（技能名列表）与 `{date}` |

`cacheDir/repo` 是仓库克隆（纯缓存，每次跑都会重置到 `origin/<branch>`）；
`cacheDir/state.json` 记录上次同步基线，冲突判定依赖它。

## 自测

```bash
node test/sync.test.mjs     # 23 项：空仓库首次推送、幂等、拉取、冲突、误删恢复
node test/live-status.mjs   # 对真实仓库跑一次只读 status
```

## 已知边界

- 技能在本地技能目录**下一层**（`<root>/<skill>/SKILL.md`），仓库根目录是同样的布局；
  更深层的分组目录不会被当成技能。
- 拉下来的技能要新会话才会出现在技能目录里。
- 只同步技能，不同步仓库根目录的 README 等其它文件。
