import { test } from "node:test";
import assert from "node:assert/strict";
import { BOOKING_TOKEN_TTL_MS, mintBookingToken, verifyBookingToken } from "../src/booking-token.ts";
import { cspBook, cspBookingSetup, cspBookMessage, cspSlots, CSP_BOOKING_PATHS, dayIn } from "../src/csp-booking.ts";
import worker from "../src/index.ts";
import { signStandardWebhook } from "../src/webhook-signature.ts";
import { ctx, insertLead, plain, realDb, settleAll } from "./csp-push-helpers.ts";

// Made-up values only.
const SECRET = "test-secret-not-real-000000000000";
const TOKEN_SECRET = "token-secret-not-real-11111111111111";
const HOST = "https://csp-api.startroofrejuvenating.com";
const GHL = "https://services.leadconnectorhq.com";
const ORIGIN = "https://funnel.example.test";
const CFG = { origin: HOST, secret: SECRET, tokenSecret: TOKEN_SECRET };
const LEAD = { phone: "+13125550001", email: "lead@example.test", name: "Lead One", ghl_contact_id: "Ghl1", kind: "setter" as const };
const CSP_ON = {
  CSP_FUNNEL_BOOKING_ENABLED: "true", CSP_LEADS_URL: `${HOST}/webhook/funnel-leads`, FUNNEL_LEADS_SECRET: SECRET,
  BOOKING_TOKEN_SECRET: TOKEN_SECRET,
};
const BOOKED = { outcome: "booked", appointment_id: "6f1d2c3b-0000-4000-8000-000000000001", start: "2099-03-05T14:00:00.000Z", end: "2099-03-05T14:15:00.000Z", duration_minutes: 15, meet_code: null, lead_invited: true };

type Call = { url: string; init: RequestInit; body: Record<string, unknown> };
/** A CSP that answers each booking path with `answers[path]` (a status and a JSON body). */
function fakeCsp(answers: Partial<Record<string, { status?: number; body: unknown }>>) {
  const calls: Call[] = [];
  const impl = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    calls.push({ url, init: init ?? {}, body: JSON.parse(String(init?.body ?? "{}")) });
    const a = answers[new URL(url).pathname];
    if (!a) throw new Error(`unexpected fetch ${url}`);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

test("config: the roof CSP host over https, a long funnel secret and its OWN long token secret; off unless \"true\"", () => {
  assert.deepEqual(cspBookingSetup(CSP_ON), { cfg: CFG });
  assert.deepEqual(cspBookingSetup({ ...CSP_ON, CSP_FUNNEL_BOOKING_ENABLED: "" }), { off: "off" });
  assert.deepEqual(cspBookingSetup({ ...CSP_ON, CSP_FUNNEL_BOOKING_ENABLED: "1" }), { off: "off" });
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, CSP_LEADS_URL: "https://evil.example/x" })), /not the roof CSP API host/);
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, CSP_LEADS_URL: "http://csp-api.startroofrejuvenating.com/x" })), /not https/);
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, FUNNEL_LEADS_SECRET: "short" })), /too short/);
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, BOOKING_TOKEN_SECRET: "" })), /BOOKING_TOKEN_SECRET missing or too short/);
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, BOOKING_TOKEN_SECRET: SECRET })), /must differ/);
});

test("booking token: bound to the lead, 2 hours, refused when expired, altered, malformed or signed with another key", async () => {
  const now = Date.parse("2099-03-05T12:00:00Z");
  const t = await mintBookingToken(TOKEN_SECRET, 42, now);
  assert.equal(await verifyBookingToken(TOKEN_SECRET, t, now), 42);
  assert.equal(await verifyBookingToken(TOKEN_SECRET, t, now + BOOKING_TOKEN_TTL_MS - 1000), 42);
  assert.equal(await verifyBookingToken(TOKEN_SECRET, t, now + BOOKING_TOKEN_TTL_MS + 1000), null);
  assert.equal(await verifyBookingToken(`${TOKEN_SECRET}x`, t, now), null);
  assert.equal(await verifyBookingToken(TOKEN_SECRET, t.replace("v1.42.", "v1.43."), now), null);
  for (const bad of [undefined, null, 42, "", "v1.42", `${t}x`, t.toUpperCase()]) assert.equal(await verifyBookingToken(TOKEN_SECRET, bad, now), null);
});

test("slots: a signed POST of exactly the body the CSP verifies; starts grouped by day in the visitor's zone", async () => {
  const csp = fakeCsp({
    [CSP_BOOKING_PATHS.slots]: {
      body: { outcome: "ok", calendar_key: "setter", duration_minutes: 15, slots: ["2027-03-06T03:30:00.000Z", "2027-03-05T14:00:00.000Z", "junk"] },
    },
  });
  const r = await cspSlots(CFG, LEAD, "2027-03-01T00:00:00.000Z", "2027-03-31T23:59:59.000Z", "America/Chicago", csp.impl);
  // 03:30Z on the 6th is 21:30 on the 5th in Chicago.
  assert.deepEqual(r, { ok: true, minutes: 15, dates: { "2027-03-05": ["2027-03-05T14:00:00.000Z", "2027-03-06T03:30:00.000Z"] } });
  const { url, init, body } = csp.calls[0];
  assert.equal(url, `${HOST}/webhook/funnel/booking/slots`);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.deepEqual(body, { ...LEAD, from: "2027-03-01T00:00:00.000Z", to: "2027-03-31T23:59:59.000Z" });
  const h = init.headers as Record<string, string>;
  assert.equal(h["webhook-signature"], await signStandardWebhook(SECRET, h["webhook-id"], Number(h["webhook-timestamp"]), String(init.body)));
  assert.equal(dayIn("2027-03-06T03:30:00.000Z", "UTC"), "2027-03-06");
});

test("book: the booked call; a refusal names what the visitor can do; already_booked carries the existing call; errors", async () => {
  const ok = await cspBook(CFG, LEAD, BOOKED.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { body: BOOKED } }).impl);
  assert.deepEqual(ok, { ok: true, appointment: { id: BOOKED.appointment_id, start: BOOKED.start, end: BOOKED.end, minutes: 15, meetCode: null } });
  for (const outcome of ["slot_taken", "already_booked", "unavailable", "no_contact"]) {
    const r = await cspBook(CFG, LEAD, BOOKED.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { body: { outcome } } }).impl);
    assert.deepEqual(r, { ok: false, refusal: outcome, error: outcome });
  }
  const again = await cspBook(CFG, LEAD, BOOKED.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { body: { ...BOOKED, outcome: "already_booked" } } }).impl);
  assert.deepEqual(again, { ok: false, refusal: "already_booked", error: "already_booked", existing: { id: BOOKED.appointment_id, start: BOOKED.start, end: BOOKED.end, minutes: 15, meetCode: null } });
  assert.deepEqual(await cspBook(CFG, LEAD, BOOKED.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { status: 503, body: {} } }).impl), { ok: false, error: "http_503" });
  assert.deepEqual(await cspBook(CFG, LEAD, BOOKED.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { body: { outcome: "booked" } } }).impl), { ok: false, error: "bad_response" });
  assert.equal(cspBookMessage({ refusal: "slot_taken" }).status, 409);
  assert.equal(cspBookMessage({ refusal: "already_booked" }).status, 409);
  assert.equal(cspBookMessage({}).status, 502);
});

/** The Worker end to end over a real (SQLite) D1, the fake CSP and a GHL that only counts calls. */
function wired(answers: Parameters<typeof fakeCsp>[0], extra: Record<string, string> = {}) {
  const { db, d1 } = realDb();
  const csp = fakeCsp(answers);
  const ghlCalls: string[] = [];
  const env = { DB: d1, ALLOWED_ORIGINS: ORIGIN, ALLOWED_COUNTRIES: "US", GHL_CONTACT_SYNC: "off", ...CSP_ON, ...extra };
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    if (url.startsWith(`${HOST}/webhook/funnel/booking/`)) return csp.impl(u, init);
    if (url.startsWith(`${HOST}/webhook/funnel-leads`)) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    if (url.startsWith(GHL)) {
      ghlCalls.push(new URL(url).pathname);
      return new Response(JSON.stringify({ contact: { id: "GhlNew" } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { db, env, csp, ghlCalls, restore: () => { globalThis.fetch = real; } };
}
const req = (method: string, path: string, body?: unknown) => new Request(`https://api.example.test${path}`, {
  method,
  headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.7" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const token = (id: number) => mintBookingToken(TOKEN_SECRET, id);
const SLOTS_OK = { [CSP_BOOKING_PATHS.slots]: { body: { outcome: "ok", calendar_key: "setter", duration_minutes: 15, slots: ["2099-03-05T14:00:00.000Z"] } } };

test("POST /lead hands a qualified applicant a booking token only while CSP booking is on", async () => {
  const lead = { name: "Dana Rivers", email: "dana@realmail.com", phone: "(312) 867-2291", city: "Tampa", timeline: "Right away", business_owner: "I own a business", capital: "Yes, I will use financing." };
  for (const on of [true, false]) {
    const w = wired({}, on ? {} : { CSP_FUNNEL_BOOKING_ENABLED: "false" });
    try {
      const c = ctx();
      const res = await worker.fetch!(req("POST", "/lead", lead) as never, w.env as never, c.ctx);
      await settleAll(c.waits);
      const body = (await res.json()) as { route: string; lead_id: number; booking_token?: string };
      assert.equal(body.route, "calendar");
      if (on) assert.equal(await verifyBookingToken(TOKEN_SECRET, body.booking_token), body.lead_id);
      else assert.equal("booking_token" in body, false);
    } finally { w.restore(); }
  }
});

test("POST /slots in CSP mode: the token's lead asks the CSP with its STORED GHL id only (no GHL write on a read)", async () => {
  const w = wired(SLOTS_OK, { GHL_PIT: "pit-not-real", GHL_LOCATION_ID: "Loc1", GHL_CALENDAR_ID: "SetterCal1" });
  try {
    insertLead(w.db, 1, { route: "calendar", email: "lead@example.test", ghl_contact_id: "Ghl1" });
    insertLead(w.db, 2, { route: "calendar", email: "not an email" });
    const res = await worker.fetch!(req("POST", "/slots", { booking_token: await token(1), start: "2099-03-01", end: "2099-03-31", tz: "America/New_York" }) as never, w.env as never, ctx().ctx);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, configured: true, tz: "America/New_York", dates: { "2099-03-05": ["2099-03-05T14:00:00.000Z"] } });
    const b0 = w.csp.calls[0].body;
    assert.deepEqual([b0.phone, b0.ghl_contact_id, b0.kind, b0.email], ["+13125550001", "Ghl1", "setter", "lead@example.test"]);
    await worker.fetch!(req("POST", "/slots", { booking_token: await token(2), start: "2099-03-01", end: "2099-03-31" }) as never, w.env as never, ctx().ctx);
    const b1 = w.csp.calls[1].body;
    assert.deepEqual([b1.ghl_contact_id, b1.email], [null, null]);
    assert.deepEqual(w.ghlCalls, []);
  } finally { w.restore(); }
});

test("POST /slots in CSP mode: a lead with a live call gets the already-booked words, never its time", async () => {
  const w = wired({ [CSP_BOOKING_PATHS.slots]: { body: { outcome: "already_booked" } } });
  try {
    insertLead(w.db, 1, { route: "calendar", ghl_contact_id: "Ghl1" });
    const res = await worker.fetch!(req("POST", "/slots", { booking_token: await token(1), start: "2099-03-01", end: "2099-03-31" }) as never, w.env as never, ctx().ctx);
    assert.deepEqual([res.status, await res.json()], [409, { ok: false, error: "You already have a call booked. Check your email for the invite." }]);
  } finally { w.restore(); }
});

test("CSP mode has no applicant oracle: no token, a forged or expired one, or a lead not on the calendar read the same", async () => {
  const w = wired(SLOTS_OK);
  try {
    insertLead(w.db, 1, { route: "calendar", ghl_contact_id: "Ghl1" });
    insertLead(w.db, 2, { route: "dq", ghl_contact_id: "Ghl2" });
    const expired = await mintBookingToken(TOKEN_SECRET, 1, Date.now() - BOOKING_TOKEN_TTL_MS - 60_000);
    const answers: string[] = [];
    for (const t of [undefined, "v1.1.9999999999.forged", expired, await mintBookingToken("another-key-not-real-22222222222222", 1), await token(2), await token(99)]) {
      for (const [path, extra] of [["/slots", { start: "2099-03-01", end: "2099-03-31" }], ["/book", { phone: "3125550001", start: "2099-03-05T14:00:00.000Z" }]] as const) {
        const res = await worker.fetch!(req("POST", path, { ...extra, booking_token: t }) as never, w.env as never, ctx().ctx);
        answers.push(`${res.status} ${await res.text()}`);
      }
    }
    assert.deepEqual(new Set(answers), new Set(['400 {"ok":false,"error":"Please complete the application first."}']));
    assert.equal(w.csp.calls.length, 0);
    const old = await worker.fetch!(req("GET", "/slots?start=2099-03-01&end=2099-03-31") as never, w.env as never, ctx().ctx);
    assert.equal(old.status, 409);
  } finally { w.restore(); }
});

test("CSP booking off: POST /slots answers as GET /slots; GET /slots checks the GHL config before the range (unchanged)", async () => {
  const w = wired({}, { CSP_FUNNEL_BOOKING_ENABLED: "false" });
  try {
    const post = await worker.fetch!(req("POST", "/slots", { start: "2099-03-01", end: "2099-03-31" }) as never, w.env as never, ctx().ctx);
    assert.deepEqual(await post.json(), { ok: true, configured: false, dates: {} });
    const get = await worker.fetch!(req("GET", "/slots?start=bad&end=bad") as never, w.env as never, ctx().ctx);
    assert.deepEqual([get.status, await get.json()], [200, { ok: true, configured: false, dates: {} }]);
    assert.equal(w.csp.calls.length, 0);
  } finally { w.restore(); }
});

test("POST /book in CSP mode: the token's lead is booked, the GHL contact made only here, the setter columns recorded", async () => {
  const w = wired({ [CSP_BOOKING_PATHS.book]: { body: BOOKED } }, { GHL_PIT: "pit-not-real", GHL_LOCATION_ID: "Loc1", GHL_CALENDAR_ID: "SetterCal1" });
  try {
    insertLead(w.db, 1, { route: "calendar", email: "lead@example.test" });
    const c = ctx();
    const res = await worker.fetch!(req("POST", "/book", { phone: "3125550001", booking_token: await token(1), start: BOOKED.start, tz: "America/New_York" }) as never, w.env as never, c.ctx);
    await settleAll(c.waits);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { appointment: Record<string, unknown> };
    assert.deepEqual(body.appointment, { id: BOOKED.appointment_id, start: BOOKED.start, end: BOOKED.end, tz: "America/New_York", title: "Dealer Strategy Session", minutes: 15 });
    assert.equal(w.ghlCalls.at(-1), "/contacts/upsert"); // after its custom-field lookups
    assert.equal(w.csp.calls[0].body.ghl_contact_id, "GhlNew");
    const row = plain(w.db.prepare("SELECT appointment_id, appointment_start, appointment_end, ghl_contact_id, closer_appointment_id, booked_at FROM leads").get());
    assert.deepEqual(
      [row.appointment_id, row.appointment_start, row.appointment_end, row.ghl_contact_id, row.closer_appointment_id, !!row.booked_at],
      [BOOKED.appointment_id, BOOKED.start, BOOKED.end, "GhlNew", null, true],
    );
  } finally { w.restore(); }
});

test("POST /book in CSP mode: already_booked with the call records it on the row but never shows the visitor its time", async () => {
  const w = wired({ [CSP_BOOKING_PATHS.book]: { body: { ...BOOKED, outcome: "already_booked" } } });
  try {
    insertLead(w.db, 1, { route: "calendar", ghl_contact_id: "Ghl1" });
    const c = ctx();
    const res = await worker.fetch!(req("POST", "/book", { phone: "3125550001", booking_token: await token(1), start: "2099-03-06T14:00:00.000Z" }) as never, w.env as never, c.ctx);
    await settleAll(c.waits);
    const text = await res.text();
    assert.deepEqual([res.status, JSON.parse(text)], [409, { ok: false, error: "You already have a call booked. Check your email for the invite." }]);
    assert.ok(!text.includes("2099-03-05") && !text.includes(BOOKED.appointment_id), "no time, no id, no host");
    assert.equal(plain(w.db.prepare("SELECT appointment_id FROM leads").get()).appointment_id, BOOKED.appointment_id);
  } finally { w.restore(); }
});

test("POST /book in CSP mode: a closer calendar fills the closer columns with the Meet code; a refusal books nothing", async () => {
  const w = wired(
    { [CSP_BOOKING_PATHS.book]: { body: { ...BOOKED, appointment_id: "appt-closer", start: "2099-03-05T18:00:00.000Z", end: "2099-03-05T19:00:00.000Z", duration_minutes: 60, meet_code: "abc-defg-hij" } } },
    { GHL_CALENDAR_ID: "SetterCal1", GHL_BOOKING_CALENDAR_ID: "CloserCal1" },
  );
  try {
    insertLead(w.db, 1, { route: "calendar", ghl_contact_id: "Ghl1" });
    const c = ctx();
    const res = await worker.fetch!(req("POST", "/book", { phone: "3125550001", booking_token: await token(1), start: "2099-03-05T18:00:00.000Z" }) as never, w.env as never, c.ctx);
    await settleAll(c.waits);
    assert.equal(res.status, 200);
    assert.equal(w.csp.calls[0].body.kind, "closer");
    const row = plain(w.db.prepare("SELECT closer_appointment_id, closer_start, closer_status, closer_meet_code, appointment_id FROM leads").get());
    assert.deepEqual(row, { closer_appointment_id: "appt-closer", closer_start: "2099-03-05T18:00:00.000Z", closer_status: "confirmed", closer_meet_code: "abc-defg-hij", appointment_id: null });
  } finally { w.restore(); }

  const taken = wired({ [CSP_BOOKING_PATHS.book]: { body: { outcome: "slot_taken" } } });
  try {
    insertLead(taken.db, 1, { route: "calendar", ghl_contact_id: "Ghl1" });
    const res = await worker.fetch!(req("POST", "/book", { phone: "3125550001", booking_token: await token(1), start: BOOKED.start }) as never, taken.env as never, ctx().ctx);
    assert.equal(res.status, 409);
    assert.match(String(((await res.json()) as { error: string }).error), /just taken/);
    assert.equal(plain(taken.db.prepare("SELECT appointment_id FROM leads").get()).appointment_id, null);
  } finally { taken.restore(); }
});
