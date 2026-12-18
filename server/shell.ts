/**
 * Running commands for Update all: always an argv array, never a shell on this host.
 *
 * A remote install runs the same argv through
 * `ssh -o BatchMode=yes -o ConnectTimeout=10 <host> -- <args...>`. ssh joins the arguments
 * after the host with spaces and hands the result to the remote user's login shell, so each
 * one is quoted for a POSIX shell first (`shellQuote`). The remote login shell must be
 * sh-compatible (sh, bash, dash, zsh); fish and csh quote differently.
 *
 * Every argument comes from rudel.toml (validated in config.ts) or is a constant here. Nothing
 * from a request body reaches an argv.
 */

/** The ssh options every remote step uses: never prompt, give up on a dead host quickly. */
export const SSH_PREFIX = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'] as const

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f]/

export class UnsafeArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeArgumentError'
  }
}

export function hasControlChars(s: string): boolean {
  return CONTROL_RE.test(s)
}

/**
 * Quote one argument for a POSIX shell: wrap it in single quotes, and write each `'` inside as
 * `'\''` (close, escaped quote, reopen). Inside single quotes a POSIX shell expands nothing:
 * no `$`, backticks, `\`, globs or `;`. Control characters (newline included) are refused
 * rather than quoted, so no argument can span lines or carry terminal escapes.
 */
export function shellQuote(arg: string): string {
  if (typeof arg !== 'string') throw new UnsafeArgumentError('argument is not a string')
  if (hasControlChars(arg)) {
    throw new UnsafeArgumentError('argument contains a control character')
  }
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

/** Where an install lives: this host (`null`) or an ssh destination. */
export type Host = string | null

/** The argv to actually spawn for `argv` on `host`. Local: unchanged. Remote: through ssh. */
export function hostArgv(host: Host, argv: readonly string[]): string[] {
  for (const a of argv) {
    if (hasControlChars(a)) throw new UnsafeArgumentError('argument contains a control character')
  }
  if (host === null) return [...argv]
  if (!host || host.startsWith('-') || hasControlChars(host)) {
    throw new UnsafeArgumentError('bad ssh destination')
  }
  return [...SSH_PREFIX, host, '--', ...argv.map(shellQuote)]
}

export interface CommandResult {
  /** Exit code; null when the process was killed (timeout) or couldn't start. */
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Runs a full argv (already wrapped for ssh when remote). Injected so tests use fakes. */
export type CommandRunner = (argv: string[], opts: { timeoutMs: number }) => Promise<CommandResult>

/** Cap on captured output per stream; job logs only keep a tail of it anyway. */
const MAX_OUTPUT_CHARS = 64 * 1024

function capTail(s: string): string {
  return s.length > MAX_OUTPUT_CHARS ? s.slice(-MAX_OUTPUT_CHARS) : s
}

/** The real runner: Bun.spawn with an argv (no shell), stdin closed, and a kill on timeout. */
export const spawnRunner: CommandRunner = async (argv, { timeoutMs }) => {
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(argv, {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      // git must fail rather than prompt for credentials (stdin is closed anyway).
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  } catch (err) {
    return { code: null, stdout: '', stderr: (err as Error).message, timedOut: false }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill('SIGKILL')
  }, timeoutMs)
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ])
    return {
      code: timedOut ? null : code,
      stdout: capTail(stdout),
      stderr: capTail(stderr),
      timedOut,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** How a step's command reads in a job log: `$ git -C /x fetch origin`, `[host] $ ...`. */
export function displayCommand(host: Host, argv: readonly string[]): string {
  const shown = argv.map((a) => (/^[A-Za-z0-9_./:=@%+,^{}-]+$/.test(a) ? a : shellQuote(a)))
  return `${host ? `[${host}] ` : ''}$ ${shown.join(' ')}`
}
