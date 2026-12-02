$ErrorActionPreference = 'Stop'
$taskRoot = $PSScriptRoot
$taskServer = Join-Path $taskRoot 'wewe-rss\apps\server'
$taskWork = Join-Path $taskRoot 'work'
New-Item -ItemType Directory -Path $taskWork -Force | Out-Null
if ((Test-Path -LiteralPath (Join-Path $taskWork 'server.pid')) -and (Get-Process -Id ([int](Get-Content -LiteralPath (Join-Path $taskWork 'server.pid'))) -ErrorAction SilentlyContinue)) {
  Write-Host '端口 4000 已有服务监听，请访问 http://127.0.0.1:4000/dash 检查。'
  exit 0
}
if (-not (Test-Path -LiteralPath (Join-Path $taskServer 'dist\main.js'))) { throw '请先构建后端。' }
if (-not (Test-Path -LiteralPath (Join-Path $taskServer 'client\index.hbs'))) { throw '请先构建前端。' }
$taskNode = (Get-Command node).Source
$taskProcess = Start-Process -FilePath $taskNode -ArgumentList 'dist/main.js' -WorkingDirectory $taskServer -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $taskWork 'server.log') -RedirectStandardError (Join-Path $taskWork 'server-error.log')
$taskProcess.Id | Set-Content -LiteralPath (Join-Path $taskWork 'server.pid')
for ($taskAttempt = 0; $taskAttempt -lt 30; $taskAttempt++) {
  Start-Sleep -Seconds 1
  if ($taskProcess.HasExited) { throw '服务退出，请检查 work/server.log 与 work/server-error.log。' }
  try {
    $taskResponse = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:4000/dash' -TimeoutSec 2
    if ($taskResponse.StatusCode -eq 200) {
      Write-Host "WeWe RSS 已启动，PID=$($taskProcess.Id)，后台 http://127.0.0.1:4000/dash"
      exit 0
    }
  } catch { }
}
throw '服务启动等待超时，请检查日志。'
