param(
  [int]$Port = 8000,
  [string]$HostAddress = "127.0.0.1",
  [switch]$NoPause
)
$ErrorActionPreference = "Stop"

# 双击 .ps1 时窗口会在脚本结束后立刻关闭，错误提示会一闪而过。
# 检测到是 `powershell -File` 拉起的就停下来等回车；自动化调用加 -NoPause 跳过。
function Stop-IfDoubleClicked {
  if ($NoPause) { return }
  try {
    $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID").CommandLine
  } catch { return }
  if ($cmd -match '(?i)\s-File\s') {
    Write-Host ""
    Read-Host "按回车键关闭窗口"
  }
}

$root = Split-Path -Parent $PSScriptRoot
$backend = Join-Path $root "backend"
$venvPython = Join-Path $backend ".venv\Scripts\python.exe"

if (-not (Test-Path $venvPython)) {
  Write-Host "未找到虚拟环境 $venvPython，请先执行：" -ForegroundColor Yellow
  Write-Host "  cd $backend"
  Write-Host "  python -m venv .venv"
  Write-Host "  .venv\Scripts\python.exe -m pip install -r requirements.txt"
  Stop-IfDoubleClicked
  exit 1
}

# 端口已被占用则直接提示，避免重复启动
$existing = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($existing) {
  Write-Host "端口 $Port 已被占用（PID $($existing.OwningProcess)）。若为已有 JudgeBox 实例，直接访问 http://${HostAddress}:$Port" -ForegroundColor Yellow
  Stop-IfDoubleClicked
  exit 0
}

Set-Location $backend
Write-Host "启动 JudgeBox：http://${HostAddress}:$Port" -ForegroundColor Green
Write-Host "按 Ctrl+C 停止服务" -ForegroundColor DarkGray
& $venvPython -m uvicorn main:app --host $HostAddress --port $Port

Stop-IfDoubleClicked
