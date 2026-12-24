// 维护页模板（单一真相源）：在线模式（maintenance.ts）与离线单文件（build-maintenance-page.ts）
// 共用同一份布局和样式；抽成无副作用模块，避免构建期无 AUTH_SECRET 时拉起 auth / db 初始化。
// 视觉基准见 docs/design-mockups/web/维护页.html。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface MaintenancePageAssets {
  faviconHref: string
  logoSrc: string
  artSrc: string
}

export const ONLINE_MAINTENANCE_ASSETS: MaintenancePageAssets = {
  faviconHref: '/favicon-32.png',
  logoSrc: '/logo.png',
  artSrc: '/assets/sagiri-full.webp',
}

// 维护页零外部脚本、零自动轮询；「刷新页面」走原生链接导航，严格兼容 default-src 'none' CSP。
export function renderMaintenancePage(assets: MaintenancePageAssets = ONLINE_MAINTENANCE_ASSETS): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<link rel="icon" type="image/png" sizes="32x32" href="${assets.faviconHref}">
<title>番外小站 · 维护中</title>
<style>
  :root {
    color-scheme: light;
    --paper: #fbf6ec;
    --paper-2: #f4eddc;
    --card: #fffdf7;
    --grid-line: rgba(62, 67, 80, .08);
    --ink: #3e4350;
    --ink-sub: rgba(62, 67, 80, .74);
    --ink-faint: rgba(62, 67, 80, .48);
    --teal: #1f7680;
    --teal-mid: #2e97a0;
    --teal-wash: rgba(41, 139, 148, .13);
    --teal-line: #2e97a0;
    --sakura: #d64f7a;
    --sakura-mid: #f095b4;
    --sakura-wash: rgba(253, 169, 185, .18);
    --gold: #b8861d;
    --line: rgba(62, 67, 80, .32);
    --line-strong: #565c6c;
    --shadow-1: 0 1px 2px rgba(62, 67, 80, .12), 0 6px 16px rgba(62, 67, 80, .09);
    --shadow-2: 0 2px 4px rgba(62, 67, 80, .12), 0 14px 32px rgba(62, 67, 80, .14);
    --tape-teal: rgba(126, 196, 203, .56);
    --tape-sakura: rgba(246, 178, 200, .55);
    --tape-gold: rgba(246, 214, 138, .60);
    --wob-1: 255px 15px 225px 15px / 15px 225px 15px 255px;
    --font-hand: 'Segoe Print', 'Chalkboard SE', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', system-ui, sans-serif;
    --font-body: 'PingFang SC', 'HarmonyOS Sans SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', system-ui, sans-serif;
  }

  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  html { -webkit-text-size-adjust: 100%; }

  body {
    min-height: 100vh;
    min-height: 100dvh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 20px;
    overflow-x: hidden;
    color: var(--ink);
    font-family: var(--font-body);
    -webkit-font-smoothing: antialiased;
    background-color: var(--paper);
    background-image:
      linear-gradient(var(--grid-line) 1px, transparent 1px),
      linear-gradient(90deg, var(--grid-line) 1px, transparent 1px);
    background-size: 24px 24px;
  }

  body::after {
    content: '';
    position: fixed;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    opacity: .55;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='180'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.82' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='180' height='180' filter='url(%23n)' opacity='0.055'/%3E%3C/svg%3E");
  }

  ::selection { background: var(--sakura-wash); }

  .stage {
    position: relative;
    z-index: 1;
    width: 100%;
    max-width: 644px;
  }

  .stage::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    background: var(--paper-2);
    border: 1.5px solid rgba(62, 67, 80, .24);
    border-radius: 10px 22px 12px 20px;
    transform: rotate(-1.5deg) translate(-4px, 5px);
    box-shadow: 0 2px 8px rgba(62, 67, 80, .07);
  }

  .card {
    position: relative;
    display: grid;
    grid-template-columns: 228px minmax(0, 1fr);
    background: var(--card);
    border: 1.5px solid var(--line-strong);
    border-radius: 8px 22px 10px 20px;
    box-shadow: var(--shadow-2);
  }

  .tape {
    position: absolute;
    z-index: 3;
    pointer-events: none;
    opacity: .92;
    box-shadow: 0 1px 2px rgba(20, 26, 40, .10);
    clip-path: polygon(1% 8%, 4% 0, 96% 2%, 100% 12%, 98% 92%, 95% 100%, 5% 98%, 0 88%);
  }

  .tape::after {
    content: '';
    position: absolute;
    inset: 0;
    background: repeating-linear-gradient(90deg, rgba(255, 255, 255, .28) 0 2px, transparent 2px 7px);
  }

  .tape.tl {
    top: -11px;
    left: 26px;
    width: 86px;
    height: 24px;
    background: var(--tape-teal);
    transform: rotate(-3deg);
  }

  .tape.br {
    bottom: -10px;
    right: 28px;
    width: 74px;
    height: 22px;
    background: var(--tape-sakura);
    transform: rotate(-2.4deg);
  }

  .art {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    padding: 14px 18px 18px;
    border-right: 1.5px dashed var(--line);
    border-radius: 6.5px 0 0 18.5px;
    overflow: hidden;
    background-color: var(--paper-2);
    background-image:
      linear-gradient(var(--grid-line) 1px, transparent 1px),
      linear-gradient(90deg, var(--grid-line) 1px, transparent 1px);
    background-size: 16px 16px;
  }

  .halftone {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image: radial-gradient(circle, var(--line) 24%, transparent 26%);
    background-size: 8px 8px;
    -webkit-mask-image: radial-gradient(ellipse at 92% 8%, rgba(0, 0, 0, .46), transparent 62%);
    mask-image: radial-gradient(ellipse at 92% 8%, rgba(0, 0, 0, .46), transparent 62%);
  }

  .wash {
    position: absolute;
    inset: 10% 8% 12%;
    pointer-events: none;
    background:
      radial-gradient(ellipse 46% 48% at 50% 62%, var(--tape-gold), transparent 72%),
      radial-gradient(ellipse 34% 36% at 28% 36%, var(--tape-teal), transparent 70%),
      radial-gradient(ellipse 30% 32% at 74% 30%, var(--tape-sakura), transparent 70%);
    opacity: .85;
  }

  .kira {
    position: absolute;
    top: 22px;
    left: 14px;
    z-index: 1;
    font-family: var(--font-hand);
    font-size: 12.5px;
    letter-spacing: .04em;
    color: var(--ink-faint);
    transform: rotate(-7deg);
    user-select: none;
    pointer-events: none;
  }

  .sparkle {
    color: var(--gold);
    user-select: none;
    pointer-events: none;
    animation: twinkle 2.8s ease-in-out infinite;
  }

  .art .sparkle { position: absolute; z-index: 2; }
  .art .s1 { top: 48px; right: 22px; font-size: 15px; }
  .art .s2 { bottom: 92px; left: 20px; font-size: 12px; animation-delay: -1.2s; }

  .rig {
    position: relative;
    z-index: 1;
    display: block;
    height: 274px;
    width: auto;
    max-width: 100%;
    margin-top: -16px;
    object-fit: contain;
    user-select: none;
    -webkit-user-drag: none;
    filter: drop-shadow(0 8px 12px rgba(30, 36, 52, .16));
    transform-origin: 50% 20%;
    animation: rig-sway 7s cubic-bezier(.4, .1, .2, 1) infinite alternate;
  }

  .art-cap {
    position: relative;
    z-index: 2;
    margin-top: 10px;
    padding: 5px 12px;
    background: var(--card);
    border: 1.5px solid var(--line-strong);
    border-radius: 12px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--ink-sub);
    white-space: nowrap;
    box-shadow: 0 1px 2px rgba(62, 67, 80, .08);
  }

  .art-cap::before {
    content: '';
    position: absolute;
    top: -6px;
    left: 50%;
    width: 10px;
    height: 10px;
    margin-left: -5px;
    background: var(--card);
    border-left: 1.5px solid var(--line-strong);
    border-top: 1.5px solid var(--line-strong);
    transform: rotate(45deg);
  }

  .body {
    display: flex;
    flex-direction: column;
    padding: 28px 32px 28px 30px;
    min-width: 0;
  }

  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .brand {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    font-family: var(--font-hand);
    font-size: 20px;
    font-weight: 600;
    letter-spacing: .02em;
    color: var(--ink);
    user-select: none;
  }

  .brand img {
    width: 30px;
    height: 30px;
    flex: none;
    object-fit: contain;
    display: block;
  }

  .brand .sparkle { font-size: 14px; }

  .stamp {
    position: relative;
    flex: none;
    display: inline-grid;
    place-items: center;
    width: 56px;
    height: 56px;
    border: 2px solid var(--sakura);
    border-radius: 50%;
    background: rgba(253, 169, 185, .10);
    color: var(--sakura);
    font-family: var(--font-hand);
    font-size: 13px;
    font-weight: 600;
    letter-spacing: .04em;
    line-height: 1;
    transform: rotate(-10deg);
    user-select: none;
    animation: stamp-in .48s cubic-bezier(.34, 1.5, .64, 1) both;
  }

  .stamp::before {
    content: '';
    position: absolute;
    inset: 3px;
    border: 1px dashed currentColor;
    border-radius: 50%;
    opacity: .62;
  }

  .copy {
    margin: auto 0;
    padding: 24px 0 26px;
  }

  h1 {
    display: inline-block;
    position: relative;
    font-family: var(--font-hand);
    font-size: clamp(23px, 3.2vw, 27px);
    font-weight: 600;
    line-height: 1.35;
    letter-spacing: .03em;
    color: var(--ink);
  }

  h1::after {
    content: '';
    position: absolute;
    left: 2%;
    right: 4%;
    bottom: -7px;
    height: 5px;
    background:
      linear-gradient(90deg, transparent, var(--teal-line) 6%, var(--teal-line) 96%, transparent) top / 100% 2px no-repeat,
      linear-gradient(90deg, transparent, var(--sakura-mid) 18%, var(--sakura-mid) 86%, transparent) bottom / 100% 2px no-repeat;
    opacity: .88;
  }

  .lead {
    margin-top: 22px;
    font-size: 15px;
    line-height: 1.8;
    color: var(--ink-sub);
  }

  .dots {
    display: inline-block;
    margin-left: 3px;
    letter-spacing: 2px;
    font-weight: 600;
    color: var(--sakura);
  }

  .dots i {
    font-style: normal;
    animation: blink 1.5s infinite;
  }

  .dots i:nth-child(2) { animation-delay: .22s; }
  .dots i:nth-child(3) { animation-delay: .44s; }

  .foot {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
    padding-top: 18px;
    border-top: 1.5px dashed var(--line);
  }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 42px;
    padding: 9px 20px;
    font: inherit;
    font-size: 14px;
    font-weight: 500;
    line-height: 1.2;
    color: #f7fbfb;
    background: var(--teal-mid);
    border: 1.5px solid var(--teal);
    border-radius: var(--wob-1);
    box-shadow: var(--shadow-1);
    text-decoration: none;
    cursor: pointer;
    user-select: none;
  }

  .btn:active {
    transform: translateY(1px);
    background: var(--teal);
    box-shadow: none;
  }

  .btn:focus-visible {
    outline: 2px dashed var(--teal-line);
    outline-offset: 3px;
  }

  @keyframes rig-sway {
    from { transform: rotate(-1.1deg) translateY(2px); }
    to { transform: rotate(1.1deg) translateY(-5px); }
  }

  @keyframes stamp-in {
    0% { opacity: 0; transform: rotate(-10deg) scale(1.9); }
    60% { opacity: 1; transform: rotate(-10deg) scale(.94); }
    100% { opacity: 1; transform: rotate(-10deg) scale(1); }
  }

  @keyframes twinkle {
    0%, 100% { opacity: .35; transform: scale(.92) rotate(0deg); }
    50% { opacity: 1; transform: scale(1.08) rotate(8deg); }
  }

  @keyframes blink {
    0%, 60%, 100% { opacity: .35; }
    30% { opacity: 1; }
  }

  @media (max-width: 640px) {
    body { padding: 24px 16px; }
    .stage::before { inset: 1px; transform: rotate(-1deg) translate(-2px, 3px); }
    .card { grid-template-columns: minmax(0, 1fr); }
    .tape.tl { left: 18px; width: 74px; height: 22px; }
    .tape.br { right: 18px; width: 64px; height: 20px; }

    .art {
      flex-direction: row;
      align-items: flex-end;
      justify-content: center;
      gap: 14px;
      padding: 12px 18px 0;
      min-height: 158px;
      border-right: none;
      border-bottom: 1.5px dashed var(--line);
      border-radius: 6.5px 20.5px 0 0;
    }

    .kira { top: 14px; left: 14px; font-size: 11.5px; }
    .art .s1 { top: 18px; right: 20px; font-size: 14px; }
    .art .s2 { display: none; }

    .rig {
      height: 164px;
      margin-top: -12px;
      margin-bottom: -2px;
    }

    .art-cap {
      align-self: center;
      margin: 0 0 22px;
      white-space: normal;
      max-width: 170px;
    }

    .art-cap::before {
      top: 50%;
      left: -6px;
      margin-left: 0;
      margin-top: -5px;
      border-left: 1.5px solid var(--line-strong);
      border-bottom: 1.5px solid var(--line-strong);
      border-top: none;
      transform: rotate(45deg);
    }

    .body { padding: 20px 20px 22px; }
    .brand { font-size: 18px; }
    .brand img { width: 28px; height: 28px; }
    .stamp { width: 48px; height: 48px; font-size: 12px; }
    .copy { padding: 18px 0 22px; }
    h1 { font-size: 22px; }
    .lead { margin-top: 20px; font-size: 14.5px; }
    .foot { padding-top: 16px; }
  }

  @media (prefers-reduced-motion: reduce) {
    .rig, .stamp, .sparkle, .dots i { animation: none !important; }
  }
</style>
</head>
<body>
  <div class="stage">
    <main class="card">
      <span class="tape tl" aria-hidden="true"></span>
      <span class="tape br" aria-hidden="true"></span>

      <aside class="art" aria-hidden="true">
        <span class="halftone"></span>
        <span class="wash"></span>
        <span class="kira">サラサラ…</span>
        <span class="sparkle s1">✦</span>
        <span class="sparkle s2">✦</span>
        <img class="rig" src="${assets.artSrc}" alt="">
        <div class="art-cap">「整理好就开门哦」</div>
      </aside>

      <section class="body">
        <header class="top">
          <div class="brand">
            <img src="${assets.logoSrc}" alt="" width="30" height="30">
            <span>番外小站</span>
            <span class="sparkle" aria-hidden="true">✦</span>
          </div>
          <span class="stamp" aria-label="维护中">维护中</span>
        </header>

        <div class="copy">
          <h1>纱雾正在整理小站</h1>
          <p class="lead">当前暂停访问，请稍后再来看看<span class="dots" aria-hidden="true"><i>.</i><i>.</i><i>.</i></span></p>
        </div>

        <footer class="foot">
          <a class="btn" href="">刷新页面</a>
        </footer>
      </section>
    </main>
  </div>
</body>
</html>
`
}

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function dataUri(relativePath: string, mime: string): string {
  return `data:${mime};base64,${readFileSync(join(webRoot, relativePath)).toString('base64')}`
}

// 离线单文件版本：所有图片内联为 data URI，Node 停机或 Nginx 直接返回 503 时零外部请求即可完整渲染。
export function buildOfflineMaintenancePage(): string {
  return renderMaintenancePage({
    faviconHref: dataUri('public/favicon-32.png', 'image/png'),
    logoSrc: dataUri('src/assets/logo-64.webp', 'image/webp'),
    artSrc: dataUri('public/assets/sagiri-full.webp', 'image/webp'),
  })
}
