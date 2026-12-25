# Extract authst (login token) from the running QQMusic process memory.
#
# Same approach as the qmunlock Rust implementation (core/credentials.rs):
#   1. enumerate QQMusic processes
#   2. OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ)
#   3. walk memory regions with VirtualQueryEx, read them with ReadProcessMemory
#   4. look for "authst" / \"authst\" / authst= patterns, take the token after it
#   5. if not found, try the UTF-16 encoded "authst"
#
# Read-only, local only. ASCII-only output so PowerShell 5.1 (ANSI) can parse it.

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Mem {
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

function Get-TokenAfter {
  param([string]$Text, [int]$Start)
  if ($Start -ge $Text.Length) { return $null }
  $i = $Start
  while ($i -lt $Text.Length) {
    $c = $Text[$i]
    if ($c -eq ':' -or $c -eq '=' -or $c -eq ' ' -or $c -eq "`t" -or $c -eq '\' -or $c -eq '"') { $i++; continue }
    break
  }
  $sb = New-Object System.Text.StringBuilder
  while ($i -lt $Text.Length) {
    $c = $Text[$i]
    if ([char]::IsLetterOrDigit($c) -or $c -eq '-' -or $c -eq '_' -or $c -eq '=') { [void]$sb.Append($c); $i++ } else { break }
  }
  if ($sb.Length -gt 20) { return $sb.ToString() }
  return $null
}

function Find-Token {
  param([byte[]]$Data)
  $text = [System.Text.Encoding]::ASCII.GetString($Data)
  $keys = @('"authst"', '\"authst\"', 'authst=')
  foreach ($key in $keys) {
    $idx = 0
    while (($idx = $text.IndexOf($key, $idx)) -ge 0) {
      $value = Get-TokenAfter $text ($idx + $key.Length)
      if ($value) { return $value }
      $idx += $key.Length
    }
  }
  $text16 = [System.Text.Encoding]::Unicode.GetString($Data)
  $idx = 0
  while (($idx = $text16.IndexOf('authst', $idx)) -ge 0) {
    $tail = $text16.Substring($idx, [Math]::Min(4096, $text16.Length - $idx))
    $value = Get-TokenAfter $tail 6
    if ($value) { return $value }
    $idx += 6
  }
  return $null
}

$procs = Get-Process | Where-Object { $_.ProcessName -like '*qqmusic*' }
if (-not $procs) { Write-Output 'NO_PROCESS'; exit 1 }
Write-Output ('PROCESSES: ' + (($procs | ForEach-Object { "$($_.ProcessName)(PID=$($_.Id))" }) -join ', '))

foreach ($p in $procs) {
  $h = [Mem]::OpenProcess([Mem]::PROCESS_QUERY_INFORMATION -bor [Mem]::PROCESS_VM_READ, $false, [uint32]$p.Id)
  if ($h -eq [IntPtr]::Zero) {
    Write-Output "  $($p.ProcessName): cannot open process (privilege?)"
    continue
  }
  try {
    $address = [IntPtr]::Zero
    $found = $null
    while ($address.ToInt64() -lt [Int64]::MaxValue - 0x10000) {
      $mbi = New-Object Mem+MBI
      $mbiSize = [System.Runtime.InteropServices.Marshal]::SizeOf($mbi)
      $size = [Mem]::VirtualQueryEx($h, $address, [ref]$mbi, [IntPtr]$mbiSize)
      if ($size -eq [IntPtr]::Zero) { break }
      $next = [IntPtr]($mbi.BaseAddress.ToInt64() + $mbi.RegionSize.ToInt64())
      if ($mbi.State -eq [Mem]::MEM_COMMIT -and $mbi.RegionSize.ToInt64() -gt 0) {
        $offset = 0
        $carry = New-Object byte[] 0
        while ($offset -lt $mbi.RegionSize.ToInt64()) {
          $want = [Math]::Min(1048576, $mbi.RegionSize.ToInt64() - $offset)
          $buf = New-Object byte[] $want
          $read = [IntPtr]::Zero
          $addr = [IntPtr]($mbi.BaseAddress.ToInt64() + $offset)
          if ([Mem]::ReadProcessMemory($h, $addr, $buf, [IntPtr]$want, [ref]$read) -and $read.ToInt64() -gt 0) {
            $n = [int]$read.ToInt64()
            $joined = New-Object byte[] ($carry.Length + $n)
            [Array]::Copy($carry, 0, $joined, 0, $carry.Length)
            [Array]::Copy($buf, 0, $joined, $carry.Length, $n)
            $tok = Find-Token $joined
            if ($tok) { $found = $tok; break }
            $keep = [Math]::Min(4096, $joined.Length)
            $carry = New-Object byte[] $keep
            [Array]::Copy($joined, $joined.Length - $keep, $carry, 0, $keep)
          }
          $offset += $want
        }
      }
      if ($found) { break }
      if ($next.ToInt64() -le $address.ToInt64()) { break }
      $address = $next
    }
    if ($found) {
      Write-Output "AUTHST=$found"
      Write-Output "FROM=$($p.ProcessName)"
      exit 0
    }
    Write-Output "  $($p.ProcessName): no authst found in memory"
  } finally {
    [void][Mem]::CloseHandle($h)
  }
}
Write-Output 'NOT_FOUND'
exit 1
