#!/usr/bin/env bun
/** `bun server/index.ts [--config rudel.toml]`: start the rudel server. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AppDeps, createApp } from './app'
import { ConfigError, configPath, loadConfig, type RudelConfig } from './config'

export function startServer(config: RudelConfig, deps: AppDeps = {}) {
  const app = createApp(config, undefined, deps)
  const server = Bun.serve({
    hostname: config.server.host,
    port: config.server.port,
    // Long enough for slow agents; SSE responses lift it per request.
    idleTimeout: 120,
    tls: config.server.tls
      ? {
          cert: readFileSync(config.server.tls.cert, 'utf8'),
          key: readFileSync(config.server.tls.key, 'utf8'),
        }
      : undefined,
    fetch: (req, srv) => app.fetch(req, srv),
  })
  return { server, app }
}

if (import.meta.main) {
  let config: RudelConfig
  try {
    config = loadConfig(configPath(process.argv.slice(2)))
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`rudel: ${err.message}`)
      process.exit(1)
    }
    throw err
  }
  const { server } = startServer(config)
  const scheme = config.server.tls ? 'https' : 'http'
  console.log(`rudel listening on ${scheme}://${server.hostname}:${server.port}`)
  if (!existsSync(join(config.server.staticDir, 'index.html'))) {
    console.warn(`rudel: no built app in ${config.server.staticDir}; run \`bun run build\``)
  }
  if (
    !config.server.tls &&
    config.server.host !== '127.0.0.1' &&
    config.server.host !== 'localhost'
  ) {
    console.warn(
      'rudel: serving plain HTTP on a network address. Installing the PWA on a phone needs ' +
        'HTTPS: set [server.tls] or put rudel behind a TLS proxy.',
    )
  }
  if (!config.wald) console.warn('rudel: no [wald] configured; the pack is rudel.toml agents only')
}
