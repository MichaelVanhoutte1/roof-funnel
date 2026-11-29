import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { handleAdmin } from "../src/admin.ts";
import { DEFAULT_RULES, normalizeRules, type Rules } from "../src/rules.ts";
import { cspRulesConfig, CSP_RULES_PATH, loadRules, loadRulesInfo, resetRulesCache, RULES_TTL_MS } from "../src/rules-source.ts";
import { signStandardWebhook } from "../src/webhook-signature.ts";

const SECRET = "s".repeat(40);
const HOST = "https://csp-api.startroofrejuvenating.com";
const ON = { CSP_RULES_ENABLED: "true", CSP_LEADS_URL: `${HOST}/webhook/funnel-leads`, FUNNEL_LEADS_SECRET: SECRET };

/** The funnel's D1 copy as the live funnel holds it: credit floors on both columns. */
const D1_RULES: Rules = normalizeRules({
  answers: { capital: { "No, I do not qualify to book a call.": true } },
  credit: { cash: { minScore: 580 }, financing: { minOfferAmount: 10000 } },
});
const CSP_RULES: Rules = normalizeRules({
  answers: { capital: { "No, I do not qualify to book a call.": true }, timeline: { "More than 30 days": true } },
  credit: { cash: { minScore: 600 }, financing: { minOfferAmount: 15000 } },
});

/** A D1 with only `settings.rules` (null = no row; "throw" = the database fails). */
function fakeDb(stored: Rules | null | "throw") {
  const writes: string[] = [];
  let value = stored === null || stored === "throw" ? null : JSON.stringify(stored);
  const db = {
    prepare(sql: string) {
      return {
        async first() {
          if (stored === "throw") throw new Error("D1 down");
          return value ? { value } : null;
        },
        bind(v: string) {
          return { async run() { writes.push(sql); value = v; return { success: true }; } };
        },
      };
    },
  } as unknown as D1Database;
  return { db, writes, current: () => (value ? JSON.parse(value) : null) };
}

type Call = { url: string; init: RequestInit };
/** A fetch that answers `rules.get` with `answer` (a Response factory, or a thrown error). */
function fakeFetch(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return answer();
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(() => resetRulesCache());
afterEach(() => resetRulesCache());

test("switch off: the D1 copy, and the CSP is never asked", async () => {
  const { db } = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES }));
  const info = await loadRulesInfo({ DB: db, ...ON, CSP_RULES_ENABLED: "false" }, { fetchImpl: f.impl });
  assert.deepEqual(info, { rules: D1_RULES, origin: "funnel", cspStored: null });
  assert.equal(f.calls.length, 0);
});

test("config: only the roof CSP host over https, with a long enough secret", () => {
  assert.equal(cspRulesConfig({ DB: null as never, ...ON })?.url, `${HOST}${CSP_RULES_PATH}`);
  assert.equal(cspRulesConfig({ DB: null as never, ...ON, CSP_LEADS_URL: "https://evil.example/webhook/funnel-leads" }), null);
  assert.equal(cspRulesConfig({ DB: null as never, ...ON, CSP_LEADS_URL: "http://csp-api.startroofrejuvenating.com/x" }), null);
  assert.equal(cspRulesConfig({ DB: null as never, ...ON, FUNNEL_LEADS_SECRET: "short" }), null);
  assert.equal(cspRulesConfig({ DB: null as never, ...ON, CSP_LEADS_URL: "" }), null);
});

test("the CSP holds rules: they win over the D1 copy; the request is a signed POST the CSP can verify", async () => {
  const { db } = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES, version: 3, updated_at: "2026-11-29T00:00:00Z" }));
  const info = await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl });
  assert.deepEqual(info, { rules: CSP_RULES, origin: "csp", cspStored: true });
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0];
  assert.equal(url, `${HOST}/webhook/funnel/rules`);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  const h = init.headers as Record<string, string>;
  const expected = await signStandardWebhook(SECRET, h["webhook-id"], Number(h["webhook-timestamp"]), String(init.body));
  assert.equal(h["webhook-signature"], expected);
});

test("the CSP holds no rules yet: the D1 copy stays in force (shipping before the copy changes nothing)", async () => {
  const { db } = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: null, version: null, updated_at: null }));
  assert.deepEqual(await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl }), { rules: D1_RULES, origin: "funnel", cspStored: false });
});

test("nothing stored anywhere: the defaults", async () => {
  const { db } = fakeDb(null);
  const f = fakeFetch(ok({ rules: null }));
  assert.deepEqual(await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl }), { rules: DEFAULT_RULES, origin: "default", cspStored: false });
});

test("the CSP is down: the last CSP copy, else the D1 copy — never the defaults while a copy exists", async () => {
  const { db } = fakeDb(D1_RULES);
  let up = true;
  const f = fakeFetch(() => (up ? ok({ rules: CSP_RULES })() : new Response("down", { status: 503 })));
  await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl });
  up = false;
  assert.deepEqual(await loadRulesInfo({ DB: db, ...ON }, { fresh: true, fetchImpl: f.impl }), { rules: CSP_RULES, origin: "csp", cspStored: null });
  resetRulesCache(); // a fresh isolate that never reached the CSP
  assert.deepEqual(await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl }), { rules: D1_RULES, origin: "funnel", cspStored: null });
  resetRulesCache();
  const thrown = fakeFetch(() => { throw new Error("timeout"); });
  assert.equal((await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: thrown.impl })).origin, "funnel");
});

test("a bad CSP body counts as unreachable, not as 'no rules'", async () => {
  const { db } = fakeDb(D1_RULES);
  for (const body of [{}, { rules: "x" }, { rules: [1] }, "not json"]) {
    resetRulesCache();
    const f = fakeFetch(() => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 }));
    assert.equal((await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl })).cspStored, null, JSON.stringify(body));
  }
});

test("answers are cached 30 s, an outage included (one timeout per isolate per 30 s)", async (t) => {
  const { db } = fakeDb(D1_RULES);
  const f = fakeFetch(() => new Response("down", { status: 503 }));
  // loadRules has no fetchImpl hook: stub the global, so no test ever reaches the network.
  const real = globalThis.fetch;
  globalThis.fetch = f.impl;
  try {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    await loadRules({ DB: db, ...ON });
    await loadRules({ DB: db, ...ON });
    assert.equal(f.calls.length, 1);
    t.mock.timers.tick(RULES_TTL_MS + 1);
    await loadRules({ DB: db, ...ON });
    assert.equal(f.calls.length, 2);
  } finally {
    globalThis.fetch = real;
    t.mock.timers.reset();
  }
});

test("a D1 failure with no CSP rules: the defaults, not cached", async () => {
  const { db } = fakeDb("throw");
  const f = fakeFetch(ok({ rules: null }));
  assert.equal((await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl })).origin, "default");
  await loadRulesInfo({ DB: db, ...ON }, { fetchImpl: f.impl });
  assert.equal(f.calls.length, 2);
});

// ---- the funnel's /admin/ Rules tab ----

const json = (data: unknown, status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
const TOKEN = "t".repeat(40);
function admin(db: D1Database, method: "GET" | "POST", body?: unknown) {
  const req = new Request("https://api.example/admin/rules", {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handleAdmin(req, { DB: db, ADMIN_TOKEN: TOKEN, ...ON } as never, "/admin/rules", {}, json);
}
async function withFetch<T>(impl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

test("admin tab while the CSP holds no rules: shows the D1 copy, editable, and a save lands in D1", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: null }));
  await withFetch(f.impl, async () => {
    const got = (await (await admin(d.db, "GET")).json()) as { rules: Rules; source: string; editable: boolean };
    assert.deepEqual([got.rules, got.source, got.editable], [D1_RULES, "funnel", true]);
    const res = await admin(d.db, "POST", { rules: CSP_RULES });
    assert.equal(res.status, 200);
    assert.deepEqual(d.current(), CSP_RULES);
    assert.deepEqual(await loadRules({ DB: d.db, ...ON }), CSP_RULES); // the save is in force at once
  });
});

test("admin tab once the CSP holds rules: shows them read-only and refuses a save (D1 untouched)", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES }));
  await withFetch(f.impl, async () => {
    const got = (await (await admin(d.db, "GET")).json()) as { rules: Rules; source: string; editable: boolean };
    assert.deepEqual([got.rules, got.source, got.editable], [CSP_RULES, "csp", false]);
    const res = await admin(d.db, "POST", { rules: DEFAULT_RULES });
    assert.equal(res.status, 409);
    assert.equal(d.writes.length, 0);
  });
});

test("admin tab while the CSP cannot be asked: read-only, and a save is refused", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(() => new Response("down", { status: 503 }));
  await withFetch(f.impl, async () => {
    const got = (await (await admin(d.db, "GET")).json()) as { source: string; editable: boolean };
    assert.deepEqual([got.source, got.editable], ["funnel", false]);
    assert.equal((await admin(d.db, "POST", { rules: DEFAULT_RULES })).status, 409);
    assert.equal(d.writes.length, 0);
  });
});
