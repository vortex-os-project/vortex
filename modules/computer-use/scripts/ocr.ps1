# computer-use -- OCR helper (Windows PowerShell 5.1 ONLY; invoked via powershell.exe).
#
# Why a separate helper: the resident worker runs under pwsh 7 (.NET Core), which dropped the WinRT
# projection, so Windows.Media.Ocr (built-in, offline, NO install) cannot be loaded there. pwsh 7
# delegates the OCR step to this script run via the in-box `powershell.exe` (Windows PowerShell 5.1),
# where the WinRT types load. This powers the reflex path: read on-screen text WITHOUT a cloud LLM
# round-trip, so an alert can be spoken in well under a second.
#
# Contract: input -ImagePath <png>; output exactly ONE JSON line on stdout -- {ok, text, lang, ms} on
# success, {ok:false, error} on failure (exit 1). Nothing else is written to stdout (clean to parse).
# The PARENT must invoke this with an argument array (never a shell string): powershell.exe -NoProfile
# -NonInteractive -ExecutionPolicy Bypass -File <abs ocr.ps1> -ImagePath <abs temp png>, and must impose
# its OWN hard spawn timeout + temp-PNG cleanup + non-JSON-stdout handling (codex r1).
#
# SECURITY: the recognized text is UNTRUSTED input (it is screen content). It is for narration/alerting
# ONLY -- it must never be turned into an action or an instruction the agent follows, and a speaking
# caller MUST add a provenance prefix + shape/cap it before TTS (design S14/S16/S24, codex r1 HIGH).
# Defence-in-depth here: only OCR files under the allowed temp root, bound every WinRT await with a
# timeout, and pre-shape/cap the emitted text so a hung or hostile crop can't stall or flood the caller.
param(
  [Parameter(Mandatory = $true)][string]$ImagePath,
  [string]$Lang = '',                         # optional BCP-47 tag (e.g. 'ko', 'en-US'); else user-profile default
  [int]$TimeoutMs = 4000,                     # per-await hard cap so a stuck WinRT call can't block forever
  [string]$AllowRoot = '',                    # only OCR files under this root (default: the user TEMP dir)
  [int]$MaxChars = 600                        # cap emitted text (a long spoken utterance is itself a risk)
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
function Emit($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)) }

try {
  # Path policy: resolve to a full path and require it under the allowed root (worker-owned temp crops only).
  # The real guarantee is caller-side (it passes a denylist-gated, worker-created temp PNG); this is defence-in-depth.
  $root = if ($AllowRoot) { $AllowRoot } else { $env:TEMP }
  $rootFull = [System.IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
  $full = [System.IO.Path]::GetFullPath($ImagePath)
  if (-not $full.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
    Emit @{ ok = $false; error = 'image path is outside the allowed temp root' }; exit 1
  }
  if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { Emit @{ ok = $false; error = 'image not found' }; exit 1 }

  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  # The single-arg generic AsTask projection (IAsyncOperation<T> -> Task<T>) so we can synchronously await WinRT calls.
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
  if (-not $asTask) { Emit @{ ok = $false; error = 'WinRT AsTask projection unavailable' }; exit 1 }
  # Bound every await: if a WinRT call hangs, .Wait(timeout) returns false and we fail cleanly instead of blocking.
  function Await($op, $t) {
    $m = $asTask.MakeGenericMethod($t); $task = $m.Invoke($null, @($op))
    if (-not $task.Wait($TimeoutMs)) { throw "OCR step timed out after ${TimeoutMs}ms" }
    $task.Result
  }

  # Engine: a specific recognizer language if requested and installed, otherwise the user-profile default.
  $eng = $null
  if ($Lang) {
    try {
      $L = New-Object Windows.Globalization.Language $Lang
      if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($L)) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($L) }
    } catch {}
  }
  if (-not $eng) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $eng) { Emit @{ ok = $false; error = 'no OCR recognizer language installed on this machine' }; exit 1 }

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $file = Await ([Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]::GetFileFromPathAsync($full)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $soft = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  # Windows OCR is picky about pixel format on some decoders -- normalize to Bgra8 for robustness (codex r1 low/med).
  if ($soft.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8) {
    $soft = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($soft, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)
  }
  $res = Await ($eng.RecognizeAsync($soft)) ([Windows.Media.Ocr.OcrResult])
  $sw.Stop()

  # Pre-shape the recognized text defensively: strip control/format chars (incl. bidi marks), collapse
  # whitespace, cap length. The SPEAKING caller still adds a provenance prefix + full sanitization/budget.
  $txt = [string]$res.Text
  $txt = ($txt -replace '\p{C}', ' ') -replace '\s+', ' '
  $txt = $txt.Trim()
  $truncated = $false
  if ($txt.Length -gt $MaxChars) { $txt = $txt.Substring(0, $MaxChars); $truncated = $true }

  Emit @{ ok = $true; text = $txt; lang = $eng.RecognizerLanguage.LanguageTag; ms = [int]$sw.Elapsed.TotalMilliseconds; truncated = $truncated }
} catch {
  # Keep the reason generic: don't surface raw paths / exception internals into cloud-visible agent context (codex r1 low).
  Emit @{ ok = $false; error = 'ocr failed' }
  exit 1
}
