/**
 * Soft credit check consent (the disclosure under the survey's phone step). The survey sends the version it shows;
 * the Worker records the version actually sent:
 * - soft-pull-v1: the credit-only wording, on pages opened before the 2026-12-06 deploy;
 * - soft-pull-v2: the same credit wording inside the combined credit + calls / texts disclosure.
 * An abandonment save sends none. Michael's ruling (2026-11-10) makes the disclosure under the phone field the consent
 * anyway, and that row records CREDIT_CONSENT_SHOWN ("shown, no version sent"), never a version it did not receive.
 * A change of wording = a new version here and in assets/survey.js, with the old one kept in the list while cached
 * pages may still send it.
 */
/** REMOVE "soft-pull-v1" 7 days after roof-funnel #49 deploys to prod (no cached v1 page is open by then). */
export const CREDIT_CONSENT_VERSIONS: readonly string[] = ["soft-pull-v1", "soft-pull-v2"];
export const CREDIT_CONSENT_SHOWN = "soft-pull-shown";
/** Every value the Worker writes to credit_consent (the claim accepts exactly these). */
export const CREDIT_CONSENT_STORED: readonly [string, string, string] = ["soft-pull-v1", "soft-pull-v2", CREDIT_CONSENT_SHOWN];

/** The version this request consented to, or null (unknown / missing version, no allowed Origin). */
export function creditConsentFrom(raw: unknown, origin: string | null, allowedOrigins: string[]): string | null {
  if (typeof raw !== "string" || !CREDIT_CONSENT_VERSIONS.includes(raw)) return null;
  return origin && allowedOrigins.includes(origin) ? raw : null;
}

/**
 * The once-only claim of a check: ?1 row id, ?2-?4 the stored consent values (CREDIT_CONSENT_STORED), ?5 the identity.
 * A row whose consent is not one of them (or describes someone else) is never checked.
 */
export const CREDIT_CLAIM_SQL = `UPDATE leads SET credit_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), credit_status = 'pending', credit_error = NULL
     WHERE id = ?1 AND credit_checked_at IS NULL AND credit_consent IN (?2, ?3, ?4) AND credit_identity = ?5`;
