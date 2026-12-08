import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { handleApi, type Env } from './worker/index.ts'

// 開発中(npm run dev)だけ、本番と同じ /api を Vite の中で動かす。キーは .dev.vars か .env.local から読む。
function devApi(env: Record<string, string>): Plugin {
  return {
    name: 'dev-api',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/')) return next()
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(c as Buffer)
        const request = new Request(`http://localhost${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
        })
        const r = await handleApi(request, env as unknown as Env)
        res.statusCode = r.status
        r.headers.forEach((v, k) => res.setHeader(k, v))
        res.end(Buffer.from(await r.arrayBuffer()))
      })
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...parseDevVars() }
  return { base: './', plugins: [react(), devApi(env)] }
})

function parseDevVars(): Record<string, string> {
  try {
    const text = process.getBuiltinModule('node:fs').readFileSync('.dev.vars', 'utf8')
    return Object.fromEntries(
      text.split('\n').map((l) => l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/)).filter((m): m is RegExpMatchArray => !!m).map((m) => [m[1], m[2]]),
    )
  } catch {
    return {}
  }
}
