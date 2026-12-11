# dsh-github-speed · GitHub 加速

按**服务类型**为 GitHub 流量选择可用镜像。不是"全局代理 GitHub"，而是
"该走镜像的走镜像，该直连的直连，失败一律回退"。

---

## 为什么不是全局代理

同一台机器上实测（HEAD 延迟，2026-10-27）：

| 主机 | 直连延迟 | 该不该加速 |
|---|---|---|
| `api.github.com` | 154 ms | **不该** —— 本就快，加代理只会更慢 |
| `github.com` | 823 ms | 不必 |
| `codeload.github.com` | 1205 ms | 大仓库时有用 |
| `raw.githubusercontent.com` | 8026 ms | **该** —— 20KB 文件要 11 秒 |
| `objects.githubusercontent.com` | 8018 ms | **该** —— 1MB release 直接超时 |

所以判定的单位是**服务类型**，不是"GitHub"这个域名。
四类服务各有独立的路由顺序：

| 服务 | 默认顺序 |
|---|---|
| `raw`（raw 文件、gist） | 镜像 → 直连 |
| `release`（release 资源） | 镜像 → 直连 |
| `git`（clone、archive、codeload） | 直连 → 镜像（实测直连更快） |
| `api` | **永远直连** |

---

## 唯一的不变量

**加速绝不能让请求变慢或失败。**

任何环节出问题都回退到原始 `fetch`：镜像不可用、测量还没完成、包装器内部
任何异常。一个能弄坏请求的性能优化属于 bug，不是优化。

具体保证：

- 只改写 `GET` / `HEAD`；写请求原样透传（镜像不负责写）
- 带 `Authorization` / `Cookie` / `Integrity` 的请求不改写
  （镜像不能验证凭据，改写后签名/哈希会失效）
- 非 GitHub 域名不碰
- 链路**必定以直连结尾**，所以镜像全挂也只是慢，不会失败
- 直连本身失败时，抛的是**直连的真实错误**，不会被镜像的错误掩盖
- 关掉加速 → `globalThis.fetch` 还原成原引用

`Range` 请求是允许的：实测镜像能正确回 206，禁掉会让大文件断点续传失效。

---

## 你机器上可能已经有加速器了

这是本插件最需要注意的一点。实测发现在开发这台机器上：

```
hosts 文件（第 40–69 行）把 30+ 个 GitHub 域名指向 127.0.0.1
127.0.0.1:443 由 Steam++ / Watt Toolkit 监听
它返回 server: github.com,WattToolkit —— 它在做 TLS 中间人
```

后果**不是"慢"，而是"直接失败"**：

```
fetch('https://raw.githubusercontent.com/...')
→ TypeError: fetch failed
→ cause.code = UNABLE_TO_VERIFY_LEAF_SIGNATURE
```

Node 不信任那个本地自签证书。**而走镜像不经过这个中间人，所以能成功下载。**

因此在这样的机器上，本插件的价值是**「从失败到可用」**，而不是「从慢到快」。
插件会检测并明确告诉你属于哪种情况（见下面的「环境诊断」）。

### 与 Watt Toolkit 共存

两者不冲突：

- 它加速浏览器/系统级访问
- 本插件解决 Node 进程内 `fetch` 的证书失败，并提供不经过 MITM 的镜像路径
- 插件**不修改 hosts、不碰系统配置、不改全局 git 配置**

---

## 环境诊断（这是它另一半的价值）

`GET /plugins/dsh-github-speed/diagnose` 会给出：

| 字段 | 含义 |
|---|---|
| `verdict` | `normal` / `hosts-redirected` / `tls-intercepted` / `local-interceptor-untrusted` / `github-unreachable` |
| `hosts.hijacked` | hosts 里是否把 GitHub 域名指向环回地址 |
| `hosts.entries` | 具体命中的条目 |
| `direct.reachable` / `direct.code` | 直连探测结果（含 TLS 错误码） |
| `implication` | 一句话说清这对你意味着什么 |

本机实测输出：

```json
{
  "verdict": "local-interceptor-untrusted",
  "hosts": { "hijacked": true, "entries": ["127.0.0.1 api.github.com", "..."] },
  "direct": { "reachable": false, "code": "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }
}
```

TLS 拦截错误码（`UNABLE_TO_VERIFY_LEAF_SIGNATURE`、`SELF_SIGNED_CERT_IN_CHAIN`、
`DEPTH_ZERO_SELF_SIGNED_CERT` 等）会被单独识别，因为它们和"网络不通"需要
完全不同的排查方向。

---

## 镜像与实测

内置镜像都是在目标机器上**测过可用**才写进去的：

| 镜像 | raw 小文件 | 1MB release | 备注 |
|---|---|---|---|
| `ghfast.top` | 1.2 s | **4.87 s**（191–232 KB/s） | 大文件最快 |
| `gh-proxy.com` | **0.9 s** | 14.17 s（60–91 KB/s） | 小文件最快 |
| `cdn.jsdelivr.net` | 1.0 s | — | 只服务 raw 内容 |

实测过但**故意没有内置**（解析失败或超时，列进去只会让每个请求先等一次超时）：
`ghproxy.net`、`mirror.ghproxy.com`、`hub.fastgit.org`、`ghp.ci`、`gh.llkk.cc`。

排行依据按服务类型区分，因为**同一个指标在不同尺寸下会骗人**：

- **release 按吞吐量**（bytes/ms）：1MB 资源实测 111–232 KB/s，吞吐真正决定下载时间
- **raw 按延迟**（ms）：实测常见 raw 文件只有 0.9–43 KB，整个响应在一个 RTT 内到齐，
  此时 `bytes/ms` 只是在给噪声排序

这条规则来自一次真实测量失败：第一版统一按吞吐排序，线上跑出"所有 raw 镜像都是
2 KB/s"，顺序纯属随机。换成延迟后排序才稳定。

测量采用**限量读取**（前 128 KB），所以 1MB 文件的探测不会真的下载 1MB。

---

## 安装

```powershell
dsh plugin --profile desktop add "<本仓库路径>"
```

装完**必须重启** DeepSeek Harness（运行中的 host 只持有启动时的那份代码）。
重启后自查：

```powershell
curl http://127.0.0.1:8495/plugins/dsh-github-speed/status
curl http://127.0.0.1:8495/plugins/dsh-github-speed/diagnose
```

### 设置项

| 设置 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 关掉立即还原 `fetch`，停止一切改写 |
| `refreshSeconds` | 600 | 测量结果有效期；刷新在后台进行，不阻塞请求 |
| `probeOnStart` | true | 自动测量（挂载时 + 过期时）。关掉后**完全没有探测流量**，只有手动测量才跑 |
| `mirrorOrder` | `{}` | 手动指定顺序，例如 `{"raw":["ghfast","ghproxy"]}`，覆盖实测 |

---

## HTTP 路由

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/plugins/dsh-github-speed/status` | 分流策略、测量结果、累计计数 |
| GET | `/plugins/dsh-github-speed/diagnose` | 环境诊断（hosts / TLS / 直连可达性） |
| GET | `/plugins/dsh-github-speed/resolve?url=` | 诊断单个 URL 会被改写成什么、实际尝试顺序 |
| POST | `/plugins/dsh-github-speed/probe` | 立即重新测量（202，后台进行） |
| POST | `/plugins/dsh-github-speed/enabled` | 运行时暂停/恢复（不落盘） |

全部经过 loopback + 同源校验：这些路由能读插件对网络的判断并触发探测，
不是公开 API。浏览器会带上 `Origin`，脚本无法伪造，所以跨站页面驱动不了它们。

---

## 验证

| 测试 | 覆盖 | 结果 |
|---|---|---|
| `node --check` | 两个半部 | 通过 |
| 行为测试 | 分类、改写、链路构建、**回退不变量**、鉴权/写请求绕过、清单校验 | **39/39** |
| 诊断/路由测试 | TLS 错误分类、hosts 解析、verdict 自洽性、信任门禁、方法守卫 | **50/50** |
| 真实网络 | 本机直连 vs 插件路径，同 URL 同内容 | 直连失败 → 插件成功 |

真实网络结果（本机，2026-10-27）：

```
target: https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore

  direct       FAILED after 94 ms — UNABLE_TO_VERIFY_LEAF_SIGNATURE
  accelerated  OK      991 ms  2243 bytes  sha256 dcb0fefb689cd92e

resolve chain:
  - https://gh-proxy.com/https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore
  - https://cdn.jsdelivr.net/gh/github/gitignore@main/Node.gitignore
  - https://ghfast.top/https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore
  - https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore   ← 直连兜底
```

---

## 诚实的边界

- **估算节省时间是估算的。** 它是「一次真实请求」对比「一次探测采样」，字节量
  不同，只能作数量级参考。`/status` 里明确标 `estimatedSavedIsEstimate: true`。
- **镜像都是第三方。** 它们能看到你请求的 URL（本来也是公开仓库内容）。
  正因为如此，带凭据的请求一律不改写。
- **私有仓库走不通镜像。** 需要 `Authorization`，而会被跳过 —— 这是设计，
  不是缺陷：把 token 交给第三方镜像才是缺陷。
- **探测目标可能失效。** 两个探测 URL 是固定仓库里的固定文件，如果哪天被删，
  该镜像会被判为不可用（降级到内置顺序），不会误伤请求。
- **不治疗网络封锁。** 它做的是「换一条能通的路」，不是绕过审查。
