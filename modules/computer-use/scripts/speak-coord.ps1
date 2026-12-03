# computer-use -- cross-process speech COORDINATION (pwsh 7 or Windows PowerShell 5.1; NO install).
#
# WHY: every AI host (Claude Code, Codex CLI, Gemini CLI, ...) launches its OWN computer-use MCP server
# process from the same instance, but they all share ONE set of speakers. The in-process no-overlap gate
# (SpeechBudget in mcp-stdio.mjs) only coordinates within a single Node process, so two/three hosts talk
# over each other AND their volume-ducking compounds (0.3 * 0.3 = 9%) and never restores on a hard kill.
#
# This file is the cross-process "one set of ears": a single lock file under the per-USER state dir that the
# speak/duck path acquires before making sound and releases after. Both engines converge here -- speak.ps1
# (Heami) dot-sources audio-duck.ps1 which dot-sources this; speak-supertonic.mjs spawns audio-duck.ps1
# (-WavPath) which dot-sources this -- so the coordination covers every render path and any number of hosts.
#
# Design hardened against an adversarial review (2026-06-25):
#  - Lock RECLAIM is keyed on process liveness, NOT a bare timeout: an owner is dead only if its PID is gone
#    OR its recorded start-time no longer matches (PID reuse). A long backstop age is a last-resort safety net
#    for a hung-but-alive holder, set well above any real utterance.
#  - All shared-state reads/writes happen WHILE HOLDING THE LOCK, so the JSON never has concurrent writers.
#  - The duck baseline is restored CONDITIONALLY (only if the live volume still matches what we set), so a
#    volume the user changed mid-duck is left alone (see audio-duck.ps1 RestorePlan).

$ErrorActionPreference = 'Stop'

# Per-USER (not per-repo) runtime state: speakers belong to the logged-in user, not a checkout. Prefer
# %LOCALAPPDATA%, fall back to ~/.vortex/computer-use (where the Supertonic models already live). Override
# with VORTEX_CU_STATE_DIR for tests.
function Get-CUStateDir {
  $d = $env:VORTEX_CU_STATE_DIR
  if (-not $d) {
    if ($env:LOCALAPPDATA) { $d = Join-Path $env:LOCALAPPDATA 'vortex-computer-use' }
    else { $d = Join-Path (Join-Path $HOME '.vortex') 'computer-use' }
  }
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  return $d
}

function Get-CULockPath { Join-Path (Get-CUStateDir) 'speak.lock' }

# Tunables (env-overridable; defaults are conservative).
function Get-CULockWaitMs([string]$Priority) {
  # Agent-authored speech WAITS for the ears; low-value reflex/OCR lines SKIP if busy (don't queue stale screen reads).
  if ($Priority -eq 'agent') {
    # Honor an EXPLICIT 0 as "skip if busy" (the reply-voice hook sets this so a backstop reply never QUEUES — it
    # plays only if the ears are free, else it's dropped, so rapid turns can't backlog stale late speech). -ge 0
    # (not -gt 0) so 0 is accepted; unset -> the normal 15s wait.
    $v = -1; if ([int]::TryParse($env:VORTEX_CU_SPEAK_LOCK_WAIT_MS, [ref]$v) -and $v -ge 0) { return $v }
    return 15000
  }
  return 0   # reflex: no wait
}
function Get-CULockBackstopMs {
  $v = 0; if ([int]::TryParse($env:VORTEX_CU_SPEAK_LOCK_BACKSTOP_MS, [ref]$v) -and $v -gt 0) { return $v }
  # Must stay ABOVE the longest LEGITIMATE hold, or a live holder gets reclaimed mid-speech.
  # The Node watchdog (mcp-stdio.mjs) now scales an AGENT utterance up to a 5-min (300000ms) cap
  # — so this backstop is 6 min (cap + 1-min margin), not the old 60s (=2x the former 30s flat cap).
  # PID-gone / PID-reuse still reclaim INSTANTLY (Test-CULockStale); this only bounds the rare
  # "alive but hung, never released" last resort.
  return 360000
}

# Is the recorded lock owner provably gone? Dead if: PID not running, OR running but its StartTime no longer
# matches what we recorded (PID was reused by a different process). A still-alive matching owner is NOT stale
# unless the backstop age has elapsed (hung-but-alive last resort).
function Test-CULockStale($info) {
  if ($null -eq $info) { return $true }   # unparseable/corrupt -> safe to reclaim
  try {
    $p = Get-Process -Id ([int]$info.pid) -ErrorAction Stop
    if ($info.pstart -and ([long]$p.StartTime.Ticks -ne [long]$info.pstart)) { return $true }   # PID reuse
  } catch { return $true }   # PID gone
  # Owner is alive and identity matches -> only stale past the long backstop.
  try {
    $ageMs = ([DateTime]::UtcNow.Ticks - [long]$info.at) / 10000
    if ($ageMs -gt (Get-CULockBackstopMs)) { return $true }
  } catch {}
  return $false
}

function Read-CULockInfo($path) {
  try { return (Get-Content -Raw -LiteralPath $path -ErrorAction Stop | ConvertFrom-Json) } catch { return $null }
}

# Acquire the global speak lock. Returns an opaque token string on success, or $null if not acquired
# (busy+reflex, or wait timed out). Atomicity: FileMode.CreateNew is an atomic create-or-fail across both
# PowerShell hosts and against Node's fs.open('wx'). Stale locks are reclaimed by an atomic Move (only one
# racer can rename the file), then the winner re-competes via CreateNew -- never "assume you won".
function Acquire-SpeakLock([string]$Priority = 'agent', [string]$LockPath = '') {
  $lock = if ($LockPath) { $LockPath } else { Get-CULockPath }
  $token = [Guid]::NewGuid().ToString('N')
  $waitMs = Get-CULockWaitMs $Priority
  $deadline = [DateTime]::UtcNow.AddMilliseconds($waitMs)
  while ($true) {
    try {
      $fs = [System.IO.File]::Open($lock, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      try {
        $me = Get-Process -Id $PID
        $info = [ordered]@{ pid = $PID; pstart = [long]$me.StartTime.Ticks; token = $token; at = [long]([DateTime]::UtcNow.Ticks) }
        $json = ($info | ConvertTo-Json -Compress)
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $fs.Write($bytes, 0, $bytes.Length)
      } finally { $fs.Close() }
      return $token
    } catch {
      # Lock exists. Reclaim it ONLY if the recorded owner is provably gone.
      $info = Read-CULockInfo $lock
      if (Test-CULockStale $info) {
        $steal = "$lock.steal-$token"
        try { [System.IO.File]::Move($lock, $steal); Remove-Item -LiteralPath $steal -Force -ErrorAction SilentlyContinue }
        catch {}   # another racer moved/removed it first -> just retry the create
        continue
      }
      # Held by a live owner.
      if ($waitMs -le 0) { return $null }                       # reflex: skip
      if ([DateTime]::UtcNow -ge $deadline) { return $null }     # agent: waited long enough
      Start-Sleep -Milliseconds 120
    }
  }
}

# Release the lock only if we still own it (token match) -- never delete a lock a reclaimer handed to someone else.
function Release-SpeakLock([string]$Token, [string]$LockPath = '') {
  if (-not $Token) { return }
  $lock = if ($LockPath) { $LockPath } else { Get-CULockPath }
  $info = Read-CULockInfo $lock
  if ($info -and $info.token -eq $Token) {
    try { Remove-Item -LiteralPath $lock -Force -ErrorAction Stop } catch {}
  }
}

# Generic per-user state file I/O (called ONLY while holding the lock, so no concurrent-writer protection
# is needed beyond the lock itself).
function Read-CUState([string]$Name) {
  $p = Join-Path (Get-CUStateDir) $Name
  try { return (Get-Content -Raw -LiteralPath $p -ErrorAction Stop | ConvertFrom-Json) } catch { return $null }
}
# Returns $true ONLY if the state was durably committed. Crash-atomic swap: the destination is only ever the OLD or
# the NEW full file, never a half-written one (Replace is atomic on NTFS; Move covers the first write, same volume as
# the temp). On ANY failure it returns $false WITHOUT leaving a partial dest — the caller must treat a $false as "not
# recorded" and refuse to take an action it can't undo (e.g. Invoke-DuckTracked won't duck without a saved plan).
function Write-CUState([string]$Name, $Object) {
  $p = Join-Path (Get-CUStateDir) $Name
  $tmp = "$p.tmp-$PID"
  $bak = "$p.bak-$PID"
  try {
    ($Object | ConvertTo-Json -Compress -Depth 8) | Set-Content -LiteralPath $tmp -Encoding UTF8 -NoNewline
    if (Test-Path -LiteralPath $p) {
      # File.Replace is the atomic swap on NTFS, but the backup arg must be a real path on .NET (a $null backup
      # throws "path is empty"); pass a sibling backup file and delete it after the swap.
      [System.IO.File]::Replace($tmp, $p, $bak)
      Remove-Item -LiteralPath $bak -Force -ErrorAction SilentlyContinue
    } else {
      [System.IO.File]::Move($tmp, $p)
    }
    return $true
  } catch {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    return $false
  }
}
function Clear-CUState([string]$Name) {
  $p = Join-Path (Get-CUStateDir) $Name
  Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
}

# Global per-minute REFLEX rate cap, enforced WHILE HOLDING THE LOCK (so the ledger has no concurrent writers).
# Agent-authored speech is never rate-dropped (it already waited for the ears); only automatic reflex/OCR lines
# are capped, summed ACROSS hosts -- which is the cross-process budget the per-process SpeechBudget can't give.
# Returns $true if this utterance may proceed.
function Test-AndRecord-SpeechRate([string]$Priority = 'agent') {
  # Agent-authored replies are EXEMPT — never capped AND never counted (counting them would let chatty reply-voice
  # consume the cross-host reflex cap and suppress later screen alerts). Only reflex/OCR speech is rate-limited.
  if ($Priority -eq 'agent') { return $true }
  $cap = 8; $v = 0
  if ([int]::TryParse($env:VORTEX_CU_SPEECH_MAXPERMIN, [ref]$v) -and $v -gt 0) { $cap = $v }
  $now = [long]([DateTime]::UtcNow.Ticks)
  $cutoff = $now - (60L * 10000000L)   # 60s in ticks
  $st = Read-CUState 'speak-rate.json'
  $events = @()
  if ($st -and $st.events) { $events = @($st.events | Where-Object { [long]$_ -ge $cutoff }) }
  if ($Priority -ne 'agent' -and $events.Count -ge $cap) { return $false }   # reflex over global cap -> drop
  $events += $now
  $null = Write-CUState 'speak-rate.json' (@{ events = $events })   # $null = : don't leak the bool into the return
  return $true
}

# ── Pooled voice auto-assignment (cross-host) ──────────────────────────────────────────────
# Each computer-use server (ANY host: Claude / Codex / Gemini / Cursor) claims a DISTINCT voice at startup, so
# two or three sessions side by side are told apart by ear. The order alternates male/female so adjacent claims
# sound clearly different. The claim is keyed by the OWNER process — the long-lived MCP server's PID, passed in,
# NOT this short-lived helper's PID — and is freed implicitly when that owner dies (the next claim prunes dead
# owners; no active release needed, so a crash can't leak a voice). Uses its OWN lock (not the speak lock) so a
# startup claim never blocks on an in-progress utterance. If >10 sessions run at once it cycles the pool.
function Get-CUVoiceLockPath { Join-Path (Get-CUStateDir) 'voice-claim.lock' }

# 프로세스 생성 시각(초). proc-ancestry.mjs 의 created 와 **같은 식**으로 계산한다 — 그쪽은 epoch 를 Local 로 바꾼
# [datetime]'1970-01-01 00:00:00Z' 에서 빼므로 진짜 유닉스 초와 표준시 오프셋만큼 다르다(KST 면 -32400). 같은 식을
# 써야 active-tts-pid-<pid>.json 의 created 와 바로 비교된다. 못 읽으면(권한 등) $null.
function Get-CUProcCreated($Proc) {
  try { $e = [datetime]'1970-01-01 00:00:00Z'; return [long][math]::Floor(($Proc.StartTime.ToUniversalTime() - $e).TotalSeconds) } catch { return $null }
}

# 장부의 주인이 아직 "같은 그 프로세스"인가? pid 가 없으면 죽음. 기록된 생성 시각이 있고 지금 그 pid 의 생성 시각과
# 5초 넘게 다르면 Windows 가 pid 를 다른 프로세스에 다시 준 것이므로 죽음으로 본다. 기록이 없으면(옛 장부) 그
# 서버가 발행한 active-tts-pid-<pid>.json 의 created 로 대신 비교하고, 그것도 없으면 pid 존재만 본다.
function Test-CUVoiceOwnerAlive([int]$OwnerPid, $Created) {
  if ($OwnerPid -le 0) { return $false }
  try { $p = Get-Process -Id $OwnerPid -ErrorAction Stop } catch { return $false }
  $rec = $Created
  if ($null -eq $rec) {
    try {
      $pub = Get-Content -Raw -LiteralPath (Join-Path (Get-CUStateDir) "active-tts-pid-$OwnerPid.json") -ErrorAction Stop | ConvertFrom-Json
      if ($pub -and [int]$pub.pid -eq $OwnerPid -and $null -ne $pub.created) { $rec = [long]$pub.created }
    } catch {}
  }
  if ($null -eq $rec) { return $true }
  $now = Get-CUProcCreated $p
  if ($null -eq $now) {
    # 권한 밖 프로세스(StartTime 접근 거부)는 CIM 의 CreationDate 로 대신 읽는다 — 같은 식(proc-ancestry 와 동일).
    try {
      $ci = Get-CimInstance Win32_Process -Filter "ProcessId=$OwnerPid" -Property CreationDate -ErrorAction Stop
      if ($ci -and $ci.CreationDate) { $e = [datetime]'1970-01-01 00:00:00Z'; $now = [long][math]::Floor(($ci.CreationDate.ToUniversalTime() - $e).TotalSeconds) }
    } catch {}
  }
  if ($null -eq $now) { return $true }   # 생성 시각을 못 읽음 -> 존재만으로 판정(살아 있다고 봄)
  return ([math]::Abs([long]$now - [long]$rec) -le 5)
}

function Claim-PooledVoice([int]$OwnerPid) {
  $pool = @('M1', 'F1', 'M2', 'F2', 'M3', 'F3', 'M4', 'F4', 'M5', 'F5')
  if ($OwnerPid -le 0) { $OwnerPid = $PID }
  $vlock = Get-CUVoiceLockPath
  $tok = Acquire-SpeakLock 'agent' $vlock
  if (-not $tok) { return $pool[0] }   # couldn't take the brief lock -> safe default
  try {
    $st = Read-CUState 'voice-claims.json'
    $live = @{}
    $created = @{}
    if ($st -and $st.map) {
      foreach ($p in $st.map.PSObject.Properties) {
        $c = $null
        if ($st.created -and $null -ne $st.created.($p.Name)) { try { $c = [long]$st.created.($p.Name) } catch {} }
        # 살아 있고 생성 시각까지 맞는 주인만 남긴다 — 죽었거나 pid 가 재사용된 자리는 돌려받는다.
        if (Test-CUVoiceOwnerAlive ([int]$p.Value) $c) {
          $live[$p.Name] = [int]$p.Value
          if ($null -ne $c) { $created[$p.Name] = $c }
        }
      }
    }
    $pick = $null
    foreach ($v in $pool) { if (-not $live.ContainsKey($v)) { $pick = $v; break } }
    # All 10 live (>10 concurrent sessions): the map can't exceed 10 entries so a count-based index always lands on
    # the same slot. Spread the unavoidable collision across the pool by the owner's PID instead (deterministic).
    if (-not $pick) { $pick = $pool[[math]::Abs($OwnerPid) % $pool.Count] }
    $live[$pick] = $OwnerPid
    $created.Remove($pick)
    try { $oc = Get-CUProcCreated (Get-Process -Id $OwnerPid -ErrorAction Stop); if ($null -ne $oc) { $created[$pick] = $oc } } catch {}
    # map(목소리 -> pid)은 옛 형식 그대로 두고(이전 버전과 호환), 생성 시각은 created(목소리 -> 초)에 따로 둔다.
    $null = Write-CUState 'voice-claims.json' (@{ map = $live; created = $created })
    return $pick
  } finally { Release-SpeakLock $tok $vlock }
}
