// Runs the scan: discover pages, sample across templates, test each page with axe-core at desktop and phone widths.
const { chromium } = require('playwright-core');
const { UA, normalizeInput, assertPublic, discover, sample, templateKey } = require('./discover.cjs');
const { profile } = require('./profile.cjs');
const { describe } = require('./classify.cjs');
const axeCore = require('axe-core');
const AXE = axeCore.source, AXE_VERSION = axeCore.version;
// Chrome build made for serverless hosts. The same build runs locally, so tests match production.
// It is an ES module, so it is loaded with import() rather than require().
const launch = async () => { const sp = await import('@sparticuz/chromium'), sparticuz = sp.default || sp; return chromium.launch({ args: sparticuz.args, executablePath: await sparticuz.executablePath(), headless: true }); };
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];
const WIDTHS = [[1440, 900, 'desktop'], [375, 800, 'phone']];

async function scan(rawUrl, opts = {}) {
  const cap = opts.cap || Number(process.env.PAGE_CAP) || 50;
  const workers = opts.workers || 2, budgetMs = opts.budgetMs || 11 * 60 * 1000, t0 = Date.now();
  const onProgress = opts.onProgress || (() => {});
  const log = opts.log || (() => {});
  const started = new Date();
  const input = normalizeInput(rawUrl);
  await assertPublic(input.href);

  // Follow redirects on the home page first, so the scan runs on the address the site really lives at.
  const grab = u => fetch(u, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  let home;
  try { home = await grab(input.href); }
  catch (err) {
    // No scheme typed and https did not answer: try plain http before giving up.
    if (/^https?:\/\//i.test(String(rawUrl).trim())) throw new Error('The site did not respond.');
    input.protocol = 'http:';
    try { home = await grab(input.href); } catch { throw new Error('The site did not respond.'); }
  }
  const homeHtml = await home.text();
  const start = new URL(home.url); start.hash = '';
  await assertPublic(start.href);

  const found = await discover(start);
  if (found.source === 'blocked') return { ok: false, input: input.href, site: start.origin, reason: found.notes[0], started, finished: new Date() };
  const { picked, spares, templates } = sample(found.urls, start.href, cap);
  log(`${found.total} pages found (${found.source}), ${templates.length} templates, testing ${picked.length}`);

  const browser = await launch();
  onProgress(0, picked.length);
  const rules = new Map(), passed = new Map(), pages = [], thirdParty = new Map();
  let manualContrast = 0, pdfLinks = new Set(), forms = 0, videos = 0;
  try {
    const todo = [...picked]; let doneCount = 0, swaps = 0;
    const one = async url => {
      const rec = { url, title: '', status: null, error: null, issues: 0 };
      const mine = new Map(); // this page's issues by rule, for the live progress feed
      const seen = new Set();
      for (const [w, h, label] of WIDTHS) {
        const ctx = await browser.newContext({ viewport: { width: w, height: h }, userAgent: UA + ' ' + label, bypassCSP: true, reducedMotion: 'reduce' });
        const page = await ctx.newPage();
        await page.route('**/*', r => /^(https?|data|blob):/.test(r.request().url()) ? r.continue() : r.abort());
        try {
          const resp = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
          rec.status = resp ? resp.status() : null;
          if (!resp || resp.status() >= 400) throw new Error('HTTP ' + rec.status);
          // Scroll-reveal effects hide text until it is scrolled into view, which reads as a contrast failure.
          // Finish every animation and scroll the whole page first, so the test sees what a visitor sees.
          await page.addStyleTag({ content: '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;scroll-behavior:auto!important}' }).catch(() => {});
          await page.evaluate(async () => {
            const step = Math.max(300, innerHeight - 100), max = Math.min(document.documentElement.scrollHeight, 40000);
            for (let y = 0; y < max; y += step) { scrollTo(0, y); await new Promise(r => setTimeout(r, 60)); }
            scrollTo(0, 0);
          });
          await page.waitForTimeout(500);
          await page.evaluate(AXE);
          const r = await page.evaluate(async tags => {
            const res = await axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'incomplete', 'passes'] });
            return {
              title: document.title,
              violations: res.violations.map(v => ({ id: v.id, impact: v.impact, tags: v.tags, help: v.help, nodes: v.nodes.map(n => ({ target: n.target.join(' '), html: n.html.slice(0, 160) })) })),
              contrastManual: (res.incomplete.find(i => i.id === 'color-contrast') || { nodes: [] }).nodes.length,
              passes: res.passes.map(p => p.id),
              frames: [...document.querySelectorAll('iframe[src]')].map(f => { try { return new URL(f.src).hostname; } catch { return null; } }).filter(Boolean),
              pdfs: [...document.querySelectorAll('a[href$=".pdf" i]')].map(a => a.href),
              forms: document.forms.length, videos: document.querySelectorAll('video, iframe[src*="youtube"], iframe[src*="vimeo"]').length,
            };
          }, TAGS);
          rec.title = r.title;
          for (const v of r.violations) {
            if (!rules.has(v.id)) rules.set(v.id, { id: v.id, impact: v.impact, tags: v.tags, help: v.help, pages: new Set(), count: 0, widths: new Set(), samples: [] });
            const agg = rules.get(v.id); agg.widths.add(label);
            for (const n of v.nodes) {
              const key = v.id + '|' + n.target; if (seen.has(key)) continue; seen.add(key);
              agg.count++; agg.pages.add(url); rec.issues++;
              if (!mine.has(v.id)) mine.set(v.id, { v, n: 0 }); mine.get(v.id).n++;
              if (agg.samples.length < 3) agg.samples.push({ url, target: n.target, html: n.html });
            }
          }
          for (const id of r.passes) passed.set(id, (passed.get(id) || 0) + 1);
          if (label === 'desktop') {
            manualContrast += r.contrastManual; forms += r.forms; videos += r.videos;
            r.pdfs.forEach(p => pdfLinks.add(p));
            const host = new URL(url).hostname;
            r.frames.filter(f => f !== host).forEach(f => thirdParty.set(f, (thirdParty.get(f) || 0) + 1));
          }
        } catch (e) { rec.error = e.message.split('\n')[0]; }
        await ctx.close();
      }
      pages.push(rec); log(`${rec.error ? 'FAILED' : 'ok'} ${url}${rec.error ? ' (' + rec.error + ')' : ''}`);
      // A listed page that no longer exists is swapped for another page of the same template, a limited number of times.
      if (/^HTTP 4(04|10)$/.test(rec.error || '') && swaps < cap) { const next = (spares[templateKey(url)] || []).shift(); if (next) { swaps++; todo.push(next); picked.push(next); } }
      // The two most common WCAG failures on this page, in plain words, for the progress page.
      const top = [...mine.values()].map(m => ({ d: describe(m.v), n: m.n })).filter(m => !m.d.advisory).sort((a, b) => b.n - a.n).slice(0, 2).map(m => ({ name: m.d.name, n: m.n }));
      const wcagIssues = [...mine.values()].filter(m => !describe(m.v).advisory).reduce((t, m) => t + m.n, 0);
      onProgress(++doneCount, picked.length, { url, error: rec.error, issues: wcagIssues, top });
      await new Promise(r => setTimeout(r, 300)); // be polite to the site being scanned
    };
    // A few pages at a time, and stop early if the time allowed for one scan is nearly used up.
    await Promise.all(Array.from({ length: workers }, async () => { while (todo.length && Date.now() - t0 < budgetMs) await one(todo.shift()); }));
    if (todo.length) found.notes.push(`The scan reached its time limit after ${pages.length} pages; ${todo.length} sampled pages were not tested.`);
    pages.sort((a, b) => picked.indexOf(a.url) - picked.indexOf(b.url));
  } finally { await browser.close(); }

  const tested = pages.filter(p => !p.error);
  const issues = [...rules.values()].map(a => ({ id: a.id, ...describe(a), count: a.count, pages: a.pages.size, widths: [...a.widths], samples: a.samples }));
  const rank = { Critical: 0, Serious: 1, Moderate: 2, Minor: 3 };
  issues.sort((a, b) => a.advisory - b.advisory || rank[a.severity] - rank[b.severity] || b.count - a.count);
  const failedIds = new Set(rules.keys());
  const { describe: d } = require('./classify.cjs');
  const passes = [...passed.keys()].filter(id => !failedIds.has(id)).map(id => d({ id, tags: [], help: id })).filter(p => !/^ARIA|^[a-z-]+$/.test(p.name)).map(p => p.name);

  return {
    ok: true, input: input.href, site: start.origin, started, finished: new Date(),
    tool: { engine: 'axe-core ' + AXE_VERSION, standard: 'WCAG 2.1 Level A and AA', widths: WIDTHS.map(w => w[0]) },
    discovery: { total: found.total, source: found.source, pdfsInSitemap: found.pdfs, notes: found.notes },
    templates, profile: profile(homeHtml, home.headers, found.total),
    tested: tested.length, failedToLoad: pages.filter(p => p.error).map(p => ({ url: p.url, error: p.error })),
    pages, issues,
    wcagIssues: issues.filter(i => !i.advisory).length, advisories: issues.filter(i => i.advisory).length,
    fixNow: issues.filter(i => !i.advisory && i.fix === 'fix').length, needsDeveloper: issues.filter(i => !i.advisory && i.fix === 'developer').length,
    passes,
    outside: { pdfLinks: pdfLinks.size, videos, forms, thirdPartyFrames: [...thirdParty.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([host, n]) => ({ host, pages: n })), contrastToCheckByHand: manualContrast },
  };
}
module.exports = { scan };
