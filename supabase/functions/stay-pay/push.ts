// Phone alerts (Web Push), with the browser's own cryptography: RFC 8291 (encryption) and RFC 8292 (VAPID).
const te = new TextEncoder();
export const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const EC = { name: "ECDH", namedCurve: "P-256" }, SIGN = { name: "ECDSA", namedCurve: "P-256" };

export type Sub = { endpoint: string; p256dh: string; auth: string };
export type Vapid = { publicKey: string; jwk: JsonWebKey };

export async function newVapid(): Promise<Vapid> {
  const k = await crypto.subtle.generateKey(SIGN, true, ["sign", "verify"]) as CryptoKeyPair;
  return { publicKey: b64u(await crypto.subtle.exportKey("raw", k.publicKey)), jwk: await crypto.subtle.exportKey("jwk", k.privateKey) };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, k, len * 8));
}

// `own` and `salt` are given only by the test, which checks the example in RFC 8291.
export async function encrypt(text: string, sub: Sub, own?: CryptoKeyPair, salt = crypto.getRandomValues(new Uint8Array(16))) {
  own ??= await crypto.subtle.generateKey(EC, true, ["deriveBits"]) as CryptoKeyPair;
  const theirs = unb64u(sub.p256dh), mine = new Uint8Array(await crypto.subtle.exportKey("raw", own.publicKey));
  const pub = await crypto.subtle.importKey("raw", theirs as BufferSource, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, own.privateKey, 256));
  const ikm = await hkdf(unb64u(sub.auth), shared, cat(te.encode("WebPush: info\0"), theirs, mine), 32);
  const key = await crypto.subtle.importKey("raw", await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16) as BufferSource, "AES-GCM", false, ["encrypt"]);
  const iv = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, cat(te.encode(text), new Uint8Array([2])) as BufferSource));
  return cat(salt, new Uint8Array([0, 0, 16, 0, mine.length]), mine, body);
}

// A small message signed with our own key (ES256), for a server that knows our public key.
export async function signed(claims: Record<string, unknown>, k: Vapid) {
  const text = b64u(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))) + "." + b64u(te.encode(JSON.stringify(claims)));
  const key = await crypto.subtle.importKey("jwk", k.jwk, SIGN, false, ["sign"]);
  return text + "." + b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(text)));
}

export async function send(sub: Sub, text: string, vapid: Vapid, contact: string, fetcher: typeof fetch) {
  const t = await signed({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact }, vapid);
  const r = await fetcher(sub.endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000), body: await encrypt(text, sub) as BodyInit,
    headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "high", Authorization: `vapid t=${t}, k=${vapid.publicKey}` },
  });
  await r.body?.cancel();
  return r.status;
}
