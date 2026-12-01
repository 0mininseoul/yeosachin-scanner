// Renders every mockup to out/*.png at 390px wide, device scale 2, full page.
// Usage: PLAYWRIGHT_PATH=<dir containing playwright> node render.mjs [name ...]
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ? `${process.env.PLAYWRIGHT_PATH}/playwright` : 'playwright');
const out = fileURLToPath(new URL('./out/', import.meta.url));
mkdirSync(out, { recursive: true });

const screens = [
  ['01-landing', 6500], ['02-preanalysis-loading', 300], ['03-preanalysis-result', 300], ['04-plan-card', 300],
  ['05-plan-card-reservation', 300], ['06-after-payment', 300], ['07-mutual-report', 300], ['08-alimtalk', 300], ['09-login-sheet', 300],
];
const only = process.argv.slice(2);

// The landing is shot as scrolling 844px viewport frames stitched in a canvas: a full-page capture changes the
// emulated viewport height, which trips the landing's short-phone media queries (and can fail with WebGL stages).
async function shoot(page, path, stitch = false) {
  if (!stitch) try { return await page.screenshot({ path, fullPage: true, timeout: 20000 }); } catch (e) { console.log('fullPage failed, stitching:', e.message.split('\n')[0]); }
  const view = await page.evaluate(() => innerHeight);
  const parts = [];
  let last = -1;
  for (let y = 0; ; y += view) {
    const at = await page.evaluate((y) => { window.scrollTo({ top: y, behavior: 'instant' }); return scrollY; }, y);
    if (at === last) break;
    await page.waitForTimeout(700);
    parts.push({ at, data: (await page.screenshot({ timeout: 20000 })).toString('base64') });
    last = at;
  }
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  if (last + view !== height) console.log('  page height changed while stitching', last + view, height);
  const stitcher = await browser.newPage();
  const png = await stitcher.evaluate(async ({ parts, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 780; canvas.height = height * 2;
    const ctx = canvas.getContext('2d');
    for (const part of parts) {
      const img = new Image();
      img.src = 'data:image/png;base64,' + part.data;
      await img.decode();
      ctx.drawImage(img, 0, part.at * 2);
    }
    return canvas.toDataURL('image/png').split(',')[1];
  }, { parts, height });
  await stitcher.close();
  writeFileSync(path, Buffer.from(png, 'base64'));
}

const server = await serve();
const base = `http://127.0.0.1:${server.address().port}/m/`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: process.env.GL_ARGS ? process.env.GL_ARGS.split(' ') : [] });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR' });
  for (const [name, wait] of screens.filter(([n]) => only.length === 0 || only.includes(n))) {
    const page = await context.newPage();
    page.on('pageerror', e => console.warn(name, 'pageerror', e.message));
    await page.goto(base + name + '.html', { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    if (name === '01-landing') await Promise.race([page.evaluate(() => window.__stages), page.waitForTimeout(4000)]);
    await page.waitForTimeout(wait);
    await shoot(page, `${out}${name}.png`, name === '01-landing');
    console.log('rendered', name);
    await page.close();
  }
  if (only.length === 0 || only.includes('00-sheet')) {
    const page = await browser.newPage({ viewport: { width: 2600, height: 900 }, deviceScaleFactor: 1 });
    await page.goto(base + '00-sheet.html', { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${out}00-sheet.png`, fullPage: true });
    console.log('rendered 00-sheet');
  }
} finally {
  await browser.close();
  server.close();
}
