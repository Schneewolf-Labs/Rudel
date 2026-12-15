/**
 * Lead auth for v0: one password from config. A successful login sets an HttpOnly,
 * SameSite=Strict cookie holding `<expiry>.<hmac>`; the server checks it on every /api call.
 * Unsafe methods on /api also need an `x-rudel: 1` header, which a cross-site form can't send.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { RudelConfig } from './config'

export const COOKIE_NAME = 'rudel_session'
export const CSRF_HEADER = 'x-rudel'

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  // Compare hashes so the comparison time doesn't leak the length either.
  const ha = createHmac('sha256', 'cmp').update(ab).digest()
  const hb = createHmac('sha256', 'cmp').update(bb).digest()
  return timingSafeEqual(ha, hb) && ab.length === bb.length
}

export function checkPassword(config: RudelConfig, given: unknown): boolean {
  return typeof given === 'string' && safeEqual(given, config.auth.password)
}

export function makeSessionToken(config: RudelConfig, now = Date.now()): string {
  const exp = String(now + config.auth.sessionTtlHours * 3_600_000)
  return `${exp}.${sign(config.auth.sessionSecret, `rudel:${exp}`)}`
}

export function verifySessionToken(config: RudelConfig, token: string, now = Date.now()): boolean {
  const dot = token.indexOf('.')
  if (dot <= 0) return false
  const exp = token.slice(0, dot)
  const mac = token.slice(dot + 1)
  if (!/^\d+$/.test(exp) || Number(exp) <= now) return false
  return safeEqual(mac, sign(config.auth.sessionSecret, `rudel:${exp}`))
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim())
      } catch {
        return null
      }
    }
  }
  return null
}

export function isAuthenticated(config: RudelConfig, req: Request): boolean {
  const token = readCookie(req, COOKIE_NAME)
  return token !== null && verifySessionToken(config, token)
}

export function sessionCookie(config: RudelConfig, token: string): string {
  const maxAge = config.auth.sessionTtlHours * 3600
  const secure = config.auth.secureCookie ? '; Secure' : ''
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`
}

export function clearCookie(config: RudelConfig): string {
  const secure = config.auth.secureCookie ? '; Secure' : ''
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`
}

/** Failed logins per client address: 5 a minute, then 429 until the minute is up. */
export class LoginLimiter {
  private failures = new Map<string, number[]>()
  constructor(
    private max = 5,
    private windowMs = 60_000,
    private maxKeys = 1000,
  ) {}

  private prune(key: string, now: number): number[] {
    const recent = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs)
    if (recent.length === 0) this.failures.delete(key)
    else this.failures.set(key, recent)
    return recent
  }

  private sweep(now: number): void {
    for (const [k, list] of this.failures) {
      const recent = list.filter((t) => now - t < this.windowMs)
      if (recent.length === 0) this.failures.delete(k)
      else this.failures.set(k, recent)
    }
    while (this.failures.size >= this.maxKeys) {
      const oldest = this.failures.keys().next().value
      if (oldest === undefined) break
      this.failures.delete(oldest)
    }
  }

  blocked(key: string, now = Date.now()): boolean {
    return this.prune(key, now).length >= this.max
  }

  retryAfterSeconds(key: string, now = Date.now()): number {
    const recent = this.prune(key, now)
    if (recent.length < this.max) return 0
    const oldest = recent[0] as number
    return Math.max(1, Math.ceil((this.windowMs - (now - oldest)) / 1000))
  }

  fail(key: string, now = Date.now()): void {
    if (!this.failures.has(key) && this.failures.size >= this.maxKeys) this.sweep(now)
    const list = this.prune(key, now)
    list.push(now)
    this.failures.set(key, list)
  }

  reset(key: string): void {
    this.failures.delete(key)
  }
}
