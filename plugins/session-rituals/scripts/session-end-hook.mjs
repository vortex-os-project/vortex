#!/usr/bin/env node
// VortEX SessionEnd hook — intentionally a no-op.
//
// Earlier versions dropped an empty placeholder worklog here as a "net" for days
// the in-session agent didn't log. That backfired: an empty stub is still a
// worklog file *by date*, so SessionStart's git-based gap detection
// (detectWorklogGaps) treated the day as already logged and never surfaced it for
// backfill — the stub masked the very gap it was meant to flag, while leaving
// empty files to clean up. The net now lives solely at SessionStart; the
// in-session agent remains the primary path for writing the rich worklog.
//
// Kept (rather than deleted) so any instance whose SessionEnd hook points at this
// script keeps resolving. It does nothing and exits 0.
