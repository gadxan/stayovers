// Try the pages by hand against the throwaway database and the stand-in for Snippe (no real money, no live data):
//   MODULES=/path/to/node_modules TESTDIR=/some/folder node scripts/payments/serve.mjs     then open http://localhost:8790/book/
// The staff app opens signed in as a made-up owner.
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, normalize, extname } from "node:path";
import { openDb, callRpc, fakeWorld, hook, ENV, root } from "./testdb.mjs";
import { makeHandler } from "../../supabase/functions/stay-pay/handler.ts";

const PORT = 8790, base = `http://localhost:${PORT}`;
const { pool, q } = await openDb(54872), w = fakeWorld(pool);
w.checkout = "https://localhost/pay/";
const h = makeHandler({ env: (k) => ({ ...ENV, SITE_URL: base })[k], fetch: w.fetch, later: (p) => p });
await q("update booking_site set pay_online = true, price_bottom = 350000, price_top = 350000, whatsapp = '255700000000'");
const [owner] = await q("insert into auth.users (email) values ('owner@example.com') returning id");
await q("insert into profiles (id, role, full_name) values ($1, 'owner', 'Test Owner') on conflict (id) do update set role = 'owner', full_name = 'Test Owner'", [owner.id]);
const headers = Object.fromEntries(JSON.parse(readFileSync(join(root, "vercel.json"), "utf8")).headers[0].headers.map((x) => [x.key, x.value]));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".mp4": "video/mp4", ".webmanifest": "application/manifest+json" };

// a small stand-in for the Supabase library: runs table reads and writes as the owner, through the real access rules
const LIB = `window.supabase = {createClient(){
  const run = async o => (await fetch("/db", {method:"POST", body:JSON.stringify(o)})).json();
  const from = table => { const o = {table, eq:[]}; const p = new Proxy({}, {get:(_, k) => {
    if (k === "then"){ const r = run(o); return r.then.bind(r); }
    return (...a) => { if (k === "eq") o.eq.push(a); else if (["insert","update","upsert","delete"].includes(k)){ o.op = k; o.row = a[0]; } else if (/ingle$/.test(k)) o.one = true; return p; }; }}); return p; };
  const ch = {on:() => ch, subscribe:() => ch};
  return {from, channel:() => ch, removeChannel(){}, rpc:async (name, args) => (await fetch("/owner-rpc/" + name, {method:"POST", body:JSON.stringify(args || {})})).json(), storage:{from:() => ({})},
    functions:{invoke:async (n, {body}) => ({data:await (await fetch("/functions/v1/" + n, {method:"POST", body:JSON.stringify(body)})).json()})},
    auth:{onAuthStateChange(f){ setTimeout(() => f("INITIAL_SESSION", {user:{id:"${owner.id}", email:"owner@example.com"}})); }, signOut:async () => ({})}};
}};`;

async function table({ table, op, row, eq, one }) {
  if (!/^[a-z_]+$/.test(table)) return { error: { message: "no" } };
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('test.uid', $1, true)", [owner.id]);
    const v = [], ks = Object.keys(row || {}).map((k) => k.replace(/\W/g, ""));
    const put = (x) => "$" + v.push(x && typeof x === "object" ? JSON.stringify(x) : x);
    const where = () => (eq.length ? " where " + eq.map(([k, x]) => `${k.replace(/\W/g, "")} = ${put(x)}`).join(" and ") : "");
    let sql;
    if (!op) sql = `select * from public.${table}${where()}`;
    else if (op === "update") sql = `update public.${table} set ${ks.map((k) => `${k} = ${put(row[k])}`)}${where()} returning *`;
    else if (op === "insert") sql = `insert into public.${table} (${ks}) values (${ks.map((k) => put(row[k]))})`;
    else if (op === "upsert") sql = `insert into public.${table} (${ks}) values (${ks.map((k) => put(row[k]))}) on conflict (id) do update set data = excluded.data`;
    else return { data: [], error: null };
    const r = await c.query(sql, v);
    await c.query("commit");
    return { data: one ? r.rows[0] || null : r.rows, error: null };
  } catch (e) {
    await c.query("rollback");
    return { data: null, error: { code: e.code, message: e.message } };
  } finally { c.release(); }
}
const body = (req) => new Promise((ok) => { const a = []; req.on("data", (x) => a.push(x)).on("end", () => ok(Buffer.concat(a).toString())); });

createServer(async (req, res) => {
  const u = new URL(req.url, base);
  const out = (s, t, b) => { res.writeHead(s, { "content-type": t, ...headers }); res.end(b); };
  try {
    if (u.pathname.startsWith("/rest/v1/rpc/")) return out(200, "application/json", JSON.stringify(await callRpc(pool, "anon", u.pathname.split("/").pop(), JSON.parse(await body(req) || "{}"))));
    if (u.pathname.startsWith("/owner-rpc/")) { let x; try { x = { data: await callRpc(pool, "authenticated", u.pathname.split("/").pop(), JSON.parse(await body(req)), owner.id), error: null }; } catch (e) { x = { data: null, error: { code: e.code, message: e.message } }; } return out(200, "application/json", JSON.stringify(x)); }
    // what the pretend Airbnb shows: POST /airbnb/111 with lines "uid kind from to" (days from today); ?later=1 also lets 11 minutes pass
    if (u.pathname.startsWith("/airbnb/")) {
      const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10).replace(/-/g, "");
      w.airbnb[u.pathname.split("/").pop() + ".ics"] = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + (await body(req)).split("\n").filter(Boolean).map((l) => { const [id, k, a, b] = l.split(" "); return `BEGIN:VEVENT\r\nUID:${id}@airbnb.com\r\nDTSTART;VALUE=DATE:${day(+a)}\r\nDTEND;VALUE=DATE:${day(+b)}\r\nSUMMARY:${k === "stay" ? "Reserved" : "Airbnb (Not available)"}\r\nEND:VEVENT\r\n`; }).join("") + "END:VCALENDAR\r\n";
      await q("update airbnb_links set checked_at = null"); if (u.searchParams.has("later")) await q("update airbnb_stays set missing_since = missing_since - interval '11 minutes'");
      return out(200, "text/plain", "ok");
    }
    if (u.pathname === "/db") return out(200, "application/json", JSON.stringify(await table(JSON.parse(await body(req)))));
    if (u.pathname.startsWith("/functions/v1/stay-pay")) {
      const r = await h(new Request(base + req.url, { method: req.method, headers: req.headers, body: req.method === "POST" ? await body(req) : undefined }));
      return out(r.status, "application/json", (await r.text()).replaceAll("https://localhost/pay/", base + "/pay/"));
    }
    if (u.pathname.startsWith("/pay/")) { // the pretend payment page
      const s = w.sessions.get(u.pathname.split("/").pop()), act = u.searchParams.get("do");
      if (!s) return out(404, "text/plain", "no such payment");
      if (act === "paid") { s.status = "completed"; await h(hook({ type: "payment.completed", data: { session_reference: s.reference, settlement: { fees: { value: 20000 } } } })); }
      if (act === "expired") s.status = "expired";
      if (act) { res.writeHead(302, { location: s.redirect_url }); return res.end(); }
      return out(200, "text/html", `<h1>Pretend payment page</h1><p>${s.description}</p><p>TZS ${s.amount}</p>` + ["paid", "expired", "back"].map((x) => `<p><a href="?do=${x}">${x}</a></p>`).join(""));
    }
    if (u.pathname === "/config.js") return out(200, "text/javascript", `window.STAYOVER_CONFIG = {supabaseUrl:"${base}", supabaseAnonKey:"test"};`);
    if (u.pathname === "/lib.js") return out(200, "text/javascript", LIB);
    let f = join(root, normalize(decodeURIComponent(u.pathname)));
    if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
    if (!existsSync(f)) return out(404, "text/plain", "not found");
    let b = readFileSync(f);
    if (f.endsWith(".html")) b = b.toString().replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase[^"]+/, "/lib.js");
    out(200, TYPES[extname(f)] || "text/plain", b);
  } catch (e) { console.error(e); out(500, "application/json", JSON.stringify({ message: e.message })); }
}).listen(PORT, () => console.log("ready on " + base));
