/*
 * po0 防火墙自动加白
 * 兼容：Surge / Stash / Shadowrocket / Loon / Quantumult X / FlClash（≥ 0.9.6）
 * （Egern 运行模型不同，用独立的 egern/po0-firewall-whitelist.js）
 *
 * 接口（2026-12-23 用真 token 实测，三个地址背后是同一份白名单，返回格式也相同）：
 *   主用  POST https://43.142.1.200/api/firewall/<token>/add[?slot=N]
 *   备用  GET  https://console.po0.io/modules/servers/penguin/api/firewall.php
 *              ?action=add&serviceId=<数字>&token=<pgnfw_...>[&slot=N]
 *   备用  POST https://124.221.69.228/api/firewall/<token>/add[?slot=N]
 *   都是把"当前请求源 IP"加入白名单。两个 IP 接口不需要 serviceId；token 不对时不回
 *   401，而是 302 跳到 console.po0.io，别把这个 302 当成接口下线。
 *   console 接口要填了 serviceId 才能用，而且必须用 GET，POST 会回 400 serviceId is
 *   required；token 不对回 401 {"code":401,"message":"Unauthorized"}。
 *   每次重试换下一个地址，见 endpointsFor()。
 *   成功时（2026-12-21 实测）与旧接口同一格式：
 *   {enabled, whitelist:[{ip,slot}], limit, currentIp}，条目仍带槽位信息。
 *   normalize() 也兼容外面再包一层 {code, message, data:{...}}；返回里缺 whitelist
 *   或 currentIp 时不算成功，标 ⚠️ 并把（抹掉 token 的）原文写进脚本日志。
 *   slot 参数沿用旧语义原样透传。
 * 直连规则：两个 IP 接口按 IP-CIDR 写；console 接口在 Cloudflare 后面，按域名写。
 * 加白粒度为 C 段（/24，新旧接口都实测过）：whitelist 条目和 currentIp 可能被
 *   归一化成 x.x.x.0/24；脚本用 sameC24() 做匹配，兼容精确 IP 与 /24 段混杂。
 *
 * 配置项写法（每台机器一项，英文逗号分割；Shadowrocket 用 |）：
 *   pgnfw_xxx                 只填 token 即可
 *   pgnfw_xxx@0               同上，并钉在 0 号槽位
 *   1467:pgnfw_xxx            前面加上 serviceId，多一个 console 备用接口；也可带 @槽位
 *   https://console.po0.io/modules/servers/penguin/api/firewall.php?action=add&serviceId=1467&token=pgnfw_xxx
 *   https://43.142.1.200/api/firewall/pgnfw_xxx/add
 *                             两种整条加白链接都能直接粘贴
 *
 * 策略：
 * - 每次直接请求上报当前出口 IP，蜂窝与 WiFi/有线同等处理。
 * - 默认 slotless 写入：写满后按写入时间先进先出淘汰，被挤出的设备靠自己的
 *   cron/事件几分钟内自动补回。
 * - 可选固定槽位：@N → 请求带 &slot=N，把本机 IP 钉在槽位 N。旧接口的语义：
 *     · 本机 IP 已在该槽位 → 刷新 updated_at；
 *     · 槽位有旧 IP → 行级顶替，旧 IP 丢弃；
 *     · 本机 IP 已 slotless → 删 slotless 行升级到该槽位；
 *     · 本机 IP 已占用**别的**槽位 → 403 冲突，需先去 UI 删旧槽位（脚本会报 ❌）。
 * - 蜂窝（主接口 pdp_ip*）写入的 IP 仅做 📶 标记，便于面板识别。
 * - 服务端看到的是 IPv6 出口时标 ⚠️：节点一般按 IPv4 连，白名单里只有 IPv6 不管用。
 *
 * 健壮性（针对 network-changed 场景，切网瞬间隧道会重建并掐断在途连接）：
 * - 每次请求都带 JS 层硬超时，客户端回调不来时也能自行了结；
 * - 传输失败按退避重试，第一发被切网掐断后仍有机会补上；服务端的 4xx 明确答复不重试；
 * - 每个配置项独立成败，一个卡住不影响另一个的结果上报；
 * - 全链路兜底 catch + watchdog，保证任何路径下都会调用 $done，
 *   绝不静默吊死到被客户端 timeout 杀掉（那样没有任何提示，最难排查）。
 *
 * 可观测性：每次运行都用 console.log 留一行日志（哪个脚本 tag 触发的、结果、通知发没发
 *   及原因），token 一律抹掉。没有面板的客户端上，默认通知只在状态变化时弹，例行运行
 *   完全无声，没有这行日志就分不清"没跑"和"跑了但静默"。通知策略见 getNotifyMode()。
 * Loon 注意：$httpClient 的 timeout 单位是毫秒（官方文档默认 5000），其余客户端是秒，
 *   见 apiCall()。Loon 上重试也拉得更长，见下方时序预算。
 * 加白请求除模块规则外，还在请求选项里强制直连、不跟随跳转，见 forceDirect()。
 *
 * 配置来源（优先级从高到低）：
 * 1. argument: tokens=<上面的写法>（Surge/Loon/Stash/Shadowrocket 模块参数）
 * 2. 持久化存储 key "po0fw_tokens"（Quantumult X 等不支持参数的客户端，
 *    可用 BoxJs 或一次性脚本写入）
 * 3. 下面的 INLINE_TOKENS 常量（自己维护脚本副本时直接填这里）
 */

var INLINE_TOKENS = "";

var API_PRIMARY = "https://43.142.1.200/api/firewall/";
var API_CONSOLE = "https://console.po0.io/modules/servers/penguin/api/firewall.php"; // 需要 serviceId
var API_LEGACY = "https://124.221.69.228/api/firewall/";
var STORE_PREFIX = "po0_fw_";
var TOKENS_KEY = "po0fw_tokens";
var HIST_WINDOW_MS = 24 * 3600 * 1000; // 📶 标记的记账窗口

/* ---------- 环境兼容层 ---------- */

var isQX = typeof $task !== "undefined";
var isSurgeLike = typeof $httpClient !== "undefined"; // Surge/Stash/Shadowrocket/Loon
var hasTimer = typeof setTimeout === "function";
var isLoon = typeof $loon !== "undefined"; // 官方文档：$loon 是描述设备与 Loon 版本的字符串
var isSurge = hasEnvironment("surge-version");
var isStash = hasEnvironment("stash-version");
var isShadowrocket = typeof $rocket !== "undefined";

function hasEnvironment(key) {
  try {
    return typeof $environment !== "undefined" && !!$environment && !!$environment[key];
  } catch (e) {
    return false;
  }
}

// 时序预算，需装进载体里的 timeout：
//   默认：稳定等待 2s + 3 次尝试 × 12s + 退避 2s、4s = 最坏 44s，watchdog 50s，载体 timeout=60。
//   Loon：稳定等待 2s + 4 次尝试 × 12s + 退避 6s、30s、110s = 最坏 196s，watchdog 210s，插件 timeout=240。
//   retry=long in the script argument selects the Loon budget elsewhere (the FlClash module
//   uses it). The module that passes it must set timeout=240.
// 调大任何一项时记得同步检查这个总和仍小于 WATCHDOG_MS，WATCHDOG_MS 仍小于载体 timeout。
//
// Loon 拉长的原因：切网后头几秒网络常常还没通，这时请求是秒失败的，2s、4s 的退避会让
// 三次机会在切网后约 8 秒内全部烧完。各 token 又是独立成败的，于是出现"有的节点通、
// 有的不通"，要等下一次 cron（最长 10 分钟）才补上。拉长后，网络一直不通时的尝试点约为
// 切网后 2s / 8s / 40s / 2.5min，与 Android 端 MacroDroid 的三轮节奏一致。
// 其余客户端的载体 timeout 仍是 60，保持原样。
var SETTLE_DELAY_MS = 2000; // 事件触发后先让接口稳定，避免第一发就撞上隧道重建
var REQ_TIMEOUT_MS = 12000; // 单次请求的 JS 层硬超时
var longRetry = isLoon || getArgumentOption("retry") === "long";
var RETRY_WAITS_MS = longRetry ? [6000, 30000, 110000] : [2000, 4000]; // 第 n 次传输失败后等第 n 项
var MAX_ATTEMPTS = RETRY_WAITS_MS.length + 1; // 含首次
var WATCHDOG_MS = longRetry ? 210000 : 50000; // 最后兜底，必须小于载体的 timeout

function storeRead(key) {
  try {
    if (isQX) return $prefs.valueForKey(key);
    if (typeof $persistentStore !== "undefined") return $persistentStore.read(key);
  } catch (e) {}
  return null;
}

function storeWrite(value, key) {
  try {
    if (isQX) return $prefs.setValueForKey(value, key);
    if (typeof $persistentStore !== "undefined") return $persistentStore.write(value, key);
  } catch (e) {}
  return false;
}

function notify(title, subtitle, body) {
  try {
    if (isQX) $notify(title, subtitle, body);
    else if (typeof $notification !== "undefined") $notification.post(title, subtitle, body);
  } catch (e) {}
}

// 日志可能被导出分享，而 token 就在请求 URL 里，所以一律抹掉。
// 注意：提示文案里的示例 token 也会被这条正则命中（pgnfw_xxx 会变成 pgnfw_***，看着像真
// token 被打码了），所以示例一律写成 pgnfw_你的token：pgnfw_ 后面紧跟中文，正则不匹配。
function redact(s) {
  return String(s).replace(/pgnfw_[0-9A-Za-z]+/g, "pgnfw_***");
}

function trace(msg) {
  try {
    if (typeof console !== "undefined" && console && typeof console.log === "function") {
      console.log("[po0fw] " + redact(msg));
    }
  } catch (e) {}
}

function scriptName() {
  try {
    return typeof $script !== "undefined" && $script && $script.name ? String($script.name) : "?";
  } catch (e) {
    return "?";
  }
}

function clientName() {
  try {
    return isQX ? "QuantumultX" : isLoon ? "Loon " + String($loon) : "surge-like";
  } catch (e) {
    return "?";
  }
}

// Reads one option besides tokens from the script argument, in the object form (Loon) or the
// "tokens=..&name=.." string form. Returns "" when it is absent or cannot be parsed.
function getArgumentOption(name) {
  var raw = "";
  try {
    if (typeof $argument !== "undefined" && $argument !== null) {
      if (typeof $argument === "object") {
        raw = String($argument[name] || "");
      } else if (typeof $argument === "string") {
        var s = $argument;
        if (/^["'].*["']$/.test(s)) s = s.slice(1, -1);
        if (s.charAt(0) === "{") {
          raw = String(JSON.parse(s)[name] || "");
        } else {
          var pairs = s.split("&");
          for (var i = 0; i < pairs.length; i++) {
            var idx = pairs[i].indexOf("=");
            if (idx > 0 && pairs[i].slice(0, idx) === name) {
              raw = decodeURIComponent(pairs[i].slice(idx + 1));
            }
          }
        }
      }
    }
  } catch (e) {}
  return raw.trim().toLowerCase();
}

// 通知策略，与 Windows / Android / macOS 版的 notify 一致：
//   change（默认）出口 IP 或加白状态变了才弹，配置错误也弹；
//   always 每次都弹（调试用）；fail 只要没全部成功就弹；off 一律不弹。
// 取值来自插件参数 notify（Loon 的对象形态，或 tokens=..&notify=.. 字符串形态）。
// 没提供、写错都按 change，免得手误把通知整个关掉。
function getNotifyMode() {
  var raw = getArgumentOption("notify");
  if (/^(1|true|yes|on|always)$/.test(raw)) return "always";
  if (/^(0|false|no|none|off)$/.test(raw)) return "off";
  if (raw === "fail") return "fail";
  return "change";
}

function shouldNotify(status, changed) {
  var mode = getNotifyMode();
  if (mode === "always") return true;
  if (mode === "fail") return status !== "ok";
  if (mode === "change") return status === "error" || changed;
  return false;
}

// 统一出口：决定弹不弹，并把决定本身写进日志。"为什么没弹"同样是需要留痕的信息。
// status: ok（全部成功）| fail（有没成功的）| error（配置错误 / 超时 / 运行异常）
function emit(status, changed, title, subtitle, body) {
  var send = shouldNotify(status, changed);
  trace(
    "notify mode=" + getNotifyMode() + " status=" + status + " changed=" + changed +
      " -> " + (send ? "sent" : "suppressed")
  );
  if (send) notify(title, subtitle, body);
}

function delay(ms) {
  return new Promise(function (resolve) {
    if (hasTimer && ms > 0) setTimeout(resolve, ms);
    else resolve();
  });
}

// 单次请求：客户端回调与 JS 层硬超时双保险，且保证只 settle 一次。
// 永远 resolve、从不 reject——失败信息放在 .error 里，让调用方自己决定重试。
function httpRequest(method, opts) {
  return new Promise(function (resolve) {
    var settled = false;
    var timer = null;

    function done(r) {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(r);
    }

    // 切网时客户端会重建隧道并掐断在途连接，此时部分客户端不回调 error。
    // 没有这道兜底，整条 Promise 链就永不 settle，脚本静默吊死到被杀。
    if (hasTimer) {
      timer = setTimeout(function () {
        done({ error: "请求超时（" + Math.round(REQ_TIMEOUT_MS / 1000) + "s 无响应）" });
      }, REQ_TIMEOUT_MS);
    }

    try {
      if (isQX) {
        opts.method = method;
        $task.fetch(opts).then(
          function (resp) {
            done({ body: resp.body, status: resp.statusCode });
          },
          function (err) {
            done({ error: String((err && err.error) || err) });
          }
        );
      } else if (isSurgeLike) {
        var cb = function (error, response, body) {
          if (error) done({ error: String(error) });
          else done({ body: body, status: response && (response.status || response.statusCode) });
        };
        // 必须带着 $httpClient 一起调用。摘成裸函数（var fn = $httpClient.post; fn(...)）
        // 会丢掉 this 绑定，在 Shadowrocket 的 JSCore 桥接下抛异常或静默不发请求。
        if (method === "POST") $httpClient.post(opts, cb);
        else $httpClient.get(opts, cb);
      } else {
        done({ error: "unsupported client" });
      }
    } catch (e) {
      done({ error: "请求异常: " + String((e && e.message) || e) });
    }
  });
}

function getArgumentTokens() {
  if (typeof $argument === "undefined" || $argument === null) return "";
  // Loon 插件 argument=[{tokens}] 会注入对象形态
  if (typeof $argument === "object") return String($argument.tokens || "");
  if (typeof $argument === "string" && $argument.length > 0) {
    // Shadowrocket 等客户端可能把配置里的外层引号原样传入，先剥掉
    if (/^["'].*["']$/.test($argument)) $argument = $argument.slice(1, -1);
    // Loon 也可能注入 JSON 字符串
    if ($argument.charAt(0) === "{") {
      try {
        return String(JSON.parse($argument).tokens || "");
      } catch (e) {}
    }
    // 配置项里含整条加白链接时，链接自身的 & 会被下面按 & 拆参数时截断：
    // 这种情况把整串（去掉 notify= / retry= 和 tokens= 前缀）交给 parseItems()，由它按 token= /
    // serviceId= 抽取。前缀不去掉的话，排在第一位的 1467:pgnfw_xxx 写法会认不出来而被漏掉。
    if (/token=pgnfw_/.test($argument)) {
      return $argument.replace(/(^|&)(notify|retry)=[^&]*/g, "").replace(/^&?tokens=/, "");
    }
    // Surge/Stash 风格 tokens=xxx&...
    var pairs = $argument.split("&");
    for (var i = 0; i < pairs.length; i++) {
      var idx = pairs[i].indexOf("=");
      if (idx > 0 && pairs[i].slice(0, idx) === "tokens") {
        var raw = pairs[i].slice(idx + 1);
        try {
          return decodeURIComponent(raw);
        } catch (e) {
          return raw; // 含裸 % 等非法转义时按原样用，别让整个脚本挂掉
        }
      }
    }
    // 直接把整串当配置项填的兜底（如 Loon argument="1467:pgnfw_..."）
    if (/^(\d+[:：])?pgnfw_/.test($argument)) return $argument;
  }
  return "";
}

function onCellular() {
  try {
    var iface =
      ($network.v4 && $network.v4.primaryInterface) ||
      ($network.v6 && $network.v6.primaryInterface) ||
      "";
    return iface.indexOf("pdp_ip") === 0;
  } catch (e) {
    return false; // 客户端不支持 $network 时按非蜂窝处理
  }
}

// 幂等：watchdog 与正常结束可能都会走到这里，只认第一次。
var finished = false;

function finish(title, content, allOk) {
  if (finished) return;
  finished = true;
  try {
    if (isQX) {
      $done();
      return;
    }
    $done({
      title: title,
      content: content,
      icon: allOk ? "checkmark.shield" : "exclamationmark.shield",
      "icon-color": allOk ? "#34C759" : "#FF3B30",
    });
  } catch (e) {
    // 面板形态不被支持时退回无参 $done，至少让客户端知道脚本结束了
    try {
      $done();
    } catch (e2) {}
  }
}

/* ---------- 业务逻辑 ---------- */

// 服务端按 C 段（/24）加白，条目可能是精确 IP 或 x.x.x.0/24。
// 任一侧为 /24 段时按前三段比较，两侧均为精确 IP 时要求全等。
function sameC24(a, b) {
  if (!a || !b) return false;
  a = String(a);
  b = String(b);
  if (a === b) return true;
  if (a.slice(-3) !== "/24" && b.slice(-3) !== "/24") return false;
  var pa = a.replace("/24", "").split(".");
  var pb = b.replace("/24", "").split(".");
  return (
    pa.length === 4 && pb.length === 4 && pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2]
  );
}

function readHistory(key) {
  try {
    var h = JSON.parse(storeRead(key) || "[]");
    if (!Array.isArray(h)) return [];
    var cutoff = Date.now() - HIST_WINDOW_MS;
    return h.filter(function (e) {
      return e && e.ts > cutoff;
    });
  } catch (e) {
    return [];
  }
}

function pick(o, keys) {
  if (!o || typeof o !== "object") return undefined;
  for (var i = 0; i < keys.length; i++) {
    var v = o[keys[i]];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

// 把服务端答复统一成 {applied, enabled, whitelist, slotOf, limit, currentIp, message}
// 或 {error, final}。final=true 表示服务端已明确拒绝（4xx），重试没有意义。
function normalize(status, body) {
  var data = null;
  try {
    data = JSON.parse(body);
  } catch (e) {}
  var obj = data && typeof data === "object" && !Array.isArray(data) ? data : null;
  var msg = pick(obj, ["message", "msg", "error"]);
  var code = obj && typeof obj.code === "number" ? obj.code : null;
  var failed =
    status >= 400 ||
    (code !== null && code >= 400) ||
    (obj && (obj.success === false || obj.result === "error" || obj.status === "error"));

  if (failed) {
    var c = status >= 400 ? status : code;
    var hint = "";
    if (c === 401) hint = "（serviceId 与 token 对不上，或 token 已在面板重置）";
    else if (c === 403 && /slot|槽/i.test(String(msg || ""))) hint = "（本机 IP 已在其它槽位，先去面板删掉）";
    else if (c === 403 && !obj) hint = "（可能被 Cloudflare 拦截，检查是否真的直连）";
    return {
      error: "HTTP " + (c || status) + " " + String(msg || String(body || "").slice(0, 80)) + hint,
      final: !!c && c >= 400 && c < 500,
      currentIp: pick(obj, ["currentIp", "current_ip"]),
    };
  }
  if (status >= 300 && status < 400) {
    return { error: "接口返回跳转（HTTP " + status + "），多半是 token 无效，或接口又换了地址" };
  }
  if (!obj) return { error: "响应不是 JSON（HTTP " + status + "）: " + String(body || "").slice(0, 80) };

  // 兼容 {code, message, data:{...}} 这种外面再包一层的写法
  var p = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data) ? obj.data : obj;
  var rawList = Array.isArray(obj.data) ? obj.data : pick(p, ["whitelist", "list", "ips", "items"]);
  var st = {
    enabled: pick(p, ["enabled"]),
    limit: pick(p, ["limit", "max", "maxCount"]),
    currentIp: pick(p, ["currentIp", "current_ip", "clientIp", "client_ip", "ip"]) ||
      pick(obj, ["currentIp", "current_ip", "clientIp", "client_ip", "ip"]),
    message: msg,
    slotOf: {},
    whitelist: null,
  };
  if (st.currentIp !== undefined) st.currentIp = String(st.currentIp);

  if (Array.isArray(rawList)) {
    // 元素可能是 {ip, slot} 对象或纯 IP 字符串：记下 ip→slot 再摊平成 IP 数组
    st.whitelist = rawList
      .map(function (e) {
        if (e && typeof e === "object") {
          var ip = pick(e, ["ip", "cidr", "address"]);
          if (ip !== undefined && e.slot !== null && e.slot !== undefined) st.slotOf[ip] = e.slot;
          return ip === undefined ? null : String(ip);
        }
        return e === null || e === undefined ? null : String(e);
      })
      .filter(function (ip) {
        return ip !== null;
      });
  }

  if (st.enabled === false) {
    st.applied = false;
  } else if (st.whitelist && st.currentIp) {
    st.applied = st.whitelist.some(function (ip) {
      return sameC24(ip, st.currentIp);
    });
  } else {
    // 实测（2026-12-21）新接口成功时照旧回显 whitelist 与 currentIp。缺了任一项说明
    // po0 改了返回格式，这时没法确认是否真的加上了：不算成功，让面板和通知显出来，
    // 并留一份原文（token 会被 trace 抹掉）方便对照着改解析。
    st.applied = false;
    st.unknown = true;
    trace("unrecognized success body: " + String(body || "").slice(0, 300));
  }
  return st;
}

// 按尝试顺序列出这台机器能用的接口，第 n 次尝试用第 n 个，用完从头轮。
// console 接口要 serviceId，没填就跳过。它排在第二：token 无效时 IP 接口只回 302，
// 紧接着由它给出明确的 401。
function endpointsFor(item) {
  var token = encodeURIComponent(item.token);
  var hasSlot = item.slot !== null && item.slot !== undefined && item.slot !== "";
  var slot = hasSlot ? "slot=" + encodeURIComponent(item.slot) : "";
  var path = token + "/add" + (slot ? "?" + slot : "");
  var list = [{ method: "POST", url: API_PRIMARY + path }];
  if (item.sid) {
    list.push({
      // 只认 GET：POST 不读 URL 上的参数（实测回 400 serviceId is required）
      method: "GET",
      url:
        API_CONSOLE + "?action=add&serviceId=" + encodeURIComponent(item.sid) +
        "&token=" + token + (slot ? "&" + slot : ""),
    });
  }
  list.push({ method: "POST", url: API_LEGACY + path });
  return list;
}

function apiCall(endpoint) {
  var opts = {
    url: endpoint.url,
    headers: { Accept: "application/json" },
    // Loon 的 timeout 单位是毫秒（官方文档默认 5000），其余客户端是秒。
    // 这里直接写 10，在 Loon 上就是 10 毫秒，连 TLS 握手都来不及，每次请求都会"超时"。
    timeout: isLoon ? 10000 : 10, // 认这个字段的客户端会先于 JS 层（12s）超时给出错误
  };
  if (endpoint.method === "POST") opts.body = "";
  forceDirect(opts);
  return httpRequest(endpoint.method, opts).then(function (r) {
    if (r.error) return { error: r.error };
    return normalize(Number(r.status) || 0, r.body);
  });
}

// 在请求本身上指定直连，不只依赖模块里的 DIRECT 规则；同时不跟随 3xx，免得接口再次搬家时
// 把登录页 HTML 当成答复。字段名各家不同，除 Shadowrocket 外均出自官方文档。
function forceDirect(opts) {
  if (isQX) {
    opts.opts = { policy: "direct", redirection: false };
  } else if (isLoon) {
    // Loon 上显式走直连（官方 Script API：node 默认是「当前路由」，即照常匹配规则）。
    // 插件里那条 DOMAIN DIRECT 与主配置 / 订阅规则谁先匹配，文档没写；若先命中的规则
    // 指向当前订阅里不存在的策略组，Loon 会退到全局第一个节点，请求就从代理出去：
    // 服务端记下的是代理出口，还可能按先进先出把真实 IP 挤出白名单。
    opts.node = "DIRECT";
    opts["auto-redirect"] = false;
  } else if (isStash) {
    opts.headers["X-Stash-Selected-Proxy"] = "DIRECT";
    opts["auto-redirect"] = false;
  } else if (isShadowrocket) {
    // 没有公开的脚本 API 文档。两种写法分别取自 Sub-Store（X-Surge-Policy 请求头）和
    // VirgilClyne 的脚本库（policy 字段），都带上；不认识的话就仍按模块规则直连。
    opts.headers["X-Surge-Policy"] = "DIRECT";
    opts.policy = "DIRECT";
  } else if (isSurge) {
    opts.policy = "DIRECT";
    opts["auto-redirect"] = false;
  }
}

// 只对传输层失败和 5xx 重试：切网瞬间第一发常被隧道重建掐断，退避后往往就落在
// 已经稳定的接口上。服务端给出的 4xx 明确答复（token 错、槽位冲突）重试没有意义。
function apiCallWithRetry(item, attempt, label) {
  var endpoints = endpointsFor(item);
  return apiCall(endpoints[(attempt - 1) % endpoints.length]).then(function (r) {
    if (r.error) trace(label + " attempt " + attempt + "/" + MAX_ATTEMPTS + " failed: " + r.error);
    if (!r.error || r.final || attempt >= MAX_ATTEMPTS) return r;
    return delay(RETRY_WAITS_MS[attempt - 1]).then(function () {
      return apiCallWithRetry(item, attempt + 1, label);
    });
  });
}

function ensureWhitelisted(item, index) {
  var kvState = STORE_PREFIX + index;
  var kvHist = STORE_PREFIX + "hist_" + index;
  var cellular = onCellular();
  var ctx = { kvState: kvState, kvHist: kvHist, slot: item.slot };

  // 服务端对重复 IP 幂等，直接请求 add 即可，无需先查
  return apiCallWithRetry(item, 1, "#" + (index + 1)).then(function (st) {
    if (st.applied) {
      var hist = readHistory(kvHist);
      var last = hist.length ? hist[hist.length - 1] : null;
      if (!last || last.ip !== st.currentIp) {
        hist.push({ ip: st.currentIp, src: cellular ? "cell" : "fixed", ts: Date.now() });
        storeWrite(JSON.stringify(hist.slice(-10)), kvHist);
      }
    }
    ctx.st = st;
    return ctx;
  });
}

// 每个 token 独立成败：一个 token 抛异常不该拖垮其它 token 的结果上报。
function safeEnsure(item, index) {
  try {
    return ensureWhitelisted(item, index).catch(function (e) {
      return {
        kvState: STORE_PREFIX + index,
        kvHist: STORE_PREFIX + "hist_" + index,
        slot: item.slot,
        st: { error: "脚本异常: " + String((e && e.message) || e) },
      };
    });
  } catch (e) {
    return Promise.resolve({
      kvState: STORE_PREFIX + index,
      kvHist: STORE_PREFIX + "hist_" + index,
      slot: item.slot,
      st: { error: "脚本异常: " + String((e && e.message) || e) },
    });
  }
}

// 每 token 一行：不含 token，只含白名单/坑位信息；蜂窝加的 IP 标 📶
function describe(index, ctx) {
  var st = ctx.st;
  var pin = ctx.slot !== null && ctx.slot !== undefined && ctx.slot !== "" ? " 📌" + ctx.slot : "";
  var head = "#" + (index + 1) + pin + " ";
  if (st.error) return head + "❌ " + redact(st.error);
  if (st.enabled === false) return head + "⚠️ 防火墙未启用";
  var v6 = st.currentIp && st.currentIp.indexOf(":") !== -1 ? " ⚠️ 服务端看到的是 IPv6 出口" : "";
  var count = (st.whitelist && st.whitelist.length) || 0;
  var lim = st.limit !== undefined ? st.limit : "?";
  if (st.unknown) return head + "⚠️ 返回里没有白名单或当前出口，无法确认是否加白（po0 可能改了返回格式，原文见脚本日志 unrecognized success body）";
  if (!st.applied) return head + "❌ 加白未生效 " + count + "/" + lim + v6;

  var hist = readHistory(ctx.kvHist);
  var cellIps = {};
  hist.forEach(function (e) {
    if (e.src === "cell") cellIps[e.ip] = true;
  });
  var slotOf = st.slotOf || {};
  var ips = st.whitelist
    .map(function (ip) {
      var slotTag = slotOf[ip] !== undefined ? " 📌" + slotOf[ip] : "";
      return ip + slotTag + (cellIps[ip] ? " 📶" : "") + (sameC24(ip, st.currentIp) ? " ←" : "");
    })
    .join("\n    ");
  return head + "✅ " + count + "/" + lim + v6 + "\n    " + ips;
}

function report(results) {
  var okCount = 0;
  var exitIp = "?";
  var lines = [];
  var changed = false;

  for (var i = 0; i < results.length; i++) {
    var st = results[i].st;
    if (st.applied) okCount++;
    if (st.currentIp) exitIp = st.currentIp;
    lines.push(describe(i, results[i]));

    var state = (st.currentIp || "?") + "|" + (st.applied ? "1" : "0");
    if (storeRead(results[i].kvState) !== state) {
      storeWrite(state, results[i].kvState);
      changed = true;
    }
  }

  var allOk = okCount === results.length;
  var title =
    "po0 加白 " + okCount + "/" + results.length + " · 出口 " + exitIp + (onCellular() ? " 📶" : "");
  var content = lines.join("\n");

  trace(title + " | " + lines.join(" ; ").replace(/\s+/g, " "));
  // 默认（change）只在出口 IP 或加白状态较上次变化时通知，例行 POST 保持安静
  emit(allOk ? "ok" : "fail", changed, "po0 防火墙加白", title, content);
  finish(title, content, allOk);
}

// 分隔符兼容 , | ; 、 空白（整条链接里没有这些字符，可以安全切开）。每段几种写法：
//   pgnfw_xxx[@槽位]         只填 token，sid 为 null，只走 IP 接口
//   1467:pgnfw_xxx[@槽位]   serviceId:token（冒号也认全角）
//   ...firewall.php?action=add&serviceId=1467&token=pgnfw_xxx[&slot=0]   console 整条链接
//   .../api/firewall/pgnfw_xxx/add[?slot=0]                              IP 接口整条链接
// 认不出的段（如未修改的占位提示）直接忽略。
function parseItems(raw) {
  var out = [];
  String(raw || "")
    .split(/[,|;、\s]+/)
    .forEach(function (seg) {
      seg = seg.trim();
      if (!seg) return;
      var sid = null;
      var token = null;
      var slot = null;
      var m = seg.match(/(?:[?&]token=|\/api\/firewall\/)(pgnfw_[0-9A-Za-z]+)/);
      if (m) {
        token = m[1];
        sid = (seg.match(/[?&]serviceId=(\d+)/i) || [])[1] || null;
        slot = (seg.match(/[?&]slot=(\d+)/) || seg.match(/@(\d+)$/) || [])[1] || null;
      } else {
        m = seg.match(/^(?:(\d+)[:：])?(pgnfw_[0-9A-Za-z]+)(?:@(\S*))?$/);
        if (!m) return;
        sid = m[1] || null;
        token = m[2];
        slot = m[3] || null;
      }
      var n = slot === null ? NaN : parseInt(slot, 10);
      out.push({ sid: sid, token: token, slot: isNaN(n) ? null : n });
    });
  return out;
}

var tokens = parseItems(getArgumentTokens() || storeRead(TOKENS_KEY) || INLINE_TOKENS || "");

trace(
  "start script=" + scriptName() + " client=" + clientName() + " tokens=" + tokens.length +
    " notify=" + getNotifyMode()
);

if (tokens.length === 0) {
  trace("no valid item found (argument / store key / INLINE_TOKENS)");
  emit(
    "error",
    false,
    "po0 防火墙加白",
    "未配置 token",
    "模块参数 tokens / 存储 key po0fw_tokens / 脚本内 INLINE_TOKENS 三选一填入 pgnfw_你的token"
  );
  finish("po0 加白：未配置 token", "请填入 pgnfw_你的token，多个用逗号分割", false);
} else {
  // 最后一道防线：上面任何一环出意外时，也要赶在客户端 timeout 杀进程之前
  // 给出可见结果，而不是让用户面对"什么都没发生"。
  if (hasTimer) {
    setTimeout(function () {
      // 正常结束后计时器可能还在：已经收尾就别再冒出一条"整体超时"
      if (finished) return;
      var msg = "已等待 " + Math.round(WATCHDOG_MS / 1000) + "s 仍无结果，本轮放弃";
      trace("watchdog fired: " + msg);
      emit("error", false, "po0 防火墙加白", "整体超时", msg);
      finish("po0 加白：整体超时", msg, false);
    }, WATCHDOG_MS);
  }

  delay(SETTLE_DELAY_MS)
    .then(function () {
      return Promise.all(
        tokens.map(function (t, i) {
          return safeEnsure(t, i);
        })
      );
    })
    .then(report)
    .catch(function (e) {
      var msg = String((e && e.message) || e);
      trace("run error: " + msg);
      emit("error", false, "po0 防火墙加白", "运行异常", msg);
      finish("po0 加白：运行异常", msg, false);
    });
}
