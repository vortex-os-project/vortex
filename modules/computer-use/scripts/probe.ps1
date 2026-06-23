# computer-use -- P0.5 probe (throwaway PoC) -- CLI adapter over the shared logic in lib.ps1.
# Output = a single JSON blob. Logic lives in lib.ps1::Get-AxProbe.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')
Initialize-AxEnv
Get-AxProbe | ConvertTo-Json -Depth 6
