// Stayover Mikocheni — online payments (Supabase Edge Function "stay-pay").
//
//   POST {action:"start", ...}   a guest wants to pay: hold the dates, open a Snippe payment page, return its address
//   POST {action:"status", id}   the guest came back from Snippe: is it paid?
//   POST {action:"push-key"}     the public key that a phone needs to ask for alerts
//   POST {action:"alert-key"}    the public key that our WhatsApp messages are signed with
//   POST {action:"tell"}         a guest sent a booking request: tell the owner (nothing in the call is used)
//   POST /webhook                Snippe tells us that something was paid
//   POST {action:"airbnb"}       read Airbnb's calendars now (called every 15 minutes; at most once a minute)
//   GET  /calendar/<secret>.ics  our calendar for Airbnb: dates only, one address per home
//   GET  ?new                    the latest paid stays for the phone widget: unit and dates only
//
// Security:
//  - Deployed with verify_jwt = false: guests, Snippe and the widget have no login.
//  - The price is worked out in the database, never taken from the browser.
//  - A message from Snippe is only a hint, signed or not: a stay is booked only after we have asked Snippe
//    ourselves, with our key, and it says that our payment page was paid in full. A message without a valid
//    signature is refused and nothing in it is used: it only makes us ask Snippe about the payments that are
//    still open (each at most every 10 seconds), as the phone widget does too.
//  - The Snippe keys are Supabase secrets. They are never written to a log or sent to a browser.
import { newVapid, send, signed, type Sub, type Vapid } from "./push.ts";
import { fetchCalendar, writeCalendar } from "./airbnb.ts";

export type Deps = { env: (k: string) => string | undefined; fetch: typeof fetch; later: (p: Promise<unknown>) => void };
type Row = Record<string, any>;

const SNIPPE = "https://api.snippe.sh";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (body: unknown, status = 200, more: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store", ...more } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIT: Record<string, string> = { bottom: "Bottom unit", top: "Top unit" };
const tsh = (n: number) => "TSh " + new Intl.NumberFormat("en-US").format(n);
const day = (d: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(d + "T00:00:00Z"));

export function makeHandler({ env, fetch, later }: Deps) {
  const site = () => (env("SITE_URL") || "https://stayovers-two.vercel.app").replace(/\/+$/, "");
  const apiKey = (live: boolean) => env(live ? "SNIPPE_API_KEY" : "SNIPPE_TEST_API_KEY");

  async function rpc(name: string, args: Row = {}) {
    let key = "";
    try { key = JSON.parse(env("SUPABASE_SECRET_KEYS") || "{}").default || ""; } catch { /* fall back to the legacy key */ }
    key ||= env("SUPABASE_SERVICE_ROLE_KEY") || "";
    const headers: Record<string, string> = { "Content-Type": "application/json", apikey: key };
    if (!key.startsWith("sb_")) headers.Authorization = "Bearer " + key;
    const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/rpc/${name}`, { method: "POST", headers, body: JSON.stringify(args), signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`database ${name} ${r.status}`);
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  }

  async function snippe(live: boolean, path: string, body?: Row): Promise<Row> {
    const r = await fetch(SNIPPE + path, {
      method: body ? "POST" : "GET", signal: AbortSignal.timeout(20000),
      headers: { Authorization: "Bearer " + apiKey(live), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body),
    });
    const x = await r.json().catch(() => ({})) as Row;
    if (!r.ok || !x.data) throw new Error(`snippe ${r.status} ${String(x.error_code || "").slice(0, 40)}`);
    return x.data;
  }

  async function alertTeam(title: string, body: string) {
    const targets = await rpc("push_targets") as Sub[];
    if (!targets.length) return;
    const vapid = await rpc("server_key", { p_name: "vapid", p_value: null }) as Vapid | null;
    if (!vapid) return;
    const text = JSON.stringify({ title, body, url: "/#bookings" });
    await Promise.all(targets.map(async (t) => {
      try {
        const s = await send(t, text, vapid, site(), fetch);
        if (s === 404 || s === 410) await rpc("push_forget", { p_endpoint: t.endpoint }); // the phone turned alerts off
        else if (s >= 300) console.warn("alert not taken", s);
      } catch (e) { console.warn("alert failed", (e as Error).message); }
    }));
  }

  const ownKey = async (name: string) => (await rpc("server_key", { p_name: name, p_value: null }) || await rpc("server_key", { p_name: name, p_value: await newVapid() })) as Vapid;

  // WhatsApp messages: hands each new event to the owner's own server, which writes and sends the message.
  // One that fails stays in the list and is tried again later (the phone widget calls this function regularly).
  async function tell() {
    const url = await rpc("server_key", { p_name: "alert_url", p_value: null });
    if (typeof url !== "string" || !url.startsWith("https://")) return;
    const events = await rpc("alerts_to_send") as Row[];
    if (!events.length) return;
    const key = await ownKey("alert");
    for (const e of events) {
      try {
        const now = Math.floor(Date.now() / 1000), token = await signed({ ...e, aud: new URL(url).origin, iat: now, exp: now + 300 }, key);
        const r = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10000), headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
        await r.body?.cancel();
        if (r.ok) await rpc("alert_sent", { p_id: e.id, p_kind: e.kind }); else console.warn("whatsapp alert not taken", r.status);
      } catch (x) { console.warn("whatsapp alert failed", (x as Error).message); }
    }
  }
  const tellLater = () => later(tell().catch((e) => console.warn("whatsapp alerts", e.message)));

  // Reads Airbnb's calendars. When one cannot be read, the dates that we know stay taken, and the app says so.
  async function airbnb(unit: string | null, gap: string) {
    await Promise.all((await rpc("airbnb_to_check", { p_unit: unit, p_gap: gap }) as Row[]).map(async (l) => {
      let events: Row[] | null = null, error: string | null = null;
      try { events = await fetchCalendar(l.url, fetch); }
      catch (e) { const m = (e as Error).message; error = /^(http \d+|format|address)$/.test(m) ? m : "no answer"; console.warn("airbnb calendar", l.unit, error); } // never the link
      await rpc("airbnb_store", { p_unit: l.unit, p_url: l.url, p_events: events, p_error: error });
    }));
  }
  const freshAirbnb = (unit: string | null) => airbnb(unit, "60 seconds").catch((e) => console.warn("airbnb", e.message)); // a sale never waits for a repair

  // Ask Snippe about one payment page. The booking is made here, and nowhere else.
  async function check(p: Row, hint: Row = {}) {
    if (!apiKey(p.live)) return;
    const s = await snippe(p.live, "/api/v1/sessions/" + encodeURIComponent(p.reference));
    if (s.reference !== p.reference) throw new Error("snippe answered about another payment");
    if (typeof s.livemode === "boolean" && s.livemode !== p.live) throw new Error("live and test mode are mixed up");
    if (s.status === "expired" || s.status === "cancelled") return void await rpc("close_payment", { p_id: p.id });
    if (s.status !== "completed" || (s.currency || "TZS") !== "TZS") return;
    await freshAirbnb(null); // Airbnb may have sold the dates while the guest was paying
    const c = await rpc("confirm_payment", { p_id: p.id, p_amount: Number(s.amount), p_fees: Number(hint.fees) || 0, p_channel: String(hint.channel || "").slice(0, 60) || null });
    if (c.state === "short") return void console.error("paid less than the price, reference", p.reference);
    if (!c.first) return;
    tellLater();
    const stay = `${UNIT[c.unit]}, ${day(c.checkIn)} to ${day(c.checkOut)}. Paid ${tsh(c.amount)}.`;
    later(alertTeam(c.state === "accepted" ? "New booking" : c.state === "clash" ? "Paid, but the dates are taken" : "Test payment (no booking made)", stay).catch((e) => console.warn("alerts", e.message)));
  }
  async function sweep(id: string | null, gap: string, hint?: Row) {
    let ok = true;
    for (const p of await rpc("payments_to_check", { p_id: id, p_gap: gap }) as Row[]) {
      try { await check(p, hint); } catch (e) { ok = false; console.warn("check", (e as Error).message); }
    }
    return ok;
  }

  async function start(b: Row) {
    const live = b.test !== true;
    if (!apiKey(live)) return json({ ok: false, error: "closed" });
    const s = (k: string, n: number) => typeof b[k] === "string" ? b[k].slice(0, n) : "";
    const date = (k: string) => /^\d{4}-\d{2}-\d{2}$/.test(b[k]) && !isNaN(Date.parse(b[k] + "T00:00:00Z")) && new Date(b[k] + "T00:00:00Z").toISOString().startsWith(b[k]) ? b[k] : null;
    if (UNIT[b.unit]) await freshAirbnb(b.unit);
    const r = await rpc("start_online_booking", { p_unit: s("unit", 10), p_check_in: date("checkIn"), p_check_out: date("checkOut"), p_guests: Number.isInteger(b.guests) && b.guests > 0 && b.guests < 100 ? b.guests : null,
      p_name: s("name", 200), p_phone: s("phone", 60), p_email: s("email", 200), p_note: s("note", 700), p_live: live });
    if (!r.ok) return json(r);
    if (r.url) return json({ ok: true, id: r.id, url: r.url });
    try {
      const phone = s("phone", 60).replace(/\D/g, "").replace(/^0(?=\d{9}$)/, "255"), email = s("email", 200).trim();
      const x = await snippe(live, "/api/v1/sessions", {
        amount: Number(r.amount), currency: "TZS", allowed_methods: env("SNIPPE_QR") === "on" ? ["mobile_money", "qr"] : ["mobile_money"], expires_in: 1500,
        customer: { name: s("name", 200).trim(), phone: "+" + phone, ...(email ? { email } : {}) },
        redirect_url: `${site()}/book/?booking=${r.id}`, webhook_url: `${env("SUPABASE_URL")}/functions/v1/stay-pay/webhook`,
        description: `Stay Over Mikocheni, ${UNIT[b.unit]}, ${day(b.checkIn)} to ${day(b.checkOut)} (${r.ref})`, metadata: { booking: r.id, ref: r.ref },
      });
      const url = new URL(x.checkout_url);
      if (url.protocol !== "https:" || !x.reference) throw new Error("snippe gave no payment page");
      await rpc("attach_payment", { p_id: r.id, p_reference: x.reference, p_url: url.href, p_expires: x.expires_at || new Date(Date.now() + 15e5).toISOString() });
      return json({ ok: true, id: r.id, url: url.href });
    } catch (e) {
      console.error("start", (e as Error).message);
      await rpc("close_payment", { p_id: r.id });
      return json({ ok: false, error: "pay" });
    }
  }

  async function webhook(req: Request) {
    const raw = await req.text(), ts = req.headers.get("x-webhook-timestamp") || "", sig = (req.headers.get("x-webhook-signature") || "").toLowerCase();
    // says why a message was refused, with shapes and lengths only: never the message, the signature or the secret
    const refuse = async (why: string) => {
      console.warn("webhook refused:", why);
      try { // the names of its fields, to see which layout Snippe used
        const m = JSON.parse(raw), names = (o: Row) => Object.keys(o || {}).filter((k) => /^\w{1,30}$/.test(k)).slice(0, 30).join(" ");
        console.warn("fields:", names(m), "| data:", names(m?.data), "| metadata:", names(m?.data?.metadata || m?.metadata));
      } catch { /* not a message of theirs */ }
      await sweep(null, "10 seconds");
      return json({ error: "refused" }, 401);
    };
    if (raw.length > 100000) { console.warn("webhook refused: too long"); return json({ error: "refused" }, 401); }
    if (!/^\d{9,13}$/.test(ts)) return refuse(`timestamp has another form (${ts.length} characters)`);
    if (!/^[0-9a-f]{64}$/.test(sig)) return refuse(`signature has another form (${sig.length} characters)`);
    const age = Math.round(Date.now() / 1000 - Number(ts) / (ts.length > 11 ? 1000 : 1));
    if (Math.abs(age) > 300) return refuse(`timestamp is ${age} seconds old`);
    const te = new TextEncoder(), bytes = Uint8Array.from(sig.match(/../g)!, (h) => parseInt(h, 16));
    let good = false; const tried: string[] = [];
    for (const name of ["SNIPPE_WEBHOOK_SECRET", "SNIPPE_TEST_WEBHOOK_SECRET"]) {
      const secret = (env(name) || "").trim(); if (!secret) continue;
      tried.push(`${name}: ${secret.length} characters, ${secret.startsWith("whsec_") ? "starts" : "does not start"} with whsec_`);
      // the documented form of the key first, then the same secret without its prefix, as text and as bytes
      const bare = secret.replace(/^whsec_/, ""), forms: [string, Uint8Array][] = [["whole", te.encode(secret)], ["no prefix", te.encode(bare)]];
      if (/^([0-9a-f]{2})+$/i.test(bare)) forms.push(["bytes", Uint8Array.from(bare.match(/../g)!, (h) => parseInt(h, 16))]);
      for (const [form, key] of forms) {
        const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
        // over "time.message" as documented, or over the message alone; an old message sent again changes nothing
        for (const [over, text] of [["time and message", ts + "." + raw], ["message", raw]])
          if (await crypto.subtle.verify("HMAC", k, bytes, te.encode(text))) { good = true; console.log("webhook accepted:", name, form, over); } // compares in constant time
      }
    }
    if (!good) return refuse("signature does not match. " + (tried.join("; ") || "no secret is set"));
    let e: Row; try { e = JSON.parse(raw); } catch { return json({ error: "bad request" }, 400); }
    if (String(e.type || e.event || "").startsWith("payment.")) {
      const d = e.data || e, sess = String(d.session_reference || "").slice(0, 80);
      const id = sess ? await rpc("payment_id", { p_reference: sess }) : UUID.test(d.metadata?.booking) ? d.metadata.booking : null;
      const hint: Row = id ? { fees: d.settlement?.fees?.value ?? d.payment_fee, channel: [d.channel?.type, d.channel?.provider].filter(Boolean).join(" ") || d.payment_method || d.payment_channel } : {};
      let ok = await sweep(id, "0 seconds", hint);
      if (ok && id && /completed$/.test(String(e.type || e.event))) ok = !["unpaid", "ended"].includes((await rpc("payment_state", { p_id: id }))?.state);
      if (id && Number(hint.fees) > 0) await rpc("record_fee", { p_id: id, p_fees: Number(hint.fees), p_channel: String(hint.channel || "").slice(0, 60) || null });
      if (!ok) return json({ error: "try again" }, 503); // Snippe sends it again some minutes later
    }
    return json({ ok: true });
  }

  return async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    try {
      if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
      const cal = /\/calendar\/([0-9a-f]{64})\.ics$/.exec(u.pathname);
      if (cal && (req.method === "GET" || req.method === "HEAD")) {
        const stays = await rpc("airbnb_feed", { p_token: cal[1] });
        return stays ? new Response(writeCalendar(stays), { headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } }) : json({ error: "not found" }, 404);
      }
      if (req.method === "GET") {
        if (!u.searchParams.has("new")) return json({ error: "not found" }, 404);
        later(sweep(null, "60 seconds").catch((e) => console.warn("sweep", e.message))); // picks up a payment whose message never came
        tellLater(); // and a WhatsApp message that failed
        return json({ stays: await rpc("new_online_stays") });
      }
      if (req.method !== "POST") return json({ error: "use POST" }, 405);
      if (u.pathname.endsWith("/webhook")) return await webhook(req);
      const text = await req.text(); if (text.length > 10000) return json({ error: "too long" }, 413);
      let b: Row; try { b = JSON.parse(text); } catch { return json({ error: "bad request" }, 400); }
      if (b?.action === "start") return await start(b);
      if (b?.action === "status") {
        if (!UUID.test(b.id)) return json({ state: "unknown" });
        await sweep(b.id, "4 seconds");
        return json(await rpc("payment_state", { p_id: b.id }) || { state: "unknown" });
      }
      if (b?.action === "push-key") {
        return json({ key: (await ownKey("vapid")).publicKey });
      }
      if (b?.action === "alert-key") return json({ key: (await ownKey("alert")).publicKey });
      if (b?.action === "tell") { tellLater(); return json({ ok: true }); }
      if (b?.action === "airbnb") { await airbnb(null, "60 seconds"); return json({ ok: true }); }
      return json({ error: "bad request" }, 400);
    } catch (e) {
      console.error("stay-pay", (e as Error).message);
      return json({ error: "try again" }, 500);
    }
  };
}
