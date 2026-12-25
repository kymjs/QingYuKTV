# Extract the QQ Music login state (authst + uin) from the running QQMusic client.
#
# Technique is the same as qmunlock's core/credentials.rs and the earlier
# tests/tools/get-authst.ps1: enumerate QQMusic processes, open them with
# PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, walk the committed regions with
# VirtualQueryEx, and read them with ReadProcessMemory.
#
# What we look for is NOT just the bare "authst" string. The client keeps
# several unrelated authst-looking blobs in memory (legacy XML analytics
# payloads carry their own <authst>...</authst>). The live one lives in the
# request header the client actually sends:
#
#   {"comm":{"_channelid":"0",...,"authst":"...","ct":"19","cv":"2276",
#            "guid":"...","tmeLoginType":1,"uin":"1152921504855439482",...}}
#
# So we locate the "comm" object by brace matching, parse it as JSON, and take
# authst / uin / ct / cv / tmeLoginType out of it. That also gives us the uin,
# which the old tool never managed to find.
#
# Output: one line of base64-encoded JSON on stdout, or a machine-readable
# error line. ASCII only, so PowerShell 5.1 (ANSI) can parse it safely.
#
# Read-only, local only.

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class QqmMem {
  [StructLayout(LayoutKind.Sequential)]
  public struct MBI {
    public IntPtr BaseAddress;
    public IntPtr AllocationBase;
    public uint AllocationProtect;
    public IntPtr RegionSize;
    public uint State;
    public uint Protect;
    public uint Type;
  }
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr, out MBI mbi, IntPtr len);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr h);
  public const uint PROCESS_QUERY_INFORMATION = 0x0400;
  public const uint PROCESS_VM_READ = 0x0010;
  public const uint MEM_COMMIT = 0x1000;
}
"@

function Emit([string]$json) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  Write-Output ([Convert]::ToBase64String($bytes))
  exit 0
}

function Fail([string]$code, [string]$message) {
  $payload = @{ ok = $false; code = $code; message = $message } | ConvertTo-Json -Compress
  Emit $payload
}

# Extract the JSON object that starts right after the given key.
# Brace matching that knows about string literals and backslash escapes.
function Extract-JsonObject {
  param([string]$Text, [int]$Start)

  $i = $Start
  $depth = 0
  $inString = $false
  $escaped = $false
  $sb = New-Object System.Text.StringBuilder
  while ($i -lt $Text.Length) {
    $c = $Text[$i]
    if ($inString) {
      [void]$sb.Append($c)
      if ($escaped) { $escaped = $false }
      elseif ($c -eq '\') { $escaped = $true }
      elseif ($c -eq '"') { $inString = $false }
      $i++
      continue
    }
    if ($c -eq '"') {
      $inString = $true
      [void]$sb.Append($c)
      $i++
      continue
    }
    if ($c -eq '{') { $depth++ }
    [void]$sb.Append($c)
    if ($c -eq '}') {
      $depth--
      if ($depth -eq 0) { return $sb.ToString() }
    }
    $i++
  }
  return $null
}

# Scan one block of process memory for the login state.
#
# The authst and the uin are searched **independently** and accumulated across
# blocks, because the client's request buffer is reused and many of its copies
# are fragmented: the authst is often followed by raw binary garbage instead
# of the rest of the header, so a token and its sibling uin are frequently not
# adjacent. Taking them from whatever block has them is far more reliable
# than insisting on one well-formed JSON object.
#
# The quoted JSON form is required on purpose: the client also keeps legacy
# analytics blobs with an XML <authst>...</authst> in memory, and that one is
# not the login token we want.
function Scan-Credentials {
  param([byte[]]$Data)

  $text = [System.Text.Encoding]::ASCII.GetString($Data)
  $found = @{ authst = ''; uin = ''; ct = ''; cv = ''; loginType = ''; guid = '' }

  if (-not $found.authst) {
    $m = [regex]::Match($text, '"authst"\s*:\s*"([A-Za-z0-9_\-]{30,})"')
    if ($m.Success) { $found.authst = $m.Groups[1].Value }
  }

  if (-not $found.uin) {
    $m = [regex]::Match($text, '"uin"\s*:\s*"(\d{10,})"')
    if ($m.Success) {
      $found.uin = $m.Groups[1].Value
    } else {
      # 兜底：客户端还会在 UTF-16 字符串表里存 q_q_uin=...
      $text16 = [System.Text.Encoding]::Unicode.GetString($Data)
      $m = [regex]::Match($text16, 'q_q_uin\s*=\s*(\d{10,})')
      if ($m.Success) { $found.uin = $m.Groups[1].Value }
    }
  }

  if (-not $found.ct) {
    $m = [regex]::Match($text, '"ct"\s*:\s*"(\d{1,4})"')
    if ($m.Success) { $found.ct = $m.Groups[1].Value }
  }
  if (-not $found.cv) {
    $m = [regex]::Match($text, '"cv"\s*:\s*"(\d{1,6})"')
    if ($m.Success) { $found.cv = $m.Groups[1].Value }
  }
  if (-not $found.loginType) {
    $m = [regex]::Match($text, '"tmeLoginType"\s*:\s*(\d{1,3})')
    if ($m.Success) { $found.loginType = $m.Groups[1].Value }
  }
  if (-not $found.guid) {
    $m = [regex]::Match($text, '"guid"\s*:\s*"([0-9A-Za-z]{8,})"')
    if ($m.Success) { $found.guid = $m.Groups[1].Value }
  }

  return $found
}

$procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like '*qqmusic*' })
if ($procs.Count -eq 0) {
  Fail 'NO_PROCESS' 'QQ Music client is not running'
}

$permissionDenied = $false
$found = @{ authst = ''; uin = ''; ct = ''; cv = ''; loginType = ''; guid = '' }
foreach ($p in $procs) {
  $h = [QqmMem]::OpenProcess([QqmMem]::PROCESS_QUERY_INFORMATION -bor [QqmMem]::PROCESS_VM_READ, $false, [uint32]$p.Id)
  if ($h -eq [IntPtr]::Zero) {
    $permissionDenied = $true
    continue
  }
  try {
    $address = [IntPtr]::Zero
    while ($address.ToInt64() -lt [Int64]::MaxValue - 0x10000) {
      $mbi = New-Object QqmMem+MBI
      $mbiSize = [System.Runtime.InteropServices.Marshal]::SizeOf($mbi)
      $size = [QqmMem]::VirtualQueryEx($h, $address, [ref]$mbi, [IntPtr]$mbiSize)
      if ($size -eq [IntPtr]::Zero) { break }
      $next = [IntPtr]($mbi.BaseAddress.ToInt64() + $mbi.RegionSize.ToInt64())

      if ($mbi.State -eq [QqmMem]::MEM_COMMIT -and $mbi.RegionSize.ToInt64() -gt 0) {
        $offset = 0
        $carry = New-Object byte[] 0
        while ($offset -lt $mbi.RegionSize.ToInt64()) {
          $want = [Math]::Min(1048576, $mbi.RegionSize.ToInt64() - $offset)
          $buf = New-Object byte[] $want
          $read = [IntPtr]::Zero
          $addr = [IntPtr]($mbi.BaseAddress.ToInt64() + $offset)
          if ([QqmMem]::ReadProcessMemory($h, $addr, $buf, [IntPtr]$want, [ref]$read) -and $read.ToInt64() -gt 0) {
            $n = [int]$read.ToInt64()
            $joined = New-Object byte[] ($carry.Length + $n)
            [Array]::Copy($carry, 0, $joined, 0, $carry.Length)
            [Array]::Copy($buf, 0, $joined, $carry.Length, $n)
            $hit = Scan-Credentials $joined
            if ($hit) {
              # 逐字段累积：authst 与 uin 常常不在同一块内存里
              foreach ($k in @('authst', 'uin', 'ct', 'cv', 'loginType', 'guid')) {
                if ((-not $found[$k]) -and $hit[$k]) { $found[$k] = $hit[$k] }
              }
              if ($found.authst -and $found.uin) { break }
            }
            $keep = [Math]::Min(8192, $joined.Length)
            $carry = New-Object byte[] $keep
            [Array]::Copy($joined, $joined.Length - $keep, $carry, 0, $keep)
          }
          $offset += $want
        }
      }
      if ($found.authst -and $found.uin) { break }
      if ($next.ToInt64() -le $address.ToInt64()) { break }
      $address = $next
    }
    if ($found.authst -and $found.uin) {
      $found['process'] = $p.ProcessName
      $found['pid'] = [int]$p.Id
      $found['ok'] = $true
      Emit ($found | ConvertTo-Json -Compress)
    }
  } finally {
    [void][QqmMem]::CloseHandle($h)
  }
}

if ($found.authst -and $found.uin) {
  $found['process'] = $p.ProcessName
  $found['pid'] = [int]$p.Id
  $found['ok'] = $true
  Emit ($found | ConvertTo-Json -Compress)
}
if ($permissionDenied) {
  Fail 'PERMISSION' 'Cannot read QQ Music process memory (access denied). Run the service as administrator, or run QQ Music as a normal user.'
}
Fail 'NOT_FOUND' 'No usable authst/uin found in the QQ Music process memory'
