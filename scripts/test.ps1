param(
  [int]$Port = 8000,
  [string]$HostAddress = "127.0.0.1",
  [switch]$NoPause
)
$ErrorActionPreference = "Stop"

# 双击 .ps1 时，Windows 会用 `powershell -File` 拉起一个独立控制台，
# 脚本一结束窗口立刻关闭 —— 报错和测试结果都会一闪而过。
# 检测到是 -File 拉起的就停下来等回车；CI / 自动化调用加 -NoPause 跳过。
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
$python = Join-Path $backend ".venv\Scripts\python.exe"
if (-not (Test-Path $python)) { $python = "python" }

$failed = 0
try {
  try {
    $health = Invoke-WebRequest "http://${HostAddress}:$Port/api/health" -UseBasicParsing -TimeoutSec 5
    Write-Host "后端已就绪：$($health.Content)" -ForegroundColor Green
  } catch {
    Write-Host "后端未在 http://${HostAddress}:$Port 运行，请先执行 scripts\start.ps1" -ForegroundColor Red
    Write-Host "（在另一个 PowerShell 窗口里运行它，再回来跑测试）" -ForegroundColor Yellow
    exit 1
  }

  Set-Location $backend
  $tests = Get-ChildItem -Path "tests" -Filter "test_*.py" | Sort-Object Name
  if ($tests.Count -eq 0) {
    Write-Host "backend\tests 下没有找到 test_*.py" -ForegroundColor Red
    exit 1
  }
  foreach ($t in $tests) {
    Write-Host "==> $($t.Name)" -ForegroundColor Cyan
    & $python $t.FullName
    if ($LASTEXITCODE -ne 0) { $failed++ }
  }
  if ($failed -gt 0) {
    Write-Host "$failed 个测试文件失败" -ForegroundColor Red
    exit 1
  }
  Write-Host "全部测试通过" -ForegroundColor Green
} catch {
  # $ErrorActionPreference = "Stop" 下任何未预期错误都会直接终止脚本，
  # 这里兜住并打印，否则窗口同样会瞬间消失。
  Write-Host ""
  Write-Host "测试脚本异常终止：$($_.Exception.Message)" -ForegroundColor Red
  if ($_.InvocationInfo -and $_.InvocationInfo.PositionMessage) {
    Write-Host $_.InvocationInfo.PositionMessage -ForegroundColor DarkGray
  }
  $failed++
} finally {
  Stop-IfDoubleClicked
}

if ($failed -gt 0) { exit 1 }
