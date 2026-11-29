// The scanner service: takes scan requests, runs scans, serves reports and Tim's review screens.
import crypto from "node:crypto"
import scanLib from "../lib/scan.cjs"
import reportLib from "../lib/report.cjs"
import planLib from "../lib/plan.cjs"
import discoverLib from "../lib/discover.cjs"
import * as db from "./store.mjs"

const { env } = db
const cfg = () => ({
  ADMIN_KEY: env("ADMIN_KEY"), HOOK_TOKEN: env("HOOK_TOKEN"), INTERNAL_KEY: env("INTERNAL_KEY"),
  AUTO_SEND: env("AUTO_SEND") !== "0",
  ORIGINS: (env("SITE_ORIGINS") || "https://yoodle.com,https://www.yoodle.com").split(",").map((x) => x.trim()),
  NOTIFY: env("NOTIFY_EMAIL") || "tim@yoodle.com", FROM: env("MAIL_FROM") || "Yoodle <hello@yoodle.com>",
  KEEP_DAYS: Number(env("KEEP_DAYS")) || 365,
  BOOK: env("BOOKING_URL") || "https://calendar.google.com/calendar/appointments/schedules/AcZssZ19B4FBJCID1vLALGmp7HljuV-Cma5K1_z87p5Yf5_WTdactEM9nSq5C4BJ1KBa7WeHK_F0_JLf?gv=true",
})
const rid = (n) => crypto.randomBytes(n).toString("hex")
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 32)
const same = (a, b) => { const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || "")); return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y) }
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
const base = (req) => (env("PUBLIC_URL") || new URL(req.url).origin).replace(/\/$/, "")

export const getJob = (id) => (/^[a-f0-9]{16}$/.test(id) ? db.get("job/" + id) : null)
export const saveJob = (job) => db.set("job/" + job.id, job)
const jobForToken = async (t) => { if (!/^[a-f0-9]{32}$/.test(t)) return null; const id = await db.get("tok/" + t); return id ? getJob(id) : null }

// Email goes out over SMTP when SMTP_URL is set. Without it, each message is kept in the outbox so nothing is lost.
export async function mail(to, subject, text) {
  const c = cfg(), msg = { from: c.FROM, to, subject, text, at: new Date().toISOString() }
  if (env("SMTP_URL")) { const nodemailer = (await import("nodemailer")).default; await nodemailer.createTransport(env("SMTP_URL")).sendMail(msg); return "sent" }
  await db.set("outbox/" + Date.now() + "-" + rid(3), msg); console.log(`[mail not configured] to ${to}: ${subject}`); return "saved to outbox"
}

async function overLimit(who) { // at most 3 scans per requester per day
  const key = "rl/" + new Date().toISOString().slice(0, 10) + "/" + sha(who), n = ((await db.get(key)) || 0) + 1
  await db.set(key, n); return n > 3
}

// One entry point for the website form and the Netlify webhook. Returns { job } or { code, msg }.
export async function accept(d, ip) {
  const c = cfg()
  if (d["trap-7q"] || d["company-site"]) return { code: 200, msg: "ignored" } // honeypot field was filled in
  const email = String(d.email || "").trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { code: 400, msg: "A work email is required." }
  let url; try { url = discoverLib.normalizeInput(d.url).href } catch { return { code: 400, msg: "A website address is required." } }
  // The same request arriving twice (browser call and webhook) is one scan.
  const twinKey = "req/" + sha(email + "|" + url), twin = await db.get(twinKey)
  if (twin && Date.now() - twin.at < 30 * 60 * 1000) { const j = await getJob(twin.id); if (j) return { job: j, existing: true } }
  const agreed = /^(yes|on|true|1)$/i.test(String(d.agree || ""))
  const job = { id: rid(8), token: rid(16), status: "queued", created: new Date().toISOString(), name: String(d.name || "").slice(0, 120), email, organization: String(d.organization || "").slice(0, 160), url, test: d.__test === true }
  // The form requires a tick confirming authorization and agreement to the Terms. Keep the record; never scan without it.
  job.consent = { agreed, termsVersion: String(d["terms-version"] || "").slice(0, 20), at: job.created, ip: String(ip || "").slice(0, 60) }
  if (!agreed) {
    job.status = "held"; job.error = "The form submission did not include the terms agreement, so the site was not scanned."; await saveJob(job)
    await mail(c.NOTIFY, `Scan NOT run (no terms agreement): ${url}`, `${job.name} at ${job.organization} <${email}> asked for a scan of ${url}, but the submission had no terms agreement. Nothing was scanned.`).catch(() => {})
    return { code: 400, msg: "Please agree to the Terms to request a scan.", held: job.id }
  }
  if (!job.test && ((await overLimit(email)) || (ip && (await overLimit("ip:" + ip))))) return { code: 429, msg: "Too many scans requested today. Please try again tomorrow." }
  await saveJob(job); await db.set("tok/" + job.token, job.id); await db.set(twinKey, { id: job.id, at: Date.now() })
  return { job }
}

export async function deliver(job, BASE) {
  const c = cfg(); job.status = "sent"; job.sent = new Date().toISOString(); await saveJob(job)
  if (job.test) { job.mail = "test run, no email"; return }
  const host = new URL(job.result.site).host
  job.mail = await mail(job.email, `Your accessibility report for ${host}`, `Hi ${job.name || "there"},\n\nYour accessibility report for ${host} is ready:\n${BASE}/r/${job.token}\n\nIt shows what passed and what failed on the pages we tested. It is an automated scan, which is the start, not a certification.\n\nNext step: book 30 minutes with me to talk through how to fix it. You will leave with an estimate and a remediation plan.\n${c.BOOK}\n\nReply to this email with any questions.\n\nTim McCoy\nYoodle`).catch((e) => "email failed: " + e.message)
}

// Runs one scan start to finish. Called by the background function; safe to call twice for the same job.
export async function runJob(id, BASE) {
  const c = cfg(), job = await getJob(id)
  if (!job || !["queued", "scanning"].includes(job.status)) return job
  if (job.status === "scanning" && Date.now() - new Date(job.started).getTime() < 14 * 60 * 1000) return job // already running
  job.status = "scanning"; job.started = new Date().toISOString(); await saveJob(job)
  let last = 0
  try {
    job.result = await scanLib.scan(job.url, {
      log: (m) => console.log(`[${job.id}] ${m}`),
      onProgress: (done, of) => { job.progress = { done, of, at: new Date().toISOString(), memoryMb: Math.round(process.memoryUsage().rss / 1048576) }; if (Date.now() - last > 2500 || done === of) { last = Date.now(); saveJob(job).catch(() => {}) } },
    })
    job.status = "review"
  } catch (e) { job.status = "failed"; job.error = String(e.message || e).split("\n")[0] }
  job.finished = new Date().toISOString()
  if (c.AUTO_SEND && job.status === "review" && job.result.ok) await deliver(job, BASE)
  await saveJob(job)
  if (job.test) return job
  const r = job.result, link = `${BASE}/review/${job.id}?key=${c.ADMIN_KEY}`, sent = job.status === "sent"
  const summary = job.status === "failed" ? `Scan failed: ${job.error}` : !r.ok ? `Not scanned: ${r.reason}`
    : `${r.tested} of ${r.discovery.total} pages tested. ${r.wcagIssues} kinds of WCAG failure (${r.fixNow} fix now, ${r.needsDeveloper} need a developer).\nPlatform: ${r.profile.platform}. Size: ${r.profile.size} (${r.profile.sizeNote}).`
  await mail(c.NOTIFY, `${sent ? "Report sent" : "Scan needs you"}: ${job.url}`, `${job.name} at ${job.organization} <${job.email}> asked for a scan of ${job.url}.\n\n${summary}\n\n${sent ? "The report was emailed to them automatically. Their next step is booking a call with you." : "Nothing was sent to them."}\n\nReport, remediation plan and scope: ${link}`).catch((e) => console.error("notify failed", e.message))
  return job
}

// Reports and requests are kept for KEEP_DAYS (12 months by default), then removed.
export async function purge() {
  const cut = Date.now() - cfg().KEEP_DAYS * 864e5; let removed = 0
  for (const k of await db.keys("job/")) { const j = await db.get(k); if (j && new Date(j.created).getTime() < cut) { await db.del(k); await db.del("tok/" + j.token); removed++ } }
  const day = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10)
  for (const k of await db.keys("rl/")) if (k.slice(3, 13) < day) await db.del(k)
  return removed
}

const html = (body, code = 200) => new Response(body, { status: code, headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "no-store", "referrer-policy": "no-referrer" } })
const text = (body, code = 200) => new Response(body, { status: code, headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" } })
const json = (obj, code = 200, extra = {}) => new Response(JSON.stringify(obj), { status: code, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } })
const shell = (title, inner) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>body{font:17px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:24px;background:#F7F4EE;color:#111}input,textarea{font:inherit;width:100%;padding:12px;border:1.5px solid #111;border-radius:8px;box-sizing:border-box}label{display:block;font-weight:600;margin:16px 0 6px}button{font:inherit;font-weight:600;min-height:48px;padding:0 22px;border-radius:999px;border:0;background:#111;color:#fff;cursor:pointer;margin:18px 10px 0 0}button.alt{background:#fff;color:#111;box-shadow:inset 0 0 0 1.5px #111}iframe{width:100%;height:70vh;border:1px solid #1112;border-radius:10px;background:#fff;margin-top:20px}td,th{text-align:left;padding:8px 12px;border-bottom:1px solid #1112}a{color:#2c2a6f}</style></head><body>${inner}</body></html>`

// Starts the background function that does the scan. It answers 202 at once and keeps working.
async function kick(req, id) {
  await fetch(new URL("/scan-run", req.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, key: cfg().INTERNAL_KEY, base: base(req) }) })
}

export async function handle(req, context = {}) {
  const c = cfg(), BASE = base(req), u = new URL(req.url), parts = u.pathname.split("/").filter(Boolean), key = u.searchParams.get("key")
  if (u.pathname === "/health") return text("ok")

  if (u.pathname === "/api/scan") {
    const origin = req.headers.get("origin") || "", okOrigin = c.ORIGINS.includes(origin)
    // The form lives on yoodle.com and this service on another address, so the browser needs these headers to allow the call.
    const cors = { "access-control-allow-origin": okOrigin ? origin : c.ORIGINS[0], "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "Origin" }
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
    if (req.method !== "POST" || !okOrigin) return json({ message: "Not allowed." }, 403, cors)
    const raw = await req.text(), d = /json/.test(req.headers.get("content-type") || "") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
    delete d.__test
    const out = await accept(d, context.ip || "")
    if (!out.job) return json({ message: out.msg }, out.code, cors)
    if (!out.existing) await kick(req, out.job.id)
    return json({ report: `${BASE}/r/${out.job.token}` }, 202, cors)
  }

  if (req.method === "POST" && u.pathname === "/hooks/scan-request") {
    if (!same(u.searchParams.get("token"), c.HOOK_TOKEN)) return text("forbidden", 403)
    const raw = JSON.parse(await req.text()), d = raw.data || raw; delete d.__test
    const out = await accept(d, raw.ip || d.ip || "")
    if (out.job && !out.existing) await kick(req, out.job.id)
    return json(out.job ? { queued: out.job.id } : { message: out.msg }, out.job || out.held ? 202 : out.code)
  }

  if (parts[0] === "r" && parts[1]) {
    const job = await jobForToken(parts[1])
    if (!job) return text("Not found", 404)
    const busy = job.status === "queued" || job.status === "scanning"
    if (parts[2] === "status") return json({ done: !busy, text: busy && job.progress && job.progress.of ? `${job.progress.done} of ${job.progress.of} pages tested.` : "" })
    const wait = (title, inner) => html(shell(title, `<p style="font-weight:700;font-size:1.6rem;letter-spacing:-.03em">yoodle<span style="color:#2c2a6f">.</span></p>${inner}<p><a href="${esc(c.BOOK)}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;min-height:48px;padding:0 22px;border-radius:999px;background:#111;color:#fff;text-decoration:none;font-weight:600">Book 30 minutes with Tim</a></p>`))
    if (busy) {
      const pr = job.progress
      return wait("Scanning " + job.url, `<h1 style="font-size:2.2rem;letter-spacing:-.03em;line-height:1.05">Scanning your site.</h1><p role="status" style="font-size:1.2rem">${pr && pr.of ? `${pr.done} of ${pr.of} pages tested.` : "Reading your sitemap."}</p><p>This usually takes a few minutes, and this page updates on its own. ${env("SMTP_URL") ? `We will also email the report to ${esc(job.email)} when it is done, so you can close this page.` : "Keep this page open, or save its address to come back to your report."}</p><noscript><p><a href="">Refresh this page</a> to check progress.</p></noscript><p>While you wait:</p><script>setInterval(function(){fetch(location.pathname.replace(/\\/$/,'')+'/status',{cache:'no-store'}).then(function(r){return r.json()}).then(function(d){if(d.done){location.reload()}else if(d.text){var el=document.querySelector('[role=status]');if(el.textContent!==d.text)el.textContent=d.text}}).catch(function(){})},5000)</script>`)
    }
    if (job.status !== "sent") return wait("Your scan", `<h1 style="font-size:2.2rem;letter-spacing:-.03em;line-height:1.05">${job.status === "review" ? "Your report is being finished." : "We could not finish this scan automatically."}</h1><p>${job.status === "review" ? "We will email it to you shortly." : esc((job.result && job.result.reason) || "Some sites block automated testing. We have been notified and will follow up by email.")}</p>`)
    const shared = job.plan && job.plan.shared
    if (parts[2] === "plan") return shared ? html(planLib.render(job, "view")) : text("Not found", 404)
    return html(reportLib.render(job, { planUrl: shared ? `${BASE}/r/${job.token}/plan` : null }))
  }

  if (!same(key, c.ADMIN_KEY)) return text("Not found", 404)
  const k = encodeURIComponent(key)

  if (u.pathname === "/jobs") {
    const jobs = (await Promise.all((await db.keys("job/")).map((x) => db.get(x)))).filter(Boolean).sort((a, b) => b.created.localeCompare(a.created))
    const rows = jobs.map((j) => `<tr><td>${esc(j.created.slice(0, 10))}</td><td>${esc(j.organization)}<br>${esc(j.email)}</td><td>${esc(j.url)}</td><td>${esc(j.status)}</td><td><a href="${BASE}/review/${j.id}?key=${k}">Open</a></td></tr>`).join("")
    const out = (await Promise.all((await db.keys("outbox/")).map((x) => db.get(x)))).filter(Boolean).sort((a, b) => (b.at || "").localeCompare(a.at || "")).slice(0, 20)
    return html(shell("Scans", `<h1>Scans</h1><table><thead><tr><th>Date</th><th>Who</th><th>Site</th><th>Status</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="5">None yet.</td></tr>'}</tbody></table>${out.length ? `<h2>Emails not sent (email is not set up yet)</h2><table><tbody>${out.map((m) => `<tr><td>${esc((m.at || "").slice(0, 16).replace("T", " "))}</td><td>${esc(m.to)}</td><td>${esc(m.subject)}</td></tr>`).join("")}</tbody></table>` : ""}`))
  }

  if (parts[0] === "review" && parts[1]) {
    const job = await getJob(parts[1]); if (!job) return text("Not found", 404)
    const self = `${BASE}/review/${job.id}`
    if (parts[2] === "plan") {
      if (!job.result || !job.result.ok) return html(shell("Not ready", "<p>There is no scan to plan from yet.</p>"))
      if (req.method === "POST") { job.plan = planLib.fromForm(new URLSearchParams(await req.text()), job.plan); await saveJob(job); return new Response(null, { status: 303, headers: { location: `${self}/plan?key=${k}` } }) }
      return html(planLib.render(job, "edit"))
    }
    if (parts[2] === "draft") return html(job.result ? reportLib.render(job, { draft: job.status !== "sent" }) : shell("Not ready", `<p>${esc(job.error || "This scan has not finished.")}</p>`))
    if (req.method === "POST") {
      const f = new URLSearchParams(await req.text())
      job.note = (f.get("note") || "").trim().slice(0, 1200)
      if (f.get("action") === "send" && job.result && job.result.ok && job.status !== "sent") await deliver(job, BASE)
      else if (f.get("action") === "hold") job.status = job.status === "sent" ? "sent" : "held"
      await saveJob(job)
      return new Response(null, { status: 303, headers: { location: `${self}?key=${k}` } })
    }
    const r = job.result
    const state = { queued: "Waiting to scan.", scanning: "Scanning now. Refresh in a few minutes.", failed: "Scan failed: " + (job.error || ""), review: "Ready for your review. Nothing has been sent.", held: "On hold. Nothing has been sent. " + (job.error || ""), sent: `Sent to ${job.email} on ${(job.sent || "").slice(0, 10)} (${job.mail || ""}).` }[job.status]
    return html(shell("Review: " + job.url, `<p><a href="${BASE}/jobs?key=${k}">All scans</a></p><h1>${esc(job.url)}</h1><p>${esc(job.name)} · ${esc(job.organization)} · ${esc(job.email)}</p><p><strong>${esc(state)}</strong></p>
${r && r.ok ? `<p>${r.tested} of ${r.discovery.total} pages tested · ${r.wcagIssues} kinds of WCAG failure · ${esc(r.profile.platform)} · size ${esc(r.profile.size)}</p>
<p>Terms agreed: ${job.consent && job.consent.agreed ? "yes, version " + esc(job.consent.termsVersion || "not recorded") + " on " + esc((job.consent.at || "").slice(0, 10)) : "no record"}</p>
<p><a href="${self}/plan?key=${k}"><strong>Open the remediation plan and scope</strong></a> (${job.plan ? "saved " + esc((job.plan.updated || "").slice(0, 10)) + (job.plan.shared ? ", customer link on" : ", not shared") : "hours not filled in yet"})</p>
<p>Customer's report link: <a href="${BASE}/r/${job.token}">${BASE}/r/${job.token}</a></p>
<form method="post" action="${self}?key=${k}"><label for="note">Note to the customer (optional, shows on the report)</label><textarea id="note" name="note" rows="3">${esc(job.note || "")}</textarea>
${job.status === "sent" ? "" : '<button name="action" value="send">Approve and email the report</button>'}<button class="alt" name="action" value="save">Save</button>${job.status === "sent" ? "" : '<button class="alt" name="action" value="hold">Hold, do not send</button>'}</form>
<iframe title="Report preview" src="${self}/draft?key=${k}"></iframe>` : r ? `<p>${esc(r.reason)}</p>` : ""}`))
  }
  return text("Not found", 404)
}
