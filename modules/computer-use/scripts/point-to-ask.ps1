# computer-use -- point-to-ask / capture (throwaway PoC) -- CLI adapter over the shared logic in lib.ps1.
# Target (priority): Region > WindowMatch > Monitor > (default) cursor. Includes watch (-WatchFrames>1). Logic lives in lib.ps1::Invoke-AxCapture.
param(
  [int]$BoxW = 600,
  [int]$BoxH = 400,
  [double]$Scale = 0,
  [int]$MaxSide = 0,
  [long]$MaxPixels = 40000000,
  [string]$Detail = 'normal',
  [string]$Region = '',
  [string]$WindowMatch = '',
  [string]$Monitor = '',
  [int]$WatchFrames = 1,
  [int]$IntervalMs = 1000,
  [switch]$ChangeOnly,
  [double]$ChangeThreshold = 2.0,
  [string]$OutDir = (Join-Path $env:TEMP 'vortex-ax-poc')
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')
Initialize-AxEnv
$params = @{
  BoxW = $BoxW; BoxH = $BoxH; Scale = $Scale; MaxSide = $MaxSide; MaxPixels = $MaxPixels; Detail = $Detail
  Region = $Region; WindowMatch = $WindowMatch; Monitor = $Monitor
  WatchFrames = $WatchFrames; IntervalMs = $IntervalMs; ChangeThreshold = $ChangeThreshold; OutDir = $OutDir
}
if ($ChangeOnly) { $params.ChangeOnly = $true }
Invoke-AxCapture @params | ConvertTo-Json -Depth 6
