# 双击或在终端执行：在本机直接启动轻羽K歌 Node 服务。
$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

function Pause-IfNeeded {
    if ($env:JUNYAO_NO_PAUSE -eq '1') { return }
    Write-Host ''
    Write-Host '按回车键退出...'
    [void][System.Console]::ReadLine()
}

function Get-ProjectRoot {
    return (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
}

function Get-LanIPv4 {
    try {
        return @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object {
                $_.IPAddress -notlike '127.*' -and
                $_.IPAddress -notlike '169.254.*' -and
                $_.PrefixOrigin -ne 'WellKnown' -and
                $_.InterfaceAlias -notmatch 'vEthernet|WSL|Docker|Loopback|Hyper-V|Virtual|Bluetooth'
            } |
            Select-Object -ExpandProperty IPAddress -Unique)
    } catch {
        return @()
    }
}

function Test-Command([string]$Name) {
    return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Stop-LegacyDockerIfNeeded {
    if (-not (Test-Command 'docker')) { return }
    try {
        $running = docker ps --filter 'name=junyao-ktv' --format '{{.Names}}' 2>$null
        if ($running -match 'junyao-ktv') {
            Write-Host '检测到旧的 Docker 容器仍占用 8083，正在停止...'
            docker stop junyao-ktv | Out-Null
        }
    } catch {}
}

function Ensure-MusicLibraryLink([string]$Root) {
    $mvDir = Join-Path $Root 'mv'
    $link = Join-Path $mvDir 'music'
    $music = Join-Path $env:USERPROFILE 'Music'
    New-Item -ItemType Directory -Force -Path $mvDir | Out-Null
    if (-not (Test-Path $music)) { return }
    if (Test-Path $link) {
        $item = Get-Item $link -Force
        $isLink = [bool]$item.LinkType
        $isEmpty = -not (Get-ChildItem $link -Force -ErrorAction SilentlyContinue)
        if ($isLink -or -not $isEmpty) { return }
        Write-Host "发现空的 mv\\music 目录，改为联接到本机音乐库"
        Remove-Item $link -Force
    }
    Write-Host "正在把本机音乐库接入曲库: $music -> $link"
    cmd /c "mklink /J `"$link`" `"$music`"" | Out-Null
    if (-not (Test-Path $link)) {
        throw "无法创建曲库联接: $link"
    }
}

try {
    $root = Get-ProjectRoot
    Set-Location $root
    Write-Host '========================================'
    Write-Host ' 轻羽K歌 - 本机 Node 服务'
    Write-Host '========================================'
    Write-Host "项目目录: $root"

    if (-not (Test-Command 'node')) { throw '未找到 Node.js。请先安装 Node.js 20 或更高版本。' }
    if (-not (Test-Command 'npm')) { throw '未找到 npm。请重新安装 Node.js。' }
    if (-not (Test-Command 'ffmpeg')) { throw '未找到 ffmpeg。请先安装 ffmpeg 并确保它在 PATH 里。' }
    if (-not (Test-Command 'ffprobe')) { throw '未找到 ffprobe。请先安装 ffmpeg 并确保它在 PATH 里。' }

    $serverDir = Join-Path $root 'server'
    if (-not (Test-Path (Join-Path $serverDir 'index.js'))) {
        throw "找不到服务端入口: $serverDir\index.js"
    }

    New-Item -ItemType Directory -Force -Path (Join-Path $root 'data') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $root 'mv') | Out-Null
    Ensure-MusicLibraryLink $root
    Stop-LegacyDockerIfNeeded

    if (-not (Test-Path (Join-Path $serverDir 'node_modules'))) {
        Write-Host '首次启动，正在安装服务端依赖...'
        Push-Location $serverDir
        try {
            npm install --omit=dev
            if ($LASTEXITCODE -ne 0) { throw "npm install 失败，退出码 $LASTEXITCODE" }
        } finally {
            Pop-Location
        }
    }

    $sepPy = Join-Path $root 'data\separator-venv\Scripts\python.exe'
    if (-not (Test-Path $sepPy)) {
        Write-Host '未检测到伴奏分离环境。原唱仍可播放，安装后即可生成伴奏：'
        Write-Host '  scripts\setup-separator.bat'
    }

    $env:PORT = if ($env:PORT) { $env:PORT } else { '8083' }
    $env:DATA_DIR = if ($env:DATA_DIR) { $env:DATA_DIR } else { (Join-Path $root 'data') }
    $env:MV_DIR = if ($env:MV_DIR) { $env:MV_DIR } else { (Join-Path $root 'mv') }

    Write-Host ''
    Write-Host '服务启动后可以打开：'
    Write-Host '  本机大屏  http://127.0.0.1:8083/tv/'
    Write-Host '  本机点歌  http://127.0.0.1:8083/m/'
    Write-Host '  本机后台  http://127.0.0.1:8083/admin/'
    foreach ($ip in Get-LanIPv4) {
        Write-Host "  局域网    http://${ip}:8083/tv/"
    }
    Write-Host ''
    Write-Host '关闭这个窗口即停止服务。'
    Write-Host ''

    Set-Location $serverDir
    node index.js
    exit $LASTEXITCODE
} catch {
    Write-Host ''
    Write-Host "启动失败: $($_.Exception.Message)" -ForegroundColor Red
    Pause-IfNeeded
    exit 1
}
