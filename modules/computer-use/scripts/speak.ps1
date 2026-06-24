# computer-use -- TTS speaker helper (pwsh 7 or Windows PowerShell 5.1; System.Speech, built-in on Windows, NO install).
#
# Speaks ONE already-finalized utterance and exits. The CALLER (Node reflex path) owns the security:
# provenance prefix, sanitization, and the speech budget / no-overlap (codex r1 HIGH/MED). This helper
# just renders audio so it never blocks the resident worker (it runs as its own short-lived process).
# `-ToWav` renders to a file instead of the speakers so tests/verification make no sound.
#
# Contract: -Text <utterance>; one JSON line on stdout {ok, voice, chars, ms} (or {ok:false,error}, exit 1).
param(
  [Parameter(Mandatory = $true)][string]$Text,
  [int]$Rate = 0,            # System.Speech rate -10..10 (0 = default)
  [string]$Voice = '',       # preferred voice-name substring; else first Korean voice; else default
  [string]$ToWav = '',       # render to this WAV path instead of the speakers (tests)
  [string]$Earcon = '',      # if set, play a short provenance chime through the speakers BEFORE speaking, marking
                             #   the utterance as screen-derived (non-verbal provenance for the reflex OCR/vision
                             #   path; skipped under -ToWav so verification stays silent)
  [int]$MaxChars = 600,      # defence-in-depth cap (caller already caps/shapes)
  [string]$Priority = 'agent' # cross-process ears: 'agent' waits for the lock; anything else skips if busy
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
function Emit($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)) }
try {
  $t = [string]$Text
  if ($t.Length -gt $MaxChars) { $t = $t.Substring(0, $MaxChars) }
  if ([string]::IsNullOrWhiteSpace($t)) { Emit @{ ok = $false; error = 'empty text' }; exit 1 }
  # Preserve our priority BEFORE dot-sourcing audio-duck.ps1 below: that script has its own param([string]$Priority
  # = 'agent'), and dot-sourcing runs it in THIS scope, so it would otherwise clobber our $Priority back to 'agent'
  # (making a reflex line wait instead of skip, and bypass the reflex rate cap).
  $reqPriority = $Priority
  Add-Type -AssemblyName System.Speech
  $syn = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $voices = @($syn.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo })
  $picked = $null
  if ($Voice) { $picked = @($voices | Where-Object { $_.Name -like "*$Voice*" })[0] }
  if (-not $picked) { $picked = @($voices | Where-Object { $_.Culture.Name -like 'ko*' })[0] }
  if ($picked) { $syn.SelectVoice($picked.Name) }
  $syn.Rate = [Math]::Max(-10, [Math]::Min(10, $Rate))
  if ($ToWav) { $syn.SetOutputToWaveFile($ToWav) } else { $syn.SetOutputToDefaultAudioDevice() }
  # CROSS-PROCESS coordination (real audio only; -ToWav tests stay silent and uncoordinated). Hold the shared
  # speak lock for the whole audible region so the other AI hosts can't talk over us, recover any duck a crashed
  # prior speaker left behind, then duck (tracked + persisted for crash-recovery) and restore. The provenance
  # chime (two-tone) marks screen-derived speech without a verbal prefix.
  $lockTok = $null
  $duckOn = $false
  if (-not $ToWav) {
    . (Join-Path $PSScriptRoot 'audio-duck.ps1')
    $lockTok = Acquire-SpeakLock $reqPriority
    if (-not $lockTok) { $syn.Dispose(); Emit @{ ok = $false; reason = 'busy' }; exit 0 }   # skip rather than overlap
    if (-not (Test-AndRecord-SpeechRate $reqPriority)) { Release-SpeakLock $lockTok; $syn.Dispose(); Emit @{ ok = $false; reason = 'rate' }; exit 0 }
    try { Restore-DuckTracked } catch {}                              # heal an orphaned duck before touching volumes
    $duckOn = ($env:VORTEX_CU_DUCK -ne 'off')
    if ($duckOn) {
      try {
        $df = 0.0; [double]::TryParse($env:VORTEX_CU_DUCK_FACTOR, [ref]$df) | Out-Null; if ($df -le 0) { $df = 0.3 }
        Invoke-DuckTracked $df @($PID)
      } catch { $duckOn = $false }
    }
  }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if ($Earcon -and -not $ToWav) { try { [Console]::Beep(1175, 90); [Console]::Beep(1568, 110) } catch {} }
    $syn.Speak($t)
  } finally {
    $sw.Stop()
    if ($duckOn) { try { Restore-DuckTracked } catch {} }
    if ($lockTok) { Release-SpeakLock $lockTok }
  }
  $syn.SetOutputToNull(); $syn.Dispose()
  Emit @{ ok = $true; voice = $(if ($picked) { $picked.Name } else { 'default' }); chars = $t.Length; ms = [int]$sw.Elapsed.TotalMilliseconds }
} catch { Emit @{ ok = $false; error = 'tts failed' }; exit 1 }
