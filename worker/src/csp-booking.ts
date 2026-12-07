/**
 * Booking in the CSP instead of GHL (roof CSP sprint `roof-sales-off-ghl`, Phase 11).
 *
 * With CSP_FUNNEL_BOOKING_ENABLED = "true" the calendar step reads its free times from, and books in, the roof CSP's
 * signed `POST /webhook/funnel/booking/{slots,book}` (Standard Webhooks with FUNNEL_LEADS_SECRET, the same caller and
 * secret as the lead push and the rules read, on the same pinned CSP_LEADS_URL host). Off (the default), the funnel
 * books in GHL exactly as before. The Worker's own checks stay in front of every CSP call (a completed application
 * routed to the calendar, the credit rule re-checked, the visitor's IP rate limit), and the visitor is identified by
 * the booking token POST /lead handed them (booking-token.ts, BOOKING_TOKEN_SECRET), never by a typed phone: the CSP
 * trusts this signed caller for the lead, as it does for the push.
 *
 * The CSP answers start times only (never a staff id). Its refusals are 200s with an `outcome` the visitor can act on;
 * anything else is an error. Logs carry codes only, never the lead's phone, email or name.
 */
import { CSP_HOSTS, SECRET_MIN_LENGTH } from "./csp-push.ts";
import { standardWebhookHeaders } from "./webhook-signature.ts";

export type CspBookingEnv = {
  CSP_FUNNEL_BOOKING_ENABLED?: string;
  CSP_LEADS_URL?: string;
  FUNNEL_LEADS_SECRET?: string;
  /** Signs the visitor's booking token (Worker only; at least 32 characters). */
  BOOKING_TOKEN_SECRET?: string;
};

export const CSP_BOOKING_PATHS = {
  slots: "/webhook/funnel/booking/slots",
  book: "/webhook/funnel/booking/book",
  calls: "/webhook/funnel/booking/calls",
} as const;

const TIMEOUT_MS = 10_000;

type Fetch = typeof fetch;
export type CspCallerCfg = { origin: string; secret: string };
export type CspBookingCfg = CspCallerCfg & { tokenSecret: string };
export type CspBookingSetup = { cfg: CspBookingCfg } | { off: string };

/** The signed CSP origin and secret, or the misconfiguration that leaves none. Says nothing about the booking switch. */
export function cspCallerSetup(env: CspBookingEnv): { cfg: CspCallerCfg } | { off: string } {
  const secret = (env.FUNNEL_LEADS_SECRET ?? "").trim();
  if (!secret) return { off: "config: FUNNEL_LEADS_SECRET missing" };
  if (secret.length < SECRET_MIN_LENGTH) return { off: "config: FUNNEL_LEADS_SECRET too short" };
  let base: URL;
  try {
    base = new URL((env.CSP_LEADS_URL ?? "").trim());
  } catch {
    return { off: "config: CSP_LEADS_URL missing or not a URL" };
  }
  if (base.protocol !== "https:") return { off: "config: CSP_LEADS_URL is not https" };
  if (!CSP_HOSTS.includes(base.hostname)) return { off: "config: CSP_LEADS_URL is not the roof CSP API host" };
  return { cfg: { origin: base.origin, secret } };
}

/** What booking in the CSP needs, or why it is not on: "off" (switch not "true"), else a misconfiguration. */
export function cspBookingSetup(env: CspBookingEnv): CspBookingSetup {
  if ((env.CSP_FUNNEL_BOOKING_ENABLED ?? "").trim().toLowerCase() !== "true") return { off: "off" };
  const caller = cspCallerSetup(env);
  if ("off" in caller) return caller;
  const tokenSecret = (env.BOOKING_TOKEN_SECRET ?? "").trim();
  if (tokenSecret.length < SECRET_MIN_LENGTH) return { off: "config: BOOKING_TOKEN_SECRET missing or too short" };
  if (tokenSecret === caller.cfg.secret) return { off: "config: BOOKING_TOKEN_SECRET must differ from FUNNEL_LEADS_SECRET" };
  return { cfg: { ...caller.cfg, tokenSecret } };
}

/** The lead as the CSP books them: the stored application's phone, email and name, and the GHL contact id if known. */
export type CspLead = {
  phone: string;
  email: string | null;
  name: string | null;
  ghl_contact_id: string | null;
  kind: "setter" | "closer";
};

/** What the visitor can be told (the CSP's 200 refusals). */
export type CspRefusal = "no_contact" | "already_booked" | "slot_taken" | "unavailable";
const REFUSALS: readonly string[] = ["no_contact", "already_booked", "slot_taken", "unavailable"];

export type CspSlots = { ok: true; minutes: number; dates: Record<string, string[]> } | { ok: false; refusal?: CspRefusal; error: string };
export type CspCall = { id: string; start: string; end: string; minutes: number; meetCode: string | null };
export type CspBooked = { ok: true; appointment: CspCall };
/** `existing` = the lead's live CSP call a retried booking answered with (already_booked), when there is one. */
export type CspBook = CspBooked | { ok: false; refusal?: CspRefusal; error: string; existing?: CspCall };

/** One signed POST to the CSP; its JSON object, or an error code. */
export async function cspPost(cfg: CspCallerCfg, path: string, payload: unknown, fetchImpl: Fetch): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const body = JSON.stringify(payload);
  let res: Response;
  try {
    res = await fetchImpl(new URL(path, cfg.origin).toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await standardWebhookHeaders(cfg.secret, body)) },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, error: `network: ${String(err).slice(0, 120)}` };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, error: `http_${res.status}` };
  }
  try {
    const data = (await res.json()) as unknown;
    if (data && typeof data === "object" && !Array.isArray(data)) return { ok: true, data: data as Record<string, unknown> };
  } catch {
    /* fall through */
  }
  return { ok: false, error: "bad_response" };
}

function refusalOf(data: Record<string, unknown>): CspRefusal | null {
  return typeof data.outcome === "string" && REFUSALS.includes(data.outcome) ? (data.outcome as CspRefusal) : null;
}

/** "YYYY-MM-DD" of an instant in a zone. */
export function dayIn(iso: string, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(iso));
  const o: Record<string, string> = {};
  for (const p of parts) o[p.type] = p.value;
  return `${o.year}-${o.month}-${o.day}`;
}

/** Free start times of the lead's calendar from `fromIso` to `toIso`, grouped by day in `tz` (the GHL /slots shape). */
export async function cspSlots(cfg: CspBookingCfg, lead: CspLead, fromIso: string, toIso: string, tz: string, fetchImpl: Fetch = fetch): Promise<CspSlots> {
  const r = await cspPost(cfg, CSP_BOOKING_PATHS.slots, { ...lead, from: fromIso, to: toIso }, fetchImpl);
  if (!r.ok) return r;
  const refusal = refusalOf(r.data);
  if (refusal) return { ok: false, refusal, error: refusal };
  const slots = r.data.slots;
  const minutes = r.data.duration_minutes;
  if (r.data.outcome !== "ok" || !Array.isArray(slots) || typeof minutes !== "number") return { ok: false, error: "bad_response" };
  const dates: Record<string, string[]> = {};
  for (const s of slots) {
    if (typeof s !== "string" || !Number.isFinite(Date.parse(s))) continue;
    (dates[dayIn(s, tz)] ??= []).push(s);
  }
  for (const k of Object.keys(dates)) dates[k].sort();
  return { ok: true, minutes, dates };
}

/** Books the lead's call at an offered start. */
export async function cspBook(cfg: CspBookingCfg, lead: CspLead, startIso: string, fetchImpl: Fetch = fetch): Promise<CspBook> {
  const r = await cspPost(cfg, CSP_BOOKING_PATHS.book, { ...lead, start_at: startIso }, fetchImpl);
  if (!r.ok) return r;
  const refusal = refusalOf(r.data);
  if (refusal) {
    const existing = refusal === "already_booked" ? callOf(r.data) : null;
    return existing ? { ok: false, refusal, error: refusal, existing } : { ok: false, refusal, error: refusal };
  }
  const call = r.data.outcome === "booked" ? callOf(r.data) : null;
  return call ? { ok: true, appointment: call } : { ok: false, error: "bad_response" };
}

/** The call an answer carries, checked field by field; null when any is missing or malformed. */
function callOf(d: Record<string, unknown>): CspCall | null {
  const ok =
    typeof d.appointment_id === "string" && typeof d.start === "string" && Number.isFinite(Date.parse(d.start)) &&
    typeof d.end === "string" && Number.isFinite(Date.parse(d.end)) && typeof d.duration_minutes === "number" &&
    (d.meet_code === null || typeof d.meet_code === "string");
  if (!ok) return null;
  return {
    id: d.appointment_id as string,
    start: d.start as string,
    end: d.end as string,
    minutes: d.duration_minutes as number,
    meetCode: (d.meet_code as string | null) ?? null,
  };
}

/** The visitor's message for a refusal or an error. */
export function cspBookMessage(r: { refusal?: CspRefusal }): { status: number; error: string } {
  switch (r.refusal) {
    case "slot_taken":
      return { status: 409, error: "That time was just taken. Please pick another slot." };
    case "already_booked":
      return { status: 409, error: "You already have a call booked. Check your email for the invite." };
    case "unavailable":
      return { status: 503, error: "No times can be booked right now. Please try again later." };
    default:
      return { status: 502, error: "Could not book the appointment. Please try another time." };
  }
}
