/**
 * Rudel's configuration: a TOML file (default `./rudel.toml`, gitignored) with secrets either
 * inline or pulled from the environment with `"env:NAME"`. `rudel.example.toml` documents
 * every key.
 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { parse } from 'smol-toml'

export interface TlsConfig {
  cert: string
  key: string
}

export interface AgentOverride {
  /** Base URL of the agent's egirl API, used instead of Wald's endpoint_url. */
  endpoint?: string
  /** Bearer token for that API (admin token or a paired device token). */
  token?: string
  /** Display name for an agent that Wald doesn't know about. */
  name?: string
  description?: string
  timeoutMs?: number
}

export interface RudelConfig {
  server: {
    host: string
    port: number
    staticDir: string
    tls: TlsConfig | null
  }
  auth: {
    password: string
    /** HMAC key for session cookies. Random per process when unset (sessions end on restart). */
    sessionSecret: string
    sessionTtlHours: number
    /** Send the cookie with `Secure`. Defaults to true when TLS is configured. */
    secureCookie: boolean
  }
  wald: {
    url: string
    token: string | null
    timeoutMs: number
    cacheMs: number
  } | null
  /** Who drives Rudel, for records Rudel writes to Wald ("Fleet halted by Nina"). */
  lead: {
    name: string
    /** Wald slug recorded as `decided_by`; Wald records the token's identity as `recorded_by`. */
    waldSlug: string | null
  }
  /** Per-agent timeout for fan-out calls (asks, pack overview) and proxied non-chat requests. */
  agentTimeoutMs: number
  agents: Record<string, AgentOverride>
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

type Env = Record<string, string | undefined>
type Table = Record<string, unknown>

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/i

function isTable(v: unknown): v is Table {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function table(parent: Table, key: string, where: string): Table {
  const v = parent[key]
  if (v === undefined) return {}
  if (!isTable(v)) throw new ConfigError(`${where}${key} must be a table`)
  return v
}

/** Resolve `"env:NAME"` to the environment variable's value. */
function secret(v: unknown, path: string, env: Env): string | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw new ConfigError(`${path} must be a string`)
  if (v.startsWith('env:')) {
    const name = v.slice(4)
    const value = env[name]
    if (value === undefined || value === '') {
      throw new ConfigError(`${path} refers to environment variable ${name}, which is not set`)
    }
    return value
  }
  return v
}

function str(v: unknown, path: string): string | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw new ConfigError(`${path} must be a string`)
  return v
}

function num(v: unknown, path: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ConfigError(`${path} must be a number from ${min} to ${max}`)
  }
  return v
}

function bool(v: unknown, path: string): boolean | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'boolean') throw new ConfigError(`${path} must be true or false`)
  return v
}

function httpUrl(v: string, path: string): string {
  let u: URL
  try {
    u = new URL(v)
  } catch {
    throw new ConfigError(`${path} is not a valid URL: ${v}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ConfigError(`${path} must be an http(s) URL`)
  }
  if (u.username || u.password) {
    throw new ConfigError(`${path} must not include credentials`)
  }
  if (u.search || u.hash) {
    throw new ConfigError(`${path} must not include a query string or fragment`)
  }
  return v.replace(/\/+$/, '')
}

/** Build a validated config from parsed TOML. `baseDir` resolves relative paths. */
export function parseConfig(raw: unknown, env: Env = process.env, baseDir = process.cwd()) {
  if (!isTable(raw)) throw new ConfigError('config must be a table')
  const rel = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p))

  const server = table(raw, 'server', '')
  const tlsRaw = table(server, 'tls', 'server.')
  let tls: TlsConfig | null = null
  if (Object.keys(tlsRaw).length > 0) {
    const cert = str(tlsRaw.cert, 'server.tls.cert')
    const key = str(tlsRaw.key, 'server.tls.key')
    if (!cert || !key) throw new ConfigError('server.tls needs both cert and key')
    tls = { cert: rel(cert), key: rel(key) }
  }

  const auth = table(raw, 'auth', '')
  const password = env.RUDEL_PASSWORD || secret(auth.password, 'auth.password', env)
  if (!password) {
    throw new ConfigError('auth.password (or RUDEL_PASSWORD) is required')
  }
  if (password.length < 8) throw new ConfigError('auth.password must be at least 8 characters')
  const sessionSecret =
    env.RUDEL_SESSION_SECRET ||
    secret(auth.session_secret, 'auth.session_secret', env) ||
    Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')

  const waldRaw = table(raw, 'wald', '')
  let wald: RudelConfig['wald'] = null
  const waldUrl = env.RUDEL_WALD_URL || str(waldRaw.url, 'wald.url')
  if (waldUrl) {
    wald = {
      url: httpUrl(waldUrl, 'wald.url'),
      token: env.RUDEL_WALD_TOKEN || secret(waldRaw.token, 'wald.token', env) || null,
      timeoutMs: num(waldRaw.timeout_ms, 'wald.timeout_ms', 100, 60_000) ?? 3000,
      cacheMs: num(waldRaw.cache_ms, 'wald.cache_ms', 0, 3_600_000) ?? 30_000,
    }
  }

  const leadRaw = table(raw, 'lead', '')
  const leadName = str(leadRaw.name, 'lead.name')?.trim() || 'the lead'
  const leadSlug = str(leadRaw.wald_slug, 'lead.wald_slug')?.trim() || null
  if (leadSlug && !SLUG_RE.test(leadSlug)) throw new ConfigError('lead.wald_slug: not a valid slug')

  const agentsRaw = table(raw, 'agents', '')
  const agents: Record<string, AgentOverride> = {}
  for (const [slug, v] of Object.entries(agentsRaw)) {
    if (!SLUG_RE.test(slug)) throw new ConfigError(`agents.${slug}: not a valid slug`)
    if (!isTable(v)) throw new ConfigError(`agents.${slug} must be a table`)
    const p = `agents.${slug}`
    const endpoint = str(v.endpoint, `${p}.endpoint`)
    agents[slug] = {
      endpoint: endpoint ? httpUrl(endpoint, `${p}.endpoint`) : undefined,
      token: secret(v.token, `${p}.token`, env),
      name: str(v.name, `${p}.name`),
      description: str(v.description, `${p}.description`),
      timeoutMs: num(v.timeout_ms, `${p}.timeout_ms`, 100, 60_000),
    }
  }

  if (!wald && Object.keys(agents).length === 0) {
    throw new ConfigError('configure [wald] or at least one [agents.<slug>]')
  }

  const config: RudelConfig = {
    server: {
      host: env.RUDEL_HOST || str(server.host, 'server.host') || '127.0.0.1',
      port: env.RUDEL_PORT
        ? (num(Number(env.RUDEL_PORT), 'RUDEL_PORT', 0, 65535) as number)
        : (num(server.port, 'server.port', 0, 65535) ?? 8420),
      staticDir: rel(str(server.static_dir, 'server.static_dir') ?? 'dist'),
      tls,
    },
    auth: {
      password,
      sessionSecret,
      sessionTtlHours: num(auth.session_ttl_hours, 'auth.session_ttl_hours', 1, 24 * 365) ?? 720,
      secureCookie: bool(auth.secure_cookie, 'auth.secure_cookie') ?? tls !== null,
    },
    wald,
    lead: { name: leadName, waldSlug: leadSlug },
    agentTimeoutMs: num(raw.agent_timeout_ms, 'agent_timeout_ms', 100, 60_000) ?? 4000,
    agents,
  }
  return config
}

/** Load the config from `--config <path>`, `RUDEL_CONFIG`, or `./rudel.toml`. */
export function loadConfig(path: string, env: Env = process.env): RudelConfig {
  if (!existsSync(path)) {
    throw new ConfigError(`config file not found: ${path} (copy rudel.example.toml to start)`)
  }
  let raw: unknown
  try {
    raw = parse(readFileSync(path, 'utf8'))
  } catch (err) {
    throw new ConfigError(`${path}: ${(err as Error).message}`)
  }
  // Relative paths in the file (static_dir, tls) resolve against the working directory, so
  // `bun start` from the repo finds `dist/` wherever the config file lives.
  return parseConfig(raw, env)
}

export function configPath(argv: string[], env: Env = process.env): string {
  const i = argv.indexOf('--config')
  if (i >= 0 && argv[i + 1]) return argv[i + 1] as string
  return env.RUDEL_CONFIG || 'rudel.toml'
}
