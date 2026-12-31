// Tests the online payments: MODULES=/path/to/node_modules TESTDIR=/some/folder node scripts/payments/test.mjs
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, callRpc, fakeWorld, hook, ENV, MIG, root } from "./testdb.mjs";
import { makeHandler } from "../../supabase/functions/stay-pay/handler.ts";
import { createPublicKey, verify } from "node:crypto";
import { encrypt, unb64u, b64u, newVapid } from "../../supabase/functions/stay-pay/push.ts";

let n = 0, bad = 0;
const ok = (c, name, more = "") => { n++; if (!c) { bad++; console.log("✗", name, more); } };
const db = await openDb(), { pool, q } = db;
console.warn = console.error = () => {};
try {
  const w = fakeWorld(pool), env = { ...ENV }, waiting = [];
  const h = makeHandler({ env: (k) => env[k], fetch: w.fetch, later: (p) => waiting.push(p) });
  const settle = async () => { while (waiting.length) await waiting.shift(); };
  const post = async (b) => { const r = await h(new Request("https://x/functions/v1/stay-pay", { method: "POST", body: JSON.stringify(b) })); const j = await r.json(); await settle(); return { status: r.status, ...j }; };
  const send = async (r) => { const x = await h(r); await settle(); return x.status; };
  const today = (await q("select (now() at time zone 'Africa/Dar_es_Salaam')::date::text d"))[0].d;
  const D = (k) => new Date(Date.parse(today) + k * 864e5).toISOString().slice(0, 10);
  let ph = 712000000;
  const stay = (a, b, x = {}) => ({ action: "start", unit: "top", checkIn: D(a), checkOut: D(b), guests: 2, name: "Asha Mfano", phone: "0" + ph++, email: "", note: "", ...x });
  const paid = (id, ref, x = {}) => ({ id: "evt_1", type: "payment.completed", livemode: true, data: { reference: "p1", status: "completed", metadata: { booking: id, ref }, settlement: { fees: { value: 26250, currency: "TZS" } }, channel: { type: "mobile_money", provider: "mpesa" }, ...x } });
  const session = (url) => w.sessions.get(url.split("/").pop());
  const web = () => q("select id, data, created_by from bookings where id like 'web-%' order by created_at");

  // off by default, and no price
  ok((await post(stay(10, 13))).error === "closed", "closed until the owner turns it on");
  await q("update booking_site set pay_online = true");
  ok((await post(stay(10, 13))).error === "price", "no price, no payment");
  await q("update booking_site set price_bottom = 350000, price_top = 350000");

  // a guest pays
  const g1 = stay(10, 13, { note: "Late arrival", email: "asha@example.com" }), a = await post(g1);
  ok(a.ok && a.url.startsWith("https://snippe.test/checkout/"), "start gives a payment page", JSON.stringify(a));
  const s1 = session(a.url);
  ok(s1.amount === 1050000 && s1.currency === "TZS" && s1.live, "3 nights cost 1,050,000", s1.amount);
  ok(s1.customer.phone === "+255" + g1.phone.slice(1) && s1.redirect_url === "https://site.test/book/?booking=" + a.id && s1.webhook_url === "https://db.test/functions/v1/stay-pay/webhook", "details sent to Snippe", JSON.stringify(s1.customer));
  ok(s1.expires_in < 1800 && s1.description.length <= 500, "the page closes before the hold ends");
  ok((await post({ ...g1, amount: 500, price: 1 })).url === a.url, "asking twice gives the same page, and a price from the browser is ignored");
  ok((await post(stay(11, 12))).error === "taken", "dates are held while the guest pays");
  ok((await post(stay(13, 14, { unit: "top" }))).ok, "the check-out day is free for the next guest");
  ok((await callRpc(pool, "anon", "public_booking_info", {})).taken.some((t) => t.from === D(10) && t.unit === "top"), "held dates show as taken");
  ok((await web()).length === 0, "nothing is booked before payment");
  ok((await post({ action: "status", id: a.id })).state === "unpaid", "status: unpaid");

  // messages from Snippe that must not count
  ok(await send(hook(paid(a.id), "wrong")) === 401, "wrong signature refused");
  ok(await send(hook(paid(a.id), "whsec_fake", Math.floor(Date.now() / 1000) - 900)) === 401, "old message refused");
  ok(await send(new Request("https://x/stay-pay/webhook", { method: "POST", body: "{}" })) === 401, "unsigned message refused");
  ok(await send(hook(paid(a.id))) === 503 && (await web()).length === 0, "a signed 'paid' message alone books nothing, and is asked for again");
  s1.status = "completed"; s1.amount = 500; await send(hook(paid(a.id)));
  ok((await web()).length === 0, "too little paid books nothing");
  s1.amount = 1050000; w.down = true;
  ok(await send(hook(paid(a.id))) === 503, "Snippe out of reach: ask for the message again"); w.down = false;

  // a message we cannot verify is refused, but makes us ask Snippe ourselves
  const u1 = await post(stay(300, 301, { unit: "bottom" })), us = session(u1.url), uref = u1.url.split("/").pop();
  const again = () => q("update booking_payments set checked_at = null where id = $1", [u1.id]);
  const bookedU = async () => (await web()).filter((x) => x.data.checkIn === D(300)).length;
  const lie = { ...paid("x"), data: { session_reference: uref, status: "completed", amount: { value: 1 }, settlement: { fees: { value: 99999 } } } };
  ok(await send(hook(lie, "wrong")) === 401 && await bookedU() === 0, "a forged 'paid' message books nothing");
  us.status = "completed";
  await q("update booking_payments set checked_at = now() where id = $1", [u1.id]); await send(hook(lie, "wrong"));
  ok(await bookedU() === 0, "unverified messages close together do not ask Snippe again");
  await again();
  const strange = { event: "payment.completed", status: "completed", something: { else: 1 } }; // a layout we do not know
  ok(await send(hook(strange, "wrong")) === 401 && await bookedU() === 1, "really paid: booked after asking Snippe, although the signature was wrong");
  const uv = (await web()).find((x) => x.data.checkIn === D(300))?.data;
  ok(uv?.amount === 350000 && uv?.fees === 0, "nothing from an unverified message is written down", JSON.stringify(uv));
  ok(await send(new Request("https://x/stay-pay/webhook", { method: "POST", body: JSON.stringify({ data: { session_reference: "nobody" } }) })) === 401, "unknown payment refused");
  await q("delete from bookings where data->>'checkIn' = $1", [D(300)]);

  const other = { type: "payout.completed", data: {} }, hex = "00ff".repeat(16), was = env.SNIPPE_WEBHOOK_SECRET;
  env.SNIPPE_WEBHOOK_SECRET = "whsec_" + hex;
  ok(await send(hook(other, hex)) === 200 && await send(hook(other, Buffer.from(hex, "hex"))) === 200 && await send(hook(other, "00ff")) === 401, "the secret also counts without its prefix, as text or bytes; another key does not");
  env.SNIPPE_WEBHOOK_SECRET = was;

  // phones that asked for alerts
  const people = (await q("insert into auth.users (email) values ('owner@example.com'), ('gone@example.com') returning id")).map((x) => x.id);
  await q("insert into profiles (id, role) values ($1, 'owner'), ($2, 'staff') on conflict (id) do update set role = excluded.role", people);
  await q("update profiles set removed_at = now() where id = $1", [people[1]]);
  const key = await post({ action: "push-key" });
  ok(unb64u(key.key).length === 65 && (await post({ action: "push-key" })).key === key.key, "one lasting key for alerts");
  const phone = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]), p256 = b64u(await crypto.subtle.exportKey("raw", phone.publicKey)), au = b64u(crypto.getRandomValues(new Uint8Array(16)));
  for (const [i, u] of people.entries()) await q("insert into push_subscriptions (endpoint, user_id, p256dh, auth) values ($1, $2, $3, $4)", ["https://web.push.apple.com/" + i, u, p256, au]);

  // the real thing: 6 messages at once make 1 booking and 1 alert
  const all = await Promise.all(Array.from({ length: 6 }, () => h(hook(paid(a.id, "x"))))); await settle();
  ok(all.some((r) => r.status === 200), "the message is accepted"); await send(hook(paid(a.id)));
  let b = await web();
  ok(b.length === 1, "paid once, booked once", b.length);
  const v = b[0]?.data || {};
  ok(v.unit === "top" && v.source === "website" && v.guest === "Asha Mfano" && v.checkIn === D(10) && v.checkOut === D(13) && v.amount === 1050000 && v.guests === 2 && Array.isArray(v.idDocs), "the booking is right", JSON.stringify(v));
  ok(/Paid online, reference SO/.test(v.notes) && /Late arrival/.test(v.notes) && /asha@example\.com/.test(v.notes), "notes", v.notes);
  ok(v.fees === 26250, "fees", v.fees);
  ok(w.pushes.length === 1 && w.pushes[0].url.endsWith("/0"), "one alert, and none to a removed person", w.pushes.length);
  ok(/^vapid t=.+\..+\..+, k=/.test(w.pushes[0]?.headers.Authorization), "alert is signed");
  const st = await post({ action: "status", id: a.id });
  ok(st.state === "accepted" && st.amount === 1050000 && !st.url && !("name" in st) && !("phone" in st), "status: booked, with no personal details", JSON.stringify(st));
  ok((await q("select status, booking_id from booking_requests where id = $1", [a.id]))[0].booking_id === b[0].id, "request points at the booking");
  ok((await q("select count(*)::int c from audit_log where table_name = 'bookings' and row_id = $1", [b[0].id]))[0].c === 1, "History has it");

  // the message never comes: the guest's return, or the widget's visit, finds the payment
  const c = await post(stay(20, 22)); session(c.url).status = "completed";
  ok((await post({ action: "status", id: c.id })).state === "accepted", "booked when the guest comes back");
  await send(hook(paid(c.id))); ok((await q("select data->>'fees' f from bookings where id = (select booking_id from booking_requests where id = $1)", [c.id]))[0].f === "26250", "a message that comes later adds Snippe's fee");
  const d = await post(stay(24, 25, { unit: "bottom" })); session(d.url).status = "completed";
  await h(new Request("https://x/stay-pay?new=1")); await settle();
  const list = await (await h(new Request("https://x/stay-pay?new=1"))).json(); await settle();
  ok(list.stays.length === 3 && list.stays[0].unit === "bottom", "the widget's list, newest first", JSON.stringify(list));
  ok(list.stays.every((x) => Object.keys(x).sort().join() === "at,from,to,unit"), "the widget's list has unit and dates only");
  await q("update bookings set deleted_at = now() where id = (select booking_id from booking_requests where id = $1)", [d.id]);
  ok((await (await h(new Request("https://x/stay-pay?new=1"))).json()).stays.length === 2, "a deleted booking leaves the widget"); await settle();

  const byRef = await post(stay(26, 27)); session(byRef.url).status = "completed";
  const m = paid(null, null, { session_reference: session(byRef.url).reference, metadata: undefined }); ok(await send(hook(m)) === 200, "a message that has only the session number");
  ok((await q("select data->>'fees' f from bookings where id = (select booking_id from booking_requests where id = $1)", [byRef.id]))[0]?.f === "26250", "books that stay");
  ok(await send(hook(paid(null, null, { session_reference: "sess_other" }))) === 200, "a payment that is not from this site is left alone");

  // staff enter an Airbnb stay while a guest is paying
  const e = await post(stay(30, 33)); await q("insert into bookings (id, data) values ('ab1', $1)", [JSON.stringify({ unit: "top", checkIn: D(31), checkOut: D(34), guest: "Airbnb" })]);
  session(e.url).status = "completed"; w.pushes.length = 0; await send(hook(paid(e.id)));
  ok((await post({ action: "status", id: e.id })).state === "clash" && (await web()).length === 4 && w.pushes.length === 1, "paid but taken: no double booking, and the team is told");

  // not paid in time, then the money comes late
  const f = await post(stay(40, 42)); session(f.url).status = "expired";
  await q("update booking_payments set checked_at = null");
  ok((await post({ action: "status", id: f.id })).state === "ended", "unpaid page ends");
  const f2 = await post(stay(40, 42)); ok(f2.ok, "its dates are free again");
  session(f.url).status = "completed"; await send(hook(paid(f.id))); ok((await post({ action: "status", id: f.id })).state === "accepted", "late money still books when the dates are free");
  session(f2.url).status = "completed"; await send(hook(paid(f2.id))); ok((await post({ action: "status", id: f2.id })).state === "clash", "the second payer is a clash, not a double booking");

  // Snippe down, odd input, test mode
  w.down = true; const g = await post(stay(50, 51)); w.down = false;
  ok(g.error === "pay", "Snippe down: a clear error"); ok((await post(stay(50, 51))).ok, "and the dates are not stuck");
  for (const [x, want] of [[{ unit: "attic" }, "unit"], [{ checkIn: "2027-02-31" }, "dates"], [{ checkIn: D(-2) }, "dates"], [{ checkIn: D(61), checkOut: D(60) }, "dates"], [{ guests: 9 }, "guests"], [{ guests: "2; drop" }, "guests"], [{ name: "A" }, "name"], [{ phone: "abc" }, "phone"], [{ email: "x" }, "email"]]) {
    const r = await post(stay(60, 61, x)); ok(r.error === want, "refuses " + JSON.stringify(x), JSON.stringify(r));
  }
  ok((await post({ action: "status", id: "x' or 1=1" })).state === "unknown" && (await post({ action: "nope" })).status === 400 && (await post(null)).status === 400, "odd calls");
  const before = (await web()).length, t = await post(stay(70, 72, { test: true })); ok(session(t.url).live === false, "test mode uses the test key");
  session(t.url).status = "completed"; w.pushes.length = 0; await send(hook(paid(t.id), "whsec_test_fake"));
  ok((await post({ action: "status", id: t.id })).state === "test" && (await web()).length === before && w.pushes.length === 1, "a test payment makes no booking, but sends the alert");
  ok((await post(stay(70, 72))).ok, "and leaves the dates free");
  await q("update booking_site set pay_online = false"); ok((await post(stay(80, 81))).error === "closed", "switched off again"); await q("update booking_site set pay_online = true");
  const same = "0799000001"; await post(stay(90, 91, { phone: same })); await post(stay(92, 93, { phone: same }));
  ok((await post(stay(94, 95, { phone: same }))).error === "busy", "one phone can hold 2 stays at most");
  const race = await Promise.all([1, 2, 3, 4].map(() => post(stay(100, 102)))); ok(race.filter((r) => r.ok).length === 1, "4 guests at once: 1 gets the dates", JSON.stringify(race.map((r) => r.error)));
  w.pushStatus = 410; const z = await post(stay(110, 111)); session(z.url).status = "completed"; await post({ action: "status", id: z.id });
  ok((await q("select count(*)::int c from push_subscriptions where user_id = $1", [people[0]]))[0].c === 0, "a phone that turned alerts off is forgotten");

  // who may do what
  const tries = async (role, sql, uid = "") => { const k = await pool.connect(); try { await k.query("begin"); await k.query("set local role " + role); await k.query("select set_config('test.uid', $1, true)", [uid]); const r = await k.query(sql); return r.rowCount; } catch { return "no"; } finally { await k.query("rollback"); k.release(); } };
  for (const f of ["new_online_stays()", "push_targets()", "server_key('vapid', null)", `confirm_payment('${a.id}', 1, 0, '')`, "payments_to_check(null, '0')", "taken_ranges()", `payment_state('${a.id}')`, "start_online_booking('top', current_date, current_date + 1, 1, 'aa', '0712345678', '', '', true)"])
    for (const r of ["anon", "authenticated"]) ok(await tries(r, "select * from public." + f, people[0]) === "no", `${r} cannot call ${f}`);
  for (const x of ["booking_payments", "push_subscriptions", "server_keys", "booking_requests"]) ok(await tries("anon", "select * from public." + x) === "no", "visitors cannot read " + x);
  const [staff] = (await q("insert into auth.users (email) values ('staff@example.com') returning id")).map((x) => x.id); await q("insert into profiles (id, role) values ($1, 'staff') on conflict (id) do nothing", [staff]);
  ok(await tries("authenticated", "select * from public.server_keys", people[0]) === "no", "not even the owner reads the server's keys");
  ok(await tries("authenticated", "select * from public.booking_payments", people[0]) > 0 && await tries("authenticated", "select * from public.booking_payments", staff) === 0, "payments: owner yes, staff no");
  ok(await tries("authenticated", "update public.booking_payments set status = 'paid'", people[0]) === "no", "nobody marks a payment as paid by hand");
  ok(await tries("authenticated", "update public.booking_site set pay_online = true", people[0]) === 1 && await tries("authenticated", "update public.booking_site set pay_online = true", staff) === 0, "only money roles use the switch");
  const sub = (host, u) => `insert into public.push_subscriptions (endpoint, user_id, p256dh, auth) values ('${host}', '${u}', '${p256}', '${au}')`;
  ok(await tries("authenticated", sub("https://web.push.apple.com/z", staff), staff) === 1, "staff can ask for alerts");
  ok(await tries("authenticated", sub("https://web.push.apple.com/z", people[0]), staff) === "no", "but not in someone else's name");
  for (const x of ["https://evil.test/x", "http://web.push.apple.com/x", "https://push.apple.com.evil.test/x", "https://evil.test/push.apple.com/"]) ok(await tries("authenticated", sub(x, staff), staff) === "no", "refuses address " + x);

  // encryption: the worked example in RFC 8291, section 5
  const imp = async (pub, prv) => { const r = unb64u(pub), k = { kty: "EC", crv: "P-256", x: b64u(r.slice(1, 33)), y: b64u(r.slice(33)) }, c = { name: "ECDH", namedCurve: "P-256" }; return { publicKey: await crypto.subtle.importKey("jwk", k, c, true, []), privateKey: await crypto.subtle.importKey("jwk", { ...k, d: prv }, c, true, ["deriveBits"]) }; };
  const own = await imp("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8", "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
  const out = b64u(await encrypt("When I grow up, I want to be a watermelon", { endpoint: "", p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" }, own, unb64u("DGv6ra1nlYgDCS1FRnbzlw")));
  ok(out === "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN", "alert encryption matches the standard's example", out);
  ok((await newVapid()).jwk.d, "new key");

  // the older request form still works, and the undo file runs and leaves the bookings alone
  const rq = await callRpc(pool, "anon", "request_booking", { p_unit: "top", p_check_in: D(120), p_check_out: D(121), p_guests: 1, p_name: "Bob Mfano", p_phone: "0711111111" }); ok(rq.ok && +rq.quoted === 350000, "ordinary requests still work");
  // WhatsApp messages to the owner
  const told = () => w.told.splice(0).map((t) => JSON.parse(Buffer.from(t.split(".")[1], "base64url")));
  const kinds = (l) => l.map((x) => x.kind).join();
  const ask = (i, x = {}) => callRpc(pool, "anon", "request_booking", { p_unit: "bottom", p_check_in: D(i), p_check_out: D(i + 2), p_guests: 1, p_name: "Secret Guest", p_phone: "07222" + String(i).padStart(5, "0"), ...x });
  ok((await post({ action: "tell" })).ok && w.told.length === 0, "no address set: nothing is sent");
  await q("insert into booking_alerts (id, kind, sent_at) select id, kind, now() from booking_events() on conflict do nothing");
  await q("insert into server_keys values ('alert_url', '\"https://alerts.test/in\"')");
  await post({ action: "tell" }); ok(w.told.length === 0, "nothing new, nothing sent");
  await ask(130); await Promise.all([1, 2, 3, 4, 5].map(() => post({ action: "tell" })));
  const [tok] = w.told, rk = unb64u((await post({ action: "alert-key" })).key), pk = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64u(rk.slice(1, 33)), y: b64u(rk.slice(33)) } });
  const [t1, t2, t3] = tok.split("."); ok(verify("sha256", Buffer.from(t1 + "." + t2), { key: pk, dsaEncoding: "ieee-p1363" }, Buffer.from(t3, "base64url")), "the message is signed with our key");
  let ev = told(); ok(ev.length === 1 && ev[0].kind === "request" && ev[0].unit === "bottom" && ev[0].checkIn === D(130) && ev[0].checkOut === D(132) && ev[0].amount === 700000 && ev[0].aud === "https://alerts.test", "a request is told once, though asked 5 times", JSON.stringify(ev));
  ok(Object.keys(ev[0]).sort().join() === "amount,aud,checkIn,checkOut,exp,iat,id,kind,unit", "no names or phone numbers are sent", Object.keys(ev[0]).join());
  const p1 = await post(stay(140, 141)); await post({ action: "tell" }); ok(w.told.length === 0, "a guest who has not paid yet is not told");
  session(p1.url).status = "completed"; await send(hook(paid(p1.id))); await send(hook(paid(p1.id))); ev = told(); ok(kinds(ev) === "booked" && ev[0].amount === 350000, "a paid booking is told once", JSON.stringify(ev));
  const p2 = await post(stay(150, 151)); await q("insert into bookings (id, data) values ('ab2', $1)", [JSON.stringify({ unit: "top", checkIn: D(150), checkOut: D(151), guest: "Airbnb" })]);
  session(p2.url).status = "completed"; await post({ action: "status", id: p2.id }); ok(kinds(told()) === "clash", "a payment for taken dates is told");
  const p3 = await post(stay(155, 156, { test: true })); session(p3.url).status = "completed"; await send(hook(paid(p3.id), "whsec_test_fake")); ok(told().length === 0, "a test payment is not told");
  w.tellStatus = 503; await ask(160); await post({ action: "tell" }); ok(told().length === 1, "the other server is down");
  w.tellStatus = 200; await post({ action: "tell" }); ok(told().length === 0, "not tried again at once");
  await q("update booking_alerts set tried_at = now() - interval '3 minutes'"); await h(new Request("https://x/stay-pay?new=1")); await settle(); ok(kinds(told()) === "request", "the widget's visit tries it again");
  await q("update booking_alerts set tried_at = now() - interval '3 minutes'"); await post({ action: "tell" }); ok(told().length === 0, "and then it is done");
  await ask(170); await q("update booking_requests set status = 'accepted' where check_in = $1", [D(170)]); await post({ action: "tell" }); ok(told().length === 0, "a request that staff already answered is not told");
  for (const f of ["alerts_to_send()", "booking_events()", `alert_sent('${a.id}', 'booked')`]) for (const r of ["anon", "authenticated"]) ok(await tries(r, "select * from public." + f, people[0]) === "no", `${r} cannot call ${f}`);
  ok(await tries("authenticated", "select * from public.booking_alerts", people[0]) === "no" && await tries("anon", "select * from public.booking_alerts") === "no", "nobody reads the alert list");

  { // Airbnb's calendar
  const SECOND = "https://www.airbnb.com/calendar/ical/222.ics?s=secret2", FIRST = "https://www.airbnb.com/calendar/ical/111.ics?t=secret1";
  const cal = (...e) => "BEGIN:VCALENDAR\r\nPRODID;X-RICAL-TZSOURCE=TZINFO:-//Airbnb Inc//Hosting Calendar 1.0//EN\r\nVERSION:2.0\r\n" + e.map(([uid, a, b, x = "SUMMARY:Reserved"]) =>
    `BEGIN:VEVENT\r\nDTEND;VALUE=DATE:${D(b).replace(/-/g, "")}\r\nDTSTART;VALUE=DATE:${D(a).replace(/-/g, "")}\r\nUID:${uid}@airbnb.com\r\n${x}\r\nEND:VEVENT\r\n`).join("") + "END:VCALENDAR\r\n";
  const blocked = "SUMMARY:Airbnb (Not available)";
  const app = (name, args = {}, uid = people[0]) => callRpc(pool, "authenticated", name, args, uid);
  const sync = async () => { await q("update airbnb_links set checked_at = null"); return post({ action: "airbnb" }); };
  const again = async () => { await q("update airbnb_stays set missing_since = missing_since - interval '11 minutes'"); await sync(); };
  const ab = () => q("select uid, unit, kind, check_in, check_out, code, booking_id, kept, gone_at is not null gone, missing_since is not null missing from airbnb_stays order by check_in, uid");
  const taken = async (u, i) => (await callRpc(pool, "anon", "public_booking_info", {})).taken.some((t) => t.unit === u && t.from <= D(i) && D(i) < t.to);
  const bk = (id, unit, a, b, x = {}) => q("insert into bookings (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data", [id, JSON.stringify({ unit, checkIn: D(a), checkOut: D(b), source: "airbnb", guest: "Secret Guest", amount: 5, ...x })]);
  const set = (unit, url, uid) => app("set_airbnb_link", { p_unit: unit, p_url: url }, uid);
  ok((await sync()).ok && w.asked.length === 0, "no link, nothing is asked");
  for (const x of ["https://evil.test/calendar/ical/1.ics?s=1", "http://www.airbnb.com/calendar/ical/1.ics?s=1", "https://www.airbnb.com.evil.test/calendar/ical/1.ics?s=1", "https://evilairbnb.com/calendar/ical/1.ics?s=1", "https://www.airbnb.com@evil.test/calendar/ical/1.ics?s=1", "https://www.airbnb.com/rooms/111", "https://www.airbnb.com/calendar/ical/1.ics"]) ok(await set("top", x) === "address", "refuses the link " + x);
  const NEWER = "https://www.airbnb.com/calendar/ical/t/0123456789abcdef0123456789secret2.ics"; // the form without anything after .ics
  for (const x of [NEWER.replace("www.airbnb.com", "evil.test"), NEWER.replace("https", "http"), NEWER.replace("/t/", "/x/"), NEWER.replace("0123456789abcdef0123456789secret2", "12"), NEWER + "/x", NEWER + "#x", NEWER.replace("/t/", "/t/../")]) ok(await set("top", x) === "address", "refuses a look-alike of the newer form", x);
  w.airbnb[NEWER.split("/").pop()] = cal(["n1", 240, 242], ["n2", 900, 901, blocked]);
  ok(await set("bottom", NEWER) === "ok" && await set("top", NEWER) === "same", "takes the newer form, for one home only");
  await sync(); ok(await taken("bottom", 240) && !await taken("bottom", 242) && !(await app("airbnb_settings")).find((x) => x.unit === "bottom").error, "and reads its dates");
  ok(await set("bottom", "") === "ok" && !await taken("bottom", 240), "removed: its dates open again"); w.asked.length = 0;
  ok(await set("top", staff ? FIRST : "", staff).catch((e) => e.code) === "42501" && await app("airbnb_settings", {}, staff).catch((e) => e.code) === "42501", "staff cannot set or see the links");
  ok(await set("top", " " + FIRST + " ") === "ok" && await set("bottom", FIRST.replace("t=", "s=x")) === "same" && await set("bottom", SECOND) === "ok", "the owner sets them, not the same for both homes");
  ok(!JSON.stringify(await app("airbnb_settings")).includes("secret") && !(await q("select old_data::text || new_data::text t from audit_log")).some((x) => /secret[12]/.test(x.t)), "the links are never shown again, nor written in the change log");
  ok((await q("select actor from audit_log where table_name = 'airbnb_links'")).every((x) => x.actor === people[0]), "the log says who set them");
  await bk("typed", "top", 200, 203); await bk("insta", "top", 220, 222, { source: "instagram" });
  w.airbnb["111.ics"] = cal(["a1", 200, 203, "DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/deta\r\n ils/HMABC12345\\nPhone Number (Last 4 Digits): 1234\r\nSUMMARY:Reserved"], ["a2", 210, 212], ["b1", 220, 222, blocked], ["b2", 230, 231, blocked], ["old", -9, -5]);
  w.airbnb["222.ics"] = cal();
  await sync(); let l = await ab();
  ok(l.map((x) => x.uid.split("@")[0]).join() === "a1,a2,b1,b2", "current stays and closed nights are read, old ones are not", JSON.stringify(l));
  ok(l[0].booking_id === "typed" && l[0].code === "HMABC12345" && l[0].kind === "stay" && !l[1].booking_id && l[2].kind === "block", "a stay that was typed in already is matched", JSON.stringify(l));
  ok(!JSON.stringify(l).includes("1234@") && !(await q("select row_to_json(a)::text t from airbnb_stays a")).some((x) => /:"?1234"?[,}]/.test(x.t)), "the guest's phone digits are not kept");
  ok(await taken("top", 210) && await taken("top", 211) && !await taken("top", 212) && await taken("top", 230) && !await taken("bottom", 210), "their nights close on the guest site, the check-out day stays free");
  ok((await ask(210, { p_unit: "top" })).error === "taken", "a guest cannot ask for them");
  w.asked.length = 0; await post({ action: "airbnb" }); ok(w.asked.length === 0, "asked at most once a minute");
  // our calendar
  const links = await app("airbnb_settings"), feed = async (u, m = "GET") => h(new Request("https://x/functions/v1/stay-pay/calendar/" + links.find((x) => x.unit === u).token + ".ics", { method: m }));
  const f1 = await feed("top"), ics = await f1.text();
  ok(f1.headers.get("content-type").startsWith("text/calendar") && ics.startsWith("BEGIN:VCALENDAR\r\n") && ics.endsWith("END:VCALENDAR\r\n") && (await feed("top", "HEAD")).status === 200, "our calendar has the right form");
  const { readCalendar } = await import("../../supabase/functions/stay-pay/airbnb.ts"), mine = readCalendar(ics);
  ok(mine.some((x) => x.check_in === D(220) && x.check_out === D(222)), "it holds the stay from Instagram");
  ok(!mine.some((x) => [D(200), D(210), D(230)].includes(x.check_in)), "but no stay or closed night that came from Airbnb");
  ok(!/Secret|Asha|insta|web-|TSh|350000/.test(ics), "and no names, sources or amounts");
  ok((await h(new Request("https://x/functions/v1/stay-pay/calendar/" + "0".repeat(64) + ".ics"))).status === 404, "a guessed address gives nothing");
  ok((await app("airbnb_settings")).find((x) => x.unit === "top").readAt, "we see that it was read");
  // staff add the details
  await bk("new1", "top", 210, 212); ok((await ab())[1].booking_id === "new1", "adding the guest's details matches at once");
  await bk("new1", "bottom", 210, 212); ok(!(await ab())[1].booking_id, "moved to the other home: no longer matched");
  await bk("new1", "top", 210, 212); await q("update bookings set deleted_at = now() where id = 'new1'"); ok(!(await ab())[1].booking_id && await taken("top", 210), "deleted here, but Airbnb still has it: it shows again and the dates stay closed");
  await q("update bookings set deleted_at = null where id = 'new1'"); ok((await ab())[1].booking_id === "new1", "restored: matched again");
  // broken answers change nothing
  const before = JSON.stringify(await ab()), good = w.airbnb["111.ics"];
  for (const [x, why] of [[null, "http 404"], ["<html>", "format"], [good.slice(0, -20), "format"], [good.replace(/DTSTART;VALUE=DATE:\d+/, "DTSTART:soon"), "format"], ["", "format"], [new Response(null, { status: 302, headers: { location: "https://evil.test/x.ics" } }), "address"]]) {
    w.airbnb["111.ics"] = x || (x === null ? undefined : new Response("")); await sync(); await again();
    ok(JSON.stringify(await ab()) === before && (await app("airbnb_settings")).find((y) => y.unit === "top").error === why, "a broken answer frees no dates: " + why, JSON.stringify(await app("airbnb_settings")));
  }
  w.airbnb["111.ics"] = new Response(null, { status: 301, headers: { location: "https://www.airbnb.co.uk/calendar/ical/333.ics?s=1" } }); w.airbnb["333.ics"] = good; await sync();
  ok(JSON.stringify(await ab()) === before && !(await app("airbnb_settings"))[1].error, "Airbnb may send us on to another Airbnb address");
  // changed and cancelled
  w.airbnb["111.ics"] = cal(["a1", 200, 204], ["b2", 230, 231, blocked]); await sync(); l = await ab();
  ok(l[0].check_out === D(204) && l[0].booking_id === "typed" && await taken("top", 203), "new dates are taken over, the booking itself stays as typed");
  ok((await q("select data->>'checkOut' o from bookings where id = 'typed'"))[0].o === D(203), "the booking is not changed");
  await app("airbnb_keep", { p_id: (await q("select id from airbnb_stays where uid like 'a1@%'"))[0].id }, staff); ok((await ab())[0].kept === D(200) + "/" + D(204), "the team can keep its own dates");
  ok(l.some((x) => x.uid.startsWith("a2") && x.missing && !x.gone) && await taken("top", 210), "missing once: still taken");
  await again(); l = await ab(); ok(l.find((x) => x.uid.startsWith("a2")).gone && l.find((x) => x.uid.startsWith("a2")).booking_id === "new1" && !l.some((x) => x.uid.startsWith("b1")), "missing twice: gone, and the app can ask about the booking");
  ok(await taken("top", 210) && (await q("select deleted_at from bookings where id = 'new1'"))[0].deleted_at === null, "the booking with details stays until someone decides");
  w.airbnb["111.ics"] = cal(["a1", 200, 204]); await sync(); await again(); ok(!await taken("top", 230), "nights opened on Airbnb open here");
  w.airbnb["111.ics"] = cal(["a9", 201, 204]); await sync(); l = await ab(); ok(l.find((x) => x.uid.startsWith("a9")).booking_id === "typed" && !l.find((x) => x.uid.startsWith("a1")).booking_id, "a stay that Airbnb gives a new number stays matched", JSON.stringify(l));
  await again(); ok(!(await ab()).some((x) => x.booking_id === "typed" && x.gone), "and is not reported as cancelled");
  // a stay in progress
  w.airbnb["222.ics"] = cal(["now", 0, 3]); await sync(); await q("update airbnb_stays set check_in = check_in - 1 where uid like 'now@%'"); w.airbnb["222.ics"] = cal(); await sync(); await again(); ok(await taken("bottom", 1), "a stay that has begun stays taken to its end");
  // selling at the same moment
  w.airbnb["111.ics"] = cal(["n1", 300, 302]); await q("update airbnb_links set checked_at = null");
  ok((await post(stay(301, 303))).error === "taken", "Airbnb is asked right before a guest pays");
  const late = await post(stay(310, 312)); ok(late.ok, "free dates can be paid"); w.airbnb["111.ics"] = cal(["n1", 300, 302], ["n2", 311, 313]); await q("update airbnb_links set checked_at = null");
  session(late.url).status = "completed"; ok((await post({ action: "status", id: late.id })).state === "clash", "sold on Airbnb while the guest was paying: no double booking, the team is told");
  delete w.airbnb["111.ics"]; await q("update airbnb_links set checked_at = null"); ok((await post(stay(320, 321))).ok, "when Airbnb does not answer, guests can still book");
  // rights
  for (const f of ["airbnb_to_check(null, '0')", "airbnb_store('top', '', '[]', null)", "airbnb_feed('x')", "airbnb_match()"]) for (const r of ["anon", "authenticated"]) ok(await tries(r, "select * from public." + f, people[0]) === "no", `${r} cannot call ${f}`);
  for (const f of ["airbnb_settings()", "set_airbnb_link('top', '')", "airbnb_keep(gen_random_uuid())"]) ok(await tries("anon", "select * from public." + f) === "no", "visitors cannot call " + f);
  ok(await tries("authenticated", "select * from public.airbnb_links", people[0]) === "no" && await tries("anon", "select * from public.airbnb_stays") === "no" && await tries("authenticated", "select * from public.airbnb_stays", staff) > 0 && await tries("authenticated", "delete from public.airbnb_stays", people[0]) === "no", "the links are hidden; the team reads the stays and cannot change them");
  // removing the link
  const nb = (await q("select count(*)::int c from bookings"))[0].c;
  ok(await set("top", "") === "ok" && !(await ab()).some((x) => x.unit === "top") && (await q("select count(*)::int c from bookings"))[0].c === nb, "removing a link takes its dates away and leaves the bookings");
  const AIR = "20261229190000_airbnb_calendar", all = async () => JSON.stringify(await q("select id, data, deleted_at from bookings order by id")), was = await all();
  await q(readFileSync(join(root, `supabase/rollbacks/${AIR}.down.sql`), "utf8")); ok(await all() === was && await taken("top", 220), "undo leaves every booking");
  await q(readFileSync(join(root, `supabase/migrations/${AIR}.sql`), "utf8")); await q(readFileSync(join(root, `supabase/rollbacks/${AIR}.down.sql`), "utf8"));
  }

  const ALERT = "20261229120000_booking_alerts", rows = async () => JSON.stringify((await q("select (select count(*) from bookings) b, (select count(*) from booking_requests) r, (select count(*) from booking_payments) p"))[0]), had = await rows();
  await q(readFileSync(join(root, `supabase/rollbacks/${ALERT}.down.sql`), "utf8")); await q(readFileSync(join(root, `supabase/migrations/${ALERT}.sql`), "utf8"));
  ok(await rows() === had && (await q("select count(*)::int c from booking_alerts where sent_at is null"))[0].c === 0, "undo and redo leave every booking, and tell nothing old");
  await q(readFileSync(join(root, `supabase/rollbacks/${ALERT}.down.sql`), "utf8"));

  const count = (await q("select count(*)::int c from bookings"))[0].c;
  await q(readFileSync(join(root, `supabase/rollbacks/${MIG}.down.sql`), "utf8"));
  ok((await q("select count(*)::int c from bookings"))[0].c === count && (await callRpc(pool, "anon", "public_booking_info", {})).taken.length > 0, "undo keeps the bookings, and the site still answers");
  await q(readFileSync(join(root, `supabase/migrations/${MIG}.sql`), "utf8")); ok(true, "and it can be applied again");
} catch (e) { bad++; console.log("✗ stopped:", e.stack); }
await db.close();
console.log(`${n - bad} of ${n} right`);
process.exit(bad ? 1 : 0);
