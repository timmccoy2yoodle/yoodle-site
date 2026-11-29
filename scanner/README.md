# Yoodle ADA scanner (v1)

Turns a "Get your free report" form submission on yoodle.com/accessibility/ into a drafted WCAG 2.1 AA report that Tim approves before it is emailed. Nothing reaches a customer without approval.

## Flow
1. Visitor submits the `scan-request` form (page or popup): name, work email, organization, URL, and a tick confirming authorization and agreement to the Terms.
2. The site's script posts the form straight to `POST /api/scan` and sends the visitor to their report link, which shows live progress and then the report. The same submission is also stored by Netlify, and the Netlify webhook (`/hooks/scan-request`) is the backup path if the browser call fails; duplicates are merged.
3. The scanner reads robots.txt and the sitemap, counts pages, groups them into templates by URL shape, and tests up to 50 pages (at least one per template) with axe-core at 1440 and 375 pixels wide.
4. When the scan finishes, the report is emailed to the visitor automatically. Every call to action on the report and in the email is "Book 30 minutes" with Tim (`BOOKING_URL`). No prices appear.
5. Tim gets a "Report sent" email with a link to the report and to the remediation plan and scope at `/review/<id>/plan`: one line per fix, the full audit and manual checks, retest, project management and optional items. Hours are blank for Tim; totals are hours x `RATE` (default $125). The customer copy is off until Tim turns it on.
6. Scans that fail or are blocked are not sent; the visitor sees a "we will follow up" page and Tim is emailed.

To turn the instant path on, set `SCANNER` in `tools/build.py` to this service's https address and add that site's origin to `SITE_ORIGINS`. Set `AUTO_SEND=0` to hold every report for Tim's approval instead.

A submission without the terms agreement is recorded and held, and the site is not scanned. Jobs are deleted after `KEEP_DAYS` (365).

## What the report says
Pages found vs. tested, kinds of WCAG failure (grouped by issue, with examples), which are "fix it now" vs. "needs a developer", advisories that are not WCAG failures, what the scan did not find, platform and size, and what sits outside an automated scan (PDFs, video captions, text over images, third-party embeds). Every report states that a scan is not a certification.

## Run it
```
npm install && npx playwright install chromium
node cli.js https://example.edu out/            # one scan, writes out/report.html and out/scan.json
HOOK_TOKEN=… ADMIN_KEY=… node server.js         # the service
```
| Variable | Purpose |
|---|---|
| `HOOK_TOKEN` | Secret in the Netlify webhook URL. Required. |
| `ADMIN_KEY` | Secret in Tim's review links. Required. |
| `PUBLIC_URL` | The service's public https address, used in emailed links. |
| `SMTP_URL` | `smtps://user:pass@host:465`. Without it, emails are saved to `data/outbox/` instead of sent. |
| `NOTIFY_EMAIL`, `MAIL_FROM` | Default `tim@yoodle.com` and `Yoodle <hello@yoodle.com>`. |
| `DATA_DIR` | Where jobs are stored (JSON files). Needs a persistent disk. |
| `PAGE_CAP` | Pages tested per scan. Default 50. |
| `AUTO_SEND` | `1` (default) emails each report when its scan finishes. `0` holds it for approval. |
| `SITE_ORIGINS` | Sites allowed to post to `/api/scan`. Default `https://yoodle.com,https://www.yoodle.com`. |
| `KEEP_DAYS` | Days to keep requests and reports. Default 365. |
| `RATE` | Hourly rate used in the remediation plan. Default 125. |
| `BOOKING_URL` | Where "Book 30 minutes" goes. Defaults to Tim's Google Calendar booking page. |

Netlify: Project `yoodle-site` → Forms → Form notifications → Outgoing webhook → form `scan-request` → `https://<scanner host>/hooks/scan-request?token=<HOOK_TOKEN>`.

## Tested (Nov 27, 2026)
- Scan of a local copy of yoodle.com: 90 pages found from the sitemap, 12 templates, 14 tested, 0 failures (matches the site's own QA).
- Scan of `test/fixture/` (a deliberately broken page): 9 kinds of WCAG failure and 3 advisories found, WordPress and Divi detected.
- Webhook → scan → review → approve → customer link, including wrong token (403), honeypot, and the customer link staying 404 until approval.
- The report page itself: 0 axe violations at 1280 and 375 wide.

Not yet tested: the Dockerfile on a real host, real SMTP delivery, the real Netlify webhook payload, and scans of sites that block automated browsers.

## Safeguards
- Only public http(s) addresses on standard ports; private and local addresses are refused (`ALLOW_LOCAL=1` lifts this for testing only).
- robots.txt is honored; a site that disallows crawling is not scanned.
- One scan at a time, 400 ms between pages, 20-minute ceiling per scan, 3 requests per email per day.
- Animations are finished and the page is scrolled before testing, so scroll-reveal effects don't read as contrast failures.
- Reports are noindex and reachable only by an unguessable link.

## Not in v1
Card checkout, storing customer site logins, the fix queue, monitoring rescans, chat. See `strategy/compliance-product-model-nov2026.md` in the Yoodle project.
