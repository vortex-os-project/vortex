# computer-use -- P1 read_ui (throwaway PoC) -- CLI adapter over the shared logic in lib.ps1.
# Active/targeted window UIA tree (elements, roles, coordinates, id) + TextPattern body text -> JSON, zero images. Logic lives in lib.ps1::Get-AxReadUi.
param(
  [int]$MaxDepth = 5,
  [int]$MaxElements = 70,
  [int]$TextCap = 1500,
  [ValidateSet('foreground','cursor')] [string]$Target = 'foreground',
  [string]$WindowMatch = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')
Initialize-AxEnv
Get-AxReadUi -MaxDepth $MaxDepth -MaxElements $MaxElements -TextCap $TextCap -Target $Target -WindowMatch $WindowMatch | ConvertTo-Json -Depth 12
