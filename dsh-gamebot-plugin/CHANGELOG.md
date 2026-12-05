# 变更记录

## 0.1.1 —— 崩溃隔离修复

### 这个版本存在的唯一原因

上一版调用 `gamebot_windows`（第一个工具、第一个调用）会让**整个 DeepSeek Harness 进程退出**。
不是工具失败，是宿主死掉，所有会话一起没。

### 根因

`bridge-client.js` 用 `child_process.spawn()` 启动 Python 桥接进程，但**只监听了 `'exit'`，没有监听 `'error'`**。

```
spawn('python', ...)          # 这台机器的 python 是 Windows Store 的 0 字节存根
  └─ ENOENT
       └─ ChildProcess 发出 'error' 事件
            └─ 无人监听 → uncaughtException
                 └─ Node 进程退出 → DSH Host 退出
```

这是 Node 的一个硬性规则：`'error'` 事件如果没有监听器，会从事件循环顶端抛出。
`try/catch` 抓不到它，`await` 也抓不到。而我的代码里一处 `try/catch` 都没有，因为它看起来
"只是一个子进程启动"。

### 三层修复

1. **每个子进程先挂 `'error'` 监听器**，再挂其他任何东西 —— 让同一 tick 内的 ENOENT 也逃不掉；
   同时给 `stderr` / `stdin` 也挂空监听器，避免管道关闭时同样致命。
2. **`#fail()` 统一收敛**：任何失败都把在途请求全部 reject、摘掉旧监听器、丢掉子进程，
   下一次调用干净重启。
3. **`guarded()` 包装每个工具体**：把"构建参数时抛出的同步异常"也转成 rejection，
   因为那时还没有 promise 可以接住。

### 顺带修掉的 4 个真实缺陷

| 缺陷 | 表现 | 修法 |
|---|---|---|
| Python 探测只看版本 | `py` 能跑但没有 numpy/Pillow，桥接进程起来后在 import 处死掉 | 探测改成**实际能力**：`import numpy, PIL, gamebot` |
| `observe` 不抬升窗口 | 抓到的是遮住游戏的 DSH 窗口，检测到 0 个目标 | 截图前 `raise_window()`；`act`/`play` 同样 |
| 返回值含 `undefined` | Host 报 `value is not lossless JSON`，且是在**动作已经执行之后** | 可选字段用"省略"代替 `undefined` |
| 人手接管误报 | dry-run 下也报"人类接管了鼠标"，把一次点击判成中止 | 接入 `pointer_is_synthetic`：dry-run 从不移动指针，绝不触发该校验 |

### 防回归

新增 `tools/contract-check.mjs`，不需要桌面、不需要游戏、不需要 Harness，检查两件
静态检查看不到的事：

```
$ node tools/contract-check.mjs
contract check passed: 5 tools, 5 schemas
```

1. **Schema 子集**：Host 只接受 `type/oneOf/properties/required/additionalProperties/items/enum/const`。
   特别是 `required` 必须是 object 上的**数组**，不能是属性上的 `true` —— 违反它插件会激活失败。
2. **返回值必须是无损 JSON**：任何一个 `undefined` 字段都会让 Host 拒绝整次调用，
   而那时动作已经真的发生了。

### 实测

```
gamebot_windows   -> 列出 7 个窗口
gamebot_attach    -> 2496x1650 window, 2492x1586 client
gamebot_observe   -> 检测到 goal (green) at (761,503)
gamebot_act       -> dry-run: logged, not sent
gamebot_play      -> 12 步，每步 0.8%~4.8% 画面变化
最终游戏状态        -> SCORE 140 / HITS 8 / HAZARDS 0 / COMBO x8
```

`HAZARDS 0` 是这次验收里我最看重的一个数字：它说明机器人真的在按颜色区分目标，
而不是随机点击。
