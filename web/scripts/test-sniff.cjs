const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

const PORT = process.env.CDP_PORT || '9222';
const CDP_URL = process.env.CDP_URL || `http://127.0.0.1:${PORT}`;
const CHROME =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROFILE = process.env.SNIFF_PROFILE || path.join(os.homedir(), '.sniff-chrome');
const SHOT = process.env.SHOT;
function displayUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : url.protocol;
  } catch { return '[无效地址]'; }
}
const message = error => String(error?.stack || error).replace(/https?:\/\/[^\s]+/gi, displayUrl);

const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isVideo = (url, type = '') =>
  /\.(mp4|m3u8)(\?|$)/i.test(url) || /video\/|mpegurl/i.test(type);

// 调试端口是否可用
async function isChromeUp() {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// 没开就自动启动，开了就复用
async function ensureChrome() {
  if (await isChromeUp()) {
    log('[chrome] 已在运行，直接复用');
    return;
  }
  log('[chrome] 未检测到调试端口，自动启动...');
  const child = spawn(
    CHROME,
    [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.on('error', e => log('[chrome] 启动失败:', e.message));
  child.unref(); // 脚本退出后 Chrome 继续开着，下次直接复用

  for (let i = 0; i < 40; i++) {
    if (await isChromeUp()) {
      log('[chrome] 启动成功');
      return;
    }
    await sleep(500);
  }
  throw new Error(
    '自动启动 Chrome 超时。若已有普通 Chrome 在运行，请先 Cmd+Q 完全退出后重试，' +
      '或用 CHROME_PATH 指定正确路径'
  );
}

async function getMp4(pageUrl, timeout = 40000) {
  await ensureChrome();
  const browser = await puppeteer.connect({
    browserURL: CDP_URL,
    defaultViewport: null,
  });
  const found = new Set();
  let page;
  try {
    page = await browser.newPage();

    page.on('request', req => {
      const t = req.resourceType();
      const u = req.url();
      if (isVideo(u)) found.add(u);
      if (['media', 'xhr', 'fetch', 'document'].includes(t) || isVideo(u)) {
        log('[req]', t.padEnd(8), displayUrl(u));
      }
    });
    page.on('response', res => {
      const type = res.headers()['content-type'] || '';
      if (isVideo(res.url(), type)) {
        found.add(res.url());
        log('[VIDEO]', res.status(), type, displayUrl(res.url()));
      }
    });
    page.on('requestfailed', req => {
      if (['media', 'xhr', 'fetch', 'document'].includes(req.resourceType()))
        log('[fail]', displayUrl(req.url()), req.failure()?.errorText);
    });
    page.on('framenavigated', f => log('[frame]', displayUrl(f.url())));

    log('goto', displayUrl(pageUrl));
    const resp = await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout });
    log('[nav] status', resp && resp.status());
    if (resp && resp.status() >= 400) throw new Error('观看页 HTTP ' + resp.status());

    const start = Date.now();
    let tried = false;
    while (found.size === 0 && Date.now() - start < timeout) {
      if (!tried && Date.now() - start > 5000) {
        tried = true;
        log('尝试触发播放');
        for (const f of page.frames()) {
          await f.evaluate(() => {
            const v = document.querySelector('video');
            if (v) { v.muted = true; v.play().catch(() => {}); }
          }).catch(() => {});
        }
        await page.mouse.click(640, 360).catch(() => {});
      }
      await sleep(500);
    }

    if (found.size === 0) {
      log('--- 诊断 ---');
      log('当前 URL:', displayUrl(page.url()));
      for (const f of page.frames()) {
        try {
          const count = await f.evaluate(() => document.querySelectorAll('video').length);
          log('[frame]', displayUrl(f.url()), 'video 数量:', count);
        } catch (error) { log('读取框架失败', message(error)); }
      }
      if (SHOT) {
        try {
          await page.screenshot({ path: SHOT });
          log('截图已保存:', SHOT);
        } catch (error) { log('截图失败', message(error)); }
      }
    }

    return [...found];
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.disconnect();
  }
}

module.exports = { getMp4 };

if (require.main === module) {
  const url = process.argv[2];
  if (!url) {
    console.log('用法: node scripts/test-sniff.cjs "<播放页URL>" [--show-url]');
    process.exit(1);
  }
  getMp4(url)
    .then(list => {
      console.log('\n=== 结果 ===');
      // 完整地址只在明确要求的交互终端显示，避免签名进入服务日志
      const reveal = process.stdout.isTTY && process.argv.includes('--show-url');
      if (list.length) list.forEach(u => console.log(reveal ? u : displayUrl(u)));
      else console.log('没抓到视频');
      process.exitCode = list.length ? 0 : 2;
    })
    .catch(e => {
      console.error('出错:', message(e));
      process.exit(1);
    });
}