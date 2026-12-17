import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError, configPath, loadConfig, parseConfig } from '../server/config'

const base = { auth: { password: 'longenough' }, agents: { emma: { endpoint: 'http://e:3000' } } }

describe('parseConfig', () => {
  test('applies defaults', () => {
    const c = parseConfig(base, {})
    expect(c.server.host).toBe('127.0.0.1')
    expect(c.server.port).toBe(8420)
    expect(c.server.tls).toBeNull()
    expect(c.auth.secureCookie).toBe(false)
    expect(c.auth.sessionSecret).toHaveLength(64)
    expect(c.agentTimeoutMs).toBe(4000)
    expect(c.wald).toBeNull()
    expect(c.agents.emma?.endpoint).toBe('http://e:3000')
    expect(c.lead).toEqual({ name: 'the lead', waldSlug: null })
  })

  test('[lead] names who pulls the ripcord in Wald', () => {
    const c = parseConfig({ ...base, lead: { name: 'Nina', wald_slug: 'nina' } }, {})
    expect(c.lead).toEqual({ name: 'Nina', waldSlug: 'nina' })
    expect(() => parseConfig({ ...base, lead: { wald_slug: 'no spaces' } }, {})).toThrow(
      ConfigError,
    )
  })

  test('requires a password of 8+ characters', () => {
    expect(() => parseConfig({ agents: base.agents }, {})).toThrow(ConfigError)
    expect(() => parseConfig({ ...base, auth: { password: 'short' } }, {})).toThrow(/8 characters/)
  })

  test('requires wald or at least one agent', () => {
    expect(() => parseConfig({ auth: base.auth }, {})).toThrow(/\[wald\]/)
    const c = parseConfig({ auth: base.auth, wald: { url: 'http://wald:8000/' } }, {})
    expect(c.wald?.url).toBe('http://wald:8000')
    expect(c.wald?.cacheMs).toBe(30_000)
  })

  test('resolves env: secrets and env overrides', () => {
    const env = { EMMA_TOKEN: 'egd_abc', RUDEL_WALD_TOKEN: 'wald-tok', RUDEL_PORT: '9000' }
    const c = parseConfig(
      {
        ...base,
        wald: { url: 'http://w', token: 'inline' },
        agents: { emma: { endpoint: 'http://e', token: 'env:EMMA_TOKEN' } },
      },
      env,
    )
    expect(c.agents.emma?.token).toBe('egd_abc')
    expect(c.wald?.token).toBe('wald-tok')
    expect(c.server.port).toBe(9000)
  })

  test('a missing env: variable is an error, not an empty secret', () => {
    expect(() =>
      parseConfig({ ...base, agents: { emma: { endpoint: 'http://e', token: 'env:NOPE' } } }, {}),
    ).toThrow(/NOPE/)
  })

  test('RUDEL_PASSWORD replaces the file password', () => {
    const c = parseConfig({ agents: base.agents }, { RUDEL_PASSWORD: 'from-the-env' })
    expect(c.auth.password).toBe('from-the-env')
  })

  test('validates types, URLs and slugs', () => {
    expect(() => parseConfig({ ...base, server: { port: 'x' } }, {})).toThrow(/server.port/)
    expect(() => parseConfig({ ...base, server: { port: 70000 } }, {})).toThrow(/server.port/)
    expect(() => parseConfig({ ...base, agents: { emma: { endpoint: 'ftp://e' } } }, {})).toThrow(
      /http/,
    )
    expect(() =>
      parseConfig({ ...base, agents: { emma: { endpoint: 'http://u:p@e:3000' } } }, {}),
    ).toThrow(/credentials/)
    expect(() =>
      parseConfig({ ...base, agents: { emma: { endpoint: 'http://e:3000?x=1' } } }, {}),
    ).toThrow(/query/)
    expect(() => parseConfig({ ...base, wald: { url: 'http://wald:8000#frag' } }, {})).toThrow(
      /query/,
    )
    expect(() => parseConfig({ ...base, agents: { 'bad slug': {} } }, {})).toThrow(/slug/)
    expect(() => parseConfig({ ...base, wald: 'http://w' }, {})).toThrow(/wald must be a table/)
  })

  test('tls needs cert and key, and turns on secure cookies', () => {
    expect(() => parseConfig({ ...base, server: { tls: { cert: 'c.pem' } } }, {})).toThrow(/cert/)
    const c = parseConfig({ ...base, server: { tls: { cert: 'c.pem', key: 'k.pem' } } }, {}, '/srv')
    expect(c.server.tls).toEqual({ cert: '/srv/c.pem', key: '/srv/k.pem' })
    expect(c.auth.secureCookie).toBe(true)
  })
})

describe('loadConfig', () => {
  let dir: string | null = null
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  test('reads TOML', () => {
    dir = mkdtempSync(join(tmpdir(), 'rudel-'))
    const path = join(dir, 'rudel.toml')
    writeFileSync(
      path,
      `agent_timeout_ms = 1500\n[auth]\npassword = "longenough"\n[agents.emma]\nendpoint = "http://e:3000"\n`,
    )
    const c = loadConfig(path, {})
    expect(c.agentTimeoutMs).toBe(1500)
    expect(c.agents.emma?.endpoint).toBe('http://e:3000')
  })

  test('reports a missing file and bad TOML as ConfigError', () => {
    expect(() => loadConfig('/nonexistent/rudel.toml', {})).toThrow(/not found/)
    dir = mkdtempSync(join(tmpdir(), 'rudel-'))
    const path = join(dir, 'bad.toml')
    writeFileSync(path, '[auth\n')
    expect(() => loadConfig(path, {})).toThrow(ConfigError)
  })

  test('the committed example parses', () => {
    const env = {
      RUDEL_PASSWORD: 'example-pass',
      WALD_TOKEN: 'x',
      EMMA_TOKEN: 'y',
      LUNA_TOKEN: 'z',
    }
    const c = loadConfig(join(import.meta.dir, '..', 'rudel.example.toml'), env)
    expect(c.wald).not.toBeNull()
  })

  test('configPath', () => {
    expect(configPath(['--config', 'x.toml'], {})).toBe('x.toml')
    expect(configPath([], { RUDEL_CONFIG: 'y.toml' })).toBe('y.toml')
    expect(configPath([], {})).toBe('rudel.toml')
  })
})
