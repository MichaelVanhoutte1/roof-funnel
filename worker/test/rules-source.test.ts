import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { handleAdmin } from "../src/admin.ts";
import { DEFAULT_RULES, normalizeRules, type Rules } from "../src/rules.ts";
import { cspRulesSetup, CSP_RULES_PATH, loadRules, resetRulesCache, syncRulesFromCsp } from "../src/rules-source.ts";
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
  let writes = 0;
  let reads = 0;
  let value = stored === null || stored === "throw" ? null : JSON.stringify(stored);
  const db = {
    prepare() {
      return {
        async first() {
          reads++;
          if (stored === "throw") throw new Error("D1 down");
          return value ? { value } : null;
        },
        bind(v: string) {
          return { async run() { writes++; value = v; return { success: true }; } };
        },
      };
    },
  } as unknown as D1Database;
  return { db, writes: () => writes, reads: () => reads, current: () => (value ? JSON.parse(value) : null) };
}

type Call = { url: string; init: RequestInit };
/** A fetch that answers `rules.get` with `answer` (a Response factory; it may throw). */
function fakeFetch(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return answer();
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const down = () => new Response("down", { status: 503 });

/** Stub the global fetch, so no test ever reaches the network. */
async function withFetch<T>(impl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

beforeEach(() => resetRulesCache());
afterEach(() => resetRulesCache());

// ---- routing reads D1 only ----

test("routing reads only the D1 copy and never calls the CSP, whatever the switch", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES }));
  await withFetch(f.impl, async () => {
    assert.deepEqual(await loadRules({ DB: d.db }), D1_RULES);
  });
  assert.equal(f.calls.length, 0);
});

test("routing: nothing stored → the defaults; a D1 failure → the defaults, not cached", async () => {
  assert.deepEqual(await loadRules({ DB: fakeDb(null).db }), DEFAULT_RULES);
  resetRulesCache();
  const broken = fakeDb("throw");
  assert.deepEqual(await loadRules({ DB: broken.db }), DEFAULT_RULES);
  await loadRules({ DB: broken.db });
  assert.equal(broken.reads(), 2);
});

// ---- the sync (cron, and the /admin/ tab) ----

test("config: only the roof CSP host over https, with a long enough secret; misconfiguration is named", () => {
  const setup = (over: Record<string, string>) => cspRulesSetup({ DB: null as never, ...ON, ...over });
  assert.deepEqual(setup({}), { cfg: { url: `${HOST}${CSP_RULES_PATH}`, secret: SECRET } });
  assert.deepEqual(setup({ CSP_RULES_ENABLED: "false" }), { off: "off" });
  assert.match(JSON.stringify(setup({ CSP_LEADS_URL: "https://evil.example/webhook/funnel-leads" })), /not the roof CSP API host/);
  assert.match(JSON.stringify(setup({ CSP_LEADS_URL: "http://csp-api.startroofrejuvenating.com/x" })), /not https/);
  assert.match(JSON.stringify(setup({ FUNNEL_LEADS_SECRET: "short" })), /too short/);
  assert.match(JSON.stringify(setup({ CSP_LEADS_URL: "" })), /missing or not a URL/);
});

test("sync off: does nothing", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES }));
  assert.deepEqual(await syncRulesFromCsp({ DB: d.db, ...ON, CSP_RULES_ENABLED: "" }, f.impl), { status: "off" });
  assert.equal(f.calls.length, 0);
  assert.equal(d.writes(), 0);
});

test("sync: the CSP's rules are copied into D1 (and in force at once); a second run writes nothing", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES, version: 3, updated_at: "2026-11-29T00:00:00Z" }));
  await loadRules({ DB: d.db }); // warm the cache with the old copy
  assert.deepEqual(await syncRulesFromCsp({ DB: d.db, ...ON }, f.impl), { status: "copied" });
  assert.deepEqual(d.current(), CSP_RULES);
  assert.deepEqual(await loadRules({ DB: d.db }), CSP_RULES);
  assert.deepEqual(await syncRulesFromCsp({ DB: d.db, ...ON }, f.impl), { status: "unchanged" });
  assert.equal(d.writes(), 1);
});

test("sync: the request is a signed POST of exactly the body the CSP verifies", async () => {
  const f = fakeFetch(ok({ rules: null }));
  await syncRulesFromCsp({ DB: fakeDb(null).db, ...ON }, f.impl);
  const { url, init } = f.calls[0];
  assert.equal(url, `${HOST}/webhook/funnel/rules`);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  const h = init.headers as Record<string, string>;
  assert.equal(h["webhook-signature"], await signStandardWebhook(SECRET, h["webhook-id"], Number(h["webhook-timestamp"]), String(init.body)));
});

test("sync: the CSP holds no rules yet → the D1 copy is left alone (shipping before the copy changes nothing)", async () => {
  const d = fakeDb(D1_RULES);
  assert.deepEqual(await syncRulesFromCsp({ DB: d.db, ...ON }, fakeFetch(ok({ rules: null })).impl), { status: "csp_empty" });
  assert.equal(d.writes(), 0);
  assert.deepEqual(await loadRules({ DB: d.db }), D1_RULES);
});

test("sync: CSP down, refused or a bad body → the D1 copy is left alone, never the defaults", async () => {
  const d = fakeDb(D1_RULES);
  const answers: Array<() => Response> = [
    down,
    () => new Response("no", { status: 401 }),
    () => { throw new Error("timeout"); },
    ok({}), ok({ rules: "x" }), ok({ rules: [1] }),
    () => new Response("not json", { status: 200 }),
  ];
  for (const a of answers) {
    const r = await syncRulesFromCsp({ DB: d.db, ...ON }, fakeFetch(a).impl);
    assert.equal(r.status, "unreachable");
  }
  assert.equal(d.writes(), 0);
  assert.deepEqual(await loadRules({ DB: d.db }), D1_RULES);
});

test("sync misconfigured: named, nothing asked or written", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES }));
  const r = await syncRulesFromCsp({ DB: d.db, ...ON, FUNNEL_LEADS_SECRET: "" }, f.impl);
  assert.deepEqual(r, { status: "misconfigured", error: "config: FUNNEL_LEADS_SECRET missing" });
  assert.equal(f.calls.length + d.writes(), 0);
});

// ---- the funnel's /admin/ Rules tab ----

const json = (data: unknown, status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
const TOKEN = "t".repeat(40);
function admin(db: D1Database, method: "GET" | "POST", body?: unknown, env: Record<string, string> = ON) {
  const req = new Request("https://api.example/admin/rules", {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handleAdmin(req, { DB: db, ADMIN_TOKEN: TOKEN, ...env } as never, "/admin/rules", {}, json);
}
type Tab = { rules: Rules; source: string; editable: boolean; notice: string | null };

test("admin tab while the CSP holds no rules: the D1 copy, editable, and a save is in force at once", async () => {
  const d = fakeDb(D1_RULES);
  await withFetch(fakeFetch(ok({ rules: null })).impl, async () => {
    const got = (await (await admin(d.db, "GET")).json()) as Tab;
    assert.deepEqual([got.rules, got.source, got.editable], [D1_RULES, "funnel", true]);
    assert.equal((await admin(d.db, "POST", { rules: CSP_RULES })).status, 200);
    assert.deepEqual(d.current(), CSP_RULES);
    assert.deepEqual(await loadRules({ DB: d.db }), CSP_RULES);
  });
});

test("admin tab with the switch off: editable as before, the CSP never asked", async () => {
  const d = fakeDb(D1_RULES);
  const f = fakeFetch(ok({ rules: CSP_RULES }));
  await withFetch(f.impl, async () => {
    const got = (await (await admin(d.db, "GET", undefined, {})).json()) as Tab;
    assert.deepEqual([got.source, got.editable], ["funnel", true]);
  });
  assert.equal(f.calls.length, 0);
});

test("admin tab once the CSP holds rules: shows them (copied into D1), read-only, and refuses a save", async () => {
  const d = fakeDb(D1_RULES);
  await withFetch(fakeFetch(ok({ rules: CSP_RULES })).impl, async () => {
    const got = (await (await admin(d.db, "GET")).json()) as Tab;
    assert.deepEqual([got.rules, got.source, got.editable], [CSP_RULES, "csp", false]);
    const res = await admin(d.db, "POST", { rules: DEFAULT_RULES });
    assert.equal(res.status, 409);
    assert.deepEqual(d.current(), CSP_RULES);
  });
});

test("admin tab while the CSP cannot be asked: read-only with the reason, and a save is refused", async () => {
  const d = fakeDb(D1_RULES);
  await withFetch(fakeFetch(down).impl, async () => {
    const got = (await (await admin(d.db, "GET")).json()) as Tab;
    assert.deepEqual([got.rules, got.source, got.editable], [D1_RULES, "funnel", false]);
    assert.match(String(got.notice), /http_503/);
    assert.equal((await admin(d.db, "POST", { rules: DEFAULT_RULES })).status, 409);
    assert.equal(d.writes(), 0);
  });
});
