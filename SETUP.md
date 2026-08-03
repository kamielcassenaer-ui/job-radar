# Build your own Job Radar (~30 min, everything free)

You need: a GitHub account, a [Supabase](https://supabase.com) account (free), and the
[ntfy](https://ntfy.sh) app on your phone (free, no signup).

> Shortcut: if you use Claude Code or a similar coding agent, open this repo and ask it to
> "set up my own Job Radar following SETUP.md" — steps 2–6 are fully automatable.

## 1. Get the code

Click **Use this template** (or fork) → you now have your own copy of this repo.

## 2. Create the backend (Supabase)

1. supabase.com → New project (free tier, pick a region near you). Note your **project ref**
   (the `xxxx` in `https://xxxx.supabase.co`) and your **anon key**
   (Project Settings → API keys).
2. Open the **SQL Editor**, paste and run everything in [`sql/schema.sql`](sql/schema.sql)
   down to the commented-out section.
3. Load the config: run the commented `insert into radar_config …` statement, pasting the full
   contents of [`config.json`](config.json) where indicated. Choose a **secret ntfy topic** —
   this string is effectively a password for your notifications, e.g.
   `jobradar-yourname-8f3a91c2` (never publish it).

## 3. Deploy the scraper

Option A — dashboard (no tools needed): Supabase → **Edge Functions** → Deploy a new function →
name it `scrape`, paste the contents of [`cloud/scrape.ts`](cloud/scrape.ts), deploy. Keep
"Verify JWT" **on**.

Option B — CLI: put the file at `supabase/functions/scrape/index.ts`, then
`npx supabase functions deploy scrape`.

Test it (should return JSON with per-firm counts; first run seeds silently):

```bash
curl -X POST "https://<PROJECT-REF>.supabase.co/functions/v1/scrape" -H "Authorization: Bearer <ANON-KEY>"
```

## 4. Schedule it

Back in the SQL Editor, run the commented-out cron block at the bottom of `schema.sql`,
substituting your project ref and anon key. That's the whole "server".

## 5. Point the dashboard at your backend

In your fork, edit the two constants near the bottom of [`index.html`](index.html):

```js
const SB = "https://<PROJECT-REF>.supabase.co";
const KEY = "<ANON-KEY>";
```

Then repo **Settings → Pages → Deploy from branch → main / root**. Your dashboard appears at
`https://<username>.github.io/<repo>/` after a minute. (The anon key is designed to be public;
row-level security in `schema.sql` limits it to reading/updating the jobs list.)

## 6. Phone notifications

Install the ntfy app → subscribe to your secret topic. Done — you'll get one push per new
matching posting; tapping opens the application page.

## 7. Make it yours

- **Filters** live in the `filters` block of the config (regexes, case-insensitive):
  `title_include`, `title_exclude` (global excludes merge with per-firm ones),
  `location_include`. Locations/keywords are currently tuned for London + Benelux
  off-cycle/internship hunting — edit for your own target.
- **Firms**: each entry picks an adapter + params. To add a firm, find its careers API
  (browser dev tools → Network tab while the job list loads), add an entry, and test locally:
  `python3 job_radar.py test <firm>`. Update the DB copy after editing
  (`update radar_config set config = …`).
- **Trade-off to know**: the dashboard URL and anon key allow anyone who has them to read/edit
  your tracker (there's no login). Keep the URL unlisted, or add Supabase Auth if you want it locked.
