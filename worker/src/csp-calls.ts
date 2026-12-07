/**
 * Calls the roof CSP booked (csp-booking.ts), kept true on the lead row.
 *
 * A CSP-booked call has no GHL appointment, so GHL knows nothing of it, and the CSP is the truth for it. Such a call is
 * told apart by its id: a UUID (the CSP appointment id), where a GHL id has no dashes. Two rules follow:
 *   - the GHL refresh in outcomes.ts does not write over one (`ghlMayWrite`): GHL would put an older appointment of the
 *     same contact in its place, and the CSP finds the lead's time zone and the call's evidence by this id. The one way
 *     past: the CSP call was cancelled or missed, and GHL holds a live call that starts later or is still to come (booked
 *     again in GHL after switching back);
 *   - the outcome sync asks the CSP what each one looks like now (signed `POST /webhook/funnel/booking/calls`) and copies
 *     its time, status, host and Meet code.
 * Both go by the id, not by CSP_FUNNEL_BOOKING_ENABLED: switching back to GHL must not lose the calls booked meanwhile.
 * A funnel that never booked in the CSP holds no such id, so it makes no request and its rows are written as ever.
 */
import { cspCallerSetup, cspPost, CSP_BOOKING_PATHS, type CspBookingEnv } from "./csp-booking.ts";

/** A UUID in SQL: LIKE, `_` = any one character. */
const CSP_ID = "'________-____-____-____-____________'";
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * SQL: GHL's call (start ?2, status ?3) may be written on this row. Times are compared as instants, not as text; a CSP
 * call with no status or start counts as still on, so it stays.
 */
export function ghlMayWrite(kind: "setter" | "closer"): string {
  const [id, start, status] = kind === "setter" ? ["appointment_id", "appointment_start", "appointment_status"] : ["closer_appointment_id", "closer_start", "closer_status"];
  return `(IFNULL(${id}, '') NOT LIKE ${CSP_ID} OR (LOWER(${status}) IN ('cancelled', 'noshow')
    AND LOWER(IFNULL(?3, '')) NOT IN ('cancelled', 'noshow', 'invalid')
    AND (julianday(?2) > julianday(${start}) OR (julianday(${start}) IS NOT NULL AND julianday(?2) > julianday('now')))))`;
}

/** The CSP moves a call up to 7 days after its start; a week more for an outcome logged late. */
const LOOK_BACK_MS = 14 * 86_400_000;
/** One request per run (the CSP takes at most 100 ids); calls yet to happen and the latest ones first. */
const MAX_CALLS = 100;

type CspCallState = { start: string; end: string; status: string | null; meetCode: string | null; host: string | null };

type Row = {
  id: number;
  appointment_id: string | null; appointment_start: string | null; appointment_end: string | null; appointment_status: string | null; setter_host: string | null;
  closer_appointment_id: string | null; closer_start: string | null; closer_status: string | null; closer_meet_code: string | null; closer_host: string | null;
};

/** The lead rows holding a CSP-booked call that starts at ?1 or later. */
export const CSP_CALLS_SQL = `SELECT id, appointment_id, appointment_start, appointment_end, appointment_status, setter_host,
    closer_appointment_id, closer_start, closer_status, closer_meet_code, closer_host FROM leads
  WHERE (appointment_start >= ?1 AND appointment_id LIKE ${CSP_ID}) OR (closer_start >= ?1 AND closer_appointment_id LIKE ${CSP_ID})
  ORDER BY MAX(IFNULL(appointment_start, ''), IFNULL(closer_start, '')) DESC LIMIT ?2`;

const textOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function isoOf(v: unknown): string | null {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** The answer's calls by id; one that cannot be read is left out (its row stays as it is). */
function cspCallStates(calls: unknown): Map<string, CspCallState> {
  const out = new Map<string, CspCallState>();
  for (const c of (Array.isArray(calls) ? calls : []) as Array<Record<string, unknown> | null>) {
    const id = textOrNull(c?.appointment_id), start = isoOf(c?.start), end = isoOf(c?.end);
    if (!c || !id || !start || !end) continue;
    out.set(id, { start, end, status: textOrNull(c.status), meetCode: textOrNull(c.meet_code), host: textOrNull(c.host_email) });
  }
  return out;
}

/**
 * Copies the CSP's state of every CSP-booked call in the window onto its lead row. Only rows that differ are written
 * (each write is pushed to the CSP), each only while it still holds that call. What the CSP does not know (a null) keeps
 * the stored value. Null = this funnel holds no CSP-booked call; `error` = there were too many to refresh them all.
 */
export async function syncCspCalls(env: CspBookingEnv & { DB: D1Database }, nowMs: number, fetchImpl: typeof fetch = fetch): Promise<{ calls: number; updated: number; error?: string } | null> {
  const since = new Date(nowMs - LOOK_BACK_MS).toISOString();
  const { results: rows } = await env.DB.prepare(CSP_CALLS_SQL).bind(since, MAX_CALLS + 1).all<Row>(); // one more: is anything left over?
  const held = [...new Set(rows.flatMap((r) => [r.appointment_id, r.closer_appointment_id]).filter((id): id is string => !!id && UUID_RE.test(id)))];
  if (!held.length) return null;
  const ids = held.slice(0, MAX_CALLS);
  const error = rows.length > MAX_CALLS || held.length > MAX_CALLS ? `more than ${MAX_CALLS} CSP calls; the oldest are not refreshed` : undefined;

  const setup = cspCallerSetup(env);
  if ("off" in setup) throw new Error(setup.off);
  const r = await cspPost(setup.cfg, CSP_BOOKING_PATHS.calls, { ids }, fetchImpl);
  if (!r.ok) throw new Error(`CSP calls: ${r.error}`);
  if (!Array.isArray(r.data.calls)) throw new Error("CSP calls: bad_response");
  const states = cspCallStates(r.data.calls);

  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    const setter = row.appointment_id ? states.get(row.appointment_id) : undefined;
    if (setter) {
      const status = setter.status ?? row.appointment_status, host = setter.host ?? row.setter_host;
      if (setter.start !== row.appointment_start || setter.end !== row.appointment_end || status !== row.appointment_status || host !== row.setter_host) {
        statements.push(env.DB.prepare(
          `UPDATE leads SET appointment_start = ?1, appointment_end = ?2, appointment_status = ?3, setter_host = ?4 WHERE id = ?5 AND appointment_id = ?6`,
        ).bind(setter.start, setter.end, status, host, row.id, row.appointment_id));
      }
    }
    const closer = row.closer_appointment_id ? states.get(row.closer_appointment_id) : undefined;
    if (closer) {
      const status = closer.status ?? row.closer_status, host = closer.host ?? row.closer_host, code = closer.meetCode ?? row.closer_meet_code;
      if (closer.start !== row.closer_start || status !== row.closer_status || host !== row.closer_host || code !== row.closer_meet_code) {
        // As for a GHL call: "showed" sticks, and a call moved to another time starts with unknown attendance again.
        const keep = "(closer_start IS ?1 OR closer_attended = 'showed')";
        statements.push(env.DB.prepare(
          `UPDATE leads SET closer_attended = CASE WHEN ${keep} THEN closer_attended ELSE NULL END,
             closer_attended_source = CASE WHEN ${keep} THEN closer_attended_source ELSE NULL END,
             closer_minutes = CASE WHEN ${keep} THEN closer_minutes ELSE NULL END,
             closer_checked_at = CASE WHEN ${keep} THEN closer_checked_at ELSE NULL END,
             closer_start = ?1, closer_status = ?2, closer_meet_code = ?3, closer_host = ?4
           WHERE id = ?5 AND closer_appointment_id = ?6`,
        ).bind(closer.start, status, code, host, row.id, row.closer_appointment_id));
      }
    }
  }
  let updated = 0;
  for (let i = 0; i < statements.length; i += 50) {
    for (const b of await env.DB.batch(statements.slice(i, i + 50))) updated += b.meta.changes ?? 0;
  }
  return { calls: states.size, updated, ...(error ? { error } : {}) };
}
