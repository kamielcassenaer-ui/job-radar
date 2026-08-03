#!/usr/bin/env python3
"""Job Radar — polls bank/PE career-site APIs and alerts on new London off-cycle/internship postings.

Usage:
  python3 job_radar.py run          # full cycle: fetch, diff against seen state, notify on new matches
  python3 job_radar.py dry          # fetch + print current matches, no state change, no notifications
  python3 job_radar.py test NAME    # fetch a single firm (substring match on name), print every job found
"""
import datetime
import gzip
import html
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE, "config.json")
DATA = os.path.join(BASE, "data")
SEEN_PATH = os.path.join(DATA, "seen.json")
MATCHES_MD = os.path.join(DATA, "matches.md")
LOG_PATH = os.path.join(DATA, "run.log")

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")


def log(msg):
    line = f"{datetime.datetime.now().isoformat(timespec='seconds')} {msg}"
    print(line)
    os.makedirs(DATA, exist_ok=True)
    with open(LOG_PATH, "a") as f:
        f.write(line + "\n")


def http(url, method="GET", headers=None, body=None, timeout=30):
    h = {
        "User-Agent": UA,
        "Accept": "application/json, text/html;q=0.9, */*;q=0.8",
        "Accept-Encoding": "gzip",
        "Accept-Language": "en-GB,en;q=0.9",
    }
    if headers:
        h.update(headers)
    data = None
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            h.setdefault("Content-Type", "application/json")
        else:
            data = str(body).encode()
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
        if r.headers.get("Content-Encoding") == "gzip":
            raw = gzip.decompress(raw)
        return raw.decode("utf-8", "replace")


def dig(obj, path):
    """Extract a value via dotted path, e.g. 'categories.location' or 'items.0.title'."""
    if path in (None, ""):
        return None
    cur = obj
    for part in path.split("."):
        if cur is None:
            return None
        if isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (ValueError, IndexError):
                return None
        elif isinstance(cur, dict):
            cur = cur.get(part)
        else:
            return None
    return cur


# ---------------------------------------------------------------- adapters
# Every adapter takes the firm's params dict and returns a list of
# {"id": str, "title": str, "location": str, "url": str}

def fetch_workday(p):
    host, tenant, site = p["host"], p["tenant"], p["site"]
    api = f"https://{host}/wday/cxs/{tenant}/{site}/jobs"
    jobs, offset = [], 0
    max_results = p.get("max_results", 400)
    total = None  # Workday only reports the real total on the first page; later pages say 0
    while True:
        body = {
            "appliedFacets": p.get("facets", {}),
            "limit": 20,
            "offset": offset,
            "searchText": p.get("searchText", ""),
        }
        d = json.loads(http(api, "POST", body=body))
        page = d.get("jobPostings", [])
        for j in page:
            path = j.get("externalPath", "")
            jobs.append({
                "id": path or json.dumps(j.get("bulletFields", [])),
                "title": j.get("title", ""),
                "location": j.get("locationsText", ""),
                "url": f"https://{host}/{site}{path}",
            })
        if total is None:
            total = d.get("total", 0)
        offset += 20
        if not page or offset >= min(total, max_results):
            break
        time.sleep(0.4)
    return jobs


def fetch_greenhouse(p):
    board = p["board"]
    d = json.loads(http(f"https://boards-api.greenhouse.io/v1/boards/{board}/jobs"))
    return [{
        "id": str(j["id"]),
        "title": j.get("title", ""),
        "location": dig(j, "location.name") or "",
        "url": j.get("absolute_url", ""),
    } for j in d.get("jobs", [])]


def fetch_lever(p):
    company = p["company"]
    d = json.loads(http(f"https://api.lever.co/v0/postings/{company}?mode=json"))
    return [{
        "id": j.get("id", ""),
        "title": j.get("text", ""),
        "location": dig(j, "categories.location") or "",
        "url": j.get("hostedUrl", ""),
    } for j in d]


def fetch_json_api(p):
    """Generic JSON endpoint. params: url, method, headers, body, jobs_path,
    id_path, title_path, location_path, url_path, url_prefix."""
    raw = http(p["url"], p.get("method", "GET"),
               headers=p.get("headers"), body=p.get("body"))
    d = json.loads(raw)
    items = dig(d, p["jobs_path"]) if p.get("jobs_path") else d
    if not isinstance(items, list):
        raise ValueError(f"jobs_path {p.get('jobs_path')!r} did not yield a list")
    jobs = []
    for j in items:
        url = dig(j, p.get("url_path")) or ""
        if url and p.get("url_prefix") and not str(url).startswith("http"):
            url = p["url_prefix"] + str(url)
        jobs.append({
            "id": str(dig(j, p.get("id_path")) or url or dig(j, p.get("title_path"))),
            "title": str(dig(j, p.get("title_path")) or ""),
            "location": str(dig(j, p.get("location_path")) or ""),
            "url": str(url),
        })
    return jobs


def fetch_html_regex(p):
    """Last-resort HTML scrape. params: url, pattern (named groups: id?, title, url?, location?), url_prefix."""
    raw = http(p["url"], headers=p.get("headers"))
    jobs = []
    for m in re.finditer(p["pattern"], raw, re.S | re.I):
        g = m.groupdict()
        url = g.get("url") or ""
        if url and p.get("url_prefix") and not url.startswith("http"):
            url = p["url_prefix"] + url
        title = re.sub(r"<[^>]+>", " ", g.get("title") or "").strip()
        title = html.unescape(re.sub(r"\s+", " ", title))
        jobs.append({
            "id": g.get("id") or url or title,
            "title": title,
            "location": (g.get("location") or "").strip(),
            "url": url,
        })
    return jobs


ADAPTERS = {
    "workday": fetch_workday,
    "greenhouse": fetch_greenhouse,
    "lever": fetch_lever,
    "json_api": fetch_json_api,
    "html_regex": fetch_html_regex,
}


# ---------------------------------------------------------------- filtering

def merge_filters(global_f, firm_f):
    """Firm filters override global ones, except title_exclude which merges (global + firm)."""
    merged = {**global_f, **firm_f}
    if "title_exclude" in firm_f:
        merged["title_exclude"] = global_f.get("title_exclude", []) + firm_f["title_exclude"]
    return merged


def compile_filters(f):
    return {
        "include": [re.compile(x, re.I) for x in f.get("title_include", [])],
        "exclude": [re.compile(x, re.I) for x in f.get("title_exclude", [])],
        "loc": [x.lower() for x in f.get("location_include", [])],
        "loc_empty_ok": f.get("location_allow_empty", True),
    }


def matches(job, cf):
    title = job.get("title") or ""
    loc = (job.get("location") or "").lower()
    if cf["include"] and not any(rx.search(title) for rx in cf["include"]):
        return False
    if any(rx.search(title) for rx in cf["exclude"]):
        return False
    if cf["loc"]:
        in_loc = any(k in loc for k in cf["loc"])
        in_title = any(k in title.lower() for k in cf["loc"])
        if loc and not (in_loc or in_title):
            return False
        if not loc and not cf["loc_empty_ok"] and not in_title:
            return False
    return True


# ---------------------------------------------------------------- state + notify

def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def save_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, path)


def notify_mac(title, msg):
    script = f'display notification {json.dumps(msg)} with title {json.dumps(title)} sound name "Glass"'
    subprocess.run(["osascript", "-e", script], check=False, capture_output=True)


def prepend_matches_md(new_jobs):
    old = ""
    if os.path.exists(MATCHES_MD):
        with open(MATCHES_MD) as f:
            old = f.read()
    stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    lines = [f"## {stamp}\n"]
    for j in new_jobs:
        loc = f" — {j['location']}" if j.get("location") else ""
        title = f"[{j['title']}]({j['url']})" if j.get("url") else f"**{j['title']}**"
        lines.append(f"- **{j['firm']}**: {title}{loc}")
    with open(MATCHES_MD, "w") as f:
        f.write("\n".join(lines) + "\n\n" + old)


# ---------------------------------------------------------------- main

def iter_firms(config, name_filter=None):
    for firm in config.get("firms", []):
        if firm.get("enabled") is False:
            continue
        if name_filter and name_filter.lower() not in firm["name"].lower():
            continue
        yield firm


def fetch_firm(firm):
    jobs = ADAPTERS[firm["adapter"]](firm["params"])
    # normalize + dedupe: some portals repeat each job 2-3x (responsive markup) or HTML-escape titles
    ids, out = set(), []
    for j in jobs:
        j["title"] = html.unescape((j.get("title") or "").strip())
        j["location"] = html.unescape((j.get("location") or "").strip())
        if j["id"] in ids:
            continue
        ids.add(j["id"])
        out.append(j)
    return out


def run(dry=False):
    config = load_json(CONFIG_PATH, {})
    seen = load_json(SEEN_PATH, {})
    failures = seen.setdefault("_failures", {})
    global_cf = config.get("filters", {})
    new_matches, firm_errors = [], []

    for firm in iter_firms(config):
        name = firm["name"]
        cf = compile_filters(merge_filters(global_cf, firm.get("filters", {})))
        try:
            jobs = fetch_firm(firm)
            failures[name] = 0
        except Exception as e:
            failures[name] = failures.get(name, 0) + 1
            firm_errors.append(name)
            log(f"ERROR {name}: {type(e).__name__}: {e} (streak {failures[name]})")
            continue
        firm_seen = seen.setdefault(name, {})
        hits = [j for j in jobs if matches(j, cf)]
        fresh = [j for j in hits if j["id"] not in firm_seen]
        for j in fresh:
            j["firm"] = name
            if not dry:
                firm_seen[j["id"]] = datetime.datetime.now().isoformat(timespec="seconds")
        new_matches.extend(fresh)
        log(f"OK {name}: {len(jobs)} jobs, {len(hits)} match, {len(fresh)} new")

    if dry:
        for j in new_matches:
            print(f"  [{j['firm']}] {j['title']} — {j.get('location','')}\n    {j['url']}")
        log(f"DRY RUN: {len(new_matches)} unseen matches, state untouched")
        return

    if new_matches:
        prepend_matches_md(new_matches)
        first = new_matches[0]
        extra = f" (+{len(new_matches)-1} more)" if len(new_matches) > 1 else ""
        notify_mac("Job Radar — NEW POSTING", f"{first['firm']}: {first['title']}{extra}")
        log(f"NOTIFY: {len(new_matches)} new matches -> data/matches.md")
    broken = [n for n in firm_errors if failures.get(n, 0) == 5]
    if broken:
        notify_mac("Job Radar — scraper broken", f"Failing 5x in a row: {', '.join(broken)}")
    save_json(SEEN_PATH, seen)


def test(name_filter):
    config = load_json(CONFIG_PATH, {})
    cf_global = config.get("filters", {})
    found = False
    for firm in iter_firms(config, name_filter):
        found = True
        cf = compile_filters(merge_filters(cf_global, firm.get("filters", {})))
        print(f"=== {firm['name']} ({firm['adapter']}) ===")
        try:
            jobs = fetch_firm(firm)
        except Exception as e:
            print(f"  FETCH FAILED: {type(e).__name__}: {e}")
            continue
        for j in jobs:
            mark = "MATCH " if matches(j, cf) else "      "
            print(f"  {mark}{j['title']}  [{j.get('location','')}]")
        print(f"  -> {len(jobs)} jobs total")
    if not found:
        print(f"No firm matching {name_filter!r} in config.json")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd == "run":
        run()
    elif cmd == "dry":
        run(dry=True)
    elif cmd == "test" and len(sys.argv) > 2:
        test(sys.argv[2])
    else:
        print(__doc__)
        sys.exit(1)
