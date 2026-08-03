# Job Radar

Never miss a job posting again. Job Radar polls the career-site APIs of ~44 investment banks and
PE funds every 2 hours, filters for the roles you care about (off-cycle internships / IB / M&A / CF
in London, Brussels, Amsterdam), pushes an instant notification to your phone the moment something
new appears, and gives you a web dashboard to track every application.

Built because off-cycle recruiting is rolling: whoever applies first wins.

## Architecture

```
                     ┌──────────────────────── Supabase (free tier) ───────────────────────┐
   career sites      │                                                                     │
  (Workday, Oleeo,   │  pg_cron (every 2h) ──► Edge Function "scrape" ──► jobs table       │
   Greenhouse, WP,   │◄─────────────────────── fetches 40+ firms in parallel   ▲           │
   Oracle, custom…)  │                              │                          │           │
                     │                              ▼                          │           │
                     └──────────────────── ntfy.sh push ──────────────► REST reads/writes ─┘
                                            (phone alert,                      │
                                             tap = job page)                   ▼
                                                                 dashboard (GitHub Pages,
                                                                 this repo's index.html)
```

- **No servers to run.** The scraper is a Supabase Edge Function triggered by pg_cron inside the
  free-tier database. The dashboard is a single static HTML file on GitHub Pages that talks
  straight to Supabase's auto-generated REST API. Phone notifications via [ntfy.sh](https://ntfy.sh)
  (free, no account).
- **Everything is config.** [`config.json`](config.json) defines all firms and filters. Five
  generic adapters cover every ATS: `workday`, `greenhouse`, `lever`, `json_api` (any JSON
  endpoint: Oracle Cloud, eightfold, Radancy, WordPress, Recruitee, Pinpoint, SmartRecruiters…),
  and `html_regex` (last resort, incl. Atom feeds). Every endpoint in the shipped config was
  verified with a live fetch.
- **Dedup + tracking in one table.** A posting's `(firm, job_id)` is inserted once; the same row
  then carries your application `status` and `notes`, edited from the dashboard.

## What's in this repo

| file | what it is |
|---|---|
| [`index.html`](index.html) | The dashboard (served by GitHub Pages). Status/location/role filters, search, autosaving notes. |
| [`cloud/scrape.ts`](cloud/scrape.ts) | The scraper — a Supabase Edge Function (Deno/TypeScript). |
| [`config.json`](config.json) | ~44 firms with verified endpoints + the regex filters. The valuable part. |
| [`sql/schema.sql`](sql/schema.sql) | Database schema, security policies, cron schedule. |
| [`job_radar.py`](job_radar.py) | Stand-alone local version of the same engine (zero dependencies). Use it to test adapters: `python3 job_radar.py test <firm>`. |
| [`SETUP.md`](SETUP.md) | Build your own copy in ~30 minutes. |

## Build your own

See **[SETUP.md](SETUP.md)**. Short version: create a free Supabase project, run `schema.sql`,
load `config.json`, deploy `scrape.ts`, schedule the cron, fork this repo + point `index.html`
at your project, enable GitHub Pages, subscribe to your ntfy topic. Every piece is free.

## Lessons learned the hard way

- Most banks' career sites sit on ~6 ATS platforms with JSON APIs — scrape those, never the HTML,
  except where there's no choice.
- Workday's API only reports the true `total` on the first page (page 2+ says 0). Paginate accordingly.
- `*.supabase.co` refuses to serve HTML (rewrites to `text/plain`, anti-phishing) — hence the
  dashboard lives on GitHub Pages, not in an Edge Function.
- Some sites recreate postings with new IDs (BNP's WordPress does, hourly) — key on a stable field
  like the URL slug or you'll re-alert forever.
- Campus portals are often separate from experienced-hire portals; off-cycles live on campus ones.
  A few (Morgan Stanley, Nomura) are captcha-gated — no way in, check manually in season.
- Some firms (CVC, Advent, Centerview) barely post publicly; they hire via headhunters
  (KEA Consultants, PER, Dartmouth Partners) or resume drops. A scraper can't cover that channel.
