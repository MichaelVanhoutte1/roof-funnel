/**
 * Minimal GoHighLevel calendar client for the native booking step.
 * Needs a Private Integration Token with calendars (read), calendar events (write)
 * and contacts (write) scopes on the sub-account.
 */
const BASE = "https://services.leadconnectorhq.com";
const VERSION = "2021-04-15";

export type GhlConfig = { token: string; locationId: string; calendarId: string };

export type SlotsByDate = Record<string, string[]>;

/** The GHL booking config (PIT, sub-account, the calendar the funnel books), or null when booking in GHL is not set up. */
export function ghlConfig(env: { GHL_PIT?: string; GHL_LOCATION_ID?: string; GHL_CALENDAR_ID?: string; GHL_BOOKING_CALENDAR_ID?: string }): GhlConfig | null {
  const calendarId = env.GHL_BOOKING_CALENDAR_ID || env.GHL_CALENDAR_ID;
  if (!env.GHL_PIT || !env.GHL_LOCATION_ID || !calendarId) return null;
  return { token: env.GHL_PIT, locationId: env.GHL_LOCATION_ID, calendarId };
}

/** True when the funnel books a calendar other than the Setter Calendar: the booking is then the lead's closer call. */
export function booksCloser(setterCalendarId: string | undefined, bookingCalendarId: string | undefined): boolean {
  return !!bookingCalendarId && bookingCalendarId !== setterCalendarId;
}

/** One authenticated GHL call. Pass `headers: { Version }` for endpoints on a newer API version. */
export async function ghl<T>(cfg: GhlConfig, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Version: VERSION,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GHL ${init.method ?? "GET"} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** Free slots between two dates (inclusive), keyed by YYYY-MM-DD in the requested timezone. */
export async function freeSlots(cfg: GhlConfig, startMs: number, endMs: number, timezone: string): Promise<SlotsByDate> {
  const q = new URLSearchParams({ startDate: String(startMs), endDate: String(endMs), timezone });
  const data = await ghl<Record<string, unknown>>(cfg, `/calendars/${cfg.calendarId}/free-slots?${q}`);
  return normalizeSlots(data);
}

/** GHL answers `{ "2026-10-17": { slots: [iso, …] }, …, traceId }`; keep only the date keys. */
export function normalizeSlots(data: Record<string, unknown>): SlotsByDate {
  const out: SlotsByDate = {};
  for (const [k, v] of Object.entries(data)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
    const slots = (v as { slots?: unknown })?.slots;
    if (Array.isArray(slots)) out[k] = slots.filter((s): s is string => typeof s === "string").sort();
  }
  return out;
}

export async function slotDurationMinutes(cfg: GhlConfig): Promise<number> {
  const data = await ghl<{ calendar?: { slotDuration?: number; slotDurationUnit?: string } }>(cfg, `/calendars/${cfg.calendarId}`);
  const d = data.calendar?.slotDuration ?? 30;
  const unit = (data.calendar?.slotDurationUnit ?? "mins").toLowerCase();
  return unit.startsWith("hour") ? d * 60 : d;
}

export async function upsertContact(
  cfg: GhlConfig,
  c: { firstName?: string; lastName?: string; email?: string; phone: string; timezone?: string; city?: string },
): Promise<string> {
  const data = await ghl<{ contact?: { id?: string } }>(cfg, "/contacts/upsert", {
    method: "POST",
    body: JSON.stringify({
      locationId: cfg.locationId,
      firstName: c.firstName,
      lastName: c.lastName,
      email: c.email,
      phone: c.phone,
      timezone: c.timezone,
      city: c.city,
      source: "startroofrejuvenating.com application",
    }),
  });
  const id = data.contact?.id;
  if (!id) throw new Error("GHL upsert returned no contact id");
  return id;
}

export async function createAppointment(
  cfg: GhlConfig,
  a: { contactId: string; startTime: string; endTime: string; title: string },
): Promise<string> {
  const data = await ghl<{ id?: string; appointmentStatus?: string }>(cfg, "/calendars/events/appointments", {
    method: "POST",
    body: JSON.stringify({
      calendarId: cfg.calendarId,
      locationId: cfg.locationId,
      contactId: a.contactId,
      startTime: a.startTime,
      endTime: a.endTime,
      title: a.title,
      appointmentStatus: "confirmed",
      ignoreDateRange: false,
      toNotify: true,
    }),
  });
  if (!data.id) throw new Error("GHL appointment returned no id");
  return data.id;
}

/* ---------------- contacts + custom fields (survey answers on the GHL contact) ---------------- */

export type ContactsConfig = { token: string; locationId: string };

/** Custom fields the funnel writes; created on first use if the sub-account lacks them. */
export const SURVEY_FIELDS = [
  { key: "timeline", name: "Timeline" },
  { key: "business_owner", name: "Is Business Owner" },
  { key: "capital", name: "Capital" },
  { key: "city", name: "City Location" },
  { key: "qualified", name: "Qualified" },
] as const;

/** Written after a SimpleCheck soft credit check; created on first use like the survey fields. */
export const CREDIT_FIELDS = [
  { key: "score", name: "Credit Score" },
  { key: "offer_status", name: "Credit Offer Status" },
  { key: "offer_amount", name: "Credit Offer Amount" },
  { key: "dti", name: "Debt To Income" },
  { key: "income", name: "Estimated Income" },
  { key: "credit_freeze", name: "Credit Freeze" },
] as const;

type FieldDef = { readonly key: string; readonly name: string };

/** Field ids per sub-account and field group. */
const fieldIdCache = new Map<string, Record<string, string>>();
/** Single-flight: concurrent upserts share one lookup/creation pass so fields are never created twice. */
const fieldLookups = new Map<string, Promise<Record<string, string>>>();

async function listCustomFields(cfg: ContactsConfig): Promise<Array<{ id: string; name: string }>> {
  const data = await ghl<{ customFields?: Array<{ id: string; name: string }> }>(cfg as GhlConfig, `/locations/${cfg.locationId}/customFields?model=contact`);
  return data.customFields ?? [];
}

/** Resolve (and if needed create) one group of custom fields; returns key → field id. */
async function ensureFields(cfg: ContactsConfig, group: string, defs: readonly FieldDef[]): Promise<Record<string, string>> {
  const cacheKey = `${cfg.locationId}:${group}`;
  const cached = fieldIdCache.get(cacheKey);
  if (cached && Object.keys(cached).length === defs.length) return cached;
  const running = fieldLookups.get(cacheKey);
  if (running) return running;
  const lookup = resolveFields(cfg, defs)
    .then((ids) => { fieldIdCache.set(cacheKey, ids); return ids; })
    .finally(() => { fieldLookups.delete(cacheKey); });
  fieldLookups.set(cacheKey, lookup);
  return lookup;
}

export function ensureSurveyFields(cfg: ContactsConfig): Promise<Record<string, string>> {
  return ensureFields(cfg, "survey", SURVEY_FIELDS);
}

async function resolveFields(cfg: ContactsConfig, defs: readonly FieldDef[]): Promise<Record<string, string>> {
  const existing = await listCustomFields(cfg);
  const ids: Record<string, string> = {};
  for (const f of defs) {
    const found = existing.find((e) => e.name.trim().toLowerCase() === f.name.toLowerCase());
    if (found) { ids[f.key] = found.id; continue; }
    const created = await ghl<{ customField?: { id: string } }>(cfg as GhlConfig, `/locations/${cfg.locationId}/customFields`, {
      method: "POST",
      body: JSON.stringify({ name: f.name, dataType: "TEXT", model: "contact", placeholder: "" }),
    });
    if (created.customField?.id) ids[f.key] = created.customField.id;
  }
  return ids;
}

/** Soft credit check figures, already formatted for display. */
export type ContactCredit = {
  score?: string | null; offer_status?: string | null; offer_amount?: string | null;
  dti?: string | null; income?: string | null; credit_freeze?: string | null;
};

export type SurveyContact = {
  name?: string | null; email?: string | null; phone?: string | null; city?: string | null; timezone?: string | null;
  timeline?: string | null; business_owner?: string | null; capital?: string | null; qualified?: boolean | null;
  /** Extra tags beside the standard ones (e.g. `abandoned-survey` for a start that never reached the capital question). */
  tags?: string[];
};

/** Create or update the contact (GHL matches on email or phone) with the survey answers as custom fields. */
export async function upsertSurveyContact(cfg: ContactsConfig, c: SurveyContact): Promise<string> {
  let ids: Record<string, string> = {};
  try { ids = await ensureSurveyFields(cfg); } catch (err) { console.warn("[ghl] custom fields unavailable, contact saved without them:", String(err).slice(0, 160)); }
  const parts = (c.name ?? "").trim().split(/\s+/).filter(Boolean);
  const customFields: Array<{ id: string; field_value: string }> = [];
  const put = (key: string, value: string | null | undefined) => { if (ids[key] && value) customFields.push({ id: ids[key], field_value: value }); };
  put("timeline", c.timeline); put("business_owner", c.business_owner); put("capital", c.capital); put("city", c.city);
  if (c.qualified != null) put("qualified", c.qualified ? "Yes" : "No");
  const tags = ["funnel-application", ...(c.qualified == null ? [] : [c.qualified ? "qualified" : "not-qualified"]), ...(c.phone ? [] : ["email-only"]), ...(c.tags ?? [])];
  const body: Record<string, unknown> = {
    locationId: cfg.locationId,
    ...(parts[0] ? { firstName: parts[0] } : {}),
    ...(parts.length > 1 ? { lastName: parts.slice(1).join(" ") } : {}),
    ...(c.email ? { email: c.email } : {}),
    ...(c.phone ? { phone: c.phone } : {}),
    ...(c.city ? { city: c.city } : {}),
    ...(c.timezone ? { timezone: c.timezone } : {}),
    source: "startroofrejuvenating.com application",
    tags,
    ...(customFields.length ? { customFields } : {}),
  };
  const data = await ghl<{ contact?: { id?: string } }>(cfg as GhlConfig, "/contacts/upsert", { method: "POST", body: JSON.stringify(body) });
  const id = data.contact?.id;
  if (!id) throw new Error("GHL upsert returned no contact id");
  return id;
}

/** Take tags off an existing contact (GHL "Remove Tags"); the contact's other tags and fields stay untouched. */
export async function removeContactTags(cfg: ContactsConfig, contactId: string, tags: string[]): Promise<void> {
  await ghl(cfg as GhlConfig, `/contacts/${encodeURIComponent(contactId)}/tags`, { method: "DELETE", headers: { Version: "2021-07-28" }, body: JSON.stringify({ tags }) });
}

/**
 * Write the soft credit check figures onto an existing contact. Only the credit custom fields are sent
 * (PUT by id), so tags, name and everything a workflow changed since the first sync stay untouched.
 */
export async function updateContactCredit(cfg: ContactsConfig, contactId: string, credit: ContactCredit): Promise<void> {
  const ids = await ensureFields(cfg, "credit", CREDIT_FIELDS);
  const customFields: Array<{ id: string; field_value: string }> = [];
  for (const f of CREDIT_FIELDS) {
    const value = credit[f.key];
    if (ids[f.key] && value) customFields.push({ id: ids[f.key], field_value: value });
  }
  if (!customFields.length) return;
  await ghl(cfg as GhlConfig, `/contacts/${encodeURIComponent(contactId)}`, { method: "PUT", body: JSON.stringify({ customFields }) });
}
