// After each deploy, when SELFTEST_URL is set: starts one full scan of that address through the same background
// function real requests use. The result is filed as a "selftest" form entry. No email is sent for these, unless SELFTEST_EMAIL is set: then the report email goes to that address, to prove email works.
import { accept } from "../../src/core.mjs"
import { env, get, keys } from "../../src/store.mjs"

export default {
  async deploySucceeded(event) {
    const target = env("SELFTEST_TARGET") || env("SELFTEST_URL"); if (!target) return
    const site = event.site.url.replace(/^http:/, "https:")
    // First, file what happened to earlier self-tests, so a run that never finished can still be diagnosed.
    try {
      const jobs = (await Promise.all((await keys("job/")).map((k) => get(k)))).filter((j) => j && j.test).sort((a, b) => b.created.localeCompare(a.created)).slice(0, 4)
      const past = jobs.map((j) => ({ id: j.id, url: j.url, status: j.status, created: j.created, started: j.started, finished: j.finished, progress: j.progress, error: j.error, tested: j.result && j.result.tested }))
      await fetch(site + "/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ "form-name": "selftest", target: "earlier runs", result: JSON.stringify(past) }).toString() })
    } catch (e) { console.log("could not report earlier runs", e.message) }
    const out = await accept({ name: "Self test", email: `selftest+${Date.now()}@yoodle.com`, organization: "Yoodle", url: target, agree: "yes", "terms-version": "selftest", __test: true, __mail: env("SELFTEST_EMAIL") || "" }, "")
    if (!out.job) { console.log("selftest not started", out.msg); return }
    const res = await fetch(site + "/scan-run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: out.job.id, key: env("INTERNAL_KEY"), base: site }) })
    console.log("selftest started", out.job.id, res.status)
  },
}
