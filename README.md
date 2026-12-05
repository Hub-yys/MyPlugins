# MyPlugins

DeepSeek Harness（DSH）插件集合。每个子目录是一个独立的 DSH bundle 包，
可以直接用 Plugins 页面的「Add plugin」或 `dsh plugin add <目录>` 安装。

| 目录 | 包名 | 一句话 |
|---|---|---|
| [`dsh-skills-sync/`](dsh-skills-sync/) | `dsh-skills-sync` | 本地用户技能与 GitHub 技能仓库双向同步：推上去、拉下来、冲突只报告不覆盖 |

---

## dsh-skills-sync —— 技能双向同步

把 `~/.dsh/skills/<skill>/SKILL.md` 这类本地用户技能和一个 GitHub 技能仓库
（默认 `MySkills`）对齐，注册四个宿主工具：

| 工具 | 作用 | 写什么 |
|---|---|---|
| `skills_sync_status` | 逐技能比对：已同步 / 待推送 / 待拉取 / 冲突 | 只读 |
| `skills_sync_push` | 本地技能 → GitHub，自动提交 | 远端仓库 |
| `skills_sync_pull` | GitHub 技能 → 本地第一个技能目录 | 本地磁盘 |
| `skills_sync_doctor` | 排查 git、仓库、缓存克隆、本地目录 | 只读 |

```bash
node dsh-skills-sync/test/sync.test.mjs     # 23 项自测，用临时 bare 仓库跑全流程
```

判定规则、安全边界与配置字段见 [插件 README](dsh-skills-sync/README.md)。

---

## 安装（任一方式）

```bash
# 方式一：DSH 内置插件管理
dsh plugin add "D:\DeepSeek Work\MyPlugins\dsh-skills-sync"

# 方式二：在 DSH 的 Plugins 页面选择本地目录
```

安装后新开会话生效。配置写在插件行的 `config` 里（见各插件 README），
或用 profile 自己的 patch 层覆盖：

```yaml
- id: skills-sync
  config:
    repoUrl: https://github.com/<you>/MySkills.git
```

## 约定

- 每个插件自带 `package.json` 的 `dsh.bundle.patch`、`cordis.patch.yml`、
  `locale/` 与 `icon.svg`，装上即有正确的标题、描述和图标。
- 每个插件自带 `test/`，不依赖框架，`node` 直接跑。
- 零运行时依赖：只用 `node:*` 内置模块，第三方插件不能 import `@deepseek-ai/*`。
