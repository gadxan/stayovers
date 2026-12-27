import { makeHandler } from "./handler.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

Deno.serve(makeHandler({
  env: (k) => Deno.env.get(k),
  fetch: (...a) => fetch(...a),
  later: (p) => { if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(p); },
}));
