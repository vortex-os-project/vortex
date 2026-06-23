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
  [int]$MaxChars = 600       # defence-in-depth cap (caller already caps/shapes)
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
function Emit($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)) }
try {
  $t = [string]$Text
  if ($t.Length -gt $MaxChars) { $t = $t.Substring(0, $MaxChars) }
  if ([string]::IsNullOrWhiteSpace($t)) { Emit @{ ok = $false; error = 'empty text' }; exit 1 }
  Add-Type -AssemblyName System.Speech
  $syn = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $voices = @($syn.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo })
  $picked = $null
  if ($Voice) { $picked = @($voices | Where-Object { $_.Name -like "*$Voice*" })[0] }
  if (-not $picked) { $picked = @($voices | Where-Object { $_.Culture.Name -like 'ko*' })[0] }
  if ($picked) { $syn.SelectVoice($picked.Name) }
  $syn.Rate = [Math]::Max(-10, [Math]::Min(10, $Rate))
  if ($ToWav) { $syn.SetOutputToWaveFile($ToWav) } else { $syn.SetOutputToDefaultAudioDevice() }
  # Provenance chime: a short, distinct two-tone played BEFORE screen-derived speech so the listener hears
  # "this next bit is raw screen text, not the assistant" without a verbal prefix. Only on real audio output
  # (never under -ToWav, so verification stays silent). Best-effort -- a failed beep must not abort speech.
  # Duck other apps' audio while speaking (per-app WASAPI), restored in finally -- excludes THIS process so the
  # voice isn't ducked. Skipped under -ToWav (silent test) or VORTEX_CU_DUCK=off. Best-effort: never blocks speech.
  $duckHandle = $null
  if (-not $ToWav -and $env:VORTEX_CU_DUCK -ne 'off') {
    try {
      . (Join-Path $PSScriptRoot 'audio-duck.ps1')
      $df = 0.0; [double]::TryParse($env:VORTEX_CU_DUCK_FACTOR, [ref]$df) | Out-Null; if ($df -le 0) { $df = 0.3 }
      $duckHandle = Invoke-Duck $df @($PID)
    } catch {}
  }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if ($Earcon -and -not $ToWav) { try { [Console]::Beep(1175, 90); [Console]::Beep(1568, 110) } catch {} }
    $syn.Speak($t)
  } finally {
    $sw.Stop()
    if ($duckHandle) { Restore-Duck $duckHandle }
  }
  $syn.SetOutputToNull(); $syn.Dispose()
  Emit @{ ok = $true; voice = $(if ($picked) { $picked.Name } else { 'default' }); chars = $t.Length; ms = [int]$sw.Elapsed.TotalMilliseconds }
} catch { Emit @{ ok = $false; error = 'tts failed' }; exit 1 }
