#!/bin/sh
# po0 防火墙自动加白 · 通用 shell 版
#
# 给 Clash 系客户端（Clash Verge Rev / FlClash）用户准备：mihomo 内核没有
# cron / event 脚本这个扩展点，无法像 Surge 那样把加白做成模块，所以改由
# 系统调度器（cron / launchd）来跑这个脚本。
#
# 服务端按 C 段（/24）加白，因此**同一出口 IP 下只需要一台设备上报**：
# 在常开设备（软路由 / NAS / 树莓派 / 常开主机）上挂一条 cron，同一 WAN 出口
# 下的所有设备就都被覆盖了，其它机器一行配置都不用加。
#
# 用法：
#   ./po0fw.sh            正常上报（cron 里用这个）
#   ./po0fw.sh -v         上报并把结果打到 stdout（手动排错用）
#   ./po0fw.sh --pin      打印服务端证书的公钥指纹，用于配置 PO0FW_PIN
#                         （新接口在 Cloudflare 后面，证书会轮换，一般不要钉）
#
# 接口（2026-12 起）：GET https://console.po0.io/modules/servers/penguin/api/firewall.php
#   ?action=add&serviceId=<数字>&token=<pgnfw_...>[&slot=N]
# 必须用 GET：POST 不读 URL 上的参数，会回 400 serviceId is required。
# 旧接口 https://124.221.69.228/api/firewall/<token>/add 已废弃。
#
# 配置：同目录的 po0fw.conf，或直接用环境变量。见 po0fw.conf.example。
#
# 退出码：0 全部成功；1 有失败；2 配置错误。

set -u

SELF_DIR=$(dirname "$0")
CONF="${PO0FW_CONF:-$SELF_DIR/po0fw.conf}"
# shellcheck source=/dev/null
[ -f "$CONF" ] && . "$CONF"
# 可选通知（macOS osascript）。同目录没有 po0fw.notify.sh 时是空操作。
po0fw_notify() { :; }
# shellcheck source=/dev/null
[ -f "$SELF_DIR/po0fw.notify.sh" ] && . "$SELF_DIR/po0fw.notify.sh"

API_URL="${PO0FW_API:-https://console.po0.io/modules/servers/penguin/api/firewall.php}"
# 旧配置里可能还留着 PO0FW_API="https://124.221.69.228/api/firewall"，那个接口已经废弃
case "$API_URL" in *124.221.69.228*) API_URL="https://console.po0.io/modules/servers/penguin/api/firewall.php" ;; esac
# 接口在 Cloudflare 后面，同时有 IPv4 / IPv6 地址。走 IPv6 的话服务端记下的是 IPv6 出口，
# 而节点一般按 IPv4 连，白名单就白加了。默认强制 IPv4，纯 IPv6 网络才设成 0。
FORCE_IPV4="${PO0FW_FORCE_IPV4:-1}"
TOKENS="${PO0FW_TOKENS:-}"
TLS_MODE="${PO0FW_TLS:-strict}" # strict | pinned | insecure
PIN="${PO0FW_PIN:-}"
STATE_DIR="${PO0FW_STATE_DIR:-${HOME:-/tmp}/.po0fw}"
LOG="${PO0FW_LOG:-$STATE_DIR/po0fw.log}"
MAX_ATTEMPTS="${PO0FW_MAX_ATTEMPTS:-3}"
RETRY_BASE="${PO0FW_RETRY_BASE:-2}"
REQ_TIMEOUT="${PO0FW_TIMEOUT:-12}"

VERBOSE=0
case "${1:-}" in
  -v | --verbose) VERBOSE=1 ;;
  --pin) MODE_PIN=1 ;;
esac

API_HOST=$(printf '%s' "$API_URL" | sed 's|^https\{0,1\}://||; s|[:/].*$||')
API_PORT=$(printf '%s' "$API_URL" | sed -n 's|^https\{0,1\}://[^:/]*:\([0-9]*\).*|\1|p')
[ -z "$API_PORT" ] && API_PORT=443

# --pin：算出服务端公钥的 sha256 指纹。旧接口是裸 IP 的自签证书才需要这个；
# 新接口 console.po0.io 是 Cloudflare 签发的正常证书，用 strict 即可，
# 而且 Cloudflare 会轮换证书，钉住之后哪天突然全部失败。
if [ "${MODE_PIN:-0}" = "1" ]; then
  if ! command -v openssl >/dev/null 2>&1; then
    echo "需要 openssl 才能计算指纹" >&2
    exit 2
  fi
  fp=$(openssl s_client -connect "$API_HOST:$API_PORT" -servername "$API_HOST" </dev/null 2>/dev/null |
    openssl x509 -pubkey -noout 2>/dev/null |
    openssl pkey -pubin -outform der 2>/dev/null |
    openssl dgst -sha256 -binary 2>/dev/null |
    openssl enc -base64 2>/dev/null)
  if [ -z "$fp" ]; then
    echo "取证书失败：确认 $API_HOST:$API_PORT 可达" >&2
    exit 1
  fi
  echo "PO0FW_TLS=\"pinned\""
  echo "PO0FW_PIN=\"sha256//$fp\""
  exit 0
fi

mkdir -p "$STATE_DIR" 2>/dev/null || true

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG" 2>/dev/null || true
  [ "$VERBOSE" = "1" ] && printf '%s\n' "$*"
  return 0
}

# 日志别无限长：超过 256KB 就只留最后 200 行
if [ -f "$LOG" ]; then
  size=$(wc -c <"$LOG" 2>/dev/null || echo 0)
  if [ "$size" -gt 262144 ] 2>/dev/null; then
    tail -n 200 "$LOG" >"$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
  fi
fi

if [ -z "$TOKENS" ]; then
  log "❌ 未配置 token：在 $CONF 里设 PO0FW_TOKENS（serviceId:pgnfw_token），或用环境变量传入"
  po0fw_notify error "未配置 token" "在 po0fw.conf 里设 PO0FW_TOKENS（如 1467:pgnfw_xxx）"
  exit 2
fi

if ! command -v curl >/dev/null 2>&1; then
  log "❌ 找不到 curl"
  po0fw_notify error "找不到 curl"
  exit 2
fi

# 证书校验三档（新接口证书正常，用默认的 strict 即可）：
#   strict   正常校验
#   pinned   跳过链校验但钉住公钥指纹（旧接口裸 IP 自签证书时代的做法，新接口不建议）
#   insecure 完全不校验（token 在 URL 里，会被中间人看到，不要用）
case "$TLS_MODE" in
  strict) TLS_ARGS="" ;;
  pinned)
    if [ -z "$PIN" ]; then
      log "❌ PO0FW_TLS=pinned 但没设 PO0FW_PIN，先跑 ./po0fw.sh --pin"
      po0fw_notify error "PO0FW_TLS=pinned 但没设 PO0FW_PIN" "先跑 ./po0fw.sh --pin"
      exit 2
    fi
    TLS_ARGS="-k --pinnedpubkey $PIN"
    ;;
  insecure) TLS_ARGS="-k" ;;
  *)
    log "❌ PO0FW_TLS 只能是 strict / pinned / insecure，当前是 $TLS_MODE"
    po0fw_notify error "PO0FW_TLS 无效" "只能是 strict / pinned / insecure，当前是 $TLS_MODE"
    exit 2
    ;;
esac

IP_ARGS=""
[ "$FORCE_IPV4" = "1" ] && IP_ARGS="-4"

# 单发。--noproxy 绕开环境变量里的代理；TUN 模式绕不过去，那要靠
# Clash 配置里的 DOMAIN,console.po0.io,DIRECT 规则（见 override.yaml）。
post_once() {
  # shellcheck disable=SC2086
  curl -sS \
    --max-time "$REQ_TIMEOUT" \
    --noproxy '*' \
    -H 'Accept: application/json' \
    -w '\n%{http_code}' \
    $IP_ARGS $TLS_ARGS \
    "$1" 2>&1
}

# 只对传输层失败重试；服务端给了明确答复（含 401 token 错、403 槽位冲突）就不再试。
post_with_retry() {
  url="$1"
  attempt=1
  while :; do
    resp=$(post_once "$url")
    code=$(printf '%s' "$resp" | tail -n1)
    case "$code" in
      000) ;;                      # curl 连不上时也会打 000，这属于传输失败，要重试
      [0-9][0-9][0-9]) return 0 ;; # 拿到真实 HTTP 状态码，无论几百都算有答复
    esac
    [ "$attempt" -ge "$MAX_ATTEMPTS" ] && return 1
    sleep $((RETRY_BASE * attempt))
    attempt=$((attempt + 1))
  done
}

json_str() { # json_str <key>：从 stdin 取 "key":"value" 的 value
  grep -o "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -1 |
    sed 's/.*:[[:space:]]*"//; s/"$//'
}

redact() { sed 's/pgnfw_[0-9A-Za-z]*/pgnfw_***/g'; }

ok_count=0
total=0
exit_ip="?"
changed=0
lines=""

# 分隔符兼容 , | ; 和空白。每段三种写法：
#   1467:pgnfw_xxx[@槽位]   serviceId:token
#   https://console.po0.io/...firewall.php?action=add&serviceId=1467&token=pgnfw_xxx[&slot=0]
#                           面板给的整条加白链接（配置里记得整段加引号）
#   pgnfw_xxx               旧写法，缺 serviceId，会报错提示
# set -f：链接里有 ?，不关掉通配符展开的话可能被当成文件名模式。
set -f
for item in $(printf '%s' "$TOKENS" | tr ',|;' '   '); do
  sid=""
  token=""
  slot=""
  case "$item" in
    *token=pgnfw_*)
      token=$(printf '%s' "$item" | sed -n 's/.*[?&]token=\(pgnfw_[0-9A-Za-z]*\).*/\1/p')
      sid=$(printf '%s' "$item" | sed -n 's/.*[?&][sS]ervice[iI]d=\([0-9]*\).*/\1/p')
      slot=$(printf '%s' "$item" | sed -n 's/.*[?&]slot=\([0-9]*\).*/\1/p')
      ;;
    [0-9]*:pgnfw_*)
      sid="${item%%:*}"
      rest="${item#*:}"
      token="${rest%%@*}"
      case "$rest" in *@*) slot="${rest#*@}" ;; esac
      ;;
    pgnfw_*)
      token="${item%%@*}"
      case "$item" in *@*) slot="${item#*@}" ;; esac
      ;;
    *) continue ;;
  esac
  total=$((total + 1))
  idx=$total

  pin_tag=""
  [ -n "$slot" ] && pin_tag=" 📌$slot"

  if [ -z "$sid" ]; then
    lines="$lines
#$idx$pin_tag ❌ 缺 serviceId：写成 1467:pgnfw_xxx（数字换成你的），或粘贴面板里整条加白链接"
    log "#$idx$pin_tag 缺 serviceId（旧写法 pgnfw_xxx 已不够用）"
    applied=0
    current_ip=""
  else
    url="$API_URL?action=add&serviceId=$sid&token=$token"
    [ -n "$slot" ] && url="$url&slot=$slot"

    if ! post_with_retry "$url"; then
      err=$(printf '%s' "$resp" | head -1 | redact)
      lines="$lines
#$idx$pin_tag ❌ 请求失败: $err"
      log "#$idx$pin_tag 请求失败（已重试 $MAX_ATTEMPTS 次）: $err"
      continue
    fi

    code=$(printf '%s' "$resp" | tail -n1)
    body=$(printf '%s' "$resp" | sed '$d')
    msg=$(printf '%s' "$body" | json_str message | redact)
    current_ip=$(printf '%s' "$body" | json_str currentIp)
    [ -z "$current_ip" ] && current_ip=$(printf '%s' "$body" | json_str current_ip)
    [ -z "$current_ip" ] && current_ip=$(printf '%s' "$body" | json_str ip)
    [ -n "$current_ip" ] && exit_ip="$current_ip"
    v6=""
    case "$current_ip" in *:*) v6=" ⚠️ 服务端看到的是 IPv6 出口" ;; esac
    # 有些写法 HTTP 200 但 body 里 code 是 4xx/5xx，或 success:false
    body_fail=$(printf '%s' "$body" | grep -cE '"code"[[:space:]]*:[[:space:]]*[45][0-9][0-9]|"success"[[:space:]]*:[[:space:]]*false')

    applied=0
    case "$code" in
      401)
        lines="$lines
#$idx$pin_tag ❌ HTTP 401 ${msg:-Unauthorized}（serviceId 与 token 对不上，或 token 已在面板重置）"
        log "#$idx$pin_tag HTTP 401: $msg"
        ;;
      403)
        lines="$lines
#$idx$pin_tag ❌ HTTP 403 ${msg:-}（槽位冲突时需先去面板删旧槽位；没有 message 多半是被 Cloudflare 拦了）"
        log "#$idx$pin_tag HTTP 403: $(printf '%s' "$body" | head -c 160 | redact)"
        ;;
      2[0-9][0-9])
        if [ "$body_fail" -ge 1 ]; then
          lines="$lines
#$idx$pin_tag ❌ ${msg:-服务端拒绝}"
          log "#$idx$pin_tag 失败: $(printf '%s' "$body" | head -c 200 | redact)"
        elif printf '%s' "$body" | grep -q '"enabled"[[:space:]]*:[[:space:]]*false'; then
          lines="$lines
#$idx$pin_tag ⚠️ 防火墙未启用"
          log "#$idx$pin_tag 防火墙未启用"
        elif printf '%s' "$body" | grep -q '"whitelist"' && [ -n "$current_ip" ]; then
          # 回显了白名单：currentIp 自己出现一次，若也在 whitelist 里则至少出现两次
          hits=$(printf '%s' "$body" | grep -oF "\"$current_ip\"" | wc -l | tr -d ' ')
          if [ "$hits" -ge 2 ]; then
            applied=1
            lines="$lines
#$idx$pin_tag ✅ $current_ip$v6"
          else
            lines="$lines
#$idx$pin_tag ❌ 加白未生效（白名单里没有当前出口 $current_ip）"
            log "#$idx$pin_tag 未生效: $(printf '%s' "$body" | head -c 200 | redact)"
          fi
        else
          # 实测（2026-12-21）成功时照旧回显 whitelist 与 currentIp。缺了说明 po0 改了
          # 返回格式，无法确认是否加上：不算成功，留原文对照。
          applied=0
          lines="$lines
#$idx$pin_tag ⚠️ 返回里没有白名单或当前出口，无法确认是否加白（po0 可能改了返回格式，原文见日志）"
          log "#$idx$pin_tag 未识别的成功返回: $(printf '%s' "$body" | head -c 300 | redact)"
        fi
        ;;
      *)
        lines="$lines
#$idx$pin_tag ❌ HTTP $code ${msg:-}"
        log "#$idx$pin_tag HTTP $code: $(printf '%s' "$body" | head -c 160 | redact)"
        ;;
    esac
    [ "$applied" = "1" ] && ok_count=$((ok_count + 1))
  fi

  # 只在出口 IP 或加白状态变化时才吵，例行 cron 保持安静
  state_file="$STATE_DIR/state_$idx"
  new_state="${current_ip:-?}|$applied"
  old_state=$(cat "$state_file" 2>/dev/null || echo "")
  if [ "$new_state" != "$old_state" ]; then
    printf '%s' "$new_state" >"$state_file" 2>/dev/null || true
    changed=1
  fi
done

if [ "$total" = "0" ]; then
  log "❌ PO0FW_TOKENS 里没有合法的配置项（应为 1467:pgnfw_xxx 这种 serviceId:token）"
  po0fw_notify error "未配置 token" "PO0FW_TOKENS 里没有合法的 serviceId:pgnfw_token"
  exit 2
fi

summary="po0 加白 $ok_count/$total · 出口 $exit_ip"
if [ "$changed" = "1" ] || [ "$ok_count" != "$total" ]; then
  log "$summary$lines"
fi
[ "$VERBOSE" = "1" ] && [ "$changed" = "0" ] && [ "$ok_count" = "$total" ] &&
  printf '%s%s\n' "$summary" "$lines"

if [ "$ok_count" = "$total" ]; then
  po0fw_notify ok "$summary" "$lines"
  exit 0
fi
po0fw_notify fail "$summary" "$lines"
exit 1
