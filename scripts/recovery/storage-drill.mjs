import { URL } from "node:url";
// Private disposable runner only; restores only freshly generated synthetic fixtures.
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
const ref = "kvqldixbjdtrdfsxbdgz",
  url = `https://${ref}.supabase.co`;
const { STAGING_SERVICE: key, STAGING_ANON: anon, PATH } = process.env;
for (const [k, r] of [
  [key, "service_role"],
  [anon, "anon"],
]) {
  const claims = JSON.parse(Buffer.from(k.split(".")[1], "base64url"));
  assert(claims.role === r && claims.ref === ref);
}
const dir = mkdtempSync(join(tmpdir(), "nexa-synthetic-")),
  opts = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, key, opts),
  client = createClient(url, anon, opts);
const email = `smoke-${randomUUID()}@example.com`,
  password = randomUUID() + "Aa1!";
const ok = ({ data, error }) => {
  if (error) throw Error(`Storage drill ${error.code || error.status}`);
  return data;
};
let id,
  paths = [];
try {
  const env = { PATH };
  const cmd = (bin, ...args) =>
    execFileSync(bin, args, {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  cmd("age-keygen", "-o", "identity");
  env.AGE_RECIPIENT = cmd("age-keygen", "-y", "identity").toString().trim();
  const script = fileURLToPath(new URL("./objects.py", import.meta.url));
  id = ok(
    await admin.auth.admin.createUser({ email, password, email_confirm: true }),
  ).user.id;
  assert.equal(
    ok(await client.auth.signInWithPassword({ email, password })).user.id,
    id,
  );
  const bucket = client.storage.from("cvs"),
    folder = `${id}/versions`;
  paths = [1, 2].map(() => `${folder}/${Date.now()}-${randomUUID()}.json`);
  mkdirSync(join(dir, "export", folder), { recursive: true });
  const read = async (p) =>
    Buffer.from(await ok(await bucket.download(p)).arrayBuffer());
  const put = async (p, b) =>
    ok(
      await bucket.upload(p, b, {
        cacheControl: "0",
        contentType: "application/json",
        upsert: false,
      }),
    );
  for (const p of paths) {
    const data = Buffer.from(
      JSON.stringify({
        role: "Synthetic",
        original: { Summary: "fixture" },
        edited: { Summary: randomUUID() },
        description: "",
      }),
    );
    await put(p, data);
    const bytes = await read(p);
    assert(bytes.equals(data));
    writeFileSync(join(dir, "export", p), bytes);
  }
  cmd("python3", script, "pack", "export", "archive");
  rmSync(join(dir, "export"), { recursive: true });
  ok(await bucket.remove(paths));
  assert.equal(ok(await bucket.list(folder)).length, 0);
  cmd("python3", script, "restore", "archive", "readback", "identity");
  for (const p of paths) {
    const data = readFileSync(join(dir, "readback", p));
    await put(p, data);
    assert((await read(p)).equals(data));
  }
  assert.equal(ok(await bucket.list(folder)).length, 2);
  console.log(
    "Private staging storage: 2/2 encrypted, removed, restored, matched",
  );
} finally {
  try {
    if (paths.length) ok(await admin.storage.from("cvs").remove(paths));
  } finally {
    try {
      if (id) ok(await admin.auth.admin.deleteUser(id));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
