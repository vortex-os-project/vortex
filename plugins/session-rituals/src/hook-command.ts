/**
 * One shape for every VortEX hook command, so they all find the instance the
 * same way and stay byte-identical between the instance and global settings
 * (Claude Code de-duplicates identical commands).
 *
 * Why the project-directory leg comes first: a hook command runs in the
 * session's CURRENT folder, and a session can move (an agent `cd`s into another
 * repository). A purely relative `node "node_modules/…"` then runs THAT
 * folder's copy (another instance's or the framework checkout's hooks) or
 * nothing at all — guards silently stop. Claude Code exports
 * `CLAUDE_PROJECT_DIR` (the folder the session started in) to every hook, so
 * the first leg pins the instance regardless of where the session wandered.
 *
 * Shell-agnostic on purpose. Claude Code runs a hook's command string with Git
 * Bash on Windows when it is installed, otherwise with PowerShell, and with
 * `sh` on macOS/Linux. `"${CLAUDE_PROJECT_DIR}"` is the only spelling that is
 * harmless in all of them: sh/bash expand it; PowerShell reads it as an (unset)
 * PowerShell variable, the first leg fails, and the chain falls through to the
 * relative leg — exactly the behaviour before this change. (A `${VAR:-.}`
 * default is bash-only syntax and errors out in PowerShell, so it is not used.)
 *
 * Legs, in order:
 *   1. node "${CLAUDE_PROJECT_DIR}/node_modules/…"  — the instance, wherever cwd is
 *   2. node "node_modules/…"                        — cwd-relative (older hosts, PowerShell)
 *   3. npx --no-install vortex …                     — a global install (global-setup folders)
 *   4. exit 0                                        — self-silencing where nothing resolves
 */
export const BASE_BIN = "node_modules/@vortex-os/base/bin/vortex.mjs";

export function vortexHookCommand(subcommand: string): string {
  return (
    `node "\${CLAUDE_PROJECT_DIR}/${BASE_BIN}" ${subcommand}` +
    ` || node "${BASE_BIN}" ${subcommand}` +
    ` || npx --no-install vortex ${subcommand}` +
    ` || exit 0`
  );
}

/**
 * Earlier shapes of the same hooks, rewritten in place to the current command by
 * `vortex init` / `vortex update` (and global-setup's migrate-only pass), so an
 * upgraded instance never runs a hook twice under an old and a new spelling.
 */
export function legacyHookCommands(subcommand: string): string[] {
  return [
    // ≤ 0.18.48: cwd-relative direct node, then npx
    `node "${BASE_BIN}" ${subcommand} || npx --no-install vortex ${subcommand} || exit 0`,
    // ≤ 0.18.48 guards / router: npx only
    `npx --no-install vortex ${subcommand} || exit 0`,
    // a hand-applied bash-only variant some instances used before this release
    `node "\${CLAUDE_PROJECT_DIR:-.}/${BASE_BIN}" ${subcommand} || (cd "\${CLAUDE_PROJECT_DIR:-.}" && npx --no-install vortex ${subcommand}) || exit 0`,
    `cd "\${CLAUDE_PROJECT_DIR:-.}" && npx --no-install vortex ${subcommand} || exit 0`,
    // the first, unreleased shape of the dashboard board recorder (now-record)
    `node "\${CLAUDE_PROJECT_DIR:-.}/${BASE_BIN}" ${subcommand} || exit 0`,
  ];
}
