/** `bun run dev`: the rudel server (watch mode) and Vite side by side. Ctrl-C stops both. */
const procs = [
  Bun.spawn(['bun', '--watch', 'server/index.ts', ...process.argv.slice(2)], {
    stdio: ['inherit', 'inherit', 'inherit'],
  }),
  Bun.spawn(['bunx', 'vite'], { stdio: ['inherit', 'inherit', 'inherit'] }),
]
const stop = () => {
  for (const p of procs) p.kill()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
await Promise.race(procs.map((p) => p.exited))
stop()

export {}
