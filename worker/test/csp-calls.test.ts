/**
 * Calls booked in the roof CSP, through the real outcome sync over a SQLite D1, a fake GHL, CSP and Google. GHL always
 * holds an OLDER appointment of the same contact: what used to take the CSP call's place on the lead row.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { recordBooking } from "../src/booking.ts";
import { runOutcomeSync } from "../src/outcomes.ts";
import { signStandardWebhook } from "../src/webhook-signature.ts";
import { ctx, insertLead, plain, realDb, SECRET, URL_ } from "./csp-push-helpers.ts";

const CSP_SETTER = "6f1d2c3b-0000-4000-8000-000000000001";
const CSP_CLOSER = "6f1d2c3b-0000-4000-8000-000000000002";
const CALLS = "/webhook/funnel/booking/calls";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const at = (ms: number) => new Date(Math.round((Date.now() + ms) / 60_000) * 60_000).toISOString();

type State = { appointment_id: string; status: string | null; start: string; end: string; duration_minutes: number; meet_code: string | null; host_email: string | null };
const state = (id: string, start: string, over: Partial<State> = {}): State => ({
  appointment_id: id, status: "confirmed", start, end: new Date(Date.parse(start) + 15 * 60_000).toISOString(), duration_minutes: 15, meet_code: null, host_email: null, ...over,
});

type Opts = {
  ghlSetter?: unknown[]; ghlCloser?: unknown[];
  /** What the CSP answers on the calls route; a number = that HTTP status. */
  csp?: State[] | number;
  /** Runs while the CSP request is on its way. */
  meanwhile?: () => void;
  env?: Record<string, string>;
};

/** One outcome sync. `asked` = the ids each CSP request named; `readAs` = the accounts Google Meet was read as. */
async function sync(d1: D1Database, o: Opts) {
  const asked: string[][] = [], readAs: string[] = [];
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(u));
    if (url.hostname === "csp-api.startroofrejuvenating.com" && url.pathname === CALLS) {
      const text = String(init?.body), h = init?.headers as Record<string, string>;
      assert.equal(h["webhook-signature"], await signStandardWebhook(SECRET, h["webhook-id"], Number(h["webhook-timestamp"]), text));
      asked.push((JSON.parse(text) as { ids: string[] }).ids);
      o.meanwhile?.();
      return typeof o.csp === "number" ? answer({}, o.csp) : answer({ calls: o.csp ?? [] });
    }
    if (url.hostname === "services.leadconnectorhq.com") {
      if (url.pathname === "/calendars/") return answer({ calendars: [{ id: "SetterCal1", name: "Setter Calendar" }, { id: "CloserCal1", name: "Closer Calendar" }] });
      if (url.pathname === "/calendars/events") return answer({ events: (url.searchParams.get("calendarId") === "SetterCal1" ? o.ghlSetter : o.ghlCloser) ?? [] });
      if (url.pathname.startsWith("/users")) return answer({ users: [{ id: "GhlHost", email: "Ghl.Host@example.test", name: "Ghl Host" }] });
      return answer({});
    }
    if (url.hostname === "oauth2.googleapis.com") {
      const jwt = (init?.body as URLSearchParams).get("assertion") ?? "";
      readAs.push((JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()) as { sub: string }).sub);
      return answer({ access_token: "token-not-real" });
    }
    if (url.hostname === "meet.googleapis.com") {
      if (url.pathname.endsWith("/participants")) {
        const p = (name: string) => ({ signedinUser: { user: name, displayName: name }, earliestStartTime: at(-2 * HOUR), latestEndTime: at(-1 * HOUR) });
        return answer({ participants: [p("Host"), p("Lead")] });
      }
      return answer({ conferenceRecords: [{ name: "conferenceRecords/1", startTime: at(-2 * HOUR) }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    const summary = await runOutcomeSync({
      DB: d1, GHL_PIT: "pit-not-real", GHL_LOCATION_ID: "Loc1", GHL_CALENDAR_ID: "SetterCal1", CSP_LEADS_URL: URL_, FUNNEL_LEADS_SECRET: SECRET, ...o.env,
    });
    return { summary, asked, readAs };
  } finally { globalThis.fetch = real; }
}

const SETTER = "appointment_id, appointment_start, appointment_end, appointment_status, setter_host, appointment_tz";
const CLOSER = "closer_appointment_id, closer_start, closer_status, closer_meet_code, closer_host, closer_attended";
const read = (db: ReturnType<typeof realDb>["db"], columns: string) => plain(db.prepare(`SELECT ${columns} FROM leads WHERE id = 1`).get());
const ghlEvent = (id: string, start: string, over: object = {}) => ({ id, contactId: "Ghl1", appointmentStatus: "confirmed", startTime: start, address: "https://meet.google.com/old-olds-old", assignedUserId: "GhlHost", ...over });

/** A lead who booked a setter call and a closer call in the CSP. */
function cspLead(setterStart: string, closerStart: string, over: Record<string, string | null> = {}) {
  const w = realDb();
  insertLead(w.db, 1, {
    ghl_contact_id: "Ghl1", appointment_tz: "America/Chicago",
    appointment_id: CSP_SETTER, appointment_start: setterStart, appointment_end: state("", setterStart).end,
    closer_appointment_id: CSP_CLOSER, closer_start: closerStart, closer_status: "confirmed", ...over,
  });
  return w;
}

test("overwrite: an older GHL appointment of the same contact never takes a CSP call's place", async () => {
  const start = at(DAY);
  const { db, d1 } = cspLead(start, start);
  const before = [read(db, SETTER), read(db, CLOSER)];
  // The CSP is down, so nothing can put a lost id back.
  const { summary } = await sync(d1, { csp: 503, ghlSetter: [ghlEvent("GhlOldSetter00000001", at(-3 * DAY))], ghlCloser: [ghlEvent("GhlOldCloser00000001", at(-3 * DAY))] });
  assert.deepEqual([read(db, SETTER), read(db, CLOSER)], before);
  assert.deepEqual(summary.closerAppointments, { events: 2, updated: 0 });
  assert.match(JSON.stringify(summary.cspCalls), /http_503/);
});

test("overwrite: only the CSP call is kept; the same lead's GHL call of the other kind is still refreshed", async () => {
  const start = at(DAY), ghlStart = at(2 * DAY);
  const { db, d1 } = cspLead(start, start, { closer_appointment_id: null, closer_start: null, closer_status: null });
  await sync(d1, { csp: [state(CSP_SETTER, start)], ghlSetter: [ghlEvent("GhlOldSetter00000001", at(-DAY))], ghlCloser: [ghlEvent("GhlCloser00000000001", ghlStart)] });
  assert.equal(read(db, SETTER).appointment_id, CSP_SETTER);
  const row = read(db, CLOSER);
  assert.deepEqual([row.closer_appointment_id, row.closer_start, row.closer_host], ["GhlCloser00000000001", ghlStart, "ghl.host@example.test"]);
});

test("rebooked in GHL: a call cancelled or missed in the CSP gives way to a live GHL call that starts later", async () => {
  const start = at(-DAY), later = at(DAY);
  for (const status of ["cancelled", "noshow"]) {
    const { db, d1 } = cspLead(start, start);
    await sync(d1, {
      csp: [state(CSP_SETTER, start, { status }), state(CSP_CLOSER, start, { status })],
      ghlSetter: [ghlEvent("GhlNewSetter00000001", later)], ghlCloser: [ghlEvent("GhlNewCloser00000001", later)],
    });
    const s = read(db, SETTER), c = read(db, CLOSER);
    assert.deepEqual([s.appointment_id, s.appointment_start, s.appointment_status], ["GhlNewSetter00000001", later, "confirmed"]);
    assert.deepEqual([c.closer_appointment_id, c.closer_start, c.closer_status], ["GhlNewCloser00000001", later, "confirmed"]);
  }
});

test("rebooked in GHL: anything less keeps the CSP call", async () => {
  const start = at(-DAY), later = at(DAY);
  const noMs = start.replace(".000Z", "Z");
  // [why, the CSP call's stored status and start, the GHL call]
  const cases: Array<[string, string | null, string | null, object]> = [
    ["the CSP call is on", "confirmed", start, ghlEvent("GhlCall0000000000001", later)],
    ["the CSP call was held", "showed", start, ghlEvent("GhlCall0000000000001", later)],
    ["the CSP call's status is not known", null, start, ghlEvent("GhlCall0000000000001", later)],
    ["the CSP call's time is not known", "cancelled", null, ghlEvent("GhlCall0000000000001", later)],
    ["the GHL call is older", "cancelled", start, ghlEvent("GhlCall0000000000001", at(-2 * DAY))],
    ["the GHL call is at the same time", "cancelled", start, ghlEvent("GhlCall0000000000001", start)],
    ["the GHL call is at the same time, stored in another format", "cancelled", start.replace(".000Z", "+00:00"), ghlEvent("GhlCall0000000000001", noMs)],
    ...["cancelled", "noshow", "invalid"].map((s): [string, string, string, object] => [`the GHL call is ${s} too`, "cancelled", start, ghlEvent("GhlCall0000000000001", later, { appointmentStatus: s })]),
  ];
  for (const [why, status, stored, ghl] of cases) {
    const { db, d1 } = cspLead(start, start, { appointment_status: status, closer_status: status, appointment_start: stored, closer_start: stored });
    const before = [read(db, SETTER), read(db, CLOSER)];
    await sync(d1, { csp: 503, ghlSetter: [ghl], ghlCloser: [ghl] });
    assert.deepEqual([read(db, SETTER), read(db, CLOSER)], before, why);
  }
});

test("rebooked in GHL: a call cancelled ahead of its time gives way to any GHL call still to come, never to a past one", async () => {
  const start = at(2 * DAY);
  for (const [ghlStart, taken] of [[start, true], [at(DAY), true], [at(-DAY), false]] as const) {
    const { db, d1 } = cspLead(start, start);
    await sync(d1, {
      csp: [state(CSP_SETTER, start, { status: "cancelled" }), state(CSP_CLOSER, start, { status: "cancelled" })],
      ghlSetter: [ghlEvent("GhlNewSetter00000001", ghlStart)], ghlCloser: [ghlEvent("GhlNewCloser00000001", ghlStart)],
    });
    assert.deepEqual(
      [read(db, SETTER).appointment_id, read(db, CLOSER).closer_appointment_id],
      taken ? ["GhlNewSetter00000001", "GhlNewCloser00000001"] : [CSP_SETTER, CSP_CLOSER], ghlStart,
    );
  }
});

test("rebooked in GHL: a missed call moved in the CSP is on again before GHL is heard", async () => {
  const start = at(-DAY), moved = at(2 * DAY);
  const { db, d1 } = cspLead(start, start, { appointment_status: "noshow", closer_status: "noshow" });
  await sync(d1, { csp: [state(CSP_SETTER, moved), state(CSP_CLOSER, moved)], ghlSetter: [ghlEvent("GhlCall0000000000001", at(3 * DAY))], ghlCloser: [ghlEvent("GhlCall0000000000001", at(3 * DAY))] });
  assert.deepEqual([read(db, SETTER).appointment_id, read(db, SETTER).appointment_start], [CSP_SETTER, moved]);
  assert.deepEqual([read(db, CLOSER).closer_appointment_id, read(db, CLOSER).closer_start], [CSP_CLOSER, moved]);
});

test("a new setter call booked in the CSP drops the earlier call's status and host, so GHL cannot write over it; a GHL booking keeps them", async () => {
  const start = at(DAY);
  for (const [meetCode, status, host] of [[null, "confirmed", null], [undefined, "cancelled", "earlier@example.test"]] as const) {
    const { db, d1 } = realDb();
    insertLead(db, 1, { ghl_contact_id: "Ghl1", appointment_id: "GhlOldSetter00000001", appointment_start: at(-DAY), appointment_status: "cancelled", setter_host: "earlier@example.test" });
    const id = meetCode === null ? CSP_SETTER : "GhlNewSetter00000001";
    await recordBooking({ DB: d1 } as never, ctx().ctx, 1, { closer: false, appointmentId: id, startIso: start, endIso: at(DAY + HOUR), tz: "America/Chicago", ghlContactId: "Ghl1", meetCode });
    assert.deepEqual([read(db, SETTER).appointment_status, read(db, SETTER).setter_host], [status, host]);
    if (meetCode === undefined) continue;
    await sync(d1, { csp: 503, ghlSetter: [ghlEvent("GhlLater000000000001", at(3 * DAY))] });
    assert.deepEqual([read(db, SETTER).appointment_id, read(db, SETTER).appointment_start], [CSP_SETTER, start]);
  }
});

test("a call booked while the CSP is being asked is not given the earlier call's time", async () => {
  const start = at(DAY), moved = at(2 * DAY), fresh = at(5 * DAY);
  const { db, d1 } = cspLead(start, start);
  await sync(d1, {
    csp: [state(CSP_SETTER, moved), state(CSP_CLOSER, moved)],
    meanwhile: () => db.prepare("UPDATE leads SET appointment_id = 'new-setter', appointment_start = ?1, closer_appointment_id = 'new-closer', closer_start = ?1").run(fresh),
  });
  assert.deepEqual([read(db, SETTER).appointment_id, read(db, SETTER).appointment_start], ["new-setter", fresh]);
  assert.deepEqual([read(db, CLOSER).closer_appointment_id, read(db, CLOSER).closer_start], ["new-closer", fresh]);
});

test("at most 100 calls in one request, the latest first; more than that is a problem the summary names", async () => {
  const id = (i: number) => `6f1d2c3b-0000-4000-8000-${String(i).padStart(12, "0")}`;
  for (const n of [100, 101]) {
    const { db, d1 } = realDb();
    for (let i = 1; i <= n; i++) insertLead(db, i, { appointment_id: id(i), appointment_start: at(-i * HOUR) }); // 101 is the oldest
    const { asked, summary } = await sync(d1, { csp: [] });
    assert.deepEqual(asked.map((ids) => ids.length), [100]);
    assert.deepEqual([asked[0].includes(id(1)), asked[0].includes(id(100)), asked[0].includes(id(101))], [true, true, false]);
    assert.deepEqual(summary.cspCalls, { calls: 0, updated: 0, ...(n > 100 ? { error: "more than 100 CSP calls; the oldest are not refreshed" } : {}) });
    const stored = JSON.parse(String(plain(db.prepare("SELECT value FROM settings WHERE key = 'sync_status'").get()).value));
    assert.equal(stored.cspCalls.error, (summary.cspCalls as { error?: string }).error, "what /admin/ lists");
  }
});

test("calls that started more than 14 days ago are not asked about", async () => {
  const { db, d1 } = realDb();
  const id = (i: number) => `6f1d2c3b-0000-4000-8000-00000000000${i}`;
  insertLead(db, 1, { appointment_id: id(1), appointment_start: at(-13 * DAY) });
  insertLead(db, 2, { appointment_id: id(2), appointment_start: at(-15 * DAY) });
  insertLead(db, 3, { closer_appointment_id: id(3), closer_start: at(-13 * DAY) });
  insertLead(db, 4, { closer_appointment_id: id(4), closer_start: at(-15 * DAY) });
  const { asked } = await sync(d1, { csp: [] });
  assert.deepEqual(asked.map((ids) => ids.toSorted()), [[id(1), id(3)]]);
});

test("move: the CSP's new time reaches the row; a closer call moved to another time has unknown attendance again", async () => {
  const start = at(-DAY), moved = at(2 * DAY);
  const { db, d1 } = cspLead(start, start, { closer_attended: "no_show" });
  const { asked, summary } = await sync(d1, { csp: [state(CSP_SETTER, moved), state(CSP_CLOSER, moved, { meet_code: "abc-defg-hij" })] });
  assert.deepEqual(asked, [[CSP_SETTER, CSP_CLOSER]]);
  assert.deepEqual(read(db, SETTER), { appointment_id: CSP_SETTER, appointment_start: moved, appointment_end: state("", moved).end, appointment_status: "confirmed", setter_host: null, appointment_tz: "America/Chicago" });
  assert.deepEqual(read(db, CLOSER), { closer_appointment_id: CSP_CLOSER, closer_start: moved, closer_status: "confirmed", closer_meet_code: "abc-defg-hij", closer_host: null, closer_attended: null });
  assert.deepEqual(summary.cspCalls, { calls: 2, updated: 2 });
});

test("cancel: a call cancelled in the CSP reads cancelled on the row", async () => {
  const start = at(DAY);
  const { db, d1 } = cspLead(start, start);
  await sync(d1, { csp: [state(CSP_SETTER, start, { status: "cancelled" }), state(CSP_CLOSER, start, { status: "cancelled" })] });
  assert.deepEqual([read(db, SETTER).appointment_status, read(db, CLOSER).closer_status], ["cancelled", "cancelled"]);
});

test("no-show: a call logged as a no-show in the CSP reads noshow on the row, the word the report counts", async () => {
  const start = at(-DAY);
  const { db, d1 } = cspLead(start, start);
  await sync(d1, { csp: [state(CSP_SETTER, start, { status: "noshow" }), state(CSP_CLOSER, start, { status: "noshow" })] });
  assert.deepEqual([read(db, SETTER).appointment_status, read(db, CLOSER).closer_status], ["noshow", "noshow"]);
});

test("host: the CSP names the host, and the same run reads the call's Meet attendance as that host", async () => {
  const start = at(-2 * HOUR);
  const { db, d1 } = cspLead(start, start, { closer_meet_code: "abc-defg-hij" });
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const { readAs } = await sync(d1, {
    csp: [state(CSP_SETTER, start, { host_email: "setter@example.test" }), state(CSP_CLOSER, start, { host_email: "closer@example.test", meet_code: "abc-defg-hij" })],
    env: { GOOGLE_MEET_SERVICE_ACCOUNT: JSON.stringify({ client_email: "meet@project.iam.gserviceaccount.com", private_key: key }) },
  });
  assert.deepEqual([read(db, SETTER).setter_host, read(db, CLOSER).closer_host], ["setter@example.test", "closer@example.test"]);
  assert.deepEqual(readAs, ["closer@example.test"]);
  assert.equal(read(db, CLOSER).closer_attended, "showed");
});

test("host: a closer call booked in the CSP drops the earlier call's host, a GHL booking keeps it as before", async () => {
  for (const [meetCode, host] of [[null, null], [undefined, "earlier@example.test"]] as const) {
    const { db, d1 } = realDb();
    insertLead(db, 1, { ghl_contact_id: "Ghl1", closer_host: "earlier@example.test" });
    await recordBooking({ DB: d1 } as never, ctx().ctx, 1, { closer: true, appointmentId: CSP_CLOSER, startIso: at(DAY), endIso: at(DAY + HOUR), tz: "America/Chicago", ghlContactId: "Ghl1", meetCode });
    assert.equal(read(db, CLOSER).closer_host, host);
  }
});

test("what the CSP does not say stays: an unknown call, a null host, code or status change nothing; nor is an unchanged row written", async () => {
  const start = at(DAY);
  const { db, d1 } = cspLead(start, start, { appointment_status: "confirmed", setter_host: "setter@example.test", closer_host: "closer@example.test", closer_meet_code: "abc-defg-hij" });
  const stamp = () => read(db, `csp_changed_at, ${SETTER}, ${CLOSER}`);
  const before = stamp();
  for (const csp of [[], [state(CSP_SETTER, start, { status: null }), state(CSP_CLOSER, start, { status: null })], [null, { appointment_id: CSP_SETTER, start: "soon" }] as never]) {
    const { summary } = await sync(d1, { csp });
    assert.equal((summary.cspCalls as { updated: number }).updated, 0);
    assert.deepEqual(stamp(), before);
  }
});

test("switching back to GHL keeps the calls booked meanwhile right: the CSP is still asked about them", async () => {
  const start = at(DAY), moved = at(2 * DAY);
  const { db, d1 } = cspLead(start, start);
  const { asked } = await sync(d1, { csp: [state(CSP_SETTER, moved)], env: { CSP_FUNNEL_BOOKING_ENABLED: "false" }, ghlSetter: [ghlEvent("GhlOldSetter00000001", at(-DAY))] });
  assert.equal(asked.length, 1);
  assert.deepEqual([read(db, SETTER).appointment_id, read(db, SETTER).appointment_start], [CSP_SETTER, moved]);
});

test("CSP booking off (never on): GHL writes the rows exactly as before, the CSP is not asked, the summary is the same", async () => {
  const { db, d1 } = realDb();
  insertLead(db, 1, { ghl_contact_id: "Ghl1", appointment_id: "GhlOldSetter00000001", appointment_start: at(-DAY), closer_appointment_id: "GhlOldCloser00000001", closer_start: at(-DAY), closer_attended: "no_show" });
  const newer = at(DAY);
  const { asked, summary } = await sync(d1, { ghlSetter: [ghlEvent("GhlNewSetter00000001", newer)], ghlCloser: [ghlEvent("GhlNewCloser00000001", newer)] });
  assert.deepEqual(asked, []);
  assert.deepEqual(Object.keys(summary), ["at", "pipeline", "closerAppointments", "setterCalls", "closerAttendance"]);
  assert.deepEqual(read(db, SETTER), { appointment_id: "GhlNewSetter00000001", appointment_start: newer, appointment_end: null, appointment_status: "confirmed", setter_host: "ghl.host@example.test", appointment_tz: null });
  assert.deepEqual(read(db, CLOSER), { closer_appointment_id: "GhlNewCloser00000001", closer_start: newer, closer_status: "confirmed", closer_meet_code: "old-olds-old", closer_host: "ghl.host@example.test", closer_attended: null });
});
