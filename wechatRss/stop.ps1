$ErrorActionPreference = 'Stop'
$taskPidFile = Join-Path $PSScriptRoot 'work\server.pid'
if (-not (Test-Path -LiteralPath $taskPidFile)) { Write-Host '没有记录的服务进程。'; exit 0 }
$taskProcessId = [int](Get-Content -LiteralPath $taskPidFile)
$taskProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$taskProcessId"
if ($taskProcess -and $taskProcess.Name -eq 'node.exe' -and $taskProcess.CommandLine -match 'dist[/\\]main\.js') {
  $taskOwner = Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue
  if ($taskOwner.OwningProcess -contains $taskProcessId) {
    Stop-Process -Id $taskProcessId
    Remove-Item -LiteralPath $taskPidFile
    Write-Host 'WeWe RSS 已停止。'
  } else { throw '记录的进程未监听4000，拒绝停止。' }
} else { Write-Host '原服务进程已退出。' }
