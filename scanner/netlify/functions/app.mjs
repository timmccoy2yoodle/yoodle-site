// Everything a visitor or Tim opens: the form endpoint, progress and report pages, and the review screens.
import { handle } from "../../src/core.mjs"

export default async (req, context) => {
  try { return await handle(req, context) } catch (e) { console.error(e); return new Response("Something went wrong.", { status: 500 }) }
}

export const config = { path: ["/api/scan", "/hooks/scan-request", "/hooks/bridal-lead", "/r/*", "/review/*", "/jobs", "/health"] }
