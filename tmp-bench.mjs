import {createServer} from 'node:http';
import {readFileSync, readdirSync} from 'node:fs';
import puppeteer from './packages/puppeteer/lib/puppeteer/puppeteer.js';

const CHROME =
  '/home/feedback/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome';

const fastPage = `<!doctype html><html><head><style>
body{margin:0;font-family:sans-serif;background:#fafafa}
.grid{display:grid;grid-template-columns:repeat(20,80px);gap:1px}
.cell{height:36px;background:#fff;border:1px solid #ddd;padding:4px;font-size:11px}
</style></head><body><div class=grid>${Array.from({length: 400}, (_, i) => `<div class=cell>cell ${i}</div>`).join('')}</div></body></html>`;

const slowPage = `<!doctype html><html><body><h1>slow page</h1><img src="/slow-resource"></body></html>`;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/fast') {
    res.writeHead(200, {'content-type': 'text/html'});
    res.end(fastPage);
    return;
  }
  if (url.pathname === '/slow') {
    res.writeHead(200, {'content-type': 'text/html'});
    res.end(slowPage.replace('slow-resource', `slow-resource?i=${url.searchParams.get('i')}`));
    return;
  }
  if (url.pathname === '/slow-resource') {
    console.log(
      `resource start ${(performance.now() / 1000).toFixed(2)}`,
    );
    setTimeout(() => {
      console.log(`resource end ${(performance.now() / 1000).toFixed(2)}`);
      res.writeHead(200, {'content-type': 'image/svg+xml'});
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40" fill="blue"/></svg>',
      );
    }, 8000);
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

function rssMb() {
  let total = 0;
  let pss = 0;
  let count = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = readFileSync(`/proc/${entry}/status`, 'utf8');
      const name = status.match(/^Name:\s*(.*)$/m)?.[1] ?? '';
      if (/chrome/i.test(name)) {
        total += Number(status.match(/^VmRSS:\s*(\d+)/m)?.[1] ?? 0);
        try {
          const rollup = readFileSync(
            `/proc/${entry}/smaps_rollup`,
            'utf8',
          );
          pss += Number(rollup.match(/^Pss:\s*(\d+)/m)?.[1] ?? 0);
        } catch {}
        count++;
      }
    } catch {}
  }
  return {total: Math.round(total / 1024), pss: Math.round(pss / 1024), count};
}

async function launch() {
  return await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      ...(process.env.EXTRA_ARGS
        ? process.env.EXTRA_ARGS.split(',').filter(Boolean)
        : []),
    ],
  });
}

async function runPool(items, concurrency, worker) {
  let next = 0;
  const workers = Array.from({length: concurrency}, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
}

const mode = process.argv[2] ?? 'all';

async function screenshotWithTimeout(page, ms = 5000) {
  let timer;
  try {
    return await Promise.race([
      page.screenshot({type: 'png'}),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('capture timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

if (mode === 'tasks') {
  for (const concurrency of [1, 2, 3, 4, 6]) {
    const browser = await launch();
    const start = performance.now();
    let ok = 0;
    let bad = 0;
    await runPool(Array.from({length: 40}), concurrency, async () => {
      const page = await browser.newPage();
      await page.setViewport({width: 1280, height: 720});
      await page.setContent(fastPage);
      try {
        await screenshotWithTimeout(page, 5000);
        ok++;
      } catch {
        bad++;
      } finally {
        await page.close();
      }
    });
    const ms = performance.now() - start;
    const mem = rssMb();
    console.log(
      `tasks conc=${concurrency} ok=${ok} bad=${bad} ms=${ms.toFixed(0)} rss=${mem.total}MB pss=${mem.pss}MB procs=${mem.count}`,
    );
    await browser.close();
  }
}

if (mode === 'reuse') {
  for (const concurrency of [1, 2, 3, 4, 6]) {
    const browser = await launch();
    const pages = [];
    for (let i = 0; i < concurrency; i++) {
      const page = await browser.newPage();
      await page.setViewport({width: 1280, height: 720});
      pages.push(page);
    }
    let next = 0;
    const start = performance.now();
    let ok = 0;
    await Promise.all(
      pages.map(async page => {
        while (true) {
          const index = next++;
          if (index >= 40) return;
          await page.setContent(fastPage);
          await screenshotWithTimeout(page, 5000);
          ok++;
        }
      }),
    );
    const ms = performance.now() - start;
    const mem = rssMb();
    console.log(
      `reuse conc=${concurrency} ok=${ok} ms=${ms.toFixed(0)} rss=${mem.total}MB procs=${mem.count}`,
    );
    await Promise.all(pages.map(page => page.close()));
    await browser.close();
  }
}

if (mode === 'probe') {
  for (const bringToFront of [false, true]) {
    for (const keepTabs of [true, false]) {
      const browser = await launch();
      const pages = [];
      for (let i = 0; i < 40; i++) {
        const page = await browser.newPage();
        await page.setViewport({width: 1280, height: 720});
        await page.setContent(fastPage);
        pages.push(page);
      }
      const start = performance.now();
      let done = 0;
      for (const page of pages) {
        if (bringToFront) await page.bringToFront();
        await screenshotWithTimeout(page, 5000);
        done++;
        if (done % 10 === 0) {
          console.log(
            `  progress front=${bringToFront} keep=${keepTabs} done=${done} elapsed=${(performance.now() - start).toFixed(0)}ms`,
          );
        }
        if (!keepTabs) await page.close();
      }
      const ms = performance.now() - start;
      const mem = rssMb();
      console.log(
        `probe front=${bringToFront} keepTabs=${keepTabs} done=${done} ms=${ms.toFixed(0)} rss=${mem.total}MB procs=${mem.count}`,
      );
      await browser.close();
    }
  }
}

if (mode === 'all' || mode === 'screenshot') {
  for (const keepTabs of [true, false]) {
    for (const concurrency of [1, 2, 4, 6]) {
      const browser = await launch();
      const pages = [];
      for (let i = 0; i < 40; i++) {
        const page = await browser.newPage();
        await page.setViewport({width: 1280, height: 720});
        await page.setContent(fastPage);
        pages.push(page);
      }
      const start = performance.now();
      await runPool(pages, concurrency, async page => {
        await page.screenshot({type: 'png'});
        if (!keepTabs) await page.close();
      });
      const ms = performance.now() - start;
      const mem = rssMb();
      console.log(
        `screenshot keepTabs=${keepTabs} conc=${concurrency} ms=${ms.toFixed(0)} rss=${mem.total}MB procs=${mem.count}`,
      );
      await browser.close();
    }
  }
}

if (mode === 'all' || mode === 'slow') {
  for (const timeout of process.env.ONLY_30 ? [30000] : [3000, 30000]) {
    const browser = await launch();
    const start = performance.now();
    let ok = 0;
    await runPool(Array.from({length: 6}), 6, async (_item, index) => {
      console.log(`page ${index} new ${performance.now().toFixed(0)}`);
      const page = await browser.newPage();
      try {
        console.log(`page ${index} goto ${performance.now().toFixed(0)}`);
        if (process.env.NO_CACHE) {
          await page.setCacheEnabled(false);
        }
        await page.goto(
          origin + (process.env.SAME_URL ? '/slow' : `/slow?i=${index}`),
          {
            waitUntil: 'load',
            timeout,
          },
        );
        console.log(`page ${index} loaded ${performance.now().toFixed(0)}`);
        await page.screenshot();
        console.log(`page ${index} shot ${performance.now().toFixed(0)}`);
        ok++;
      } catch (error) {
        console.log('  error', error.message);
      } finally {
        await page.close();
      }
    });
    const ms = performance.now() - start;
    console.log(`slow timeout=${timeout} ok=${ok}/6 ms=${ms.toFixed(0)}`);
    await browser.close();
  }
}

if (mode === 'all' || mode === 'pdf') {
  const variants = [
    ['default', {}],
    ['no-fonts', {waitForFonts: false}],
    ['no-tagged', {tagged: false}],
    ['no-fonts-no-tagged', {waitForFonts: false, tagged: false}],
  ];
  for (const [name, variant] of variants) {
  for (const concurrency of [4, 6]) {
    const browser = await launch();
    const pages = [];
    for (let i = 0; i < 20; i++) {
      const page = await browser.newPage();
      await page.setContent(fastPage);
      pages.push(page);
    }
    const start = performance.now();
    await runPool(pages, concurrency, async page => {
      await page.pdf({printBackground: true, ...variant});
    });
    const ms = performance.now() - start;
    console.log(`pdf variant=${name} conc=${concurrency} ms=${ms.toFixed(0)}`);
    await browser.close();
  }
  }
}

server.close();
