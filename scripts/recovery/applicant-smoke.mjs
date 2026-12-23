// Private runner: Node 22, playwright (Chromium), pdf-lib, @supabase/ssr and @supabase/supabase-js.
// Synthetic admin signup and password login; no email delivery or external applications.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import { PDFDocument } from 'pdf-lib'
import { createClient } from '@supabase/supabase-js'
import { createServerClient } from '@supabase/ssr'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { URL } from 'node:url'
import console from 'node:console'
const base = process.env.NEXA_PREVIEW,
  ref = "kvqldixbjdtrdfsxbdgz",
  db = `https://${ref}.supabase.co`;
assert(/^https:\/\/v0-nexa-platform-architecture-[a-z0-9]+\.vercel\.app$/.test(base));
assert.match(await (await fetch(base + '/robots.txt', {redirect:'error'})).text(), /^Disallow: \/$/m);
const { STAGING_ANON: anon, STAGING_SERVICE: service } = process.env;
for (const [key, role] of [
  [anon, "anon"],
  [service, "service_role"],
]) {
  const claims = JSON.parse(Buffer.from(key.split(".")[1], "base64url"));
  assert(claims.ref === ref && claims.role === role);
}
const admin = createClient(db, service, {
    auth: { persistSession: false, autoRefreshToken: false },
  }),
  ids = [],
  marker = randomUUID(),
  versions = "/api/profile/cv/versions";
let browser, object;
function ok({ data, error }) {
  if (error) throw Error(`Supabase ${error.code || error.status}`);
  return data;
}
async function account() {
  const email = `smoke-${randomUUID()}@example.com`,
    password = randomUUID() + "Aa1!";
  const { user } = ok(
    await admin.auth.admin.createUser({ email, password, email_confirm: true }),
  );
  ids.push(user.id);
  const ctx = await browser.newContext({
    baseURL: base,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    serviceWorkers: "block",
  });
  await ctx.route("**/*", (r) =>
    [base, db].includes(new URL(r.request().url()).origin)
      ? r.continue()
      : r.abort(),
  );
  const store = new Map(),
    client = createServerClient(db, anon, {
      cookies: {
        getAll: () => [...store.values()],
        setAll: (cs) =>
          cs.forEach(({ name, value }) => store.set(name, { name, value })),
      },
    });
  assert(
    ok(await client.auth.signInWithPassword({ email, password })).user.id ===
      user.id,
  );
  await ctx.addCookies(
    [...store.values()].map((c) => ({ ...c, url: base, secure: true })),
  );
  const page = await ctx.newPage();
  page.setDefaultTimeout(18000);
  async function api(path, method = "GET", args = {}, status = 200) {
    const res = await ctx.request.fetch(base + path, {
      method,
      maxRedirects: 0,
      ...args,
    });
    assert.equal(res.status(), status, `${path} ${res.status()}`);
    return status === 200 ? res.json() : null;
  }
  await page.goto("/settings");
  await page.getByText(email, { exact: true }).first().waitFor();
  console.log("registered, authenticated, settings matched");
  return { id: user.id, client, page, api };
}
async function smoke() {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    env: {
      HOME: process.env.HOME,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH || "",
    },
  });
  const a = await account(),
    b = await account(),
    { page: p, client: c, api } = a;
  const guest = createClient(db, anon, {auth:{persistSession:false}});
  for (const relation of ['job_evidence','job_scores','job_moderation','job_investigations','job_intelligence_summary']) {
    for (const client of [guest,c]) {
      const result = await client.from(relation).select('*').limit(1);
      assert.equal(result.error?.code, '42501', relation);
      assert.equal(result.data, null);
    }
    ok(await admin.from(relation).select('*').limit(1));
    console.log(relation, 'anon/auth denied; service read passed');
  }
  await p.goto('/jobs');
  const start = await p.locator('a[href^="/role/"]').first().getAttribute('href');
  await p.goto(start);
  await p.getByRole('button', {name:'Apply for this role'}).click();
  await p.getByRole('link',{name:'Upload CV',exact:true}).click();
  await p.waitForURL(url => url.pathname === '/onboarding');
  await p.getByRole('button',{name:'Enter manually'}).click();
  await p.getByLabel('Summary',{exact:true}).fill('Test engineering and automation');
  await p.getByLabel('Target role or direction').fill('Engineer');
  await p.getByRole('button',{name:'Tailor CV'}).click();
  await p.getByRole('button',{name:'Accept and preview'}).click();
  await p.locator('[title="CV preview"]').waitFor();
  console.log('incomplete gate, onboarding, review and preview');
  const doc = await PDFDocument.create();
  doc
    .addPage()
    .drawText(
      "Synthetic Engineer\nSummary\nBuilding reliable distributed systems since 2015.\nSkills\nTypeScript PostgreSQL JavaScript automation and testing.\nExperience\nDeveloped customer applications and managed releases.\n" +
        marker,
      { size: 10, x: 10, y: 700 },
    );
  const { text } = await api("/api/profile/cv", "POST", {
    multipart: {
      file: {
        name: "fixture.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from(await doc.save()),
      },
    },
  });
  assert(text.includes(marker));
  const patch = {
    headline: "Test engineer",
    summary: "Synthetic",
    skills: ["TypeScript"],
    experience: [],
    country: "Kenya",
  };
  await api("/api/profile", "PATCH", { data: patch });
  ok(
    await c
      .from("profiles")
      .update({ raw_cv_text: text })
      .eq("id", a.id)
      .select()
      .single(),
  );
  await api("/api/profile", "PATCH", { data: { ...patch, headline: marker } });
  const profile = ok(
    await c
      .from("profiles")
      .select("headline,raw_cv_text")
      .eq("id", a.id)
      .single(),
  );
  assert(profile.headline === marker && profile.raw_cv_text === text);
  console.log("profile and CV retention");
  const empty = Object.fromEntries(
    [
      "Contact",
      "Summary",
      "Skills",
      "Experience",
      "Achievements",
      "Education",
      "Certifications",
      "Projects",
      "Additional information",
    ].map((k) => [k, ""]),
  );
  const { name } = await api(versions, "POST", {
    data: {
      original: { ...empty, Summary: text },
      edited: { ...empty, Summary: marker },
      role: "Engineer",
      description: "",
    },
  });
  object = `${a.id}/versions/${name}`;
  const version = versions + "?name=" + name;
  assert((await api(version)).edited.Summary === marker);
  await b.api(version, "GET", {}, 404);
  assert(
    JSON.parse(await ok(await c.storage.from("cvs").download(object)).text())
      .edited.Summary === marker,
  );
  const denied = await b.client.storage.from("cvs").download(object);
  assert(denied.error && !denied.data);
  console.log("private version owner and peer checks");
  await p.goto("/jobs");
  const role = p.locator('a[href^="/role/"]').first();
  const title = (await role.innerText()).trim().split(/\s+/)[0];
  const q = p.getByPlaceholder("Title, company or keyword");
  await q.fill(title);
  await q.press("Enter");
  await p.waitForURL((url) => url.searchParams.get("q") === title);
  await role.waitFor();
  assert((await role.innerText()).toLowerCase().includes(title.toLowerCase()));
  console.log("mobile search");
  const path = await role.getAttribute("href");
  await p.goto(path);
  await p.getByRole("button", { name: "Track in workspace" }).click();
  await p.getByText(/Tracked · Update/).click();
  await p.locator("[name=stage]").selectOption("Applied");
  await p.locator("[name=note]").fill(marker);
  await p.getByRole("button", { name: "Save changes" }).click();
  await p.getByText("Saved", { exact: true }).last().waitFor();
  await p.reload();
  assert.equal(await p.locator("[name=stage]").inputValue(), "Applied");
  assert((await p.locator("[name=note]").inputValue()) === marker);
  console.log("tracking and reload");
  const job = ok(await c.from('jobs').select('id,apply_url,eligibility,is_active').eq('slug',path.slice(6)).single());
  const job_id = job.id;
  assert(job.is_active && job.eligibility !== 'restricted');
  assert.equal(ok(await c.from('profiles').select('status').eq('id',a.id).single()).status,'ready');
  await p.goto(path);
  const handoff = p.locator('[aria-label="Apply"] a').filter({hasText:'Apply for this role'});
  console.log('handoff: anchors, href present, gate buttons', await handoff.count(),await handoff.evaluateAll(nodes=>nodes.map(x=>x.hasAttribute('href'))),await p.getByRole('button',{name:'Apply for this role'}).count());
  assert.equal(await handoff.getAttribute('href'),job.apply_url);
  assert.equal(new URL(job.apply_url).protocol,'https:');
  console.log('eligible role, ready profile and direct employer handoff');
  await p.goto(path);
  const bookmark = (name) => p.getByRole("button", { name, exact: true });
  await bookmark("Save this role").click();
  await p.locator('button[aria-label="Remove from saved"]:enabled').waitFor();
  await p.setViewportSize({ width: 1366, height: 900 });
  await p.locator('button[aria-pressed="true"]:visible').filter({ hasText: /^Saved$/ }).waitFor();
  await p.reload();
  assert.equal(await bookmark("Saved").getAttribute("aria-pressed"), "true");
  await p.goto("/saved");
  await p.locator(`a[href="${path}"]`).first().waitFor();
  console.log("saved job readback");
  for (const [table, col] of [
    ["profiles", "id"],
    ["applicant_boards", "owner_id"],
    ["saved_jobs", "user_id"],
  ]) {
    assert.equal(ok(await c.from(table).select(col).eq(col, a.id)).length, 1);
    assert.equal(
      ok(await b.client.from(table).select(col).eq(col, a.id)).length,
      0,
    );
  }
  await p.goto(path);
  await bookmark("Saved").click();
  await p.locator('button[aria-pressed="false"]:enabled:visible').filter({ hasText: /^Save$/ }).waitFor();
  await p.reload();
  assert.equal(await bookmark("Save").getAttribute("aria-pressed"), "false");
  assert.equal(ok(await c.from("saved_jobs").select("job_id").eq("job_id", job_id)).length, 0);
  console.log("mobile save, desktop removal, reload and ownership passed");
  await api(version, "DELETE");
  await api(version, "GET", {}, 404);
  object = null;
  await p.goto("/settings");
  await p.getByRole("button", { name: "Sign out", exact: true }).last().click();
  await p
    .getByRole("alertdialog")
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await p.waitForURL(base + "/");
  await api(versions, "GET", {}, 401);
  console.log("isolation, deletion, logout");
}
smoke()
  .finally(async () => {
    const errors = [];
    if (object)
      try {
        ok(await admin.storage.from("cvs").remove([object]));
      } catch (e) {
        errors.push(e);
      }
    for (const id of ids)
      try {
        ok(await admin.auth.admin.deleteUser(id));
      } catch (e) {
        errors.push(e);
      }
    await browser?.close();
    assert.equal(errors.length, 0, "fixture cleanup failed");
    console.log("cleanup complete");
  })
  .catch((e) => {
    console.error(
      e.message.slice(0, 180),
      e.stack
        .split("\n")
        .filter((l) => l.includes("smoke.mjs"))
        .slice(0, 2),
    );
    process.exitCode = 1;
  });
