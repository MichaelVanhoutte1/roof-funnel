import { test } from "node:test";
import assert from "node:assert/strict";
import { cspBook, cspBookingSetup, cspBookMessage, cspSlots, CSP_BOOKING_PATHS, dayIn } from "../src/csp-booking.ts";
import worker from "../src/index.ts";
import { signStandardWebhook } from "../src/webhook-signature.ts";
import { ctx, insertLead, plain, realDb, settleAll } from "./csp-push-helpers.ts";

// Made-up values only.
const SECRET = "test-secret-not-real-000000000000";
const HOST = "https://csp-api.startroofrejuvenating.com";
const ORIGIN = "https://funnel.example.test";
const CFG = { origin: HOST, secret: SECRET };
const LEAD = { phone: "+13125550001", email: "lead@example.test", name: "Lead One", ghl_contact_id: "Ghl1", kind: "setter" as const };
const CSP_ON = { CSP_FUNNEL_BOOKING_ENABLED: "true", CSP_LEADS_URL: `${HOST}/webhook/funnel-leads`, FUNNEL_LEADS_SECRET: SECRET };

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

test("config: only the roof CSP host over https with a long secret; off unless the switch is \"true\"", () => {
  assert.deepEqual(cspBookingSetup(CSP_ON), { cfg: { origin: HOST, secret: SECRET } });
  assert.deepEqual(cspBookingSetup({ ...CSP_ON, CSP_FUNNEL_BOOKING_ENABLED: "" }), { off: "off" });
  assert.deepEqual(cspBookingSetup({ ...CSP_ON, CSP_FUNNEL_BOOKING_ENABLED: "1" }), { off: "off" });
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, CSP_LEADS_URL: "https://evil.example/x" })), /not the roof CSP API host/);
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, CSP_LEADS_URL: "http://csp-api.startroofrejuvenating.com/x" })), /not https/);
  assert.match(JSON.stringify(cspBookingSetup({ ...CSP_ON, FUNNEL_LEADS_SECRET: "short" })), /too short/);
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

test("book: the booked call; a refusal names what the visitor can do; a down or odd CSP is an error", async () => {
  const booked = { outcome: "booked", appointment_id: "appt-1", start: "2027-03-05T14:00:00.000Z", end: "2027-03-05T14:15:00.000Z", duration_minutes: 15, meet_code: null, lead_invited: true };
  const ok = await cspBook(CFG, LEAD, "2027-03-05T14:00:00.000Z", fakeCsp({ [CSP_BOOKING_PATHS.book]: { body: booked } }).impl);
  assert.deepEqual(ok, { ok: true, appointment: { id: "appt-1", start: booked.start, end: booked.end, minutes: 15, meetCode: null } });
  for (const outcome of ["slot_taken", "already_booked", "unavailable", "no_contact"]) {
    const r = await cspBook(CFG, LEAD, booked.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { body: { outcome } } }).impl);
    assert.deepEqual(r, { ok: false, refusal: outcome, error: outcome });
  }
  assert.deepEqual(await cspBook(CFG, LEAD, booked.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { status: 503, body: {} } }).impl), { ok: false, error: "http_503" });
  assert.deepEqual(await cspBook(CFG, LEAD, booked.start, fakeCsp({ [CSP_BOOKING_PATHS.book]: { body: { outcome: "booked" } } }).impl), { ok: false, error: "bad_response" });
  assert.deepEqual(cspBookMessage({ refusal: "slot_taken" }).status, 409);
  assert.deepEqual(cspBookMessage({ refusal: "already_booked" }).status, 409);
  assert.deepEqual(cspBookMessage({}).status, 502);
});

/** The Worker end to end over a real (SQLite) D1 and the fake CSP; GHL is never configured, so never called. */
function wired(answers: Parameters<typeof fakeCsp>[0], extra: Record<string, string> = {}) {
  const { db, d1 } = realDb();
  const csp = fakeCsp(answers);
  const env = { DB: d1, ALLOWED_ORIGINS: ORIGIN, ALLOWED_COUNTRIES: "US", ...CSP_ON, ...extra };
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    if (String(u).startsWith(`${HOST}/webhook/funnel/booking/`)) return csp.impl(u, init);
    if (String(u).startsWith(`${HOST}/webhook/funnel-leads`)) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    throw new Error(`unexpected fetch ${String(u)}`);
  }) as typeof fetch;
  return { db, env, csp, restore: () => { globalThis.fetch = real; } };
}
const req = (method: string, path: string, body?: unknown) => new Request(`https://api.example.test${path}`, {
  method,
  headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.7" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test("POST /slots in CSP mode: the stored calendar lead (with its GHL id) asks the CSP; GET /slots asks for a reload", async () => {
  const w = wired({ [CSP_BOOKING_PATHS.slots]: { body: { outcome: "ok", calendar_key: "setter", duration_minutes: 15, slots: ["2099-03-05T14:00:00.000Z"] } } });
  try {
    insertLead(w.db, 1, { route: "calendar", email: "lead@example.test", ghl_contact_id: "Ghl1" });
    const res = await worker.fetch!(req("POST", "/slots", { phone: "(312) 555-0001", start: "2099-03-01", end: "2099-03-31", tz: "America/New_York" }) as never, w.env as never, ctx().ctx);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, configured: true, tz: "America/New_York", dates: { "2099-03-05": ["2099-03-05T14:00:00.000Z"] } });
    assert.deepEqual(
      { phone: w.csp.calls[0].body.phone, ghl: w.csp.calls[0].body.ghl_contact_id, kind: w.csp.calls[0].body.kind },
      { phone: "+13125550001", ghl: "Ghl1", kind: "setter" },
    );
    const old = await worker.fetch!(req("GET", "/slots?start=2099-03-01&end=2099-03-31&tz=America/New_York") as never, w.env as never, ctx().ctx);
    assert.equal(old.status, 409);
    const stranger = await worker.fetch!(req("POST", "/slots", { phone: "3125559999", start: "2099-03-01", end: "2099-03-31" }) as never, w.env as never, ctx().ctx);
    assert.equal(stranger.status, 400);
    assert.equal(w.csp.calls.length, 1);
  } finally { w.restore(); }
});

test("POST /slots with CSP booking off answers as GET /slots always did (no CSP call)", async () => {
  const w = wired({}, { CSP_FUNNEL_BOOKING_ENABLED: "false" });
  try {
    const res = await worker.fetch!(req("POST", "/slots", { phone: "3125550001", start: "2099-03-01", end: "2099-03-31" }) as never, w.env as never, ctx().ctx);
    assert.deepEqual(await res.json(), { ok: true, configured: false, dates: {} });
    assert.equal(w.csp.calls.length, 0);
  } finally { w.restore(); }
});

test("POST /book in CSP mode: the CSP books, the lead row records it in the setter columns", async () => {
  const w = wired({
    [CSP_BOOKING_PATHS.book]: {
      body: { outcome: "booked", appointment_id: "6f1d2c3b-0000-4000-8000-000000000001", start: "2099-03-05T14:00:00.000Z", end: "2099-03-05T14:15:00.000Z", duration_minutes: 15, meet_code: null, lead_invited: true },
    },
  });
  try {
    insertLead(w.db, 1, { route: "calendar", email: "lead@example.test", ghl_contact_id: "Ghl1" });
    const c = ctx();
    const res = await worker.fetch!(req("POST", "/book", { phone: "3125550001", start: "2099-03-05T14:00:00.000Z", tz: "America/New_York" }) as never, w.env as never, c.ctx);
    await settleAll(c.waits);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; appointment: Record<string, unknown> };
    assert.deepEqual(body.appointment, {
      id: "6f1d2c3b-0000-4000-8000-000000000001", start: "2099-03-05T14:00:00.000Z", end: "2099-03-05T14:15:00.000Z",
      tz: "America/New_York", title: "Dealer Strategy Session", minutes: 15,
    });
    assert.deepEqual(w.csp.calls[0].body.start_at, "2099-03-05T14:00:00.000Z");
    const row = plain(w.db.prepare("SELECT appointment_id, appointment_start, appointment_end, ghl_contact_id, closer_appointment_id, booked_at FROM leads").get());
    assert.deepEqual(
      [row.appointment_id, row.appointment_start, row.appointment_end, row.ghl_contact_id, row.closer_appointment_id, !!row.booked_at],
      ["6f1d2c3b-0000-4000-8000-000000000001", "2099-03-05T14:00:00.000Z", "2099-03-05T14:15:00.000Z", "Ghl1", null, true],
    );
  } finally { w.restore(); }
});

test("POST /book in CSP mode: a closer calendar fills the closer columns with the Meet code; a refusal books nothing", async () => {
  const w = wired(
    {
      [CSP_BOOKING_PATHS.book]: {
        body: { outcome: "booked", appointment_id: "appt-closer", start: "2099-03-05T18:00:00.000Z", end: "2099-03-05T19:00:00.000Z", duration_minutes: 60, meet_code: "abc-defg-hij", lead_invited: true },
      },
    },
    { GHL_CALENDAR_ID: "SetterCal1", GHL_BOOKING_CALENDAR_ID: "CloserCal1" },
  );
  try {
    insertLead(w.db, 1, { route: "calendar", ghl_contact_id: "Ghl1" });
    const c = ctx();
    const res = await worker.fetch!(req("POST", "/book", { phone: "3125550001", start: "2099-03-05T18:00:00.000Z" }) as never, w.env as never, c.ctx);
    await settleAll(c.waits);
    assert.equal(res.status, 200);
    assert.equal(w.csp.calls[0].body.kind, "closer");
    const row = plain(w.db.prepare("SELECT closer_appointment_id, closer_start, closer_status, closer_meet_code, appointment_id FROM leads").get());
    assert.deepEqual(row, { closer_appointment_id: "appt-closer", closer_start: "2099-03-05T18:00:00.000Z", closer_status: "confirmed", closer_meet_code: "abc-defg-hij", appointment_id: null });
  } finally { w.restore(); }

  const taken = wired({ [CSP_BOOKING_PATHS.book]: { body: { outcome: "slot_taken" } } });
  try {
    insertLead(taken.db, 1, { route: "calendar", ghl_contact_id: "Ghl1" });
    const res = await worker.fetch!(req("POST", "/book", { phone: "3125550001", start: "2099-03-05T14:00:00.000Z" }) as never, taken.env as never, ctx().ctx);
    assert.equal(res.status, 409);
    assert.match(String(((await res.json()) as { error: string }).error), /just taken/);
    assert.equal(plain(taken.db.prepare("SELECT appointment_id FROM leads").get()).appointment_id, null);
  } finally { taken.restore(); }
});
