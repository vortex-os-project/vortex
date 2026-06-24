# computer-use -- audio ducking helper (pwsh 7 or Windows PowerShell 5.1; WASAPI Core Audio via inline C#, NO install).
#
# When the companion speaks, briefly lower OTHER apps' audio sessions (game / video / music) so the voice
# stands out, then restore EXACTLY on completion. Per-app, not master volume -- our own voice is excluded.
#
# SAFETY: restore is the whole point. Volumes are snapshotted and restored. Across MULTIPLE host processes
# (Claude Code / Codex / Gemini each run their own MCP server) two extra hazards appear that a finally block
# alone cannot cover, so this file now coordinates through speak-coord.ps1:
#   1. COMPOUNDING -- two processes each multiply the CURRENT volume by the factor (0.3 * 0.3 = 9%). FIX: the
#      caller holds the cross-process speak lock, so only ONE process ducks at a time and always from the true
#      original. Plus we RECOVER any orphaned duck (below) before ducking, so we never duck a ducked value.
#   2. LOST RESTORE on hard kill -- if the speaking process is killed (watchdog / closed terminal / crash) the
#      finally never runs and apps stay quiet forever, because the baseline lived only in the dead process.
#      FIX: the duck plan (per-session true original) is persisted to a per-USER state file; the next speaker,
#      while holding the lock, restores any leftover plan before its own duck. Restore is CONDITIONAL -- a
#      session is only pushed back if its live volume still equals what we set, so a volume the user changed
#      mid-duck is left untouched. Sessions are keyed by device-id + session-instance-id (NOT bare PID, which
#      reuses and has multiple sessions per process).
#
# Two uses (both now expect the caller to already hold the speak lock for the audible region):
#   1. Dot-source and call Invoke-DuckTracked / Restore-DuckTracked (speak.ps1 / Heami wraps SAPI Speak this way).
#   2. -WavPath <wav>: acquire lock -> recover orphans -> duck -> play WAV -> restore -> release lock.
#      (speak-supertonic.mjs spawns this to play its synthesized WAV.)
#   3. -RecoverOnly: acquire lock -> restore any orphaned duck -> release. (server startup heals a prior crash.)
#
# factor is the multiplier applied to other sessions (0.45 = reduce to 45%). 1.0 disables ducking.
param(
  [string]$WavPath = '',
  [double]$Factor = 0.45,
  [int[]]$ExcludePid = @(),
  [string]$Priority = 'agent',     # 'agent' waits for the ears; anything else skips if busy
  [switch]$RecoverOnly,            # heal an orphaned duck from a crashed prior speaker, then exit
  [switch]$ClaimVoice,             # claim a distinct pooled voice for OwnerPid, print it, exit (startup use)
  [int]$OwnerPid = 0               # the long-lived MCP-server PID that owns the voice claim
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}

. (Join-Path $PSScriptRoot 'speak-coord.ps1')

if (-not ('CU.AudioDuck' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace CU {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }

  enum EDataFlow { eRender = 0, eCapture = 1, eAll = 2 }
  enum ERole { eConsole = 0, eMultimedia = 1, eCommunications = 2 }

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(EDataFlow dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
    [PreserveSig] int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice ppEndpoint);
  }

  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out uint pcDevices);
    [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams,
      [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    [PreserveSig] int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);   // vtable placeholder
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    [PreserveSig] int GetState(out int pdwState);
  }

  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 {
    [PreserveSig] int NotImpl1();
    [PreserveSig] int NotImpl2();
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
  }

  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator {
    [PreserveSig] int GetCount(out int SessionCount);
    [PreserveSig] int GetSession(int SessionCount, out IAudioSessionControl Session);
  }

  [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl { }

  [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    // 9 inherited IAudioSessionControl slots (unused) ...
    [PreserveSig] int N1();  [PreserveSig] int N2();  [PreserveSig] int N3();
    [PreserveSig] int N4();  [PreserveSig] int N5();  [PreserveSig] int N6();
    [PreserveSig] int N7();  [PreserveSig] int N8();  [PreserveSig] int N9();
    // IAudioSessionControl2 own slots:
    [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string s);
    [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string s);
    [PreserveSig] int GetProcessId(out uint pid);
    [PreserveSig] int IsSystemSoundsSession();
  }

  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface ISimpleAudioVolume {
    [PreserveSig] int SetMasterVolume(float level, ref Guid ctx);
    [PreserveSig] int GetMasterVolume(out float level);
    [PreserveSig] int SetMute(bool mute, ref Guid ctx);
    [PreserveSig] int GetMute(out bool mute);
  }

  public class Handle { internal ISimpleAudioVolume Vol; public float Original; public uint Pid; }
  public class PlanEntry { public string Key; public float Original; public float Ducked; }
  class SessEntry { public string Key; public ISimpleAudioVolume Vol; public uint Pid; public float Level; public bool Stable; }

  public static class AudioDuck {
    static Guid IID_IAudioSessionManager2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
    static Guid CTX = Guid.Empty;

    static IAudioSessionEnumerator SessionsForDevice(IMMDevice dev) {
      object o; if (dev.Activate(ref IID_IAudioSessionManager2, 23 /*CLSCTX_ALL*/, IntPtr.Zero, out o) != 0) return null;
      var mgr = (IAudioSessionManager2)o;
      IAudioSessionEnumerator en; if (mgr.GetSessionEnumerator(out en) != 0) return null;
      return en;
    }

    // Enumerate every duckable render session across ALL active devices (so virtual routing e.g. VoiceMeeter is
    // caught), excluding system-sounds and the given pids. Keyed by device-id + session-instance-id so a key is
    // stable across processes (for crash-recovery restore) and free of PID-reuse ambiguity. DEVICE_STATE_ACTIVE = 0x1.
    static List<SessEntry> EnumerateSessions(int[] excludePids) {
      var rows = new List<SessEntry>();
      var deo = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
      IMMDeviceCollection coll;
      if (deo.EnumAudioEndpoints(EDataFlow.eRender, 0x1, out coll) != 0 || coll == null) return rows;
      uint dcount; if (coll.GetCount(out dcount) != 0) return rows;
      var excl = new HashSet<uint>(); if (excludePids != null) foreach (var p in excludePids) excl.Add((uint)p);
      for (uint di = 0; di < dcount; di++) {
        IMMDevice dev; if (coll.Item(di, out dev) != 0 || dev == null) continue;
        string devId = ""; try { dev.GetId(out devId); } catch { devId = ""; }
        var en = SessionsForDevice(dev); if (en == null) continue;
        int count; if (en.GetCount(out count) != 0) continue;
        for (int i = 0; i < count; i++) {
          IAudioSessionControl ctl; if (en.GetSession(i, out ctl) != 0 || ctl == null) continue;
          try {
            var c2 = (IAudioSessionControl2)ctl;
            if (c2.IsSystemSoundsSession() == 0) continue; // S_OK(0) means IS system sounds -> skip it
            uint pid; if (c2.GetProcessId(out pid) != 0) continue;
            if (excl.Contains(pid)) continue;
            string sid = null; try { c2.GetSessionInstanceIdentifier(out sid); } catch { sid = null; }
            bool stable = (sid != null && sid.Length > 0);
            string key = stable ? (devId + "|" + sid) : (devId + "|pid:" + pid);
            var vol = (ISimpleAudioVolume)ctl;
            float cur; if (vol.GetMasterVolume(out cur) != 0) continue;
            rows.Add(new SessEntry { Key = key, Vol = vol, Pid = pid, Level = cur, Stable = stable });
          } catch { }
        }
      }
      return rows;
    }

    // PLAN the duck WITHOUT mutating any volume: snapshot each eligible session's true original and the value we
    // intend to set. The caller PERSISTS this plan first, THEN calls ApplyPlan, so a kill between persist and apply
    // leaves a recoverable plan (recovery is conditional, so unapplied sessions are simply left alone). Only sessions
    // with a STABLE cross-process key (device-id + session-instance-id) are ducked — a pid-only key can't be safely
    // re-matched for crash recovery, so such sessions are left at full volume rather than risk an unrecoverable duck.
    public static List<PlanEntry> PlanDuck(double factor, int[] excludePids) {
      var plan = new List<PlanEntry>();
      if (factor >= 1.0 || factor < 0) return plan;
      foreach (var s in EnumerateSessions(excludePids)) {
        if (!s.Stable) continue;
        plan.Add(new PlanEntry { Key = s.Key, Original = s.Level, Ducked = (float)(s.Level * factor) });
      }
      return plan;
    }

    // Apply a previously-PLANNED duck: set each session (matched by stable key) to its intended ducked level.
    public static void ApplyPlan(string[] keys, float[] duckeds) {
      if (keys == null || keys.Length == 0) return;
      var live = new Dictionary<string, SessEntry>();
      foreach (var s in EnumerateSessions(null)) { if (!live.ContainsKey(s.Key)) live[s.Key] = s; }
      for (int i = 0; i < keys.Length; i++) {
        SessEntry s; if (!live.TryGetValue(keys[i], out s)) continue;
        try { s.Vol.SetMasterVolume(duckeds[i], ref CTX); } catch { }
      }
    }

    // Duck-and-return in one call (legacy / tests). Production uses PlanDuck + persist + ApplyPlan instead.
    public static List<PlanEntry> DuckByPlan(double factor, int[] excludePids) {
      var plan = new List<PlanEntry>();
      if (factor >= 1.0 || factor < 0) return plan;
      foreach (var s in EnumerateSessions(excludePids)) {
        try {
          float ducked = (float)(s.Level * factor);
          s.Vol.SetMasterVolume(ducked, ref CTX);
          plan.Add(new PlanEntry { Key = s.Key, Original = s.Level, Ducked = ducked });
        } catch { }
      }
      return plan;
    }

    // CONDITIONAL restore: push a session back to its recorded original ONLY if its live volume still matches the
    // value we set (within tol). If the user moved that slider mid-duck, leave it alone. Matches by stable key.
    public static void RestorePlan(string[] keys, float[] originals, float[] duckeds, double tol) {
      if (keys == null || keys.Length == 0) return;
      var live = new Dictionary<string, SessEntry>();
      foreach (var s in EnumerateSessions(null)) { if (!live.ContainsKey(s.Key)) live[s.Key] = s; }
      for (int i = 0; i < keys.Length; i++) {
        SessEntry s; if (!live.TryGetValue(keys[i], out s)) continue;
        try { if (Math.Abs(s.Level - duckeds[i]) <= tol) s.Vol.SetMasterVolume(originals[i], ref CTX); } catch { }
      }
    }

    // ── legacy in-process API (kept for the isolation tests; superseded by the plan API above) ──
    public static List<Handle> Duck(double factor, int[] excludePids) {
      var handles = new List<Handle>();
      if (factor >= 1.0 || factor < 0) return handles;
      foreach (var s in EnumerateSessions(excludePids)) {
        try { var h = new Handle { Vol = s.Vol, Original = s.Level, Pid = s.Pid };
          s.Vol.SetMasterVolume((float)(s.Level * factor), ref CTX); handles.Add(h); } catch { }
      }
      return handles;
    }
    public static void Restore(List<Handle> handles) {
      if (handles == null) return;
      foreach (var h in handles) { try { h.Vol.SetMasterVolume(h.Original, ref CTX); } catch { } }
    }
    public static float[] Levels(List<Handle> handles) {
      var a = new float[handles.Count];
      for (int i = 0; i < handles.Count; i++) { float c = 0; try { handles[i].Vol.GetMasterVolume(out c); } catch { } a[i] = c; }
      return a;
    }
    public static float[] Originals(List<Handle> handles) {
      var a = new float[handles.Count];
      for (int i = 0; i < handles.Count; i++) a[i] = handles[i].Original;
      return a;
    }
    public static uint[] Pids(List<Handle> handles) {
      var a = new uint[handles.Count];
      for (int i = 0; i < handles.Count; i++) a[i] = handles[i].Pid;
      return a;
    }
  }
}
'@
}

# Restore tolerance: how close the live volume must still be to the value we set for a conditional restore to fire.
$script:CU_DUCK_TOL = 0.03

# Recover an ORPHANED duck left by a crashed/killed prior speaker. Safe to call whenever we hold the speak lock:
# holding the lock means no one else is ducking right now, so any persisted plan is leftover and is restored
# (conditionally, per session) then cleared. Also the normal end-of-speak restore for our own plan.
function Restore-DuckTracked {
  $st = Read-CUState 'duck.json'
  if ($st -and $st.entries) {
    try {
      $keys = @(); $orig = @(); $duck = @()
      foreach ($e in $st.entries) { $keys += [string]$e.k; $orig += [float]$e.o; $duck += [float]$e.d }
      if ($keys.Count -gt 0) { [CU.AudioDuck]::RestorePlan([string[]]$keys, [float[]]$orig, [float[]]$duck, [double]$script:CU_DUCK_TOL) }
    } catch {}
  }
  Clear-CUState 'duck.json'
}

# PERSIST the duck plan, THEN apply it -- so a hard kill in the (tiny) window between can still be healed: the
# next speaker reads the plan and restores conditionally (sessions we never got to lower are simply left alone,
# because their live volume won't match the recorded ducked value). Never mutate a volume we haven't recorded.
function Invoke-DuckTracked([double]$factor, [int[]]$exclude) {
  if ($factor -ge 1.0 -or $factor -lt 0) { return }
  try {
    $plan = [CU.AudioDuck]::PlanDuck($factor, $exclude)     # compute only -- no volume changed yet
    if ($plan.Count -eq 0) { return }
    $entries = @(); $keys = @(); $duck = @()
    foreach ($e in $plan) { $entries += @{ k = $e.Key; o = [double]$e.Original; d = [double]$e.Ducked }; $keys += [string]$e.Key; $duck += [float]$e.Ducked }
    # Persist the undo plan FIRST and CONFIRM it committed. If the write failed we must NOT duck — a duck we can't
    # record is a duck we can't undo (it would leave apps quiet with no recovery path). Better to skip ducking.
    if (-not (Write-CUState 'duck.json' (@{ entries = $entries; at = [long]([DateTime]::UtcNow.Ticks) }))) { return }
    [CU.AudioDuck]::ApplyPlan([string[]]$keys, [float[]]$duck)                                     # then mutate
  } catch {}
}

# ── legacy thin wrappers (back-compat for any direct caller / tests) ──
function Invoke-Duck([double]$factor, [int[]]$exclude) {
  if ($factor -ge 1.0 -or $factor -lt 0) { return $null }
  try { return [CU.AudioDuck]::Duck($factor, $exclude) } catch { return $null }
}
function Restore-Duck($handles) {
  if ($null -eq $handles) { return }
  try { [CU.AudioDuck]::Restore($handles) } catch { }
}

# ── -ClaimVoice: claim a distinct pooled voice for the owner MCP server, print it on stdout, exit. ──
if ($ClaimVoice) { [Console]::Out.WriteLine((Claim-PooledVoice $OwnerPid)); return }

# ── -RecoverOnly: heal a leftover duck from a prior crash, then exit (server startup uses this). ──
if ($RecoverOnly) {
  $tok = Acquire-SpeakLock 'agent'
  if ($tok) { try { Restore-DuckTracked } finally { Release-SpeakLock $tok } }
  return
}

# ── -WavPath mode: hold the cross-process ears, recover orphans, duck, play, restore. ──
if ($WavPath) {
  $tok = Acquire-SpeakLock $Priority
  if (-not $tok) {
    # Busy and we either are reflex (skip) or waited out the timeout: do not play (avoids talking over the other AI).
    # Exit 3 (not 0) so the spawning Node caller can tell "skipped" from "played" and report honestly.
    [Console]::Error.WriteLine('[audio-duck] speak lock busy; skipped to avoid overlap')
    exit 3
  }
  try {
    # Global per-minute rate cap (cross-host, under the lock). Agent speech is never dropped; only reflex/OCR.
    if (-not (Test-AndRecord-SpeechRate $Priority)) {
      [Console]::Error.WriteLine('[audio-duck] global reflex rate cap reached; skipped')
      Release-SpeakLock $tok
      exit 3
    }
    Restore-DuckTracked                                   # heal any orphaned duck before we touch volumes
    $duckOn = ($env:VORTEX_CU_DUCK -ne 'off') -and ($Factor -lt 1.0)
    if ($duckOn) { Invoke-DuckTracked $Factor @($PID) }
    try {
      $p = New-Object System.Media.SoundPlayer $WavPath
      $p.PlaySync()
    } finally {
      if ($duckOn) { Restore-DuckTracked }
    }
  } finally {
    Release-SpeakLock $tok
  }
}
