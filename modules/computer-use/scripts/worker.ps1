# computer-use -- resident worker (throwaway PoC). JSON-lines adapter over the shared logic in lib.ps1 (MCP only).
# Contract: one request line on stdin (JSON {id,op,args}) -> process -> one response line on stdout (JSON -Compress). Logs go to stderr.
#   Heavy setup (.NET, Add-Type, DPI) runs once at startup. Later calls pay no setup cost = faster than per-call spawn.
#   op: probe | read_ui | capture. (watch is sent by Node over the per-call path -- avoids tying up the single worker, codex #1)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')
Initialize-AxEnv
[Console]::Error.WriteLine("[ax-worker] ready pid=$PID")

function Write-AxResponse($obj) {
  # Exactly one line (-Compress required). Depth 20 covers the read_ui tree + the {id,ok,result} wrapper (prevents tree truncation).
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 20))
  [Console]::Out.Flush()
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $line = $line.Trim()
  if ($line -eq '') { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    switch ($req.op) {
      'probe' { $res = Get-AxProbe }
      'read_ui' {
        $a = $req.args; $p = @{}
        if ($null -ne $a.maxDepth)    { $p.MaxDepth = [int]$a.maxDepth }
        if ($null -ne $a.maxElements) { $p.MaxElements = [int]$a.maxElements }
        if ($null -ne $a.textCap)     { $p.TextCap = [int]$a.textCap }
        if ($a.target)                { $p.Target = [string]$a.target }
        if ($a.windowMatch)           { $p.WindowMatch = [string]$a.windowMatch }
        $res = Get-AxReadUi @p
      }
      'capture' {
        $a = $req.args; $p = @{}
        if ($null -ne $a.boxW)            { $p.BoxW = [int]$a.boxW }
        if ($null -ne $a.boxH)            { $p.BoxH = [int]$a.boxH }
        if ($null -ne $a.scale)           { $p.Scale = [double]$a.scale }
        if ($null -ne $a.maxSide)         { $p.MaxSide = [int]$a.maxSide }
        if ($null -ne $a.maxPixels)       { $p.MaxPixels = [long]$a.maxPixels }
        if ($a.detail)                    { $p.Detail = [string]$a.detail }
        if ($a.region)                    { $p.Region = [string]$a.region }
        if ($a.windowMatch)               { $p.WindowMatch = [string]$a.windowMatch }
        if ($a.monitor)                   { $p.Monitor = [string]$a.monitor }
        if ($null -ne $a.watchFrames)     { $p.WatchFrames = [int]$a.watchFrames }
        if ($null -ne $a.intervalMs)      { $p.IntervalMs = [int]$a.intervalMs }
        if ($a.changeOnly)                { $p.ChangeOnly = $true }
        if ($null -ne $a.changeThreshold) { $p.ChangeThreshold = [double]$a.changeThreshold }
        if ($a.outDir)                    { $p.OutDir = [string]$a.outDir }
        $res = Invoke-AxCapture @p
      }
      'poll_change' {
        $a = $req.args; $p = @{}
        if ($null -ne $a.boxW)            { $p.BoxW = [int]$a.boxW }
        if ($null -ne $a.boxH)            { $p.BoxH = [int]$a.boxH }
        if ($null -ne $a.scale)           { $p.Scale = [double]$a.scale }
        if ($null -ne $a.maxSide)         { $p.MaxSide = [int]$a.maxSide }
        if ($null -ne $a.maxPixels)       { $p.MaxPixels = [long]$a.maxPixels }
        if ($a.detail)                    { $p.Detail = [string]$a.detail }
        if ($a.includeImage)              { $p.IncludeImage = $true }
        if ($a.region)                    { $p.Region = [string]$a.region }
        if ($a.windowMatch)               { $p.WindowMatch = [string]$a.windowMatch }
        if ($a.monitor)                   { $p.Monitor = [string]$a.monitor }
        if ($null -ne $a.changeThreshold) { $p.ChangeThreshold = [double]$a.changeThreshold }
        if ($a.watchId)                   { $p.WatchId = [string]$a.watchId }
        if ($a.reset)                     { $p.Reset = $true }
        if ($a.outDir)                    { $p.OutDir = [string]$a.outDir }
        $res = Invoke-AxPollChange @p
      }
      'beep' {
        $a = $req.args; $p = @{}
        if ($a.pattern)                          { $p.Pattern = [string]$a.pattern }
        if ($a.PSObject.Properties['count'])     { $p.Count = [int]$a.count }       # when unset, $a.count auto-returns .Count(=1) -> must check the property exists
        if ($null -ne $a.frequency)              { $p.Frequency = [int]$a.frequency }
        if ($null -ne $a.durationMs)             { $p.DurationMs = [int]$a.durationMs }
        if ($null -ne $a.frequency2)             { $p.Frequency2 = [int]$a.frequency2 }   # per-window motif (beep-signature.mjs)
        $res = Invoke-AxBeep @p
      }
      default { throw "unknown op: $($req.op)" }
    }
    Write-AxResponse ([ordered]@{ id = $id; ok = $true; result = $res })
  } catch {
    Write-AxResponse ([ordered]@{ id = $id; ok = $false; error = "$($_.Exception.Message)" })
  }
}
