import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'

// The rudel server serves the built app and owns /api and /auth. In dev, Vite serves the
// app and forwards those to a rudel server on RUDEL_DEV_SERVER (default localhost:8420).
const backend = process.env.RUDEL_DEV_SERVER ?? 'http://localhost:8420'

export default defineConfig({
  root: 'web',
  publicDir: 'public',
  plugins: [svelte()],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/api': { target: backend, changeOrigin: false },
      '/auth': { target: backend, changeOrigin: false },
    },
  },
})
