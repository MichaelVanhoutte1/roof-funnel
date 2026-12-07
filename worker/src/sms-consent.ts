/**
 * SMS consent evidence (sales off GHL Phase 14). The survey shows one disclosure under the phone step's Continue that
 * covers the soft credit check AND calls and texts about the application and scheduled calls; the phone step's save
 * and the full submit send its version. Accepted only as the CURRENT version, from a page on an allowed Origin, and
 * never from an abandonment save (the survey does not send it there). The Worker stamps the time, IP and the number
 * consented itself; the page URL is cut to origin + path (no query string: it can carry tracking ids), must sit on the
 * same allowed origin AND be a page that mounts the survey (SURVEY_PATHS): consent sent from any other page, or with
 * no page, is not consent.
 */

export const SMS_CONSENT_VERSION = "sms-v1";
const SQL_NOW_ISO = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const MAX_URL = 300;
/** The pages that mount the survey (index.html at the site root). Add a path here when another page mounts it. */
export const SURVEY_PATHS: readonly string[] = ["/", "/index.html"];

export type SmsConsent = { version: string; url: string };

/** The consent this request carries, or null (wrong or missing version, no allowed Origin). */
export function smsConsentFrom(rawVersion: unknown, rawUrl: unknown, origin: string | null, allowedOrigins: string[]): SmsConsent | null {
  if (rawVersion !== SMS_CONSENT_VERSION) return null;
  if (!origin || !allowedOrigins.includes(origin)) return null;
  const url = consentPageUrl(rawUrl, origin);
  return url ? { version: SMS_CONSENT_VERSION, url } : null;
}

/** origin + path of the page, only when it is a survey page on the request's own (allowed) origin; else null. */
export function consentPageUrl(raw: unknown, origin: string): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.origin !== origin || (u.protocol !== "https:" && u.protocol !== "http:")) return null;
  if (!SURVEY_PATHS.includes(u.pathname)) return null;
  const clean = `${u.origin}${u.pathname}`;
  return clean.length <= MAX_URL ? clean : null;
}

type Db = { prepare(sql: string): { bind(...args: Array<string | number | null>): { run(): Promise<unknown> } } };

/** Writes the evidence onto the lead row. Best effort: a failure is logged and never fails the save. */
export async function storeSmsConsent(db: Db, rowId: number, phone: string, ip: string | null, consent: SmsConsent): Promise<boolean> {
  try {
    await db
      .prepare(
        `UPDATE leads SET sms_consent = ?1, sms_consent_at = ${SQL_NOW_ISO}, sms_consent_ip = ?2, sms_consent_phone = ?3,
           sms_consent_url = ?4 WHERE id = ?5`,
      )
      .bind(consent.version, ip, phone, consent.url, rowId)
      .run();
    return true;
  } catch (err) {
    console.error("[sms-consent] evidence not stored for lead", rowId, String(err).slice(0, 120));
    return false;
  }
}
