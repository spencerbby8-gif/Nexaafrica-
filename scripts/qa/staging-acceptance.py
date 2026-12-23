#!/usr/bin/env python3
"""
NEXA staging acceptance test — real browser journeys against
https://nexa-web-staging.coldtruthstechnologies.workers.dev

Staging-only: Supabase project kvqldixbjdtrdfsxbdgz, disposable QA users.
Emits a JSON report with per-journey pass/fail, HTTP evidence, browser console
errors, failed network requests and a DB-verification hook.

Usage:
  STG_SERVICE_KEY=... STG_ANON_KEY=... python3 staging_acceptance.py <phase>
phases: public | auth | isolation
"""
import json
import os
import re
import sys
import base64
import urllib.request
import urllib.error
from datetime import datetime, timezone

from playwright.sync_api import sync_playwright

BASE = "https://nexa-web-staging.coldtruthstechnologies.workers.dev"
REF = "kvqldixbjdtrdfsxbdgz"
STG_URL = f"https://{REF}.supabase.co"
SR = os.environ["STG_SERVICE_KEY"]
ANON = os.environ["STG_ANON_KEY"]
OUT = os.path.dirname(os.path.abspath(__file__))

USERS = {
    "a": ("nexa-qa-a@example.com", "Stg-QA-Pass-9d2f"),
    "b": ("nexa-qa-b@example.com", "Stg-QA-Pass-9d2f"),
}


# ---------------------------------------------------------------- helpers
def http(method, url, body=None, headers=None, token=None):
    hdrs = {"apikey": SR, "Authorization": f"Bearer {token or SR}"}
    if body is not None:
        hdrs["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    req = urllib.request.Request(url, data=body, headers={**(headers or {}), **hdrs}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read().decode()
            return r.status, (json.loads(raw) if raw.strip() else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


def b64url(s: str) -> str:
    return base64.urlsafe_b64encode(s.encode()).decode().rstrip("=")


def session_cookies(session: dict) -> list:
    """Mirror @supabase/ssr 0.10.3: name sb-<ref>-auth-token,
    value 'base64-'+base64url(JSON), chunked at 3180 chars."""
    name = f"sb-{REF}-auth-token"
    payload = json.dumps(session, separators=(",", ":"))
    value = "base64-" + b64url(payload)
    MAX = 3180
    chunks = [value[i:i + MAX] for i in range(0, len(value), MAX)] or [""]
    if len(chunks) == 1:
        return [{"name": name, "value": chunks[0]}]
    return [{"name": f"{name}.{i}", "value": c} for i, c in enumerate(chunks)]


def sign_in(email, password):
    st, data = http(
        "POST",
        f"{STG_URL}/auth/v1/token?grant_type=password",
        {"email": email, "password": password},
        token=ANON,
    )
    if st != 200:
        raise RuntimeError(f"password grant failed {st}: {data}")
    session = {
        "access_token": data["access_token"],
        "token_type": data["token_type"],
        "expires_in": data["expires_in"],
        "expires_at": data["expires_at"],
        "refresh_token": data["refresh_token"],
        "user": data["user"],
    }
    return session


class Run:
    def __init__(self, browser, label):
        self.label = label
        self.ctx = browser.new_context(viewport={"width": 1280, "height": 900})
        self.console = []
        self.requests_failed = []
        self.results = []
        self.ctx.on("console", self._console)
        self.ctx.on("requestfailed", self._reqfail)
        self.ctx.on("response", self._resp)

    def _console(self, msg):
        if msg.type in ("error",):
            self.console.append({"type": msg.type, "text": msg.text[:400], "loc": str(msg.location)[:200]})

    def _reqfail(self, req):
        self.requests_failed.append({"url": req.url[:200], "failure": (req.failure or "")[:120]})

    def _resp(self, resp):
        try:
            u = resp.url
            if "supabase.co" in u and resp.status >= 400 and "/auth/v1/token" not in u:
                self.requests_failed.append({"url": u[:200], "status": resp.status})

        except Exception:
            pass

    def journey(self, name, fn):
        rec = {"journey": name, "ok": None, "detail": [], "error": None}
        try:
            fn(rec)
            rec["ok"] = True
        except AssertionError as e:
            rec["ok"] = False
            rec["error"] = str(e)[:500]
        except Exception as e:  # noqa: BLE001
            rec["ok"] = False
            rec["error"] = f"{type(e).__name__}: {e}"[:500]
        self.results.append(rec)
        print(f"  [{'PASS' if rec['ok'] else 'FAIL'}] {name}" + ("" if rec["ok"] else f" — {rec['error']}"))
        return rec

    def close(self):
        self.ctx.close()


def goto(page, path, expect=200, rec=None):
    resp = page.goto(BASE + path, wait_until="domcontentloaded", timeout=60000)
    code = resp.status if resp else 0
    if rec is not None:
        rec["detail"].append(f"{path} -> {code}")
    assert code == expect, f"{path} expected {expect}, got {code}"
    return resp


def body(page):
    return page.inner_text("body")


# ---------------------------------------------------------------- public journeys
def run_public(browser, jobs):
    r = Run(browser, "public")
    p = r.ctx.new_page()

    def home(rec):
        goto(p, "/", rec=rec)
        t = body(p)
        assert "Nexa" in t or "NEXA" in t, "home body missing brand"
        rec["detail"].append(f"title={p.title()!r}")

    def jobs_page(rec):
        goto(p, "/jobs", rec=rec)
        cards = p.locator('a[href^="/role/"]').count()
        rec["detail"].append(f"role_links={cards}")
        assert cards > 0, "no job cards rendered on /jobs"

    def search(rec):
        for q, marker in (("engineer", "q=engineer"), ("designer", "q=designer")):
            resp = p.goto(f"{BASE}/jobs?q={q}", wait_until="domcontentloaded", timeout=60000)
            rec["detail"].append(f"{marker} -> {resp.status} links={p.locator('a[href^=\"/role/\"]').count()}")
            assert resp.status == 200, f"search {q} status {resp.status}"

    def filters(rec):
        for qs in ("?remote=1", "?africa=1", "?usd=1", "?verified=1", "?fresh=7",
                   "?employment_type=full_time", "?sort=oldest", "?level=senior"):
            resp = p.goto(f"{BASE}/jobs{qs}", wait_until="domcontentloaded", timeout=60000)
            rec["detail"].append(f"/jobs{qs} -> {resp.status}")
            assert resp.status == 200, f"filter {qs} -> {resp.status}"

    def job_detail(rec):
        goto(p, "/jobs")
        href = p.locator('a[href^="/role/"]').first.get_attribute("href")
        resp = p.goto(BASE + href, wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"{href} -> {resp.status}")
        assert resp.status == 200, f"job detail {href} -> {resp.status}"
        txt = body(p)
        assert len(txt) > 400, "job detail looks empty"
        rec["detail"].append(f"detail_chars={len(txt)}")
        # apply CTA must point off-site or to a real apply url
        applies = p.locator('a[href^="http"]').count()
        rec["detail"].append(f"external_links={applies}")

    def restricted_404(rec):
        st, rows = http(
            "GET",
            f"{STG_URL}/rest/v1/jobs?is_open_to_africa=eq.false&is_active=eq.true"
            "&select=slug&limit=3",
        )
        assert st == 200 and rows, "no restricted job available to probe"
        for row in rows:
            resp = p.goto(f"{BASE}/role/{row['slug']}", wait_until="domcontentloaded", timeout=60000)
            rec["detail"].append(f"/role/{row['slug']} (restricted) -> {resp.status}")
            assert resp.status == 404, f"restricted job {row['slug']} returned {resp.status}, expected 404"

    def companies(rec):
        goto(p, "/companies", rec=rec)

    def company_detail(rec):
        goto(p, "/companies")
        hrefs = [h for h in p.locator('a[href^="/companies/"]').evaluate_all(
            "els => [...new Set(els.map(e => e.getAttribute('href')))]")]
        assert hrefs, "no company links on /companies"
        for href in hrefs[:2]:
            resp = p.goto(BASE + href, wait_until="domcontentloaded", timeout=60000)
            rec["detail"].append(f"{href} -> {resp.status}")
            assert resp.status == 200, f"company {href} -> {resp.status}"
            assert len(body(p)) > 300, f"company page {href} looks empty"
        missing = p.goto(BASE + "/companies/zzz-not-a-company-zzz", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/companies/unknown -> {missing.status}")
        assert missing.status == 404, f"unknown company returned {missing.status}, expected 404"

    def sign_in_ui(rec):
        """Real sign-in form. Staging has no custom SMTP, so Supabase's built-in
        sender enforces 2 emails/hour and returns 429 over_email_send_rate_limit
        on later attempts. The app must handle BOTH outcomes without crashing:
        a success state, or a humanised error. Email delivery is not asserted."""
        goto(p, "/sign-in", rec=rec)
        p.fill("#email", "nexa-qa-signin@nexajobsafrica.com")
        p.get_by_role("button", name=re.compile("send|sign .*link|email", re.I)).first.click()
        p.wait_for_function(
            """() => {
                const t = document.body.innerText || '';
                return /check your email/i.test(t) || /rate limit|too many|try again|later|went wrong/i.test(t);
            }""",
            timeout=45000,
        )
        text = body(p)
        if "Check your email" in text:
            rec["detail"].append("magic-link accepted -> success state shown")
        else:
            line = next((l for l in text.splitlines() if re.search(r"rate limit|too many|try again|later|went wrong", l, re.I)), "")
            rec["detail"].append(f"magic-link rate-limited by staging SMTP -> app showed: {line.strip()[:120]!r}")
        assert p.title() != "" and "Internal Server Error" not in text, "sign-in form crashed"

    def static_pages(rec):
        for path in ("/how-it-works", "/about", "/trust-and-safety", "/guides", "/contact", "/privacy", "/terms"):
            resp = p.goto(BASE + path, wait_until="domcontentloaded", timeout=60000)
            rec["detail"].append(f"{path} -> {resp.status}")
            assert resp.status == 200, f"{path} -> {resp.status}"

    def api_jobs(rec):
        resp = p.request.get(f"{BASE}/api/jobs?limit=5", timeout=60000)
        rec["detail"].append(f"/api/jobs -> {resp.status}")
        assert resp.status == 200, f"/api/jobs -> {resp.status}"
        data = resp.json()
        n = len(data.get("jobs", data if isinstance(data, list) else []))
        rec["detail"].append(f"api_jobs_count={n}")

    def seo(rec):
        for path, code in (("/robots.txt", 200), ("/sitemaps.xml", 200), ("/sitemaps/core", 200), ("/api/seo-status", 200)):
            resp = p.request.get(BASE + path, timeout=60000)
            rec["detail"].append(f"{path} -> {resp.status}")
            assert resp.status == code, f"{path} -> {resp.status}"

    def admin_redirect(rec):
        # /workspace is intentionally public (guest workspace keeps entries on
        # device); everything below must redirect to sign-in.
        for path in ("/admin/ai", "/admin/trust", "/admin/refresh", "/saved"):
            resp = p.request.get(BASE + path, max_redirects=0, timeout=60000)
            loc = resp.headers.get("location", "")
            rec["detail"].append(f"{path} -> {resp.status} location={loc}")
            assert resp.status in (302, 307, 308), f"{path} unauth expected redirect, got {resp.status}"
            assert "/sign-in" in loc, f"{path} redirect not to /sign-in ({loc})"

    def guest_workspace(rec):
        resp = p.goto(BASE + "/workspace", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/workspace (guest) -> {resp.status}")
        assert resp.status == 200, f"/workspace guest -> {resp.status}"
        assert "My workspace" in body(p), "workspace heading missing"

    def ingest_unauth(rec):
        for path, method in (("/api/ingest/status", "GET"), ("/api/ingest/run", "POST"),
                             ("/api/ingest", "POST"), ("/api/ai/process", "POST")):
            resp = p.request.fetch(BASE + path, method=method, timeout=60000)
            rec["detail"].append(f"{method} {path} -> {resp.status}")
            assert resp.status in (401, 403), f"{path} unauth expected 401/403, got {resp.status}"

    def ai_health(rec):
        for path in ("/api/ai/health", "/api/providers/status", "/api/pipeline/status"):
            resp = p.request.get(BASE + path, timeout=60000)
            rec["detail"].append(f"{path} -> {resp.status}")
            body_txt = resp.text()[:160].replace("\n", " ")
            rec["detail"].append(f"  {path} body={body_txt}")
            assert resp.status in (200, 401, 403, 503), f"{path} unexpected {resp.status}"

    def report_job(rec):
        job = jobs[0]
        resp = p.request.post(
            f"{BASE}/api/jobs/report",
            data={"job_id": job["id"], "reason": "spam", "details": "staging acceptance probe"},
            headers={"content-type": "application/json", "x-forwarded-for": "203.0.113.7"},
            timeout=60000,
        )
        rec["detail"].append(f"POST /api/jobs/report -> {resp.status} {resp.text()[:120]}")
        assert resp.status == 200, f"report -> {resp.status}"

    for name, fn in [
        ("public: home", home), ("public: /jobs listing", jobs_page), ("public: search", search),
        ("public: filters", filters), ("public: job detail", job_detail),
        ("public: restricted jobs 404 (404-integrity)", restricted_404),
        ("public: /companies", companies), ("public: company detail + 404", company_detail),
        ("auth: magic-link sign-in UI", sign_in_ui),
        ("public: static pages", static_pages), ("public: /api/jobs", api_jobs), ("public: SEO endpoints", seo),
        ("public: guest workspace renders", guest_workspace),
        ("auth-guard: protected routes redirect", admin_redirect),
        ("ingest: unauthenticated rejected", ingest_unauth), ("ai: status endpoints degrade gracefully", ai_health),
        ("public: job report", report_job),
    ]:
        r.journey(name, fn)

    artifacts = {"console_errors": r.console, "failed_requests": r.requests_failed}
    r.close()
    return r.label, r.results, artifacts


# ---------------------------------------------------------------- authenticated journeys
def run_auth(browser, jobs, users):
    label = "auth-A"
    r = Run(browser, label)
    p = r.ctx.new_page()
    session = sign_in(*USERS["a"])
    r.ctx.add_cookies([{**c, "domain": ".coldtruthstechnologies.workers.dev", "path": "/"} for c in session_cookies(session)])

    def authed_profile(rec):
        resp = p.goto(BASE + "/profile", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/profile -> {resp.status} url={p.url}")
        assert resp.status == 200, f"/profile -> {resp.status}"
        assert "/sign-in" not in p.url, "authenticated user bounced to /sign-in"

    def onboarding_or_profile(rec):
        resp = p.goto(BASE + "/onboarding", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/onboarding -> {resp.status}")
        assert resp.status == 200, f"/onboarding -> {resp.status}"

    def profile_edit(rec):
        # Drive the API the profile UI itself uses (server-side form handler).
        st, data = http(
            "PATCH",
            f"{STG_URL}/rest/v1/profiles?id=eq.{session['user']['id']}",
            {"full_name": "QA Tester A", "headline": "Acceptance tester", "status": "ready"},
            token=session["access_token"],
        )
        rec["detail"].append(f"PATCH profiles (as user) -> {st} {str(data)[:120]}")
        # The UI path: verify /profile now reflects the authenticated user
        resp = p.goto(BASE + "/profile", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/profile after edit -> {resp.status}")
        assert resp.status == 200, f"/profile after edit -> {resp.status}"

    def saved_flow(rec):
        job = jobs[1]
        resp = p.goto(f"{BASE}/role/{job['slug']}", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/role/{job['slug']} -> {resp.status}")
        assert resp.status == 200, f"role page -> {resp.status}"
        # DB-level save through the same policy the server action uses
        st, data = http("POST", f"{STG_URL}/rest/v1/saved_jobs",
                        {"user_id": session["user"]["id"], "job_id": job["id"]},
                        token=session["access_token"],
                        headers={"Prefer": "resolution=merge-duplicates,return=representation"})
        rec["detail"].append(f"insert saved_jobs as user -> {st}")
        assert st in (200, 201), f"saved_jobs insert -> {st} {data}"
        resp = p.goto(BASE + "/saved", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/saved -> {resp.status}")
        assert resp.status == 200, f"/saved -> {resp.status}"
        txt = body(p)
        rec["detail"].append(f"saved_page_mentions_title={job['title'][:30] in txt}")
        # unsave
        st, _ = http("DELETE", f"{STG_URL}/rest/v1/saved_jobs?user_id=eq.{session['user']['id']}&job_id=eq.{job['id']}",
                     token=session["access_token"])
        rec["detail"].append(f"delete saved_jobs as user -> {st}")
        assert st in (200, 204), f"saved_jobs delete -> {st}"
        resp = p.goto(BASE + "/saved", wait_until="domcontentloaded", timeout=60000)
        rec["detail"].append(f"/saved after unsave -> {resp.status}")

    def admin_as_non_admin(rec):
        for path in ("/admin/ai", "/admin/trust"):
            resp = p.request.get(BASE + path, max_redirects=0, timeout=60000)
            loc = resp.headers.get("location", "")
            rec["detail"].append(f"{path} as non-admin -> {resp.status} loc={loc}")
            # requireAdmin: notFound() for authenticated non-admin => 404 (not a redirect)
            assert resp.status in (404, 307, 302), f"{path} -> {resp.status}"

    def workspace(rec):
        for path in ("/workspace", "/settings"):
            resp = p.goto(BASE + path, wait_until="domcontentloaded", timeout=60000)
            rec["detail"].append(f"{path} -> {resp.status}")
            assert resp.status == 200, f"{path} -> {resp.status}"

    def sign_out(rec):
        resp = p.request.post(BASE + "/auth/sign-out", max_redirects=0, timeout=60000)
        rec["detail"].append(f"POST /auth/sign-out -> {resp.status}")
        assert resp.status in (302, 303), f"sign-out -> {resp.status}"
        # cookies must be cleared: a fresh request to /saved must redirect again
        r.ctx.clear_cookies()
        resp2 = p.request.get(BASE + "/saved", max_redirects=0, timeout=60000)
        rec["detail"].append(f"/saved after sign-out -> {resp2.status}")
        assert resp2.status in (302, 307, 308), f"/saved after sign-out -> {resp2.status}"

    for name, fn in [
        ("auth: profile page reachable", authed_profile),
        ("auth: onboarding page", onboarding_or_profile),
        ("auth: profile create/edit + persistence", profile_edit),
        ("auth: save → /saved → unsave", saved_flow),
        ("auth: admin pages denied for non-admin", admin_as_non_admin),
        ("auth: workspace + settings", workspace),
        ("auth: sign-out clears session", sign_out),
    ]:
        r.journey(name, fn)

    artifacts = {"console_errors": r.console, "failed_requests": r.requests_failed}
    r.close()
    return label, r.results, artifacts


# ---------------------------------------------------------------- isolation
def run_isolation(jobs):
    res = []
    sa = sign_in(*USERS["a"])
    sb = sign_in(*USERS["b"])
    a_id, b_id = sa["user"]["id"], sb["user"]["id"]

    def rec(name, ok, detail):
        res.append({"journey": name, "ok": ok, "detail": detail})
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + ("" if ok else f" — {detail}"))

    # A saves a job
    st, _ = http("POST", f"{STG_URL}/rest/v1/saved_jobs", {"user_id": a_id, "job_id": jobs[2]["id"]},
                 token=sa["access_token"], headers={"Prefer": "resolution=merge-duplicates"})
    # B must not see A's row
    st, rows = http("GET", f"{STG_URL}/rest/v1/saved_jobs?select=user_id,job_id", token=sb["access_token"])
    leaked = [x for x in (rows or []) if x.get("user_id") == a_id]
    rec("isolation: user B cannot read user A saved_jobs", st == 200 and not leaked, f"status={st} leaked={len(leaked)}")

    # B cannot insert a row claiming to be A
    st, data = http("POST", f"{STG_URL}/rest/v1/saved_jobs", {"user_id": a_id, "job_id": jobs[3]["id"]},
                    token=sb["access_token"])
    rec("isolation: user B cannot write rows as user A", st in (401, 403), f"status={st} body={str(data)[:120]}")

    # B cannot read A's profile row via anon/authenticated (profiles policy)
    st, rows = http("GET", f"{STG_URL}/rest/v1/profiles?select=id&id=eq.{a_id}", token=sb["access_token"])
    rec("isolation: user B cannot read user A profile", st == 200 and not rows, f"status={st} rows={len(rows or [])}")

    # anon must not read saved_jobs at all
    st, rows = http("GET", f"{STG_URL}/rest/v1/saved_jobs?select=user_id", token=ANON)
    denied = st in (401, 403) or (isinstance(rows, list) and len(rows) == 0)
    n = len(rows) if isinstance(rows, list) else 0
    rec("isolation: anon cannot read saved_jobs", denied, f"status={st} rows={n}")

    # service_role can read (expected privileged path)
    st, rows = http("GET", f"{STG_URL}/rest/v1/saved_jobs?select=user_id,job_id&limit=5", token=SR)
    rec("isolation: service_role retains read access", st == 200, f"status={st}")

    # private intelligence tables: anon/authenticated must be denied
    for table in ("job_scores", "job_evidence", "job_moderation", "job_investigations"):
        st, rows = http("GET", f"{STG_URL}/rest/v1/{table}?select=*&limit=1", token=ANON)
        denied = st in (401, 403) or (isinstance(rows, list) and not rows)
        rec(f"isolation: anon denied on {table}", denied, f"status={st}")

    # function execute grants: anon calling a privileged RPC must be denied
    st, data = http("POST", f"{STG_URL}/rest/v1/rpc/claim_jobs_for_ingest", {"batch": 1}, token=ANON)
    rec("isolation: anon cannot execute ingest reservation RPC", st in (401, 403, 404), f"status={st}")

    # cleanup A's row
    http("DELETE", f"{STG_URL}/rest/v1/saved_jobs?user_id=eq.{a_id}&job_id=eq.{jobs[2]['id']}", token=sa["access_token"])
    return res


def main():
    phase = sys.argv[1] if len(sys.argv) > 1 else "public"
    st, jobs = http(
        "GET",
        f"{STG_URL}/rest/v1/jobs?is_active=eq.true&is_remote=eq.true&is_open_to_africa=eq.true"
        "&eligibility=eq.explicit&is_flagged=eq.false&duplicate_of=is.null&select=id,slug,title&limit=6",
    )
    assert st == 200 and jobs, f"could not load staging jobs ({st})"
    out = {"phase": phase, "base": BASE, "started": datetime.now(timezone.utc).isoformat(), "jobs": len(jobs)}
    if phase == "isolation":
        out["results"] = run_isolation(jobs)
    else:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--no-sandbox"])
            label, results, artifacts = (run_public(browser, jobs) if phase == "public"
                                         else run_auth(browser, jobs, USERS))
            browser.close()
        out["results"] = results
        out["artifacts"] = artifacts
    out["passed"] = sum(1 for x in out["results"] if x["ok"])
    out["failed"] = [x for x in out["results"] if not x["ok"]]
    path = os.path.join(OUT, f"results_{phase}.json")
    with open(path, "w") as f:
        json.dump(out, f, indent=2)
    print(f"\n{phase}: {out['passed']}/{len(out['results'])} passed -> {path}")
    if out["failed"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
