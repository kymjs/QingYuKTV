$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$venv = Join-Path $root 'data\separator-venv'
$pyCandidates = @(
    "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
    "$env:ProgramFiles\Python312\python.exe"
)
$python = $pyCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $python) { throw '未找到 Python 3.12，无法安装伴奏分离环境。' }

Write-Host "使用 Python: $python"
if (-not (Test-Path (Join-Path $venv 'Scripts\python.exe'))) {
    New-Item -ItemType Directory -Force -Path (Join-Path $root 'data') | Out-Null
    & $python -m venv $venv
}
$venvPy = Join-Path $venv 'Scripts\python.exe'
& $venvPy -m pip install --upgrade pip
& $venvPy -m pip install "audio-separator" "onnxruntime-directml"
Write-Host '伴奏分离环境已就绪。'
