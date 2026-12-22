<#
  po0 防火墙自动加白 · Windows PowerShell 版

  给 Clash 系客户端（Clash Verge Rev / FlClash）用户准备：mihomo 内核没有
  cron / event 脚本这个扩展点，所以改由任务计划程序驱动本脚本。

  服务端按 C 段（/24）加白，因此同一出口 IP 下只需要一台设备上报。常住家里
  的那台机器挂上本脚本，同 WAN 出口下的所有设备就都被覆盖了。

  用法：
    .\po0fw.ps1              正常上报（任务计划程序里用这个）
    .\po0fw.ps1 -Show        上报并把结果打到控制台（手动排错用）
    .\po0fw.ps1 -ShowPin     打印服务端证书的 SHA-256 指纹，用于配置 pin
                             （证书会轮换，一般不要钉）

  接口（每次重试换下一个；三个地址写的是同一份白名单）：
    主用 POST https://43.142.1.200/api/firewall/<token>/add[?slot=N]
    备用 GET  https://console.po0.io/modules/servers/penguin/api/firewall.php
              ?action=add&serviceId=<数字>&token=<pgnfw_...>[&slot=N]（填了 serviceId 才用）
    备用 POST https://124.221.69.228/api/firewall/<token>/add[?slot=N]
  两个 IP 接口在 token 无效时回 302 跳到 console.po0.io，不代表接口下线。
  本脚本没有强制 IPv4：换到 console 接口时，网络有 IPv6 的话服务端可能记下 IPv6 出口，
  结果里会标 ⚠️。IP 接口没有这个问题。

  配置：同目录的 po0fw.json，见 po0fw.json.example。

  退出码：0 全部成功；1 有失败；2 配置错误。

  ⚠️ 本文件必须保存为「带 BOM 的 UTF-8」，改动时别把 BOM 丢了。
     Windows PowerShell 5.1 在没有 BOM 时会按系统 ANSI（中文系统即 GBK）解码
     .ps1，文件里的中文会变成乱码，乱码字节还会截断字符串引号，最终报一串
     "字符串缺少终止符" / "缺少右 }" 的语法错误，脚本根本跑不起来。
     PowerShell 7 默认按 UTF-8 读，所以这个问题只在 5.1 上出现。

  兼容性：Windows PowerShell 5.1 与 PowerShell 7+ 均可。
    - 5.1 没有 -SkipCertificateCheck，7 又会忽略 ServicePointManager 的
      全局回调，所以这里统一走 HttpWebRequest 的每请求证书回调。
    - 指纹用「整张证书的 SHA-256」而不是 curl --pinnedpubkey 的 SPKI 公钥
      指纹，因为导出 SPKI 的 API 在 .NET Framework 4.x 上没有。安全效果
      相同（都能挡中间人），但**这个值和 po0fw.sh --pin 输出的不是一回事**，
      不要互相套用。
#>

[CmdletBinding()]
param(
  [switch]$Show,
  [switch]$ShowPin,
  [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

# 5.1 的控制台默认用系统代码页（中文系统是 GBK），中文能显示但 emoji 会变成 ?。
# 抬到 UTF-8 让 -Show 的输出正常。失败也无所谓，日志文件本来就按 UTF-8 写。
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# 5.1 默认可能还在用 TLS 1.0/1.1，显式抬到 1.2+
try {
  [System.Net.ServicePointManager]::SecurityProtocol =
    [System.Net.SecurityProtocolType]::Tls12 -bor [System.Net.SecurityProtocolType]::Tls11
} catch { }

# 证书校验必须用编译出来的 C# 委托，不能用 PowerShell ScriptBlock。
# 回调是在没有 Runspace 的 IO 线程上触发的，ScriptBlock 到那里会抛
# "There is no Runspace available to run scripts in this thread"，
# 表现为握手直接失败——连 insecure 都连不上。5.1 上那个经典的
# ServicePointManager + {$true} 写法在 PowerShell 7 上失效就是这个原因。
# 类型名带版本后缀，改动下面的 C# 时请把后缀 +1。
# PowerShell 一旦 Add-Type 过某个类型名，同一会话里就无法再重定义。交互式
# 反复调试时，旧版类型会残留在会话里，而"类型已存在"的守卫会跳过 Add-Type，
# 于是拿到的是缺少新成员的旧类（表现为"在此对象上找不到属性 Callback"）。
# 换个名字能让新旧版本在同一会话里共存，不必重开窗口。
$script:CertTypeReady = $true
$script:CertTypeError = ''
$existingCertType = 'Po0FwCertV2' -as [type]
if ($existingCertType -and -not $existingCertType.GetField('Callback')) {
  # 同名但成员对不上：只可能是本会话里残留了更旧的同名类型，重定义不了
  Write-Host '[po0fw] 当前 PowerShell 会话里残留着旧版本的内置证书校验器，无法重定义。'
  Write-Host '        请新开一个 PowerShell 窗口再跑（任务计划程序每次都是新进程，不受影响）。'
  exit 2
}
if (-not $existingCertType) {
  try {
    Add-Type -TypeDefinition @"
using System;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
public static class Po0FwCertV2 {
    public static string Mode = "strict";          // strict | pinned | insecure
    public static string Pin  = "";                // 整张证书的 SHA-256（base64）
    public static string LastFingerprint = "";     // 每次握手都记下来，供 -ShowPin 用
    // 委托在 C# 侧就建好，PowerShell 只管取用。
    // 不能在 PowerShell 里写 [RemoteCertificateValidationCallback]([Po0FwCertV2]::"Validate")：
    // PS 7 支持 PSMethod 自动转委托，5.1 不支持，会报
    // "无法将 PSMethod 类型的值转换为 RemoteCertificateValidationCallback 类型"。
    public static readonly RemoteCertificateValidationCallback Callback =
        new RemoteCertificateValidationCallback(Validate);
    public static bool Validate(object s, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
        if (cert != null) {
            using (var sha = SHA256.Create())
                LastFingerprint = Convert.ToBase64String(sha.ComputeHash(cert.GetRawCertData()));
        }
        if (Mode == "insecure") return true;
        if (Mode == "pinned")   return cert != null && string.Equals(LastFingerprint, Pin, StringComparison.Ordinal);
        return errors == SslPolicyErrors.None;
    }
}
"@
  } catch {
    # 编译失败就只能用系统默认校验，pinned / insecure 都做不了。
    # 这里不直接退出：strict 仍然可用，下面配置校验时再按 tls 模式决定是否报错。
    $script:CertTypeReady = $false
    $script:CertTypeError = $_.Exception.Message
  }
}
$script:CertCallback = $null
if ($script:CertTypeReady) { $script:CertCallback = [Po0FwCertV2]::Callback }

# ---------- 配置 ----------

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ConfigPath) { $ConfigPath = Join-Path $scriptDir 'po0fw.json' }

$apiPrimary = 'https://43.142.1.200/api/firewall'
$apiConsole = 'https://console.po0.io/modules/servers/penguin/api/firewall.php'
$apiLegacy = 'https://124.221.69.228/api/firewall'

$cfg = @{
  tokens       = ''
  api          = ''            # 自定义接口，只认 console 那种 ?serviceId=&token= 格式
  tls          = 'strict'      # strict | pinned | insecure
  pin          = ''
  notify       = 'change'      # change | always | fail | off（默认 change，跟 Shadowrocket 一样）
  timeoutSec   = 12
  maxAttempts  = 3
  retryBaseSec = 2
  stateDir     = ''
}

if (Test-Path -LiteralPath $ConfigPath) {
  try {
    $rawCfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
    # 保险：个别版本的 Get-Content 不剥 BOM，残留的 U+FEFF 会让 ConvertFrom-Json 报错。
    # 用 [char]0xFEFF 而不是把 BOM 字面量写进正则——那个字符不可见，容易被编辑器弄丢。
    $rawCfg = $rawCfg.TrimStart([char]0xFEFF)
    $json = $rawCfg | ConvertFrom-Json
    foreach ($k in @($cfg.Keys)) {
      if ($json.PSObject.Properties.Name -contains $k -and $null -ne $json.$k -and "$($json.$k)" -ne '') {
        $cfg[$k] = $json.$k
      }
    }
  } catch {
    Write-Host "[po0fw] 配置文件解析失败：$ConfigPath -- $($_.Exception.Message)"
    exit 2
  }
}

# 旧配置里写着已知接口的地址时忽略，照常用上面三个
if ([string]$cfg.api -match '43\.142\.1\.200|console\.po0\.io|124\.221\.69\.228') {
  $cfg.api = ''
}

if (-not $cfg.stateDir) {
  $base = if ($env:ProgramData) { $env:ProgramData } else { $env:TEMP }
  $cfg.stateDir = Join-Path $base 'po0fw'
}
$null = New-Item -ItemType Directory -Force -Path $cfg.stateDir -ErrorAction SilentlyContinue
$logPath = Join-Path $cfg.stateDir 'po0fw.log'

# 交给 C# 校验器（回调线程上读不到 PowerShell 变量，只能走静态字段）
if ($script:CertTypeReady) {
  [Po0FwCertV2]::Mode = [string]$cfg.tls
  [Po0FwCertV2]::Pin = ([string]$cfg.pin) -replace '^sha256//', ''
}

function Write-Log {
  param([string]$Message)
  $line = "{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  try { Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 } catch { }
  if ($Show) { Write-Host $Message }
}

function Escape-Po0Xml {
  param([string]$Text)
  if ($null -eq $Text) { return '' }
  ($Text -replace '&', '&amp;' -replace '<', '&lt;' -replace '>', '&gt;' -replace '"', '&quot;')
}

# 跟 Shadowrocket / macOS 同一套：默认 change，只在出口/状态变了或配置错误时弹。
# 任务计划以 SYSTEM 跑时，WinRT toast 到不了当前用户，会退到 msg.exe。
function Show-Po0Notify {
  param(
    [string]$Status,
    [string]$Subtitle,
    [string]$Body = '',
    [bool]$StateChanged = $false
  )

  $mode = [string]$cfg.notify
  if (-not $mode) { $mode = 'change' }
  switch -Regex ($mode.ToLowerInvariant()) {
    '^(1|true|yes|on|always)$' { }
    '^fail$' { if ($Status -eq 'ok') { return } }
    '^change$' {
      if ($Status -eq 'error') { }
      elseif (-not $StateChanged) { return }
    }
    default { return }
  }

  $title = 'po0 防火墙加白'
  $subtitle = if ($Subtitle) { ($Subtitle -replace '\s+', ' ').Trim() } else { $title }
  $body = if ($Body) { $Body.Trim() } else { '' }
  $text = if ($body) { "$subtitle`n$body" } else { $subtitle }

  $toastOk = $false
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null
    $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    $xmlText = @"
<toast><visual><binding template="ToastGeneric"><text>$(Escape-Po0Xml $title)</text><text>$(Escape-Po0Xml $subtitle)</text><text>$(Escape-Po0Xml $body)</text></binding></visual></toast>
"@
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml($xmlText)
    $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
    $toastOk = $true
  } catch { }

  if (-not $toastOk) {
    try {
      $msg = Get-Command msg.exe -ErrorAction SilentlyContinue
      if ($msg) {
        $oneLine = ($text -replace '[\r\n]+', ' ')
        if ($oneLine.Length -gt 240) { $oneLine = $oneLine.Substring(0, 240) }
        & $msg.Source '*' /TIME:8 $oneLine 2>$null | Out-Null
      }
    } catch { }
  }
}

# 日志别无限长：超过 256KB 就只留最后 200 行
try {
  if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -gt 262144) {
    $tail = Get-Content -LiteralPath $logPath -Tail 200
    Set-Content -LiteralPath $logPath -Value $tail -Encoding UTF8
  }
} catch { }

# ---------- HTTP ----------

# 返回 @{ code = <int或0>; body = <string>; error = <string> }
# code 为 0 表示传输层失败（连不上 / 超时 / 证书不过），调用方会重试。
function Invoke-Po0Post {
  param([string]$Method, [string]$Url)

  $result = @{ code = 0; body = ''; error = '' }
  try {
    $req = [System.Net.HttpWebRequest]::CreateHttp($Url)
    $req.Method = $Method
    if ($Method -eq 'POST') { $req.ContentLength = 0 }
    $req.Accept = 'application/json'
    $req.Timeout = [int]$cfg.timeoutSec * 1000
    $req.ReadWriteTimeout = [int]$cfg.timeoutSec * 1000
    $req.AllowAutoRedirect = $false
    $req.UserAgent = 'po0fw-ps'
    # 绕过系统代理。注意 TUN 模式绕不过去，那要靠 Clash 里的
    # DIRECT 规则（见 override.yaml）。
    $req.Proxy = $null
    # 三种模式的判断都在 C# 校验器里，strict 也走它（返回 errors == None）。
    # C# 编译失败时留空，退回系统默认校验（等价于 strict）。
    if ($null -ne $script:CertCallback) { $req.ServerCertificateValidationCallback = $script:CertCallback }

    $resp = $req.GetResponse()
    try {
      $result.code = [int]$resp.StatusCode
      $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
      try { $result.body = $sr.ReadToEnd() } finally { $sr.Dispose() }
    } finally { $resp.Close() }
  } catch [System.Net.WebException] {
    $we = $_.Exception
    if ($we.Response) {
      # 非 2xx 也会抛 WebException，但这是服务端的明确答复，不该重试
      try {
        $result.code = [int]$we.Response.StatusCode
        $sr = New-Object System.IO.StreamReader($we.Response.GetResponseStream())
        try { $result.body = $sr.ReadToEnd() } finally { $sr.Dispose() }
      } catch { $result.error = $we.Message }
      finally { try { $we.Response.Close() } catch { } }
    } else {
      $result.error = $we.Message
    }
  } catch {
    $result.error = $_.Exception.Message
  }
  return $result
}

# 只对传输层失败重试；服务端给了明确答复（含 401 token 错、403 槽位冲突）就不再试
function Invoke-Po0PostWithRetry {
  # 传输失败、3xx、5xx 才重试，每次换下一个接口；IP 接口对无效 token 只回 302，
  # 换到 console 才会得到明确的 401。
  param([object[]]$Endpoints)
  $attempt = 1
  while ($true) {
    $e = $Endpoints[($attempt - 1) % $Endpoints.Count]
    $r = Invoke-Po0Post -Method $e.method -Url $e.url
    $retryable = $r.code -eq 0 -or ($r.code -ge 300 -and $r.code -lt 400) -or $r.code -ge 500
    if (-not $retryable) { return $r }
    if ($attempt -ge [int]$cfg.maxAttempts) { return $r }
    Start-Sleep -Seconds ([int]$cfg.retryBaseSec * $attempt)
    $attempt++
  }
}

# ---------- -ShowPin ----------

if ($ShowPin) {
  $u = [uri]$(if ($cfg.api) { [string]$cfg.api } else { $apiPrimary })
  $probe = '{0}://{1}/' -f $u.Scheme, $u.Authority
  [Po0FwCertV2]::Mode = 'insecure'      # 取指纹时先放行，否则自签证书连不上
  [Po0FwCertV2]::LastFingerprint = ''
  try {
    $req = [System.Net.HttpWebRequest]::CreateHttp($probe)
    $req.Method = 'HEAD'
    $req.Timeout = 15000
    $req.Proxy = $null
    $req.ServerCertificateValidationCallback = $script:CertCallback
    # 握手成功即可拿到指纹，HTTP 状态码是什么无所谓
    try { $req.GetResponse().Close() } catch { }
  } catch { }
  $captured = [Po0FwCertV2]::LastFingerprint
  if (-not $captured) {
    Write-Host "取证书失败：确认 $probe 可达"
    exit 1
  }
  Write-Host ''
  Write-Host '把下面两项填进 po0fw.json：'
  Write-Host ''
  Write-Host ('  "tls": "pinned",')
  Write-Host ('  "pin": "sha256//{0}"' -f $captured)
  Write-Host ''
  Write-Host '注意：这是整张证书的 SHA-256，和 po0fw.sh --pin 的 SPKI 公钥指纹不是一回事，不要互相套用。'
  exit 0
}

# ---------- 主流程 ----------

if (-not $cfg.tokens) {
  Write-Log "❌ 未配置 token：在 $ConfigPath 的 tokens 字段填入 pgnfw_token（如 pgnfw_xxx）"
  Show-Po0Notify -Status error -Subtitle '未配置 token' -Body "在 $ConfigPath 的 tokens 字段填入 pgnfw_token（如 pgnfw_xxx）"
  exit 2
}
if (@('strict', 'pinned', 'insecure') -notcontains $cfg.tls) {
  Write-Log "❌ tls 只能是 strict / pinned / insecure，当前是 $($cfg.tls)"
  Show-Po0Notify -Status error -Subtitle 'tls 无效' -Body "只能是 strict / pinned / insecure，当前是 $($cfg.tls)"
  exit 2
}
if ($cfg.tls -ne 'strict' -and -not $script:CertTypeReady) {
  Write-Log "❌ tls=$($cfg.tls) 需要内置证书校验器，但它编译失败：$($script:CertTypeError)"
  Write-Log '   可先改用 tls=strict 试试；若确实需要 pinned/insecure，请把上面这条报错发给维护者'
  Show-Po0Notify -Status error -Subtitle '证书校验器不可用' -Body $script:CertTypeError
  exit 2
}
if ($cfg.tls -eq 'pinned' -and -not $cfg.pin) {
  Write-Log '❌ tls=pinned 但没填 pin，先跑 .\po0fw.ps1 -ShowPin'
  Show-Po0Notify -Status error -Subtitle 'tls=pinned 但没填 pin' -Body '先跑 .\po0fw.ps1 -ShowPin'
  exit 2
}

function Get-Prop {
  param($Obj, [string[]]$Keys)
  if ($null -eq $Obj -or -not ($Obj -is [System.Management.Automation.PSCustomObject])) { return $null }
  foreach ($k in $Keys) {
    if ($Obj.PSObject.Properties.Name -contains $k) {
      $v = $Obj.$k
      # 数组要用逗号包一层返回，否则会被管道展开（单元素变标量、空数组变 $null）
      if ($v -is [System.Array]) { return ,$v }
      if ($null -ne $v -and "$v" -ne '') { return $v }
    }
  }
  return $null
}

function Hide-Token { param([string]$Text) return ($Text -replace 'pgnfw_[0-9A-Za-z]+', 'pgnfw_***') }

# 分隔符兼容 , | ; 和空白。每段几种写法：
#   pgnfw_xxx[@槽位]         只填 token，只走两个 IP 接口
#   1467:pgnfw_xxx[@槽位]   serviceId:token，多一个 console 备用接口
#   ...firewall.php?action=add&serviceId=1467&token=pgnfw_xxx[&slot=0]   console 整条链接
#   .../api/firewall/pgnfw_xxx/add[?slot=0]                              IP 接口整条链接
# 必须用 @() 包住：只剩一项时管道会返回标量，StrictMode 下对它取 .Count 会直接抛错。
$items = @(([string]$cfg.tokens) -split '[,|;\s]+' | Where-Object { $_ -match 'pgnfw_' })
if ($items.Count -eq 0) {
  Write-Log '❌ tokens 里没有合法的配置项（应为 pgnfw_xxx 或 1467:pgnfw_xxx）'
  Show-Po0Notify -Status error -Subtitle '未配置 token' -Body 'tokens 里没有合法的 pgnfw_token'
  exit 2
}

$okCount = 0
$total = 0
$exitIp = '?'
$changed = $false
$lines = New-Object System.Collections.Generic.List[string]

foreach ($item in $items) {
  $sid = ''
  $token = ''
  $slot = ''
  if ($item -match '(?:[?&]token=|/api/firewall/)(pgnfw_[0-9A-Za-z]+)') {
    $token = $Matches[1]
    if ($item -match '[?&]serviceId=(\d+)') { $sid = $Matches[1] }
    if ($item -match '[?&]slot=(\d+)') { $slot = $Matches[1] }
  } elseif ($item -match '^(?:(\d+)[:：])?(pgnfw_[0-9A-Za-z]+)(?:@(\S*))?$') {
    if ($Matches.ContainsKey(1)) { $sid = $Matches[1] }
    $token = $Matches[2]
    if ($Matches.ContainsKey(3)) { $slot = $Matches[3] }
  } else {
    continue
  }
  $total++
  $idx = $total

  $pinTag = if ($slot) { " 📌$slot" } else { '' }
  $head = "#$idx$pinTag"

  $applied = $false
  $currentIp = ''

  if ($cfg.api -and -not $sid) {
    $lines.Add("$head ❌ 缺 serviceId：设了 api 时必须写成 1467:pgnfw_xxx（数字换成你的）")
    Write-Log "$head 缺 serviceId（api 自定义接口需要）"
  } else {
    $slotArg = if ($slot) { 'slot=' + [uri]::EscapeDataString($slot) } else { '' }
    $query = '?action=add&serviceId={0}&token={1}' -f $sid, $token
    if ($slotArg) { $query += '&' + $slotArg }
    $ipPath = "/$token/add"
    if ($slotArg) { $ipPath += '?' + $slotArg }
    if ($cfg.api) {
      $endpoints = @(@{ method = 'GET'; url = [string]$cfg.api + $query })
    } else {
      $endpoints = @(@{ method = 'POST'; url = $apiPrimary + $ipPath })
      if ($sid) { $endpoints += @{ method = 'GET'; url = $apiConsole + $query } }
      $endpoints += @{ method = 'POST'; url = $apiLegacy + $ipPath }
    }

    $r = Invoke-Po0PostWithRetry -Endpoints $endpoints

    if ($r.code -eq 0) {
      $lines.Add("$head ❌ 请求失败: $(Hide-Token $r.error)")
      Write-Log "$head 请求失败（已重试 $($cfg.maxAttempts) 次）: $(Hide-Token $r.error)"
    } else {
      $data = $null
      if ($r.body) { try { $data = $r.body | ConvertFrom-Json } catch { } }
      $msg = Hide-Token ([string](Get-Prop $data @('message', 'msg', 'error')))
      $bodyCode = Get-Prop $data @('code')
      # 兼容 {code, message, data:{...}} 外面再包一层的写法
      $p = $data
      $inner = Get-Prop $data @('data')
      if ($inner -is [System.Management.Automation.PSCustomObject]) { $p = $inner }
      $ipVal = Get-Prop $p @('currentIp', 'current_ip', 'clientIp', 'client_ip', 'ip')
      if (-not $ipVal) { $ipVal = Get-Prop $data @('currentIp', 'current_ip', 'clientIp', 'client_ip', 'ip') }
      if ($ipVal) { $currentIp = [string]$ipVal; $exitIp = $currentIp }
      $v6 = if ($currentIp -like '*:*') { ' ⚠️ 服务端看到的是 IPv6 出口' } else { '' }
      $snippet = Hide-Token $(if ($r.body.Length -gt 300) { $r.body.Substring(0, 300) } else { $r.body })

      $bodyFail = ($bodyCode -is [int] -or $bodyCode -is [long]) -and [int]$bodyCode -ge 400
      if ($data -and ($data.PSObject.Properties.Name -contains 'success') -and $data.success -eq $false) { $bodyFail = $true }

      if ($r.code -eq 401) {
        $lines.Add("$head ❌ HTTP 401 $(if ($msg) { $msg } else { 'Unauthorized' })（serviceId 与 token 对不上，或 token 已在面板重置）")
        Write-Log "$head HTTP 401: $msg"
      } elseif ($r.code -eq 403) {
        $lines.Add("$head ❌ HTTP 403 $msg（槽位冲突时需先去面板删旧槽位；没有 message 多半是被 Cloudflare 拦了）")
        Write-Log "$head HTTP 403: $snippet"
      } elseif ($r.code -ge 300 -and $r.code -lt 400) {
        $lines.Add("$head ❌ HTTP $($r.code) 接口返回跳转，多半是 token 无效，或接口又换了地址")
        Write-Log "$head HTTP $($r.code)（跳转）"
      } elseif ($r.code -lt 200 -or $r.code -ge 300) {
        $lines.Add("$head ❌ HTTP $($r.code) $msg")
        Write-Log "$head HTTP $($r.code): $snippet"
      } elseif (-not $data) {
        $lines.Add("$head ❌ 响应不是 JSON")
        Write-Log "$head 响应无法解析: $snippet"
      } elseif ($bodyFail) {
        $lines.Add("$head ❌ $(if ($msg) { $msg } else { '服务端拒绝' })")
        Write-Log "$head 失败: $snippet"
      } elseif (($p.PSObject.Properties.Name -contains 'enabled') -and $p.enabled -eq $false) {
        $lines.Add("$head ⚠️ 防火墙未启用")
        Write-Log "$head 防火墙未启用"
      } else {
        $rawList = $null
        if ($inner -is [System.Array]) { $rawList = $inner }
        else { $rawList = Get-Prop $p @('whitelist', 'list', 'ips', 'items') }
        if ($null -ne $rawList -and $currentIp) {
          # 服务端可能把 whitelist 与 currentIp 都归一化成 x.x.x.0/24
          $wl = @()
          foreach ($e in @($rawList)) {
            if ($e -is [string]) { $wl += $e }
            else {
              $ip = Get-Prop $e @('ip', 'cidr', 'address')
              if ($ip) { $wl += [string]$ip }
            }
          }
          $limit = Get-Prop $p @('limit', 'max', 'maxCount')
          if (-not $limit) { $limit = '?' }
          if ($wl -contains $currentIp) {
            $applied = $true
            $lines.Add("$head ✅ $($wl.Count)/$limit  $currentIp$v6")
          } else {
            $lines.Add("$head ❌ 加白未生效（白名单里没有当前出口 $currentIp）")
            Write-Log "$head 未生效: $($wl -join ', ')"
          }
        } else {
          # 实测（2026-12-21）成功时照旧回显 whitelist 与 currentIp。缺了说明 po0 改了
          # 返回格式，无法确认是否加上：不算成功，留原文对照。
          $lines.Add("$head ⚠️ 返回里没有白名单或当前出口，无法确认是否加白（po0 可能改了返回格式，原文见日志）")
          Write-Log "$head 未识别的成功返回: $snippet"
        }
      }
    }
    if ($applied) { $okCount++ }
  }

  # 只在出口 IP 或加白状态变化时才吵，例行运行保持安静
  $stateFile = Join-Path $cfg.stateDir "state_$idx"
  $newState = "{0}|{1}" -f $(if ($currentIp) { $currentIp } else { '?' }), $(if ($applied) { '1' } else { '0' })
  $oldState = ''
  if (Test-Path -LiteralPath $stateFile) {
    try { $oldState = (Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8).Trim() } catch { }
  }
  if ($newState -ne $oldState) {
    try { Set-Content -LiteralPath $stateFile -Value $newState -Encoding UTF8 -NoNewline } catch { }
    $changed = $true
  }
}

$summary = "po0 加白 $okCount/$total · 出口 $exitIp"
$detail = ($lines -join [Environment]::NewLine)

if ($changed -or $okCount -ne $total) {
  Write-Log ($summary + [Environment]::NewLine + $detail)
} elseif ($Show) {
  Write-Host $summary
  Write-Host $detail
}

if ($okCount -eq $total) {
  Show-Po0Notify -Status ok -Subtitle $summary -Body $detail -StateChanged $changed
  exit 0
}
Show-Po0Notify -Status fail -Subtitle $summary -Body $detail -StateChanged $changed
exit 1
