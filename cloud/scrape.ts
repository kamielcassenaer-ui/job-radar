// Job Radar — cloud scraper (Supabase Edge Function "scrape")
// TypeScript port of job_radar.py. Reads config from radar_config, diffs
// against the jobs table, inserts new matches, and pushes ntfy notifications.
import { createClient } from "npm:@supabase/supabase-js@2";

type Job = { id: string; title: string; location: string; url: string };
type Firm = {
  name: string;
  adapter: string;
  enabled?: boolean;
  params: Record<string, unknown>;
  filters?: Record<string, unknown>;
};

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

async function http(
  url: string,
  method = "GET",
  headers?: Record<string, string>,
  body?: unknown,
): Promise<string> {
  const h: Record<string, string> = {
    "User-Agent": UA,
    "Accept": "application/json, text/html;q=0.9, */*;q=0.8",
    "Accept-Language": "en-GB,en;q=0.9",
    ...(headers ?? {}),
  };
  let data: string | undefined;
  if (body !== undefined && body !== null) {
    if (typeof body === "string") data = body;
    else {
      data = JSON.stringify(body);
      if (!h["Content-Type"]) h["Content-Type"] = "application/json";
    }
  }
  const r = await fetch(url, {
    method,
    headers: h,
    body: data,
    signal: AbortSignal.timeout(30000),
    redirect: "follow",
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return await r.text();
}

function dig(obj: unknown, path?: string): unknown {
  if (!path) return null;
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return null;
    if (Array.isArray(cur)) {
      const i = parseInt(part, 10);
      if (isNaN(i)) return null;
      cur = cur[i];
    } else if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[part];
    } else return null;
  }
  return cur ?? null;
}

// config patterns use Python named-group syntax (?P<name>...)
function pyRegex(pattern: string): RegExp {
  return new RegExp(pattern.replaceAll("(?P<", "(?<"), "gis");
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replaceAll("&nbsp;", " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

// ------------------------------------------------------------- adapters

async function fetchWorkday(p: Record<string, any>): Promise<Job[]> {
  const api = `https://${p.host}/wday/cxs/${p.tenant}/${p.site}/jobs`;
  const jobs: Job[] = [];
  const maxResults = p.max_results ?? 400;
  let offset = 0;
  let total: number | null = null; // Workday reports the real total only on the first page
  while (true) {
    const d = JSON.parse(
      await http(api, "POST", undefined, {
        appliedFacets: p.facets ?? {},
        limit: 20,
        offset,
        searchText: p.searchText ?? "",
      }),
    );
    const page = d.jobPostings ?? [];
    for (const j of page) {
      const path = j.externalPath ?? "";
      jobs.push({
        id: path || JSON.stringify(j.bulletFields ?? []),
        title: j.title ?? "",
        location: j.locationsText ?? "",
        url: `https://${p.host}/${p.site}${path}`,
      });
    }
    if (total === null) total = d.total ?? 0;
    offset += 20;
    if (!page.length || offset >= Math.min(total!, maxResults)) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  return jobs;
}

async function fetchGreenhouse(p: Record<string, any>): Promise<Job[]> {
  const d = JSON.parse(
    await http(`https://boards-api.greenhouse.io/v1/boards/${p.board}/jobs`),
  );
  return (d.jobs ?? []).map((j: any) => ({
    id: String(j.id),
    title: j.title ?? "",
    location: j.location?.name ?? "",
    url: j.absolute_url ?? "",
  }));
}

async function fetchLever(p: Record<string, any>): Promise<Job[]> {
  const d = JSON.parse(
    await http(`https://api.lever.co/v0/postings/${p.company}?mode=json`),
  );
  return (d ?? []).map((j: any) => ({
    id: j.id ?? "",
    title: j.text ?? "",
    location: j.categories?.location ?? "",
    url: j.hostedUrl ?? "",
  }));
}

async function fetchJsonApi(p: Record<string, any>): Promise<Job[]> {
  const raw = await http(p.url, p.method ?? "GET", p.headers, p.body);
  const d = JSON.parse(raw);
  const items = p.jobs_path ? dig(d, p.jobs_path) : d;
  if (!Array.isArray(items)) {
    throw new Error(`jobs_path ${p.jobs_path} did not yield a list`);
  }
  return items.map((j: any) => {
    let url = String(dig(j, p.url_path) ?? "");
    if (url && p.url_prefix && !url.startsWith("http")) url = p.url_prefix + url;
    return {
      id: String(dig(j, p.id_path) ?? url ?? dig(j, p.title_path) ?? ""),
      title: String(dig(j, p.title_path) ?? ""),
      location: String(dig(j, p.location_path) ?? ""),
      url,
    };
  });
}

async function fetchHtmlRegex(p: Record<string, any>): Promise<Job[]> {
  const raw = await http(p.url, "GET", p.headers);
  const jobs: Job[] = [];
  for (const m of raw.matchAll(pyRegex(p.pattern))) {
    const g = m.groups ?? {};
    let url = g.url ?? "";
    if (url && p.url_prefix && !url.startsWith("http")) url = p.url_prefix + url;
    let title = (g.title ?? "").replace(/<[^>]+>/g, " ").trim();
    title = title.replace(/\s+/g, " ");
    jobs.push({
      id: g.id ?? url ?? title,
      title,
      location: (g.location ?? "").trim(),
      url,
    });
  }
  return jobs;
}

const ADAPTERS: Record<string, (p: Record<string, any>) => Promise<Job[]>> = {
  workday: fetchWorkday,
  greenhouse: fetchGreenhouse,
  lever: fetchLever,
  json_api: fetchJsonApi,
  html_regex: fetchHtmlRegex,
};

async function fetchFirm(firm: Firm): Promise<Job[]> {
  const jobs = await ADAPTERS[firm.adapter](firm.params as Record<string, any>);
  const ids = new Set<string>();
  const out: Job[] = [];
  for (const j of jobs) {
    j.title = unescapeHtml((j.title ?? "").trim());
    j.location = unescapeHtml((j.location ?? "").trim());
    if (ids.has(j.id)) continue;
    ids.add(j.id);
    out.push(j);
  }
  return out;
}

// ------------------------------------------------------------- filtering

type CompiledFilters = {
  include: RegExp[];
  exclude: RegExp[];
  loc: string[];
  locEmptyOk: boolean;
};

// firm filters override global ones, except title_exclude which merges (global + firm)
function mergeFilters(g: Record<string, any>, f: Record<string, any>): Record<string, any> {
  const merged = { ...g, ...f };
  if (f.title_exclude) merged.title_exclude = [...(g.title_exclude ?? []), ...f.title_exclude];
  return merged;
}

function compileFilters(f: Record<string, any>): CompiledFilters {
  return {
    include: (f.title_include ?? []).map((x: string) => new RegExp(x, "i")),
    exclude: (f.title_exclude ?? []).map((x: string) => new RegExp(x, "i")),
    loc: (f.location_include ?? []).map((x: string) => x.toLowerCase()),
    locEmptyOk: f.location_allow_empty ?? true,
  };
}

function matches(job: Job, cf: CompiledFilters): boolean {
  const title = job.title ?? "";
  const loc = (job.location ?? "").toLowerCase();
  if (cf.include.length && !cf.include.some((rx) => rx.test(title))) return false;
  if (cf.exclude.some((rx) => rx.test(title))) return false;
  if (cf.loc.length) {
    const inLoc = cf.loc.some((k) => loc.includes(k));
    const inTitle = cf.loc.some((k) => title.toLowerCase().includes(k));
    if (loc && !(inLoc || inTitle)) return false;
    if (!loc && !cf.locEmptyOk && !inTitle) return false;
  }
  return true;
}

// ------------------------------------------------------------- notify

async function ntfy(topic: string, title: string, message: string, click?: string) {
  const h: Record<string, string> = { Title: title, Tags: "briefcase" };
  if (click) h["Click"] = click;
  try {
    await fetch(`https://ntfy.sh/${topic}`, { method: "POST", headers: h, body: message });
  } catch (_) { /* never fail the run on notification errors */ }
}

// ------------------------------------------------------------- main

Deno.serve(async (_req) => {
  const supa = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const { data: cfgRow, error: cfgErr } = await supa
    .from("radar_config").select("config, ntfy_topic").eq("id", 1).single();
  if (cfgErr || !cfgRow) {
    return new Response(JSON.stringify({ error: "no config", detail: cfgErr }), { status: 500 });
  }
  const config = cfgRow.config as { filters: Record<string, unknown>; firms: Firm[] };
  const topic = cfgRow.ntfy_topic as string;

  // seen set: paginate past PostgREST's 1000-row cap
  const seen = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data: rows } = await supa.from("jobs").select("firm, job_id").range(from, from + 999);
    for (const r of rows ?? []) seen.add(`${r.firm} ${r.job_id}`);
    if (!rows || rows.length < 1000) break;
  }
  const seedMode = seen.size === 0;

  const { data: failRows } = await supa.from("firm_failures").select("firm, streak");
  const streaks = new Map<string, number>((failRows ?? []).map((r) => [r.firm, r.streak]));

  const summary: Record<string, string> = {};
  const newJobs: Array<Job & { firm: string }> = [];
  const brokenFirms: string[] = [];

  await Promise.all(
    config.firms.filter((f) => f.enabled !== false).map(async (firm) => {
      const cf = compileFilters(mergeFilters(config.filters, firm.filters ?? {}));
      try {
        const jobs = await fetchFirm(firm);
        streaks.set(firm.name, 0);
        const hits = jobs.filter((j) => matches(j, cf));
        const fresh = hits.filter((j) => !seen.has(`${firm.name} ${j.id}`));
        for (const j of fresh) newJobs.push({ ...j, firm: firm.name });
        summary[firm.name] = `${jobs.length} jobs, ${hits.length} match, ${fresh.length} new`;
      } catch (e) {
        const streak = (streaks.get(firm.name) ?? 0) + 1;
        streaks.set(firm.name, streak);
        if (streak === 5) brokenFirms.push(firm.name);
        summary[firm.name] = `ERROR: ${(e as Error).message} (streak ${streak})`;
      }
    }),
  );

  // insert new matches (chunked)
  for (let i = 0; i < newJobs.length; i += 200) {
    const chunk = newJobs.slice(i, i + 200).map((j) => ({
      firm: j.firm,
      job_id: j.id,
      title: j.title,
      location: j.location,
      url: j.url,
    }));
    const { error } = await supa.from("jobs")
      .upsert(chunk, { onConflict: "firm,job_id", ignoreDuplicates: true });
    if (error) summary["_insert_error"] = error.message;
  }

  // record failure streaks + run timestamp
  await supa.from("firm_failures").upsert(
    [...streaks.entries()].map(([firm, streak]) => ({
      firm, streak, updated_at: new Date().toISOString(),
    })),
    { onConflict: "firm" },
  );

  // notifications (suppressed on the seeding run)
  if (!seedMode && newJobs.length) {
    const dash = `${Deno.env.get("SUPABASE_URL")}/functions/v1/dashboard`;
    if (newJobs.length <= 12) {
      for (const j of newJobs) {
        await ntfy(topic, `New posting: ${j.firm}`,
          j.location ? `${j.title} — ${j.location}` : j.title, j.url || dash);
      }
    } else {
      for (const j of newJobs.slice(0, 3)) {
        await ntfy(topic, `New posting: ${j.firm}`,
          j.location ? `${j.title} — ${j.location}` : j.title, j.url || dash);
      }
      await ntfy(topic, "Job Radar", `${newJobs.length} new postings — open the dashboard`, dash);
    }
  }
  for (const firm of brokenFirms) {
    await ntfy(topic, "Job Radar — scraper broken", `${firm} has failed 5 runs in a row`);
  }

  return new Response(
    JSON.stringify({ seedMode, new: newJobs.length, firms: summary }, null, 1),
    { headers: { "Content-Type": "application/json" } },
  );
});
