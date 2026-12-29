// A throwaway Postgres with this app's real schema and migrations, and a stand-in for Snippe. Nothing here reaches the live project.
// Needs the packages "embedded-postgres" and "pg" (MODULES=/path/to/node_modules) and a folder for the database (TESTDIR=/path).
// It removes nothing: each run makes a new database in that folder.
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHmac, randomUUID } from "node:crypto";
const req = createRequire(join(process.env.MODULES || "node_modules", "x.js"));
const EP = (await import(pathToFileURL(req.resolve("embedded-postgres")))).default, pg = req("pg");
pg.types.setTypeParser(1082, (x) => x); // dates as plain text, like Supabase sends them
export const root = new URL("../../", import.meta.url).pathname;
export const MIG = "20261227160000_online_payments";

export async function openDb(port = 54871) {
  const dir = join(process.env.TESTDIR, "pg-" + port), name = "t" + Date.now();
  const srv = new EP({ databaseDir: dir, user: "postgres", password: "test", port, persistent: true, onLog() {}, onError() {} });
  if (!existsSync(join(dir, "PG_VERSION"))) await srv.initialise();
  await srv.start();
  const base = { host: "localhost", port, user: "postgres", password: "test" };
  const first = new pg.Client({ ...base, database: "postgres" });
  await first.connect(); await first.query("create database " + name);
  await first.query("do $$ begin create role anon; create role authenticated; create role service_role bypassrls; exception when duplicate_object then null; end $$");
  await first.end();
  const pool = new pg.Pool({ ...base, database: name, max: 12 });
  pool.on("error", () => {});
  const q = (t, a) => pool.query(t, a).then((r) => r.rows);
  // the parts of Supabase that the schema leans on
  await pool.query(`create schema auth; create schema storage;
    create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
    grant usage on schema auth, public to anon, authenticated, service_role; grant execute on function auth.uid() to anon, authenticated, service_role;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text, owner_id text); alter table storage.objects enable row level security;
    create publication supabase_realtime;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role; alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  await pool.query(readFileSync(join(root, "supabase/schema.sql"), "utf8"));
  for (const f of readdirSync(join(root, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort()) {
    try { await pool.query(readFileSync(join(root, "supabase/migrations", f), "utf8")); } catch (e) { e.message = f + ": " + e.message; throw e; }
  }
  return { pool, q, close: async () => { await pool.end(); await srv.stop(); } };
}

// what PostgREST does with /rest/v1/rpc/<name>, as the given role
export async function callRpc(pool, role, name, args, uid = "") {
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query(`set local role ${role}`); await c.query("select set_config('test.uid', $1, true)", [uid]);
    const k = Object.keys(args), list = k.map((x, i) => `${x} => $${i + 1}`).join(", ");
    const r = await c.query(`select * from public.${name}(${list})`, k.map((x) => args[x] && typeof args[x] === "object" ? JSON.stringify(args[x]) : args[x]));
    await c.query("commit");
    return r.fields.length === 1 && r.fields[0].name === name ? r.rows[0][name] : r.rows;
  } catch (e) { await c.query("rollback"); throw e; } finally { c.release(); }
}

export const ENV = { SUPABASE_URL: "https://db.test", SUPABASE_SECRET_KEYS: '{"default":"sb_secret_test"}', SITE_URL: "https://site.test",
  SNIPPE_API_KEY: "snp_fake", SNIPPE_WEBHOOK_SECRET: "whsec_fake", SNIPPE_TEST_API_KEY: "snp_test_fake", SNIPPE_TEST_WEBHOOK_SECRET: "whsec_test_fake" };

// a stand-in for Snippe and for the phones' alert services
export function fakeWorld(pool) {
  const w = { sessions: new Map(), pushes: [], down: false, pushStatus: 201, told: [], tellStatus: 200, airbnb: {}, asked: [] };
  const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
  w.fetch = async (url, o = {}) => {
    url = String(url);
    if (url.startsWith("https://db.test/rest/v1/rpc/")) {
      if (o.headers.apikey !== "sb_secret_test") return J({}, 401);
      try { return J(await callRpc(pool, "service_role", url.split("/").pop(), JSON.parse(o.body))); } catch (e) { w.dbError = e.message; return J({ message: e.message }, 400); }
    }
    if (url.startsWith("https://api.snippe.sh/api/v1/sessions")) {
      if (w.down) return J({ status: "error", error_code: "PAY_001" }, 500);
      const live = { "Bearer snp_fake": true, "Bearer snp_test_fake": false }[o.headers.Authorization];
      if (live == null) return J({ error_code: "AUTH_007" }, 401);
      if (o.method === "POST") {
        const b = JSON.parse(o.body), s = { ...b, live, id: randomUUID(), reference: "sess_" + randomUUID().slice(0, 8), status: "pending", expires_at: new Date(Date.now() + b.expires_in * 1000).toISOString() };
        s.checkout_url = (w.checkout || "https://snippe.test/checkout/") + s.reference; w.sessions.set(s.reference, s);
        return J({ code: 201, data: s }, 201);
      }
      const s = w.sessions.get(url.split("/").pop());
      return s && s.live === live ? J({ code: 200, data: s }) : J({ error_code: "not_found" }, 404);
    }
    if (/push\.apple\.com|fcm\.googleapis/.test(url)) { w.pushes.push({ url, ...o }); return new Response("", { status: w.pushStatus }); }
    if (url === "https://alerts.test/in") { w.told.push(JSON.parse(o.body).token); return new Response("", { status: w.tellStatus }); }
    if (/\.airbnb\.[a-z.]+\//.test(url)) { w.asked.push(url); const a = w.airbnb[url.split("?")[0].split("/").pop()]; if (a instanceof Response) return a.clone(); if (!a) return new Response("no", { status: 404 }); return new Response(a); }
    throw new Error("unexpected address " + url);
  };
  return w;
}

export function hook(body, secret = "whsec_fake", ts = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(body);
  return new Request("https://x/functions/v1/stay-pay/webhook", { method: "POST", body: raw,
    headers: { "x-webhook-timestamp": String(ts), "x-webhook-signature": createHmac("sha256", secret).update(ts + "." + raw).digest("hex") } });
}
