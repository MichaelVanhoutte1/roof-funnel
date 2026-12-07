/**
 * The calendar step's booking handlers (moved out of index.ts, 2026-12-06): GET / POST /slots, and the parts of
 * POST /book shared by both providers. GHL books as it always has. With CSP_FUNNEL_BOOKING_ENABLED on
 * (csp-booking.ts) the roof CSP reads the free times and books, and the visitor is identified ONLY by the booking token
 * POST /lead gave them (booking-token.ts): a missing, invalid or expired token, or a lead that is not routed to the
 * calendar, all get the same answer, so a phone typed on these routes reveals nothing. The token binds to WHOEVER
 * SUBMITTED the application (the lead row is keyed on the typed phone): phone ownership is never proven, accepted
 * (Michael 2026-12-06, no SMS code; CSP finding RR-057), so a visitor is never shown a call they did not just book.
 */
import type { Env } from "./index.ts";
import { verifyBookingToken, mintBookingToken } from "./booking-token.ts";
import { pushOne } from "./csp-push.ts";
import { cspBook, cspBookMessage, cspBookingSetup, cspSlots, type CspBookingCfg, type CspCall, type CspLead } from "./csp-booking.ts";
import { MILESTONE_COLUMNS, milestonePayload, sendMilestoneOnce, webhookMap, type MilestoneRow } from "./cortana.ts";
import { booksCloser, freeSlots, ghlConfig, upsertSurveyContact, type GhlConfig } from "./ghl.ts";
import { clientIp, corsHeaders, json, originAllowed, readJsonBody, SQL_NOW, slotsRateLimited, str, validTz } from "./http.ts";
import { maskName, maskPhone } from "./log-mask.ts";

const MAX_RANGE_DAYS = 62;
/** The one answer for every visitor the CSP path cannot identify (no oracle: phone or token, it reads the same). */
const NOT_APPLIED = "Please complete the application first.";
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;

export type CalendarLead = {
  id: number; phone: string; name: string | null; email: string | null; city: string | null; timeline: string | null;
  business_owner: string | null; capital: string | null; route: string | null; ghl_contact_id: string | null;
};
const LEAD_COLUMNS = "id, phone, name, email, city, timeline, business_owner, capital, route, ghl_contact_id";

/* ---------------- GHL slots (unchanged order: the GHL config first, then the range) ---------------- */

async function ghlSlots(cors: Record<string, string>, cfg: GhlConfig, start: string, end: string, tzRaw: string | null): Promise<Response> {
  const tz = validTz(tzRaw) ?? "America/New_York";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return json({ ok: false, error: "start and end must be YYYY-MM-DD" }, 400, cors);
  }
  const startMs = Date.parse(start + "T00:00:00Z");
  const endMs = Date.parse(end + "T23:59:59Z");
  if (!(endMs > startMs) || endMs - startMs > MAX_RANGE_DAYS * 86_400_000) {
    return json({ ok: false, error: "Range must be 1–62 days" }, 400, cors);
  }
  try {
    const dates = await freeSlots(cfg, Math.max(startMs, Date.now()), endMs, tz);
    return json({ ok: true, configured: true, tz, dates }, 200, { ...cors, "Cache-Control": "no-store" });
  } catch (err) {
    console.error("[slots] GHL error:", String(err).slice(0, 300));
    return json({ ok: false, error: "Could not load availability. Please try again." }, 502, cors);
  }
}

/**
 * GET /slots?start=YYYY-MM-DD&end=YYYY-MM-DD&tz=IANA → { ok, configured, dates: { "YYYY-MM-DD": [iso…] } }.
 * Booking in the CSP needs the visitor's token (POST /slots): a page from before that switch is asked to reload.
 */
export async function handleSlots(request: Request, env: Env): Promise<Response> {
  const cors = corsHeaders(request, env);
  if (!originAllowed(request, env)) return json({ ok: false, error: "Forbidden" }, 403, cors);
  if ("cfg" in cspBookingSetup(env)) return json({ ok: false, error: "Please refresh the page to see the latest times." }, 409, cors);
  const cfg = ghlConfig(env);
  if (!cfg) return json({ ok: true, configured: false, dates: {} }, 200, cors);
  const url = new URL(request.url);
  return ghlSlots(cors, cfg, url.searchParams.get("start") ?? "", url.searchParams.get("end") ?? "", url.searchParams.get("tz"));
}

/** POST /slots { booking_token, start, end, tz } → the lead's own free times in the CSP; with it off, as GET /slots. */
export async function handleSlotsPost(request: Request, env: Env): Promise<Response> {
  const cors = corsHeaders(request, env);
  if (!originAllowed(request, env)) return json({ ok: false, error: "Forbidden" }, 403, cors);
  const body = await readJsonBody(request);
  if (!body) return json({ ok: false, error: "Bad request" }, 400, cors);
  const csp = cspBookingSetup(env);
  if ("off" in csp) {
    if (csp.off !== "off") console.error("[slots] CSP booking switched on but not configured:", csp.off);
    const cfg = ghlConfig(env);
    if (!cfg) return json({ ok: true, configured: false, dates: {} }, 200, cors);
    return ghlSlots(cors, cfg, str(body.start, 10) ?? "", str(body.end, 10) ?? "", str(body.tz, 64) ?? null);
  }
  if (await slotsRateLimited(env, clientIp(request))) return json({ ok: false, error: "Too many requests. Please wait a moment." }, 429, cors);
  const lead = await tokenLead(env, csp.cfg, body.booking_token);
  if (!lead) return json({ ok: false, error: NOT_APPLIED }, 400, cors);
  const start = str(body.start, 10) ?? "";
  const end = str(body.end, 10) ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return json({ ok: false, error: "start and end must be YYYY-MM-DD" }, 400, cors);
  }
  const startMs = Date.parse(start + "T00:00:00Z");
  const endMs = Date.parse(end + "T23:59:59Z");
  if (!(endMs > startMs) || endMs - startMs > MAX_RANGE_DAYS * 86_400_000) {
    return json({ ok: false, error: "Range must be 1–62 days" }, 400, cors);
  }
  const tz = validTz(str(body.tz, 64) ?? null) ?? "America/New_York";
  // Only the GHL contact id already stored: a read never writes to GHL (the upsert waits for /book's credit re-check).
  const r = await cspSlots(csp.cfg, cspLeadOf(env, lead, lead.ghl_contact_id), new Date(Math.max(startMs, Date.now())).toISOString(), new Date(endMs).toISOString(), tz);
  if (!r.ok) {
    console.error("[slots] CSP answer for lead", lead.id, r.error);
    // A lead with a live call gets no times (the CSP's 409 call_exists): the same words as /book, never its time.
    if (r.refusal === "already_booked") return json({ ok: false, error: cspBookMessage(r).error }, 409, cors);
    return json({ ok: false, error: "Could not load availability. Please try again." }, r.refusal === "unavailable" ? 503 : 502, cors);
  }
  return json({ ok: true, configured: true, tz, dates: r.dates }, 200, { ...cors, "Cache-Control": "no-store" });
}

/* ---------------- who is booking ---------------- */

/** The newest completed application from this phone, when it was routed to the calendar (GHL mode). */
export async function calendarLead(env: Env, phone: string): Promise<CalendarLead | null> {
  const lead = await env.DB.prepare(
    `SELECT ${LEAD_COLUMNS} FROM leads WHERE phone = ?1 AND status = 'full' ORDER BY id DESC LIMIT 1`,
  ).bind(phone).first<CalendarLead>();
  return lead && lead.route === "calendar" ? lead : null;
}

/** The completed, calendar-routed application the booking token was minted for (CSP mode), or null. */
export async function tokenLead(env: Env, cfg: CspBookingCfg, token: unknown): Promise<CalendarLead | null> {
  const id = await verifyBookingToken(cfg.tokenSecret, token);
  if (id === null) return null;
  const lead = await env.DB.prepare(`SELECT ${LEAD_COLUMNS} FROM leads WHERE id = ?1 AND status = 'full'`).bind(id).first<CalendarLead>();
  return lead && lead.route === "calendar" ? lead : null;
}

/**
 * POST /lead's extra field for a lead routed to the calendar while booking in the CSP is on; else nothing (unchanged).
 * It is minted for whoever submitted this application: the phone is typed, never proven, accepted (Michael 2026-12-06,
 * no SMS code; CSP finding RR-057).
 */
export async function bookingTokenField(env: Env, leadId: number): Promise<{ booking_token?: string }> {
  const csp = cspBookingSetup(env);
  return "cfg" in csp ? { booking_token: await mintBookingToken(csp.cfg.tokenSecret, leadId) } : {};
}

/** The lead's GHL contact id: the stored one, else the upsert booking has always made (null when GHL is not set up). */
async function ghlContactFor(env: Env, lead: CalendarLead, tz: string): Promise<string | null> {
  if (lead.ghl_contact_id) return lead.ghl_contact_id;
  const cfg = ghlConfig(env);
  if (!cfg) return null;
  try {
    const id = await upsertSurveyContact(cfg, {
      name: lead.name, email: lead.email, phone: lead.phone, timezone: tz, city: lead.city,
      timeline: lead.timeline, business_owner: lead.business_owner, capital: lead.capital, qualified: true,
    });
    await env.DB.prepare("UPDATE leads SET ghl_contact_id = ?1 WHERE id = ?2").bind(id, lead.id).run();
    return id;
  } catch (err) {
    console.error("[book] GHL contact upsert failed for lead", lead.id, String(err).slice(0, 160));
    return null;
  }
}

/** The lead as the CSP books them (an email only when it looks usable); the funnel's calendar decides the call. */
function cspLeadOf(env: Env, lead: CalendarLead, ghlId: string | null): CspLead {
  const email = (lead.email ?? "").trim();
  return {
    phone: lead.phone, email: email.length <= 254 && EMAIL_RE.test(email) ? email : null, name: lead.name, ghl_contact_id: ghlId,
    kind: booksCloser(env.GHL_CALENDAR_ID, env.GHL_BOOKING_CALENDAR_ID) ? "closer" : "setter",
  };
}

/* ---------------- recording a booking ---------------- */

/**
 * A booked call onto the lead row, then the CSP push and Cortana's stage step. A closer-calendar booking is the lead's
 * closer call: it goes in the closer columns (the outcome sync then fills the host, and for a GHL booking the Meet code,
 * from the system that booked it), and the setter columns stay empty because there is no setter call.
 */
export async function recordBooking(
  env: Env, ctx: ExecutionContext, leadId: number,
  b: { closer: boolean; appointmentId: string; startIso: string; endIso: string; tz: string; ghlContactId: string | null; meetCode?: string | null },
): Promise<void> {
  const csp = b.meetCode !== undefined ? 1 : 0;
  if (b.closer) {
    // A CSP booking brings its Meet code (null while Google makes it); a GHL booking leaves it to the outcome sync. The
    // host of an earlier call goes: the Meet attendance is read as the host, and the wrong one sees an empty room.
    await env.DB.prepare(
      `UPDATE leads SET closer_appointment_id = ?1, closer_start = ?2, closer_status = 'confirmed', appointment_tz = ?3,
         ghl_contact_id = COALESCE(?4, ghl_contact_id), closer_meet_code = CASE WHEN ?6 = 1 THEN ?7 ELSE closer_meet_code END,
         closer_host = CASE WHEN ?6 = 1 THEN NULL ELSE closer_host END,
         closer_attended = NULL, closer_attended_source = NULL, closer_minutes = NULL, closer_checked_at = NULL,
         booked_at = ${SQL_NOW}, updated_at = ${SQL_NOW} WHERE id = ?5`,
    ).bind(b.appointmentId, b.startIso, b.tz, b.ghlContactId, leadId, csp, b.meetCode ?? null).run();
  } else {
    // A CSP booking drops the earlier call's status and host: a leftover "cancelled" would let GHL write over this call.
    await env.DB.prepare(
      `UPDATE leads SET appointment_id = ?1, appointment_start = ?2, appointment_end = ?3, appointment_tz = ?4,
         appointment_status = CASE WHEN ?7 = 1 THEN 'confirmed' ELSE appointment_status END,
         setter_host = CASE WHEN ?7 = 1 THEN NULL ELSE setter_host END,
         ghl_contact_id = COALESCE(?5, ghl_contact_id), booked_at = ${SQL_NOW}, updated_at = ${SQL_NOW} WHERE id = ?6`,
    ).bind(b.appointmentId, b.startIso, b.endIso, b.tz, b.ghlContactId, leadId, csp).run();
  }
  ctx.waitUntil(pushOne(env, "lead", "id", leadId));
  // Cortana's matching stage step, straight away (the cron pass would catch it later anyway).
  const milestone = b.closer ? "closer_booked" : "setter_self_booked";
  if (webhookMap(env.CORTANA_WEBHOOKS)[milestone]) ctx.waitUntil((async () => {
    try {
      const row = await env.DB.prepare(`SELECT ${MILESTONE_COLUMNS} FROM leads WHERE id = ?1`).bind(leadId).first<MilestoneRow>();
      if (row) await sendMilestoneOnce(env, row.id, milestone, milestonePayload(milestone, row));
    } catch (err) {
      console.error("[cortana]", milestone, "post failed for lead", leadId, String(err).slice(0, 160));
    }
  })());
}

/**
 * The CSP books the lead's call (Phase 11), after POST /book's own checks and the credit re-check (the GHL contact
 * upsert happens only here). When the CSP answers already_booked with the lead's existing call (a retry after a
 * timeout, or a second visitor on the same application), the call is recorded on the lead row, but the visitor only
 * hears "You already have a call booked" with no time and no host: the token does not prove who owns the phone
 * (review round 2). A failed lead-row write is logged and never fails the visitor's answer.
 */
/** recordBooking for a CSP call; a failure is logged (the call stands in the CSP), never thrown. */
async function recordGuarded(
  env: Env, ctx: ExecutionContext, lead: CalendarLead, want: CspLead, call: CspCall, tz: string, ghlId: string | null,
): Promise<void> {
  try {
    await recordBooking(env, ctx, lead.id, {
      closer: want.kind === "closer", appointmentId: call.id, startIso: call.start, endIso: call.end, tz, ghlContactId: ghlId, meetCode: call.meetCode,
    });
  } catch (err) {
    console.error("[book] CSP call", call.id, "booked but the lead row was not updated for lead", lead.id, String(err).slice(0, 160));
  }
}

export async function bookInCsp(
  env: Env, ctx: ExecutionContext, cors: Record<string, string>, cfg: CspBookingCfg, lead: CalendarLead, startMs: number, tz: string,
): Promise<Response> {
  const ghlId = await ghlContactFor(env, lead, tz);
  const want = cspLeadOf(env, lead, ghlId);
  const r = await cspBook(cfg, want, new Date(startMs).toISOString());
  if (!r.ok) {
    if (r.refusal === "already_booked" && r.existing) await recordGuarded(env, ctx, lead, want, r.existing, tz, ghlId);
    console.error("[book] CSP did not book lead", lead.id, r.error);
    const m = cspBookMessage(r);
    return json({ ok: false, error: m.error }, m.status, cors);
  }
  const call = r.appointment;
  await recordGuarded(env, ctx, lead, want, call, tz, ghlId);
  console.log("[book] CSP appointment", call.id, `(${want.kind})`, "lead", lead.id, maskName(lead.name), maskPhone(lead.phone), call.start, tz);
  return json({
    ok: true,
    appointment: { id: call.id, start: call.start, end: call.end, tz, title: env.APPOINTMENT_TITLE ?? "Dealer Strategy Session", minutes: call.minutes },
  }, 200, cors);
}
