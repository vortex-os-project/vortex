# computer-use -- tests for the cross-process speech coordination (speak-coord.ps1).
# Pure file-based: lock acquire/release, reflex-skip-while-held, stale reclaim (dead PID / corrupt / backstop),
# and the global reflex rate cap. No audio, no COM -- those are exercised live. Windows-only (PowerShell).
# Run: pwsh -NoProfile -File scripts/test-speak-coord.ps1   (exits non-zero on any failure)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

# Isolated state dir per run so tests never touch the user's real lock.
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cu-coord-test-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$env:VORTEX_CU_STATE_DIR = $tmp
$env:VORTEX_CU_SPEAK_LOCK_WAIT_MS = '400'    # keep the agent-wait test fast
$env:VORTEX_CU_SPEECH_MAXPERMIN = '2'

. (Join-Path $here 'speak-coord.ps1')

$pass = 0; $fail = 0
function Check($name, $cond) {
  if ($cond) { $script:pass++; Write-Host "  PASS  $name" }
  else { $script:fail++; Write-Host "  FAIL  $name" }
}

$lock = Get-CULockPath

Write-Host "=== lock acquire / release ==="
$t1 = Acquire-SpeakLock 'agent'
Check "agent acquires" ([bool]$t1)
Check "lock file exists" (Test-Path $lock)
$t2 = Acquire-SpeakLock 'reflex'
Check "reflex SKIPS while held (null)" ($null -eq $t2)
$ta = Acquire-SpeakLock 'agent'
Check "agent WAITS then times out while held (null)" ($null -eq $ta)
Release-SpeakLock $t1
Check "lock file removed on release" (-not (Test-Path $lock))
$t3 = Acquire-SpeakLock 'reflex'
Check "reflex acquires after release" ([bool]$t3)
Release-SpeakLock $t3

Write-Host "=== release only by owner (wrong token must NOT delete) ==="
$t4 = Acquire-SpeakLock 'agent'
Release-SpeakLock 'not-the-token'
Check "wrong token leaves lock intact" (Test-Path $lock)
Release-SpeakLock $t4
Check "correct token releases" (-not (Test-Path $lock))

Write-Host "=== stale reclaim: dead PID ==="
(@{ pid = 999999990; pstart = 1; token = 'x'; at = [long]([DateTime]::UtcNow.Ticks) } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $lock -Encoding UTF8 -NoNewline
$t5 = Acquire-SpeakLock 'reflex'
Check "reclaims a dead-owner lock" ([bool]$t5)
Release-SpeakLock $t5

Write-Host "=== stale reclaim: corrupt file ==="
'not json{' | Set-Content -LiteralPath $lock -Encoding UTF8 -NoNewline
$t6 = Acquire-SpeakLock 'reflex'
Check "reclaims a corrupt lock" ([bool]$t6)
Release-SpeakLock $t6

Write-Host "=== NO reclaim: live owner, fresh ==="
$me = Get-Process -Id $PID
(@{ pid = $PID; pstart = [long]$me.StartTime.Ticks; token = 'live'; at = [long]([DateTime]::UtcNow.Ticks) } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $lock -Encoding UTF8 -NoNewline
$t7 = Acquire-SpeakLock 'reflex'
Check "does NOT reclaim a live, fresh owner" ($null -eq $t7)

Write-Host "=== reclaim: live owner but past backstop ==="
$old = [long]([DateTime]::UtcNow.AddMilliseconds(-(Get-CULockBackstopMs) - 5000).Ticks)
(@{ pid = $PID; pstart = [long]$me.StartTime.Ticks; token = 'old'; at = $old } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $lock -Encoding UTF8 -NoNewline
$t8 = Acquire-SpeakLock 'reflex'
Check "reclaims a hung-but-alive owner past the backstop" ([bool]$t8)
Release-SpeakLock $t8

Write-Host "=== global reflex rate cap (cap=2) ==="
Clear-CUState 'speak-rate.json'
$r1 = Test-AndRecord-SpeechRate 'reflex'
$r2 = Test-AndRecord-SpeechRate 'reflex'
$r3 = Test-AndRecord-SpeechRate 'reflex'
Check "reflex 1 allowed" $r1
Check "reflex 2 allowed" $r2
Check "reflex 3 DENIED (over cap)" (-not $r3)
$ra = Test-AndRecord-SpeechRate 'agent'
Check "agent NEVER rate-dropped" $ra

Write-Host "=== pooled voice auto-assignment ==="
Clear-CUState 'voice-claims.json'
# Repeated claims by the SAME live owner ($PID) must hand out DISTINCT voices in alternating M/F order.
$v1 = Claim-PooledVoice $PID
$v2 = Claim-PooledVoice $PID
$v3 = Claim-PooledVoice $PID
$v4 = Claim-PooledVoice $PID
Check "1st claim = M1" ($v1 -eq 'M1')
Check "2nd claim = F1 (alternates)" ($v2 -eq 'F1')
Check "3rd claim = M2" ($v3 -eq 'M2')
Check "4th claim = F2" ($v4 -eq 'F2')
Check "all four distinct" ((@($v1,$v2,$v3,$v4) | Sort-Object -Unique).Count -eq 4)
# A claim held by a DEAD owner is pruned and its voice freed.
Clear-CUState 'voice-claims.json'
Write-CUState 'voice-claims.json' (@{ map = @{ 'M1' = 999999990 } })   # dead pid holds M1
$vd = Claim-PooledVoice $PID
Check "dead-owner voice (M1) is reclaimed" ($vd -eq 'M1')
# OwnerPid is what's recorded (not the helper PID) so it survives until the owner dies.
Clear-CUState 'voice-claims.json'
$null = Claim-PooledVoice $PID
$rec = Read-CUState 'voice-claims.json'
Check "claim records the owner pid" ([int]$rec.map.M1 -eq $PID)

Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
Write-Host ""
Write-Host "=== RESULT: $pass passed, $fail failed ==="
if ($fail -gt 0) { exit 1 }
