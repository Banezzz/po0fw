# po0fw — po0 防火墙自动加白 Surge 模块

自动把设备当前出口 IP 加入 po0 防火墙白名单，加白后才能连上开启了防火墙的 po0 机器。

📖 **图文教程 / 一键安装：<https://po0fw.rlyio.com/>**

## ⚠️ 2026-12 加白接口迁移（老用户必看）

po0 面板现在给的加白接口是：

```
GET https://console.po0.io/modules/servers/penguin/api/firewall.php?action=add&serviceId=<数字>&token=<pgnfw_...>
```

三个地址都能用，写的是同一份白名单，返回格式也相同（2026-12-23 用真 token 从国内直连实测）：

| | `console.po0.io`（主用） | `43.142.1.200` / `124.221.69.228`（备用） |
|---|---|---|
| 参数 | `serviceId` + `token` | 只要 `token`（放在路径里） |
| 方法 | 只认 GET | GET / POST 都行 |
| 线路 | 经 Cloudflare，单次约 1.2–1.7 秒 | 直连 IP，单次约 0.4 秒 |
| 出口 | 可能走 IPv6 | 只会是 IPv4 |
| token 无效时 | `401` | `302` 跳到 `console.po0.io`（不是接口下线） |

各客户端模块先请求主用接口，传输失败、5xx 或返回异常时，重试会依次换到两个备用地址。Clash 的脚本只用主用接口。

脚本和各客户端的规则已经跟着改了。**模块 / 插件要刷新到最新，参数建议改一次**：

1. **配置项格式变了**：每台机器从 `pgnfw_xxx` 改成 `serviceId:token`，例如 `1467:pgnfw_xxx`。两项都在面板给的加白链接里：`serviceId=` 后面的数字、`token=` 后面的 `pgnfw_` 串。多台机器照旧用逗号（Shadowrocket 用 `|`）分割，槽位照旧加在末尾：`1467:pgnfw_xxx@0`。嫌麻烦也可以**直接把整条加白链接粘进去**，脚本会自己拆。还是旧写法 `pgnfw_xxx` 也能用，但只走两个备用接口。（Clash 脚本必须写 serviceId。）
2. **直连规则变了**：新接口在 Cloudflare 后面，IP 不固定，规则要按域名写 `DOMAIN,console.po0.io,DIRECT`；备用接口另需 `IP-CIDR,43.142.1.200/32` 和 `IP-CIDR,124.221.69.228/32` 两条直连。模块 / 插件自带的已更新；**自己手写过这条规则的地方（Clash 覆写、QX `[filter_local]`、主配置）要手动改**。
3. **请求方法变了**：`console.po0.io` 必须用 GET。实测 POST 不读 URL 上的参数，会回 `400 serviceId is required`。用 MacroDroid 等手动发请求的，把方法从 POST 改成 GET。
4. **Clash 脚本**：`po0fw.conf` / `po0fw.json` 里的 `PO0FW_API` / `api` 删掉或改成新地址（脚本检测到旧 IP 会自动换掉）。以前配过 `pinned` 的改回 `strict`：新证书是 Cloudflare 签发的正常证书，而且会轮换，钉住的指纹迟早对不上。

**实测结果**（2026-12-21）：

| 项目 | 结果 |
|---|---|
| GET 带参数、无效 token | `401 {"code":401,"message":"Unauthorized"}` |
| POST 带同样的 URL 参数 | `400 {"code":400,"message":"serviceId is required"}` |
| 证书 | Cloudflare 前置，能过正常校验 |
| 成功时的返回（真 token，Loon / Shadowrocket） | 与旧接口同一格式 `{enabled, whitelist:[{ip,slot}], limit, currentIp}`；面板照旧显示坑位数与白名单 |
| 加白粒度 | 仍按 C 段（/24）：白名单条目和当前出口都回显成 `x.x.x.0/24` |
| 上限 | 仍是 5 个 |
| 槽位 | 返回的白名单条目仍带槽位信息（`📌0`）；带 `slot` 写入的行为没有单独验证 |

**返回格式变了会怎样**：脚本只在「白名单里有当前出口」时算成功。返回里缺 `whitelist` 或 `currentIp` 时不算成功，显示 `⚠️ 返回里没有白名单或当前出口，无法确认是否加白`，并把抹掉 token 的原文写进脚本日志（`unrecognized success body` / `未识别的成功返回`）。所以 po0 哪天再改接口，会马上在通知里看到，而不是静默误报成功。

**IPv6**：Cloudflare 有 IPv6 地址，网络支持 IPv6 时，直连请求可能走 v6，服务端记下的就是 IPv6 出口。节点一般按 IPv4 连，这样加白没用。Clash 的 shell 版默认 `curl -4` 强制 IPv4；iOS 客户端的脚本 API 没法指定地址族，只能在结果里给出提示：看到 `⚠️ 服务端看到的是 IPv6 出口` 就说明中招了，可以在客户端里关掉 IPv6，或者给 `console.po0.io` 单独配仅 IPv4 的 DNS 解析。

## 特性

- **多机器**：`tokens` 参数里每台机器一项 `serviceId:token`（如 `1467:pgnfw_xxx`，也可直接贴整条加白链接），多项用逗号分割（Shadowrocket 模块参数须用 `|`）。
- **无脑上报**：每次直接 GET 上报当前出口 IP，服务端对重复 IP 幂等（不重复占坑、不推进淘汰）。白名单上限 5 个、写满按写入时间先进先出自动淘汰。
- **请求强制直连**：除模块自带的直连规则外，Surge / Stash / Loon / Quantumult X / Egern 上还在请求选项里直接指定直连，并且不跟随跳转。Shadowrocket 没有公开的脚本 API 文档，只靠模块规则。
- **C 段加白**：服务端按 /24 段加白并回显（`x.x.x.0/24`），同段内换 IP 不消耗新坑位；脚本匹配兼容精确 IP 与 /24 段混杂格式。
- **自动自愈**：被 FIFO 淘汰挤出白名单的设备，由其自身 cron/事件在几分钟内自动补回；蜂窝写入的 IP 在面板上有 📶 标记。
- **即时响应**：network-changed 事件即时触发 + 每 10 分钟 cron 兜底。事件触发后先等 2 秒让接口稳定再上报，避免第一发就撞上切网。
- **抗切网**：单次请求带 12 秒硬超时，传输失败和 5xx 按 2s/4s 退避重试（最多 3 次；401 这种明确拒绝不重试），切网瞬间被隧道重建掐断的请求会自动补发。Loon 上拉长到约 2.5 分钟（切网后约 2s / 8s / 40s / 2.5min 各试一次），见下方「Loon 备注」。每个 token 独立成败，一个卡住不影响另一个上报。任何异常都会在面板与通知里明确报错并收尾，不会静默吊死到被客户端 timeout 杀掉。
- **面板**：显示白名单 IP 与坑位占用（不显示 token），蜂窝加白的 IP 标 📶，当前出口标 ←。
- **安静**：KV 记录状态，仅在失败、限频或消耗新坑位时通知。

## 支持的客户端

| 客户端 | 载体 | 配置项（每台机器一项 `serviceId:token`） |
|---|---|---|
| Surge | `po0-firewall-whitelist.sgmodule` | 模块参数 `tokens` |
| Egern | `egern/po0-firewall-whitelist.yaml`（原生模块） | 模块参数 `tokens` |
| Shadowrocket | `shadowrocket/po0-firewall-whitelist.srmodule` | 模块 → 编辑参数 → `tokens`（多项用 `\|` 分割） |
| Loon | `loon/po0-firewall-whitelist.plugin` | 插件设置 `API tokens` |
| Stash | `stash/po0-firewall-whitelist.stoverride` | 覆写内 `argument: tokens=` |
| Quantumult X | `quantumultx/po0-firewall-whitelist.snippet` | 存储 key `po0fw_tokens`（BoxJs）或脚本内 `INLINE_TOKENS` |

Surge/Loon/Stash/Shadowrocket/Quantumult X 共用 `scripts/po0-firewall-whitelist.js`，内置环境兼容层（`$httpClient`/`$task.fetch`、`$persistentStore`/`$prefs`、`$notification`/`$notify`）。不支持 `$network` 的客户端按非蜂窝处理；不支持面板的客户端仅少一个手动刷新入口。**Egern** 运行模型不同（`export default async function(ctx)`，无 `$` 全局），用独立的 `egern/po0-firewall-whitelist.js`（`ctx.http`/`ctx.storage`/`ctx.notify`/`ctx.env`/`ctx.device`），业务逻辑与共享脚本一致。

### Loon 备注

Loon 没有面板，而脚本平时是静默的（只在出口 IP 或加白状态变化时才通知），所以「没动静」并不等于「没执行」。每次运行都会写一行脚本日志，并且可以在插件设置里把「通知方式」改成 `always`（每次运行都弹通知）来确认它到底有没有自动执行；确认后改回 `change` 即可。

- **手动执行正常、自动一次都不触发：先查 Loon 的「脚本」总开关。** 实测（Loon 3.5.2 (1005)）：开关关着时，每次连接的日志开头是 `Net Environment: … rewrite:false script:false …` 和 `Load … rules. 0 scripts. 0 rewrites.`，Loon 一个脚本都不装进隧道，`cron` 和 `network-changed` 都不会触发。而手动执行不经过隧道的调度，所以照样正常，脚本列表里也照样能看到脚本。把「重写」和「脚本」两个开关都打开并**断开重连**后，同一位置变成 `rewrite:true script:true` 和 `Load … rules. N scripts.`（N 大于 0），自动触发随即恢复。排查时先看日志里这两行，比干等通知快得多。
- **自动触发规则**（出自 Loon 官方文档）：`cron` 按整点对齐（`*/10` 即每小时的 :00 / :10 / :20…），装完不会立刻跑；`network-changed` 要真有网络变化才触发；`generic` 脚本不会自动执行（本插件没有用到）。`*/N` 步进写法在 Loon 3.5.2 (1005) 上实测可用：每分钟与每 2 分钟的对照 cron 都按时触发。
- **`network-changed` 可能被别的脚本挤掉**：Loon 3.5.1 (982) 及之前的文档写明，配置了多条 `network-changed` 脚本时只执行第一条；(983) 起的新语法文档则写明执行全部已启用的。如果你还装了别的带 `network-changed` 的插件，且排在本插件前面，本插件的网络变化触发可能不会执行（`cron` 不受影响）。这一条取决于你的 Loon 版本，没有在设备上验证。
- **`$httpClient` 的 `timeout` 在 Loon 里单位是毫秒**，其余客户端是秒（官方文档写明，默认 5000）。脚本此前传的是 `10`，按文档会被当成 10 毫秒，现已按客户端分别传值。这是对照文档做的修正，没有在设备上单独验证过它此前是否真的影响了请求；「自动触发不了」的原因是上面那个总开关，与它无关。
- **切网后的重试拉长到约 2.5 分钟**（插件 `timeout` 相应改为 240）。症状：平时一切正常，偶尔在外面切到移动网络后，部分节点连不上（比如两台通、一台不通），过一阵自己恢复。原因推测：切网后头几秒网络常常还没通，这时请求是秒失败的，原来 2s、4s 的退避会让三次机会在切网后约 8 秒内全部用完；每个 token 又是独立请求的，于是有的成功、有的失败，失败的要等下一次 `cron`（最长 10 分钟）。现在网络一直不通时，尝试点约为切网后 2s / 8s / 40s / 2.5min，任何一次成功即停。这个节奏与下面 Android 端 MacroDroid 的三轮写法一致。该推测没有拿到 Loon 的脚本日志来证实。
- **加白请求强制直连**：插件 `[Rule]` 自带 `DOMAIN,console.po0.io,DIRECT`，另外脚本给 `$httpClient` 传 `node: "DIRECT"`（官方 Script API 写明 `node` 可指定 `DIRECT`，默认是「当前路由」）。这样不再依赖插件 `[Rule]` 与主配置、订阅规则的先后顺序（文档没写谁先匹配），也不依赖当前订阅里有哪些策略组。实测见过的风险：某个订阅的规则指向不存在的策略组时，Loon 会在日志里写 `Can not find policy … use the global first node.`，把连接交给全局第一个节点。加白请求若这样走了代理，服务端记下的就是代理出口，还可能按先进先出把真实 IP 挤出白名单。
- 通知能否最终展示，还取决于 iOS 的通知权限和 Loon 自己的通知设置。

一键安装入口见教程页 <https://po0fw.rlyio.com/>。token 只保存在你自己的客户端配置里，本仓库不包含、不上传任何 token。

> **给 Shadowrocket 改模块的人注意**：不要往 `.srmodule` 里加 `type=generic` 脚本或 `[Panel]` 段。两者都是 Surge 的概念，Shadowrocket 遇到不认识的脚本类型会让**整个 `[Script]` 段失效**，cron 与 event 一起不注册。故障表现是脚本完全不被派发——PacketTunnel 日志里一行 `script` 都没有，比脚本卡死更难排查。Shadowrocket 上想手动触发，切换一次网络即可（会触发 `network-changed`）。

## Clash 系（Clash Verge Rev / FlClash）

**做不成模块**：两者共用的 mihomo 内核没有 cron / event 脚本这个扩展点（Verge Rev 的「Script」和 FlClash 的「覆写」都只是生成配置时跑一次的配置变换，没有网络与定时能力）。

改用系统调度器跑 [`clash/po0fw.sh`](./clash/po0fw.sh)（POSIX sh，只依赖 `curl`，busybox 可跑）。又因为服务端按 C 段（/24）加白，**同一出口 IP 下只需一台设备上报**，同 WAN 出口下的其它机器一行配置都不用加。

| 平台 | 脚本 | 调度 |
|---|---|---|
| Linux / 软路由 / NAS | [`clash/po0fw.sh`](./clash/po0fw.sh) | `crontab` 每 10 分钟 |
| Windows | [`clash/po0fw.ps1`](./clash/po0fw.ps1)（PowerShell 5.1 / 7+ 均可） | [`clash/po0fw-task.xml`](./clash/po0fw-task.xml) —— 任务计划程序，每 10 分钟 + 开机 + NetworkProfile 事件 10000（网络已连接） |
| macOS | `clash/po0fw.sh` | [`clash/com.po0fw.whitelist.plist`](./clash/com.po0fw.whitelist.plist) —— launchd，定时 + `WatchPaths` 网络变化触发 |
| Android | MacroDroid 直接发 GET，或 `clash/po0fw.sh` | 方案一：只装 MacroDroid，切网与每 10 分钟直接发 GET 请求，分三轮发（点几下即可）。方案二：Termux 跑脚本上报 + 通知，MacroDroid 盯切网 |

零售消费级路由器（无 SSH / 无 cron / busybox `wget` 常不支持 HTTPS）基本做不了，别耗时间；开放固件的软路由没问题。

安装、TLS 证书处理、MacroDroid 点击步骤与 Clash 规则覆写见 [`clash/README.md`](./clash/README.md)。图文版在教程页 <https://po0fw.rlyio.com/#clash>。

### 槽位策略：只让一台设备钉

`@槽位` 能让 IP 永不被 FIFO 淘汰，但**钉错了比不钉更糟**——它钉的是「本机**当前**的 IP」：

- **会移动的设备不要钉。** 手机钉了槽位后，一出门该槽位就变成蜂窝 IP，**家里 WAN 当场从白名单消失**，同网络的电脑立刻失联。
- 两台设备钉同一槽位会互相顶替；两台设备 IP 相同却钉不同槽位会收到 **403**。

正确做法是**只给始终待在同一出口的那台设备钉**（如常年连家里 WiFi 的 Mac 或常开设备），手机一律不加 `@`，让它们在剩余的 slotless 坑位里按 FIFO 轮转、被挤掉后自愈。
