# Yoodle ADA scanner

Runs on Netlify, in its own project (`yoodle-scanner`, site id `cecc9a19-d905-4250-9e90-9456bd3f6392`, team `yoodle`), separate from the website so a scanner problem can never take yoodle.com down. No server to manage.

## Flow
1. A visitor submits the `scan-request` form on yoodle.com (page or popup) with a tick confirming authorization and agreement to the Terms.
2. The site posts the form to `POST /api/scan` and sends the visitor to their report link. That page shows live progress, then the report. (Netlify also stores the submission; its webhook to `/hooks/scan-request` is the backup path, and duplicates are merged.)
3. A background function reads robots.txt and the sitemap, counts pages, groups them into templates by URL shape and tests up to 50 pages (at least one per template) with axe-core in headless Chrome at 1440 and 375 pixels wide.
4. The report is emailed to the visitor automatically. Every call to action is "Book 30 minutes" with Tim. No prices appear.
5. Tim gets a "Report sent" email linking to the report and the remediation plan and scope (`/review/<id>/plan`): hours blank for him, totals at `RATE` ($125) an hour, customer copy off until he turns it on.
6. Scans that fail or are blocked are not sent; the visitor sees a "we will follow up" page and Tim is emailed.

## Pieces
| File | What it is |
|---|---|
| `netlify/functions/app.mjs` | Every page and endpoint: `/api/scan`, `/r/<token>` (progress, report, plan), `/review/<id>`, `/jobs`, `/hooks/scan-request`, `/health` |
| `netlify/functions/scan-run.mjs` | Background function that runs one scan (up to 15 minutes; the scan stops itself at 11) |
| `netlify/functions/purge.mjs` | Daily: deletes requests and reports older than `KEEP_DAYS` (365) |
| `netlify/functions/selftest.mjs` | After each deploy, scans `SELFTEST_TARGET` end to end and files the result in the `selftest` form |
| `src/core.mjs`, `src/store.mjs` | The service logic, and storage (Netlify Blobs store `scanner`) |
| `lib/*.cjs` | Scan engine, site profile, issue names, report page, remediation plan |

Chrome comes from `@sparticuz/chromium` (a build made for serverless hosts) driven by `playwright-core`. Keep those two versions as pinned in `package.json`; they are tested together.

## Settings (Netlify environment variables, Functions scope)
`ADMIN_KEY` (Tim's review links), `HOOK_TOKEN` (webhook), `INTERNAL_KEY` (starts the background function), `PUBLIC_URL`, `SITE_ORIGINS` (sites allowed to post the form; default yoodle.com), `SMTP_URL` (email; without it messages are kept and listed on `/jobs`), `NOTIFY_EMAIL`, `MAIL_FROM`, `AUTO_SEND` (`0` holds reports for approval), `RATE`, `BOOKING_URL`, `PAGE_CAP`, `KEEP_DAYS`, `SELFTEST_TARGET`. Redeploy after changing one.

## Run and deploy
```
npm install
node test/dev.mjs      # local stand-in for Netlify (set LOCAL_STORE, ALLOW_LOCAL=1, ADMIN_KEY, HOOK_TOKEN, INTERNAL_KEY)
```
Deploy with the Netlify connector's `deploy-site` for the site id above, run from this folder.

To turn the instant path on for the website: set `SCANNER` in `tools/build.py` to this project's https address, rebuild and deploy the site.

## Tested (Nov 29, 2026)
- On Netlify: full scan of yoodle.com through the real background function: 90 pages found, 12 templates, 50 tested, 0 failures, 256 seconds.
- On Netlify: Chrome opened and tested yoodle.com and compton.edu home pages (compton.edu: 1 critical failure, an unlabeled form field).
- Locally, through the same handlers: form post, wrong origin, missing agreement, duplicate request, progress page, report, review screen, plan save and share.
- A deliberately broken page (`test/fixture`): 9 kinds of WCAG failure found.

Not yet tested: a completed scan of a large slow site (compton.edu, 1,270 pages) on Netlify, real email delivery, the website form posting to the live scanner, and sites that block automated browsers.

## Safeguards
Public http(s) addresses only; robots.txt honored; two pages at a time with a pause between; 3 requests per email and per IP a day; no scan without the terms agreement on record; reports are noindex and reachable only by an unguessable link; data deleted after 12 months.

## Things learned the hard way
- Netlify's after-deploy (event) functions are cut off at about a minute. Long work must go through a function with `background: true`.
- `@sparticuz/chromium` is an ES module: load it with `import()`, not `require()`.
- Packages loaded by name at run time must be listed in `included_files` in `netlify.toml`.
- Function logs appear in Netlify's observability data about five minutes late.
- Sitemaps list non-pages (Modern Campus `_nav.ounav` files, deleted pages). The scanner skips non-page files and swaps a missing page for another of the same template.
