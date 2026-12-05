# GameBot

给 Agent 一双眼睛和一双手，用来**真机测试游戏**。

它不是把游戏逻辑接过来跑，而是像人一样：看屏幕、移动鼠标、点击、等一等、再看一眼。
区别在于它有精确的坐标还原、可复现的随机种子，以及一份会自动生成的缺陷报告。

## 能做什么

| 工具 | 作用 |
|---|---|
| `gamebot_windows` | 列出可接管的窗口，拿到准确标题 |
| `gamebot_attach` | 绑定一个游戏窗口，确认坐标原点和客户区尺寸 |
| `gamebot_observe` | 截图 + 按颜色识别目标，返回像素坐标和截图路径 |
| `gamebot_act` | 执行一次拟人化操作，返回画面变化百分比 |
| `gamebot_play` | 让确定性策略连续打若干步，不消耗模型调用 |

典型循环是 **observe → act → observe**：看一眼、动一下、再看一眼确认有没有反应。
`gamebot_act` 返回的 `changedPercent` 就是"这一下到底有没有生效"的证据。

## 为什么输入是"拟人"的

因为测试的价值来自**复现真人的手感**，不是复现脚本：

- 指针走**贝塞尔曲线**，不是直线，带最小 jerk 的加减速；
- 移动耗时按 **Fitts 定律** 随距离增长、随目标变大而缩短；
- 每次操作前有**对数正态分布**的反应延迟（人不会每次都是 300 ms）；
- 有 28% 概率**冲过头再修正**，有 0.6% 概率**点偏** 3–18px；
- 连续操作会**疲劳**，手抖放大、停顿变长。

这些不是装饰：它们决定了"这个按钮是不是太远"、"这个提示 400ms 内看不清"这类可用性结论。

## 安全边界

**默认 dry-run。** 安装完成后所有输入只写日志、不真正发出。确认要真跑时，在
`gamebot_attach` 里显式传 `dryRun: false`。

运行中还有三道刹车：

- `Ctrl+Alt+Q` 随时中止；
- 鼠标甩到屏幕左上角立即停止；
- 动作预算上限（`maxActions`，默认 2000）；
- 检测到人手抢走鼠标就退出，不和人抢控制权。

## 配置

在插件设置里可以改：

| 字段 | 说明 |
|---|---|
| `python` | 能 import `gamebot` 的 Python 解释器路径 |
| `cwd` | 包含 `gamebot` 包的工作目录 |
| `dryRun` | 默认 `true`；关掉才会真的发输入 |
| `human` | `casual` / `fast` / `careful` |
| `maxActions` | 单次会话的动作硬上限 |

**`python` 必须显式填绝对路径。** 这台机器（以及很多装过 Microsoft Store 版 Python 的机器）
上 `python` 指向一个 0 字节存根，调用即 ENOENT；`py` 能跑但通常没有 numpy 和 Pillow。
插件会按 `python` → `py` → `python3` 顺序探测，并且**用真实能力**判定（尝试
`import numpy, PIL, gamebot`），失败时把每个候选的拒绝原因写进错误信息。

如果你看到 `no Python interpreter can run the gamebot bridge`，把 `python` 指向一个装好了
numpy + Pillow 的解释器即可。DeepSeek Harness 自带的那个是可靠的：

```
C:\Users\<你>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe
```

`cwd` 指向 gamebot 包的**父目录**，即包含 `gamebot/` 文件夹的那一层。

## 稳定性

这个插件跑在 Harness 的宿主进程里，所以任何未捕获的异常都会带走**所有会话**，而不是
一个工具调用。0.1.1 修过一次这样的事故（启动子进程失败导致宿主退出），现在的约束是：

- 子进程一定有 `'error'` 监听器；
- 每个工具体都被 `guarded()` 包住，同步异常也转成 rejection；
- 可选字段用"省略"而不是 `undefined` 表达（Host 要求返回值为无损 JSON）。

回归用 `node tools/contract-check.mjs`，不需要桌面也不需要游戏。

## 接入一个新游戏

只写一个 JSON profile，不需要改代码：

```json
{
  "name": "my_game",
  "task": "从主菜单进入第一关，通关到出现结算界面为止。",
  "controls": "WASD 移动，鼠标左键攻击，ESC 暂停。",
  "hud": "左下角血条，右上角金币数。",
  "known_colors": { "goal": "green", "avoid": "red" },
  "reflex": { "menu_buttons": [ { "label": "PLAY", "x": 0.5, "y": 0.62 } ] }
}
```

把它作为 `profile` 传给 `gamebot_attach`：
`known_colors` 告诉策略什么能点、什么要躲；
`reflex.menu_buttons` 是画面里没有可识别颜色时的坐标兜底（按客户区比例）。

## 已知限制

- **独占全屏**（DirectX exclusive）可能截不到黑屏。用无边框窗口模式。
- 只有 `gamebot_play` 用确定性策略，它不读 HUD 数字，只按颜色行动；
  需要判断力时用 `gamebot_observe` + `gamebot_act` 自己看。
- 反作弊系统（EAC、BattlEye 等）会检测注入式输入。本插件面向**自有游戏、单机、
  内部测试环境**，不要用于线上多人游戏。
- 首次调用需要启动 Python 进程，约 1–2 秒；之后每次调用共享同一进程。
