# computer-use -- classify_activity raw-signal adapter over lib.ps1::Get-AxClassifyActivity.
# Output = a single JSON blob of raw signals (foreground process/title, notification state, UIA count, fullscreen).
# The JS side (activity.mjs) derives the activity class from these. Read-only, no images.
param([int]$UiaCap = 60)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')
Initialize-AxEnv
Get-AxClassifyActivity -UiaCap $UiaCap | ConvertTo-Json -Depth 4
