import { z } from 'zod'

/**
 * 1.81.0: token savers in runner agents (docs/design/runner-supervised-approvals.md, part F).
 *
 * A token saver is a CLI proxy that runs a command and shortens its output before the agent reads it (rtk:
 * `rtk git status` runs `git status` and prints a compact summary). The runner finds one binary at start, in a place
 * the agent cannot write, and pins its absolute path. Its policy and core then judge the command underneath:
 * `<pinned> git status` is `git status`. Any other binary of that name (`./rtk`, `sub/rtk`, `/tmp/x/rtk`) is a
 * program like any other, judged by its path.
 *
 * Each saver here is a small rule: which of its subcommands run another command unchanged (`proxy`), which commands
 * it takes as its first word and runs with filtered output (`passthrough`), and which of those the runner rewrites
 * into the saver after its policy allowed them (`rewrite`). Only rtk now.
 */

export const TokenSaverName = z.enum(['rtk'])
export type TokenSaverName = z.infer<typeof TokenSaverName>

/** A token saver the runner pinned for a run: which one, and the absolute (real) path of its binary. */
export const PinnedTokenSaver = z.object({
  name: TokenSaverName,
  path: z.string().min(2).max(1024).regex(/^\/[^\0\n]*$/, 'an absolute path'),
}).refine((p) => p.path.slice(p.path.lastIndexOf('/') + 1) === p.name, { message: "the path's last part is the saver's name", path: ['path'] })
export type PinnedTokenSaver = z.infer<typeof PinnedTokenSaver>

export type TokenSaverSpec = {
  name: TokenSaverName
  /** `<saver> proxy <cmd>`: runs `<cmd>` with its output unfiltered. */
  proxy: string
  /** `<saver> <cmd> …` runs `<cmd> …`, its output filtered (the filters change only what is printed). */
  passthrough: ReadonlySet<string>
  /**
   * Commands the runner's supervisor rewrites to `<pinned> <cmd> …` once its policy has allowed `<cmd> …` (checked
   * with rtk 0.37.1: each runs the same command from the PATH, so `git` is the runner's git guard, or reads only what
   * the command names). A subset of `passthrough`, so the rewritten call is judged as the same command.
   */
  rewrite: ReadonlySet<string>
  /** `--version` prints this; the first group is the version. A binary that does not is another program of that name. */
  version: RegExp
  /** Its `--help` lists these subcommands (another program called rtk, the Rust Type Kit, does not). */
  identity: readonly string[]
  /** Variables of the saver set for the agent: no telemetry. */
  env: Readonly<Record<string, string>>
  /** Variables that keep the saver's behaviour Yoda's: no output kept elsewhere, no user or project filters. */
  isolate: Readonly<Record<string, string>>
  /** The saver's own variables, all dropped from the agent's environment before `env` and `db` are set. */
  envPrefix: string
  /** The variable that puts its savings record in a file of the run's (read back with `gain`). */
  dbEnv: string
  /** Its savings of the commands recorded so far, as JSON. */
  gainArgs: readonly string[]
}

export const TOKEN_SAVERS: Readonly<Record<TokenSaverName, TokenSaverSpec>> = {
  rtk: {
    name: 'rtk',
    proxy: 'proxy',
    // Security review of 1.81.0 (B1, L4): only commands rtk 0.37.1 runs as the same program with the same meaning,
    // checked with spies. `rtk grep` runs ripgrep (`-L` there is --follow: reads out of the worktree), `rtk npx tsc`
    // runs `tsc`, `rtk pip` runs `uv pip`, `rtk cat` / `head` / `tail` use rtk's own reader: none of those is taken
    // as the command it names; `rtk <them>` is judged as rtk itself (a person's call).
    // - git: runs the `git` on the PATH (the run's git guard) with output options added;
    // - ls: runs `ls` (rtk adds `-la`), reading only what it names;
    // - find: rtk's own walker, which does not follow links;
    // - wc: runs `wc` with the same operands.
    passthrough: new Set(['git', 'ls', 'find', 'wc']),
    rewrite: new Set(['git', 'ls', 'find', 'wc']),
    version: /^rtk (\d+\.\d+\.\d+)\b/,
    identity: ['proxy', 'gain'],
    env: { RTK_TELEMETRY_DISABLED: '1' },
    isolate: { RTK_TEE: '0', RTK_NO_TOML: '1' },
    envPrefix: 'RTK_',
    dbEnv: 'RTK_DB_PATH',
    gainArgs: ['gain', '--format', 'json'],
  },
}

/** The base name of a program word (`/opt/homebrew/bin/rtk` → `rtk`). */
const baseName = (w: string) => w.slice(w.lastIndexOf('/') + 1)

/**
 * The pinned saver a command's first word runs: its pinned path exactly, or its bare name, which the runner makes
 * find the pinned binary (its own folder first on the agent's PATH). `null` for anything else, an `rtk` by another
 * path included.
 */
export function pinnedSaverOf(head: string, pinned: readonly PinnedTokenSaver[]): PinnedTokenSaver | null {
  return pinned.find((p) => head === p.path || head === p.name) ?? null
}

/**
 * A first word that names a token saver this registry knows (by any path), whether pinned or not: core makes an
 * unpinned one a person's call (it runs commands of its own).
 */
export const isTokenSaverName = (head: string): boolean => Object.hasOwn(TOKEN_SAVERS, baseName(head))

/**
 * One step of taking a pinned saver off a command: `<saver> proxy <cmd>` and `<saver> <cmd>` (for its passthrough
 * commands) run `<cmd>`. `null` when the command does not start with a pinned saver, or uses one of the saver's own
 * subcommands (`rtk run`, `rtk err`, `rtk read`, …), which are judged as the saver itself.
 */
export function unwrapTokenSaver(argv: readonly string[], pinned: readonly PinnedTokenSaver[]): { argv: string[]; wrapper: string } | null {
  const saver = pinnedSaverOf(argv[0] ?? '', pinned)
  if (!saver) return null
  const spec = TOKEN_SAVERS[saver.name]
  if (argv[1] === spec.proxy && argv.length > 2) return { argv: argv.slice(2), wrapper: `${saver.name} ${spec.proxy}` }
  if (argv.length > 1 && !argv[1]!.includes('/') && spec.passthrough.has(argv[1]!)) return { argv: argv.slice(1), wrapper: saver.name }
  return null
}
