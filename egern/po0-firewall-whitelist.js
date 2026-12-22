/*
 * po0 防火墙自动加白 · Egern 原生脚本
 *
 * Egern 的脚本运行模型与 Surge 系不同：入口是 `export default async function(ctx)`，
 * 且没有 $httpClient/$persistentStore/$notification/$done 等全局，只能用 ctx.* API。
 * 因此 Egern 不复用共享脚本 scripts/po0-firewall-whitelist.js，而是本独立文件。
 * 两者业务逻辑保持一致——改动加白/槽位/通知策略时请同步修改两份。
 *
 * 行为：把本机当前出口 IP 加白。主用 POST https://43.142.1.200/api/firewall/<token>/add
 *   [?slot=N]；备用依次是 console.po0.io（填了 serviceId 才用）和 124.221.69.228。
 *   每次重试换下一个地址。接口细节见共享脚本的文件头。
 *   配置来自模块参数 tokens（ctx.env.tokens），每台机器一项 pgnfw_xxx 或
 *   serviceId:token（如 1467:pgnfw_xxx），也可直接粘贴整条加白链接；可带 @槽位 后缀
 *   钉固定坑位。
 *   成功时（2026-12-21 实测）与旧接口同一格式，解析逻辑与共享脚本的 normalize() 一致；
 *   缺 whitelist 或 currentIp 时不算成功，标 ⚠️。
 * 加白粒度为 C 段（/24，新旧接口都实测过）：whitelist 条目和 currentIp 可能被归一化成
 *   x.x.x.0/24 回显；匹配用 sameC24() 兼容混杂格式。
 *
 * 健壮性（针对 network 触发，切网瞬间在途连接会被掐断）：
 *   请求带硬超时、传输失败退避重试、每个 token 独立成败，
 *   与共享脚本 scripts/po0-firewall-whitelist.js 保持同一套语义。
 */

const API_PRIMARY = "https://43.142.1.200/api/firewall/";
const API_CONSOLE = "https://console.po0.io/modules/servers/penguin/api/firewall.php"; // 需要 serviceId
const API_LEGACY = "https://124.221.69.228/api/firewall/";
const STORE_PREFIX = "po0_fw_";
const HIST_WINDOW_MS = 24 * 3600 * 1000; // 📶 标记的记账窗口

// 时序预算，需装进 yaml 里的 timeout: 60
// 稳定等待 2s + 3 次尝试 × 12s + 退避 2s、4s = 最坏 44s
const SETTLE_DELAY_MS = 2000; // 网络变化后先让接口稳定，避免第一发就撞上切网
const REQ_TIMEOUT_MS = 12000; // 单次请求硬超时
const MAX_ATTEMPTS = 3; // 含首次，传输失败最多试这么多次
const RETRY_BASE_MS = 2000; // 第 n 次失败后等 n × 该值

function delay(ms) {
  return new Promise(function (resolve) {
    if (typeof setTimeout === "function" && ms > 0) setTimeout(resolve, ms);
    else resolve();
  });
}

// ctx.http 不认 timeout 或底层连接被切网掐断时，用这道兜底自行了结，
// 避免整个脚本吊死到被 Egern 的 timeout 杀掉（那样没有任何提示）。
function withTimeout(promise, ms) {
  if (typeof setTimeout !== "function") return promise;
  return Promise.race([
    promise,
    new Promise(function (_, reject) {
      setTimeout(function () {
        reject(new Error("请求超时（" + Math.round(ms / 1000) + "s 无响应）"));
      }, ms);
    }),
  ]);
}

// 分隔符兼容 , | ; 、 空白。每段几种写法（与共享脚本的 parseItems() 一致）：
//   pgnfw_xxx[@槽位]         只填 token，sid 为 null，只走 IP 接口
//   1467:pgnfw_xxx[@槽位]   serviceId:token
//   ...firewall.php?action=add&serviceId=1467&token=pgnfw_xxx[&slot=0]   console 整条链接
//   .../api/firewall/pgnfw_xxx/add[?slot=0]                              IP 接口整条链接
function parseTokens(raw) {
  const out = [];
  String(raw || "")
    .split(/[,|;、\s]+/)
    .forEach(function (seg) {
      seg = seg.trim();
      if (!seg) return;
      let sid = null;
      let token = null;
      let slot = null;
      let m = seg.match(/(?:[?&]token=|\/api\/firewall\/)(pgnfw_[0-9A-Za-z]+)/);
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
      const n = slot === null ? NaN : parseInt(slot, 10);
      out.push({ sid: sid, token: token, slot: isNaN(n) ? null : n });
    });
  return out;
}

// 提示文案里的示例 token 写成 pgnfw_你的token，避免被这条正则误打码成 pgnfw_***
function redact(s) {
  return String(s).replace(/pgnfw_[0-9A-Za-z]+/g, "pgnfw_***");
}

// WiFi 有 ssid 视为非蜂窝；否则若有蜂窝载波/制式则视为蜂窝（仅用于 📶 标记）
function onCellular(ctx) {
  try {
    const d = ctx.device || {};
    const onWifi = !!(d.wifi && d.wifi.ssid);
    const hasCell = !!(d.cellular && (d.cellular.carrier || d.cellular.radio));
    return !onWifi && hasCell;
  } catch (e) {
    return false;
  }
}

function readHistory(ctx, key) {
  let h;
  try {
    h = ctx.storage.getJSON(key) || [];
  } catch (e) {
    h = [];
  }
  if (!Array.isArray(h)) h = [];
  const cutoff = Date.now() - HIST_WINDOW_MS;
  return h.filter(function (e) {
    return e && e.ts > cutoff;
  });
}

function pick(o, keys) {
  if (!o || typeof o !== "object") return undefined;
  for (let i = 0; i < keys.length; i++) {
    const v = o[keys[i]];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

// 与共享脚本的 normalize() 同一套规则：
// 返回 {applied, enabled, whitelist, slotOf, limit, currentIp, message} 或 {error, final}
function normalize(status, body) {
  let data = null;
  try {
    data = JSON.parse(body);
  } catch (e) {}
  const obj = data && typeof data === "object" && !Array.isArray(data) ? data : null;
  const msg = pick(obj, ["message", "msg", "error"]);
  const code = obj && typeof obj.code === "number" ? obj.code : null;
  const failed =
    status >= 400 ||
    (code !== null && code >= 400) ||
    (obj && (obj.success === false || obj.result === "error" || obj.status === "error"));

  if (failed) {
    const c = status >= 400 ? status : code;
    let hint = "";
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

  const p = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data) ? obj.data : obj;
  const rawList = Array.isArray(obj.data) ? obj.data : pick(p, ["whitelist", "list", "ips", "items"]);
  const ipKeys = ["currentIp", "current_ip", "clientIp", "client_ip", "ip"];
  const st = {
    enabled: pick(p, ["enabled"]),
    limit: pick(p, ["limit", "max", "maxCount"]),
    currentIp: pick(p, ipKeys) || pick(obj, ipKeys),
    message: msg,
    slotOf: {},
    whitelist: null,
  };
  if (st.currentIp !== undefined) st.currentIp = String(st.currentIp);
  if (Array.isArray(rawList)) {
    st.whitelist = rawList
      .map(function (e) {
        if (e && typeof e === "object") {
          const ip = pick(e, ["ip", "cidr", "address"]);
          if (ip !== undefined && e.slot !== null && e.slot !== undefined) st.slotOf[ip] = e.slot;
          return ip === undefined ? null : String(ip);
        }
        return e === null || e === undefined ? null : String(e);
      })
      .filter(function (ip) {
        return ip !== null;
      });
  }
  if (st.enabled === false) st.applied = false;
  else if (st.whitelist && st.currentIp) {
    st.applied = st.whitelist.some(function (ip) {
      return sameC24(ip, st.currentIp);
    });
  } else {
    // 实测新接口成功时照旧回显 whitelist 与 currentIp；缺了说明返回格式变了，
    // 无法确认是否加上：不算成功，留原文对照
    st.applied = false;
    st.unknown = true;
    try {
      console.log("[po0fw] unrecognized success body: " + redact(String(body || "").slice(0, 300)));
    } catch (e) {}
  }
  return st;
}

// 与共享脚本的 endpointsFor() 一致：第 n 次尝试用第 n 个，用完从头轮
function endpointsFor(item) {
  const token = encodeURIComponent(item.token);
  const hasSlot = item.slot !== null && item.slot !== undefined && item.slot !== "";
  const slot = hasSlot ? "slot=" + encodeURIComponent(item.slot) : "";
  const path = token + "/add" + (slot ? "?" + slot : "");
  const list = [{ method: "post", url: API_PRIMARY + path }];
  if (item.sid) {
    list.push({
      method: "get", // 只认 GET
      url:
        API_CONSOLE + "?action=add&serviceId=" + encodeURIComponent(item.sid) +
        "&token=" + token + (slot ? "&" + slot : ""),
    });
  }
  list.push({ method: "post", url: API_LEGACY + path });
  return list;
}

async function apiCall(ctx, endpoint) {
  let resp;
  try {
    resp = await withTimeout(
      ctx.http[endpoint.method](endpoint.url, {
        headers: { Accept: "application/json" },
        body: endpoint.method === "post" ? "" : undefined,
        timeout: 10000,
        policy: "DIRECT", // 不只依赖模块里的 DIRECT 规则
        redirect: "manual", // 接口再次搬家时直接看到 3xx，而不是把登录页当成答复
      }),
      REQ_TIMEOUT_MS
    );
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
  let text = "";
  try {
    text = await resp.text();
  } catch (e) {}
  return normalize(Number(resp.status) || 0, text);
}

// 任一侧为 /24 段时按前三段比较，两侧均为精确 IP 时要求全等
function sameC24(a, b) {
  if (!a || !b) return false;
  a = String(a);
  b = String(b);
  if (a === b) return true;
  if (a.slice(-3) !== "/24" && b.slice(-3) !== "/24") return false;
  const pa = a.replace("/24", "").split(".");
  const pb = b.replace("/24", "").split(".");
  return (
    pa.length === 4 && pb.length === 4 && pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2]
  );
}

// 只对传输层失败和 5xx 重试：切网瞬间第一发常被掐断，退避后往往就落在已稳定的接口上。
// 服务端给出的 4xx 明确答复（token 错、槽位冲突）重试没有意义。
async function apiCallWithRetry(ctx, item) {
  const endpoints = endpointsFor(item);
  let r = await apiCall(ctx, endpoints[0]);
  for (let attempt = 1; attempt < MAX_ATTEMPTS && r.error && !r.final; attempt++) {
    await delay(RETRY_BASE_MS * attempt);
    r = await apiCall(ctx, endpoints[attempt % endpoints.length]);
  }
  return r;
}

async function ensure(ctx, item, index, cellular) {
  const kvState = STORE_PREFIX + index;
  const kvHist = STORE_PREFIX + "hist_" + index;
  const st = await apiCallWithRetry(ctx, item);
  if (st.applied) {
    const hist = readHistory(ctx, kvHist);
    const last = hist.length ? hist[hist.length - 1] : null;
    if (!last || last.ip !== st.currentIp) {
      hist.push({ ip: st.currentIp, src: cellular ? "cell" : "fixed", ts: Date.now() });
      try {
        ctx.storage.setJSON(kvHist, hist.slice(-10));
      } catch (e) {}
    }
  }
  return { kvState: kvState, kvHist: kvHist, slot: item.slot, st: st };
}

// 每个 token 独立成败：一个 token 抛异常不该拖垮其它 token 的结果上报。
async function safeEnsure(ctx, item, index, cellular) {
  try {
    return await ensure(ctx, item, index, cellular);
  } catch (e) {
    return {
      kvState: STORE_PREFIX + index,
      kvHist: STORE_PREFIX + "hist_" + index,
      slot: item.slot,
      st: { error: "脚本异常: " + String((e && e.message) || e) },
    };
  }
}

// 每 token 一行：不含 token，只含白名单/坑位信息；钉住的槽位标 📌，蜂窝加的 IP 标 📶
function describe(ctx, index, c) {
  const st = c.st;
  const pin = c.slot !== null && c.slot !== undefined && c.slot !== "" ? " 📌" + c.slot : "";
  const head = "#" + (index + 1) + pin + " ";
  if (st.error) return head + "❌ " + redact(st.error);
  if (st.enabled === false) return head + "⚠️ 防火墙未启用";
  const v6 = st.currentIp && st.currentIp.indexOf(":") !== -1 ? " ⚠️ 服务端看到的是 IPv6 出口" : "";
  const lim = st.limit !== undefined ? st.limit : "?";
  if (st.unknown) return head + "⚠️ 返回里没有白名单或当前出口，无法确认是否加白（po0 可能改了返回格式，原文见脚本日志 unrecognized success body）";
  if (!st.applied) return head + "❌ 加白未生效 " + ((st.whitelist && st.whitelist.length) || 0) + "/" + lim + v6;

  const hist = readHistory(ctx, c.kvHist);
  const cellIps = {};
  hist.forEach(function (e) {
    if (e.src === "cell") cellIps[e.ip] = true;
  });
  const slotOf = st.slotOf || {};
  const ips = st.whitelist
    .map(function (ip) {
      const slotTag = slotOf[ip] !== undefined ? " 📌" + slotOf[ip] : "";
      return ip + slotTag + (cellIps[ip] ? " 📶" : "") + (sameC24(ip, st.currentIp) ? " ←" : "");
    })
    .join("\n    ");
  return head + "✅ " + st.whitelist.length + "/" + lim + v6 + "\n    " + ips;
}

export default async function (ctx) {
  const tokens = parseTokens(ctx.env && ctx.env.tokens);
  if (tokens.length === 0) {
    ctx.notify({
      title: "po0 防火墙加白",
      subtitle: "未配置 token",
      body: "模块参数 tokens 填入 pgnfw_你的token，多个用英文逗号分割",
    });
    return;
  }

  const cellular = onCellular(ctx);
  // 网络变化触发时，等接口稳定下来再发第一发
  await delay(SETTLE_DELAY_MS);
  // 并发跑：串行的话多 token 的重试预算会叠加，可能撑爆载体的 timeout
  const results = await Promise.all(
    tokens.map(function (t, i) {
      return safeEnsure(ctx, t, i, cellular);
    })
  );

  let okCount = 0;
  let exitIp = "?";
  let changed = false;
  const lines = [];
  for (let i = 0; i < results.length; i++) {
    const st = results[i].st;
    if (st.applied) okCount++;
    if (st.currentIp) exitIp = st.currentIp;
    lines.push(describe(ctx, i, results[i]));

    const state = (st.currentIp || "?") + "|" + (st.applied ? "1" : "0");
    try {
      if (ctx.storage.get(results[i].kvState) !== state) {
        ctx.storage.set(results[i].kvState, state);
        changed = true;
      }
    } catch (e) {}
  }

  const title =
    "po0 加白 " + okCount + "/" + results.length + " · 出口 " + exitIp + (cellular ? " 📶" : "");
  // 仅在出口 IP 或加白状态较上次变化时通知，例行 cron 保持安静
  if (changed) {
    ctx.notify({ title: "po0 防火墙加白", subtitle: title, body: lines.join("\n") });
  }
}
