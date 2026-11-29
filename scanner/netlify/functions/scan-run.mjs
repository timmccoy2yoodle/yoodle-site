// Does the scan itself. Background function: answers at once, then works for up to 15 minutes.
import { runJob } from "../../src/core.mjs"
import { env } from "../../src/store.mjs"

export default async (req) => {
  const { id, key, base } = await req.json().catch(() => ({}))
  if (!key || key !== env("INTERNAL_KEY")) return
  const origin = new URL(req.url).origin, t0 = Date.now()
  const job = await runJob(id, (env("PUBLIC_URL") || base || origin).replace(/\/$/, ""))
  if (!job || !job.test) return
  // Self-test runs file a summary as a form entry ("selftest") so a deploy can be checked without opening the site.
  const r = job.result
  const summary = { status: job.status, error: job.error, mail: job.mail, seconds: Math.round((Date.now() - t0) / 1000), memoryMb: Math.round(process.memoryUsage().rss / 1048576), report: `${origin}/r/${job.token}`, review: `${origin}/review/${job.id}`,
    ...(r && r.ok ? { found: r.discovery.total, source: r.discovery.source, templates: r.templates.length, tested: r.tested, failedToLoad: r.failedToLoad.length, platform: r.profile.platform, size: r.profile.size, fixNow: r.fixNow, needsDeveloper: r.needsDeveloper, wcag: r.issues.filter((i) => !i.advisory).map((i) => `${i.id}:${i.count} on ${i.pages}p`), advisories: r.issues.filter((i) => i.advisory).map((i) => `${i.id}:${i.count}`), outside: r.outside, notes: r.discovery.notes } : { reason: r && r.reason }) }
  console.log("SELFTEST " + JSON.stringify(summary))
  await fetch(origin + "/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ "form-name": "selftest", target: job.url, result: JSON.stringify(summary) }).toString() }).catch(() => {})
}

export const config = { background: true, path: "/scan-run" }
