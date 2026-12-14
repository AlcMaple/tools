import { zipSync } from 'fflate'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import devServer from '@hono/vite-dev-server'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import archivePackage from 'libarchive.js/package.json' with { type: 'json' }

// ⚠ 这份 CSP 和 server/security.ts 的 DEFAULT_CSP 是**两条独立生效的策略**（meta + 响应头
// 取交集，严的那条说了算）。**改一处必须同时改另一处**，否则只改响应头的那次等于没改
// —— 分享图预览的 blob: 就是这么白修了一轮。改完要重新 `npm run build`（meta 是构建期注入
// 到 index.html 的，热传服务端 TS 不会更新它）。
const PRODUCTION_SECURITY_META = `
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self' 'wasm-unsafe-eval' https://user.alcmaple.cn; style-src 'self'; img-src 'self' https: data: blob:; font-src 'self'; connect-src 'self' https:; media-src 'self' https: blob:; worker-src 'self' blob:; frame-src 'none'; upgrade-insecure-requests" />
    <meta name="referrer" content="strict-origin-when-cross-origin" />`

// 本地开发一条命令跑通前后端：@hono/vite-dev-server 把 server/index.ts 里的 Hono 应用
// 挂进 Vite dev server，只接管 /api/*（exclude 排除所有非 /api 请求 → 交给 Vite 出页面 /
// HMR / 静态资源）。生产（Vercel）不走这里：前端由 Vite 构建成静态站，/api 由 web/api 下的
// serverless 函数跑同一个 Hono 应用（见 api/[[...route]].ts）。
// Source map 上传：仅在构建、且注入了 SENTRY_AUTH_TOKEN 时启用（token 在部署目录外，
// 见 web/README.md）。`sourcemap: 'hidden'` 让 Vite 产出 .map 但不写 sourceMappingURL 注释；
// 插件靠 debug id 关联，上传后 filesToDeleteAfterUpload 立刻把 .map 从 dist 删掉 ——
// server/node.ts 的 serveStatic 会把整个 dist 对外暴露，留一个 .map 就是源码泄露。
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN?.trim()
const uploadSourceMaps = (command: string): boolean => command === 'build' && Boolean(sentryAuthToken)

// 接单评估读中文 PDF 要 pdf.js 的 CMap（169 个小文件）。不拷进 public/ 进仓库：dev 直接从
// node_modules 出，构建时原样产出到 dist/pdfjs/cmaps/，版本永远跟着 pdfjs-dist 走。
const resolvePackage = createRequire(import.meta.url).resolve
const CMAP_DIR = join(dirname(resolvePackage('pdfjs-dist/package.json')), 'cmaps')
function episodeHelperZip(): Uint8Array {
  const read = (name: string) => readFileSync(new URL('./episode-helper/' + name, import.meta.url))
  return zipSync({ 'manifest.json': read('manifest.json'), 'worker.js': read('worker.js') })
}

const episodeHelper: Plugin = {
  name: 'maple-episode-helper',
  configureServer(server) {
    server.middlewares.use('/episode-helper.zip', (_req, res) => {
      res.setHeader('Content-Type', 'application/zip')
      res.end(episodeHelperZip())
    })
  },
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'episode-helper.zip', source: episodeHelperZip() })
  },
}

const pdfCmaps: Plugin = {
  name: 'maple-pdfjs-cmaps',
  configureServer(server) {
    server.middlewares.use('/pdfjs/cmaps', (req, res, next) => {
      const name = (req.url ?? '').replace(/^\//, '').split('?')[0]
      if (!/^[\w.-]+\.bcmap$/.test(name)) return next()
      try {
        const body = readFileSync(join(CMAP_DIR, name))
        res.setHeader('Content-Type', 'application/octet-stream')
        res.end(body)
      } catch {
        next()
      }
    })
  },
  generateBundle() {
    for (const name of readdirSync(CMAP_DIR)) {
      if (name.endsWith('.bcmap')) this.emitFile({ type: 'asset', fileName: `pdfjs/cmaps/${name}`, source: readFileSync(join(CMAP_DIR, name)) })
    }
  },
}

const agentRelease = JSON.parse(readFileSync(new URL('./server/agent-release.json',import.meta.url),'utf8')) as {codeHash:string}

// Worker 与 WASM 必须同目录、同版本；本地开发和生产都从本站加载，不依赖 CDN。
const archiveFiles = new Map([
  ['worker-bundle.js', resolvePackage('libarchive.js/dist/worker-bundle.js')],
  ['libarchive.wasm', resolvePackage('libarchive.js/dist/libarchive.wasm')],
  ['LICENSE.txt', resolvePackage('libarchive.js/LICENSE')],
])
const archiveAssets: Plugin = {
  name: 'maple-archive-assets',
  configureServer(server) {
    server.middlewares.use(`/archive/${archivePackage.version}`, (req, res, next) => {
      const name = (req.url ?? '').replace(/^\//, '').split('?')[0]
      const path = archiveFiles.get(name)
      if (!path) return next()
      res.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.js') ? 'text/javascript' : 'text/plain')
      res.end(readFileSync(path))
    })
  },
  generateBundle() {
    for (const [name, path] of archiveFiles) {
      this.emitFile({ type: 'asset', fileName: `archive/${archivePackage.version}/${name}`, source: readFileSync(path) })
    }
  },
}

const localDevelopmentAccount: Plugin = {
  name: 'maple-local-development-account',
  apply: 'serve',
  async configureServer(server) {
    const { mode, server: { host } } = server.config
    if (mode !== 'development' || process.env.NODE_ENV !== 'development' || process.env.VERCEL) return
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return

    const { seedLocalDevelopmentAccount } = await server.ssrLoadModule('/server/auth.ts') as typeof import('./server/auth')
    await seedLocalDevelopmentAccount()
  },
}

export default defineConfig(({ command }) => ({
  define: {__AGENT_CLIENT_RELEASE__: JSON.stringify(agentRelease.codeHash)},
  // dev 默认只监听 `[::1]`，把 localhost 解析成 127.0.0.1 的外部程序（NDM 之类下载管理器）连不上。
  // 钉死 IPv4 回环：浏览器访问 localhost 会 v6/v4 都试、自动落到 v4；不用 `::`/`0.0.0.0`，那会对局域网开放。
  server: {
    host: '127.0.0.1', port: 5174, strictPort: true,
    // workspace 自动探测会放行整个仓库；开发服务只需要 web 和共享依赖
    fs: { allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../node_modules', import.meta.url))] },
  },
  plugins: [
    react(),
    localDevelopmentAccount,
    pdfCmaps,
    episodeHelper,
    archiveAssets,
    {
      name: 'maple-production-security-meta',
      transformIndexHtml(html: string): string {
        // Vite 开发页会注入 React Refresh 的内联脚本，不能让开发专用 CSP 误伤 HMR；
        // 生产构建才把严格 CSP 写入静态 HTML。API / 播放器响应的 CSP 仍由 server/security.ts 提供。
        return command === 'build' ? html.replace('</head>', `${PRODUCTION_SECURITY_META}\n  </head>`) : html
      },
    },
    devServer({
      entry: './server/index.ts',
      exclude: [/^(?!\/api\/).*/],
    }),
    ...(uploadSourceMaps(command)
      ? [
          sentryVitePlugin({
            org: process.env.SENTRY_ORG,
            project: process.env.SENTRY_PROJECT,
            authToken: sentryAuthToken,
            telemetry: false,
            release: process.env.VITE_SENTRY_RELEASE
              ? { name: process.env.VITE_SENTRY_RELEASE }
              : undefined,
            sourcemaps: { filesToDeleteAfterUpload: ['./dist/**/*.map'] },
          }),
        ]
      : []),
  ],
  build: {
    // React 运行时随首屏加载，独立缓存后业务更新无需重新下载它
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'react-runtime', test: /[\/]node_modules[\/](?:react|react-dom|scheduler)[\/]/ }],
        },
      },
    },
    // 只有要上传时才产出 map；否则保持关闭，dist 里根本不出现 .map。
    sourcemap: uploadSourceMaps(command) ? 'hidden' : false,
    // 字体一律产出成独立文件，**不许内联成 data: URI**。
    //
    // Vite 默认把小于 4096 字节的资源内联，而我们的 CSP 是 `font-src 'self'` —— data: 不在其中。
    // 于是 `yusei-magic-latin-ext-400-normal.woff2`（2,844 字节）被内联后**在线上被 CSP 直接拦掉**，
    // 扩展拉丁字符（ā ē ō 等带音标的字形）静默掉回 fallback 字体，控制台只留一条 CSP 报错。
    // 同目录的 latin 正常子集是 17,412 字节、超过阈值，所以一直是好的 —— 这就是「只坏了一半、
    // 页面看着还行」的原因，很难靠肉眼发现。
    //
    // 修构建而不是往 CSP 里加 `data:`：CSP 本身是对的，内联才是那个越界的行为；
    // 放开 `data:` 等于为一个 2.8KB 的字体永久削弱一条策略。
    assetsInlineLimit: (filePath: string): boolean | undefined =>
      /\.(woff2?|ttf|otf|eot)$/i.test(filePath) ? false : undefined,
  },
  // better-sqlite3 是原生模块（.node），Vite SSR 不能把它当普通 JS 打包 —— 标 external
  // 让 dev-server 直接 require 原生二进制，否则 /api/auth 一被命中就崩。
  ssr: {
    external: ['better-sqlite3'],
  },
}))
