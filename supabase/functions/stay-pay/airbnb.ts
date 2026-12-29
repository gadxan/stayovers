// Airbnb's calendar links. Airbnb gives one private link per listing with dates only (no guest names or amounts), and reads one
// link of ours per listing, about every 3 hours. The format is iCalendar (RFC 5545); a stay's end date is the check-out day.
export type AirbnbEvent = { uid: string; kind: "stay" | "block"; check_in: string; check_out: string; code: string | null };

const HOST = /^([a-z]+\.)?airbnb\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const plus = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

// Anything that is not a whole, readable calendar is an error, so a broken answer never frees dates.
export function readCalendar(text: string): AirbnbEvent[] {
  const t = text.replace(/^\uFEFF/, "").replace(/\r?\n[ \t]/g, "").trim();
  if (!/^BEGIN:VCALENDAR/i.test(t) || !/END:VCALENDAR$/i.test(t)) throw new Error("format");
  const out: AirbnbEvent[] = [], parts = t.split(/^BEGIN:VEVENT\s*$/im).slice(1);
  if (parts.length > 2000) throw new Error("format");
  for (const part of parts) {
    const end = part.search(/^END:VEVENT\s*$/im); if (end < 0) throw new Error("format");
    const get = (k: string) => new RegExp(`^${k}(?:;[^:\\r\\n]*)?:(.*)$`, "im").exec(part.slice(0, end))?.[1].trim() || "";
    const day = (k: string) => { const m = /^(\d{4})(\d{2})(\d{2})/.exec(get(k)), d = m && `${m[1]}-${m[2]}-${m[3]}`; if (d && new Date(d + "T00:00:00Z").toJSON()?.startsWith(d)) return d; if (get(k)) throw new Error("format"); return null; };
    if (/^CANCELLED$/i.test(get("STATUS"))) continue;
    const a = day("DTSTART"); if (!a) throw new Error("format");
    const b = day("DTEND") || plus(a, 1), check_out = b > a ? b : plus(a, 1);
    const code = /\/reservations\/details\/([A-Z0-9]{6,16})/i.exec(get("DESCRIPTION"))?.[1] || null;
    out.push({ uid: (get("UID") || `${a}/${check_out}`).slice(0, 300), kind: code || /^reserved\b/i.test(get("SUMMARY")) ? "stay" : "block", check_in: a, check_out, code });
  }
  return out;
}

// Reads one link. Only Airbnb's own addresses are visited, also when it sends us on to another one.
export async function fetchCalendar(url: string, get: typeof fetch): Promise<AirbnbEvent[]> {
  const signal = AbortSignal.timeout(9000);
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(url); if (u.protocol !== "https:" || u.port || !HOST.test(u.hostname)) throw new Error("address");
    const r = await get(u.href, { redirect: "manual", signal, headers: { Accept: "text/calendar, */*", "User-Agent": "Mozilla/5.0 (compatible; CalendarSync/1.0)" } });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { await r.body?.cancel(); url = new URL(r.headers.get("location")!, u).href; continue; }
    if (!r.ok) { await r.body?.cancel(); throw new Error("http " + r.status); }
    const t = await r.text(); if (t.length > 2e6) throw new Error("format");
    return readCalendar(t);
  }
  throw new Error("address");
}

export function writeCalendar(stays: { uid: string; from: string; to: string }[], now = new Date()): string {
  const d = (x: string) => x.replace(/-/g, ""), stamp = now.toISOString().replace(/[-:]|\.\d+/g, "");
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Stay Over Mikocheni//Calendar//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    ...stays.flatMap((s) => ["BEGIN:VEVENT", `UID:${s.uid}@stayover`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d(s.from)}`, `DTEND;VALUE=DATE:${d(s.to)}`, "SUMMARY:Reserved", "END:VEVENT"]),
    "END:VCALENDAR", ""].join("\r\n");
}
