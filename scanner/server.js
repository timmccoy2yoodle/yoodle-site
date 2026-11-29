#!/usr/bin/env node
// Yoodle ADA scanner service.
//   POST /api/scan                              the website form posts here directly -> returns the report link at once
//   POST /hooks/scan-request?token=HOOK_TOKEN   Netlify form webhook (same form, backup path when the browser call fails)
//   GET  /review/<id>?key=ADMIN_KEY             Tim's draft: report + price/note + approve
//   POST /review/<id>?key=ADMIN_KEY             approve and email the customer, or hold
//   GET  /r/<token>                             the customer's report: a progress page while scanning, then the report
//   GET  /review/<id>/plan?key=ADMIN_KEY        remediation plan and scope: Tim fills in hours (POST saves)
//   GET  /r/<token>/plan                        the customer's copy of the plan (only when Tim turns it on)
//   GET  /jobs?key=ADMIN_KEY                    list of every scan
//   GET  /health
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { scan } = require('./lib/scan'), { render } = require('./lib/report');
const { normalizeInput } = require('./lib/discover');
const plan = require('./lib/plan');
const BOOK = process.env.BOOKING_URL || 'https://calendar.google.com/calendar/appointments/schedules/AcZssZ19B4FBJCID1vLALGmp7HljuV-Cma5K1_z87p5Yf5_WTdactEM9nSq5C4BJ1KBa7WeHK_F0_JLf?gv=true';

const PORT = Number(process.env.PORT) || 8080;
const DATA = path.resolve(process.env.DATA_DIR || './data');
const BASE = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const HOOK_TOKEN = process.env.HOOK_TOKEN, ADMIN_KEY = process.env.ADMIN_KEY;
const NOTIFY = process.env.NOTIFY_EMAIL || 'tim@yoodle.com', FROM = process.env.MAIL_FROM || 'Yoodle <hello@yoodle.com>';
// Reports go out as soon as the scan finishes. Set AUTO_SEND=0 to hold each one for Tim's approval instead.
const AUTO_SEND = process.env.AUTO_SEND !== '0';
const ORIGINS = (process.env.SITE_ORIGINS || 'https://yoodle.com,https://www.yoodle.com').split(',').map(x => x.trim());
const KEEP_DAYS = Number(process.env.KEEP_DAYS) || 365, MAX_QUEUE = 25;
if (!HOOK_TOKEN || !ADMIN_KEY) { console.error('Set HOOK_TOKEN and ADMIN_KEY before starting.'); process.exit(1); }
for (const d of ['jobs', 'outbox']) fs.mkdirSync(path.join(DATA, d), { recursive: true });

const id = n => crypto.randomBytes(n).toString('hex');
const same = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const jobPath = jid => path.join(DATA, 'jobs', jid + '.json');
const load = jid => /^[a-f0-9]{16}$/.test(jid) && fs.existsSync(jobPath(jid)) ? JSON.parse(fs.readFileSync(jobPath(jid), 'utf8')) : null;
const save = job => { const t = jobPath(job.id) + '.tmp'; fs.writeFileSync(t, JSON.stringify(job)); fs.renameSync(t, jobPath(job.id)); };
const all = () => fs.readdirSync(path.join(DATA, 'jobs')).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(DATA, 'jobs', f), 'utf8')));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Email goes out over SMTP when SMTP_URL is set. Without it, messages are written to data/outbox so nothing is lost.
let transport = null;
if (process.env.SMTP_URL) transport = require('nodemailer').createTransport(process.env.SMTP_URL);
async function mail(to, subject, text) {
  const msg = { from: FROM, to, subject, text };
  if (transport) { await transport.sendMail(msg); return 'sent'; }
  fs.writeFileSync(path.join(DATA, 'outbox', Date.now() + '-' + id(3) + '.json'), JSON.stringify(msg, null, 2));
  console.log(`[mail not configured] to ${to}: ${subject}`); return 'saved to outbox';
}

// One scan at a time, so a burst of requests can't overload the server or the sites being scanned.
const queue = []; let running = false;
async function work() {
  if (running) return; running = true;
  while (queue.length) {
    const job = load(queue.shift()); if (!job) continue;
    job.status = 'scanning'; save(job);
    try {
      let done = 0;
      const log = m => { console.log(`[${job.id}] ${m}`); const t = m.match(/testing (\d+)$/); if (t) job.progress = { done: 0, of: Number(t[1]) }; else if (/^(ok|FAILED) /.test(m) && job.progress) { job.progress.done = ++done; } save(job); };
      job.result = await Promise.race([scan(job.url, { log }), new Promise((_, rej) => setTimeout(() => rej(new Error('The scan took too long and was stopped.')), 20 * 60 * 1000))]);
      job.status = 'review';
    } catch (e) { job.status = 'failed'; job.error = e.message; }
    job.finished = new Date().toISOString();
    if (AUTO_SEND && job.status === 'review' && job.result.ok) await deliver(job);
    save(job);
    const r = job.result, link = `${BASE}/review/${job.id}?key=${ADMIN_KEY}`;
    const summary = job.status === 'failed' ? `Scan failed: ${job.error}` : !r.ok ? `Not scanned: ${r.reason}`
      : `${r.tested} of ${r.discovery.total} pages tested. ${r.wcagIssues} kinds of WCAG failure (${r.fixNow} fix now, ${r.needsDeveloper} need a developer).\nPlatform: ${r.profile.platform}. Size: ${r.profile.size} (${r.profile.sizeNote}).`;
    const sent = job.status === 'sent';
    await mail(NOTIFY, `${sent ? 'Report sent' : 'Scan needs you'}: ${job.url}`, `${job.name} at ${job.organization} <${job.email}> asked for a scan of ${job.url}.\n\n${summary}\n\n${sent ? 'The report was emailed to them automatically. Their next step is booking a call with you.' : 'Nothing was sent to them.'}\n\nReport, remediation plan and scope: ${link}`).catch(e => console.error('notify failed', e.message));
  }
  running = false;
}

async function deliver(job) {
  job.status = 'sent'; job.sent = new Date().toISOString(); save(job);
  const host = new URL(job.result.site).host;
  job.mail = await mail(job.email, `Your accessibility report for ${host}`, `Hi ${job.name || 'there'},\n\nYour accessibility report for ${host} is ready:\n${BASE}/r/${job.token}\n\nIt shows what passed and what failed on the pages we tested. It is an automated scan, which is the start, not a certification.\n\nNext step: book 30 minutes with me to talk through how to fix it. You will leave with an estimate and a remediation plan.\n${BOOK}\n\nReply to this email with any questions.\n\nTim McCoy\nYoodle`).catch(e => 'email failed: ' + e.message);
}
// Reports and requests are kept for KEEP_DAYS (12 months by default), then removed.
function purge() { const cut = Date.now() - KEEP_DAYS * 864e5; for (const j of all()) if (new Date(j.created).getTime() < cut) fs.rmSync(jobPath(j.id), { force: true }); }
setInterval(purge, 864e5).unref();

// Shared by the direct form post and the Netlify webhook. Returns { job } or { code, msg }.
async function accept(d, ip) {
  if (d['company-site']) return { code: 200, msg: 'ignored' }; // honeypot field was filled in
  const email = String(d.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { code: 400, msg: 'A work email is required.' };
  let url; try { url = normalizeInput(d.url).href; } catch { return { code: 400, msg: 'A website address is required.' }; }
  // The same request arriving twice (browser call and webhook) is one scan.
  const twin = all().find(j => j.email === email && j.url === url && Date.now() - new Date(j.created).getTime() < 30 * 60 * 1000 && j.status !== 'held');
  if (twin) return { job: twin };
  if (limited(email) || limited('ip:' + ip)) return { code: 429, msg: 'Too many scans requested today. Please try again tomorrow.' };
  if (queue.length >= MAX_QUEUE) return { code: 503, msg: 'The scanner is busy. Please try again in a few minutes.' };
  const job = { id: id(8), token: id(16), status: 'queued', created: new Date().toISOString(), name: String(d.name || '').slice(0, 120), email, organization: String(d.organization || '').slice(0, 160), url };
  // The form requires a tick confirming authorization and agreement to the Terms. Keep the record; never scan without it.
  const agreed = /^(yes|on|true|1)$/i.test(String(d.agree || ''));
  job.consent = { agreed, termsVersion: String(d['terms-version'] || '').slice(0, 20), at: job.created, ip: String(ip || '').slice(0, 60) };
  if (!agreed) {
    job.status = 'held'; job.error = 'The form submission did not include the terms agreement, so the site was not scanned.'; save(job);
    await mail(NOTIFY, `Scan NOT run (no terms agreement): ${url}`, `${job.name} at ${job.organization} <${email}> asked for a scan of ${url}, but the submission had no terms agreement. Nothing was scanned.`).catch(() => {});
    return { code: 400, msg: 'Please agree to the Terms to request a scan.', held: job.id };
  }
  save(job); queue.push(job.id); work();
  return { job };
}
const recent = new Map(); // email -> timestamps, to cap repeat requests
function limited(email) { const now = Date.now(), list = (recent.get(email) || []).filter(t => now - t < 864e5); list.push(now); recent.set(email, list); return list.length > 3; }

function body(req, max = 200000) { return new Promise((res, rej) => { let b = ''; req.on('data', c => { b += c; if (b.length > max) { rej(new Error('too large')); req.destroy(); } }); req.on('end', () => res(b)); req.on('error', rej); }); }
const send = (res, code, type, text) => { res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); res.end(text); };
const page = (title, inner) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>body{font:17px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:24px;background:#F7F4EE;color:#111}input,textarea{font:inherit;width:100%;padding:12px;border:1.5px solid #111;border-radius:8px;box-sizing:border-box}label{display:block;font-weight:600;margin:16px 0 6px}button{font:inherit;font-weight:600;min-height:48px;padding:0 22px;border-radius:999px;border:0;background:#111;color:#fff;cursor:pointer;margin:18px 10px 0 0}button.alt{background:#fff;color:#111;box-shadow:inset 0 0 0 1.5px #111}iframe{width:100%;height:70vh;border:1px solid #1112;border-radius:10px;background:#fff;margin-top:20px}td,th{text-align:left;padding:8px 12px;border-bottom:1px solid #1112}a{color:#2c2a6f}</style></head><body>${inner}</body></html>`;

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, BASE), parts = u.pathname.split('/').filter(Boolean), key = u.searchParams.get('key');
    if (u.pathname === '/health') return send(res, 200, 'text/plain', 'ok');

    if (u.pathname === '/api/scan') {
      const origin = req.headers.origin || '', okOrigin = ORIGINS.includes(origin);
      const cors = { 'access-control-allow-origin': okOrigin ? origin : ORIGINS[0], 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', vary: 'Origin' };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      const reply = (code, obj) => { res.writeHead(code, { ...cors, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
      if (req.method !== 'POST' || !okOrigin) return reply(403, { message: 'Not allowed.' });
      const txt = await body(req), d = /json/.test(req.headers['content-type'] || '') ? JSON.parse(txt) : Object.fromEntries(new URLSearchParams(txt));
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const out = await accept(d, ip);
      return out.job ? reply(202, { report: `${BASE}/r/${out.job.token}` }) : reply(out.code, { message: out.msg });
    }

    if (req.method === 'POST' && u.pathname === '/hooks/scan-request') {
      if (!same(u.searchParams.get('token'), HOOK_TOKEN)) return send(res, 403, 'text/plain', 'forbidden');
      const raw = JSON.parse(await body(req)), out = await accept(raw.data || raw, raw.ip || '');
      return send(res, out.job ? 202 : out.code === 400 && out.held ? 202 : out.code, 'application/json', JSON.stringify(out.job ? { queued: out.job.id } : { message: out.msg }));
    }

    if (parts[0] === 'r' && parts[1]) {
      const job = all().find(j => same(parts[1], j.token));
      if (!job) return send(res, 404, 'text/plain', 'Not found');
      if (parts[2] === 'status') {
        const pr = job.progress, busy = job.status === 'queued' || job.status === 'scanning';
        return send(res, 200, 'application/json', JSON.stringify({ done: !busy, text: busy && pr && pr.of ? `${pr.done} of ${pr.of} pages tested.` : '' }));
      }
      const wait = (title, inner, refresh) => send(res, 200, 'text/html', page(title, `<p style="font-weight:700;font-size:1.6rem;letter-spacing:-.03em">yoodle<span style="color:#2c2a6f">.</span></p>${inner}<p><a href="${esc(BOOK)}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;min-height:48px;padding:0 22px;border-radius:999px;background:#111;color:#fff;text-decoration:none;font-weight:600">Book 30 minutes with Tim</a></p>`));
      if (job.status === 'queued' || job.status === 'scanning') {
        const pr = job.progress, ahead = queue.indexOf(job.id);
        return wait('Scanning ' + job.url, `<h1 style="font-size:2.2rem;letter-spacing:-.03em;line-height:1.05">Scanning your site.</h1><p role="status" style="font-size:1.2rem">${pr && pr.of ? `${pr.done} of ${pr.of} pages tested.` : ahead > 0 ? `${ahead} ${ahead === 1 ? 'scan is' : 'scans are'} ahead of yours.` : 'Reading your sitemap.'}</p><p>This usually takes a few minutes. This page updates on its own, and we will email the report to ${esc(job.email)} when it is done. You can close this page.</p><noscript><p><a href="">Refresh this page</a> to check progress.</p></noscript><p>While you wait:</p><script>setInterval(function(){fetch(location.pathname.replace(/\\/$/,'')+'/status',{cache:'no-store'}).then(function(r){return r.json()}).then(function(d){if(d.done){location.reload()}else if(d.text){var el=document.querySelector('[role=status]');if(el.textContent!==d.text)el.textContent=d.text}}).catch(function(){})},5000)</script>`, true);
      }
      if (job.status !== 'sent') return wait('Your scan', `<h1 style="font-size:2.2rem;letter-spacing:-.03em;line-height:1.05">${job.status === 'review' ? 'Your report is being finished.' : 'We could not finish this scan automatically.'}</h1><p>${job.status === 'review' ? 'We will email it to you shortly.' : esc((job.result && job.result.reason) || 'Some sites block automated testing. We have been notified and will follow up by email.')}</p>`, false);
      const shared = job.plan && job.plan.shared;
      if (parts[2] === 'plan') return shared ? send(res, 200, 'text/html', plan.render(job, 'view')) : send(res, 404, 'text/plain', 'Not found');
      return send(res, 200, 'text/html', render(job, { planUrl: shared ? `${BASE}/r/${job.token}/plan` : null }));
    }

    if (!same(key, ADMIN_KEY)) return send(res, 404, 'text/plain', 'Not found');

    if (u.pathname === '/jobs') {
      const rows = all().sort((a, b) => b.created.localeCompare(a.created)).map(j => `<tr><td>${esc(j.created.slice(0, 10))}</td><td>${esc(j.organization)}<br>${esc(j.email)}</td><td>${esc(j.url)}</td><td>${esc(j.status)}</td><td><a href="/review/${j.id}?key=${esc(key)}">Open</a></td></tr>`).join('');
      return send(res, 200, 'text/html', page('Scans', `<h1>Scans</h1><table><thead><tr><th>Date</th><th>Who</th><th>Site</th><th>Status</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="5">None yet.</td></tr>'}</tbody></table>`));
    }

    if (parts[0] === 'review' && parts[1]) {
      const job = load(parts[1]); if (!job) return send(res, 404, 'text/plain', 'Not found');
      if (parts[2] === 'plan') {
        if (!job.result || !job.result.ok) return send(res, 200, 'text/html', page('Not ready', '<p>There is no scan to plan from yet.</p>'));
        if (req.method === 'POST') { job.plan = plan.fromForm(new URLSearchParams(await body(req)), job.plan); save(job); res.writeHead(303, { location: `/review/${job.id}/plan?key=${encodeURIComponent(key)}` }); return res.end(); }
        return send(res, 200, 'text/html', plan.render(job, 'edit'));
      }
      if (parts[2] === 'draft') return send(res, 200, 'text/html', job.result ? render(job, { draft: job.status !== 'sent' }) : page('Not ready', `<p>${esc(job.error || 'This scan has not finished.')}</p>`));
      if (req.method === 'POST') {
        const f = new URLSearchParams(await body(req));
        job.note = (f.get('note') || '').trim().slice(0, 1200);
        if (f.get('action') === 'send' && job.result && job.result.ok && job.status !== 'sent') { await deliver(job); }
        else if (f.get('action') === 'hold') job.status = job.status === 'sent' ? 'sent' : 'held';
        save(job);
        res.writeHead(303, { location: `/review/${job.id}?key=${encodeURIComponent(key)}` }); return res.end();
      }
      const r = job.result;
      const state = { queued: 'Waiting to scan.', scanning: 'Scanning now. Refresh in a few minutes.', failed: 'Scan failed: ' + (job.error || ''), review: 'Ready for your review. Nothing has been sent.', held: 'On hold. Nothing has been sent.', sent: `Sent to ${job.email} on ${(job.sent || '').slice(0, 10)} (${job.mail || ''}).` }[job.status];
      return send(res, 200, 'text/html', page('Review: ' + job.url, `<p><a href="/jobs?key=${esc(key)}">All scans</a></p><h1>${esc(job.url)}</h1><p>${esc(job.name)} · ${esc(job.organization)} · ${esc(job.email)}</p><p><strong>${esc(state)}</strong></p>
${r && r.ok ? `<p>${r.tested} of ${r.discovery.total} pages tested · ${r.wcagIssues} kinds of WCAG failure · ${esc(r.profile.platform)} · size ${esc(r.profile.size)}</p>
<p>Terms agreed: ${job.consent && job.consent.agreed ? 'yes, version ' + esc(job.consent.termsVersion || 'not recorded') + ' on ' + esc((job.consent.at || '').slice(0, 10)) : 'no record'}</p>
<p><a href="/review/${job.id}/plan?key=${esc(key)}"><strong>Open the remediation plan and scope</strong></a> (${job.plan ? 'saved ' + esc((job.plan.updated || '').slice(0, 10)) + (job.plan.shared ? ', customer link on' : ', not shared') : 'hours not filled in yet'})</p>
<form method="post"><label for="note">Note to the customer (optional)</label><textarea id="note" name="note" rows="3">${esc(job.note || '')}</textarea>
${job.status === 'sent' ? '' : '<button name="action" value="send">Approve and email the report</button>'}<button class="alt" name="action" value="save">Save</button>${job.status === 'sent' ? '' : '<button class="alt" name="action" value="hold">Hold, do not send</button>'}</form>
<iframe title="Report preview" src="/review/${job.id}/draft?key=${esc(key)}"></iframe>` : r ? `<p>${esc(r.reason)}</p>` : ''}`));
    }
    send(res, 404, 'text/plain', 'Not found');
  } catch (e) { console.error(e); send(res, 500, 'text/plain', 'Something went wrong.'); }
}).listen(PORT, () => {
  console.log(`Yoodle scanner listening on ${PORT}`);
  // Pick up anything that was queued or mid-scan when the server last stopped.
  purge();
  for (const j of all()) if (j.status === 'queued' || j.status === 'scanning') queue.push(j.id);
  work();
});
