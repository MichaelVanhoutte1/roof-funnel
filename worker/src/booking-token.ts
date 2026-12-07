/**
 * The booking token (review round 1 of the CSP booking, item 2). With booking in the CSP on, POST /lead hands a
 * qualified applicant a short-lived token bound to their lead row; POST /slots and POST /book accept only that token,
 * never a typed phone, so knowing someone's phone neither books nor blocks their call, and the answers say nothing
 * about whether a phone belongs to an applicant.
 *
 *   v1.<lead id>.<expiry, unix seconds>.<base64url HMAC-SHA256("booking:v1:<lead id>:<expiry>")>
 *
 * Keyed with BOOKING_TOKEN_SECRET (Worker only, never shared with the CSP). Verification is constant-time and refuses
 * an expired, malformed or foreign token alike (null).
 */

export const BOOKING_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
const TOKEN_RE = /^v1\.([1-9]\d{0,15})\.([1-9]\d{0,11})\.([A-Za-z0-9_-]{43})$/;

function b64url(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function mac(secret: string, leadId: number, exp: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(`booking:v1:${leadId}:${exp}`)));
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function mintBookingToken(secret: string, leadId: number, nowMs = Date.now()): Promise<string> {
  const exp = Math.floor((nowMs + BOOKING_TOKEN_TTL_MS) / 1000);
  return `v1.${leadId}.${exp}.${await mac(secret, leadId, exp)}`;
}

/** The lead id the token was minted for, or null (missing, malformed, expired or not ours). */
export async function verifyBookingToken(secret: string, token: unknown, nowMs = Date.now()): Promise<number | null> {
  if (typeof token !== "string" || token.length > 120) return null;
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const leadId = Number(m[1]);
  const exp = Number(m[2]);
  if (!Number.isSafeInteger(leadId) || exp * 1000 <= nowMs) return null;
  return sameString(await mac(secret, leadId, exp), m[3]) ? leadId : null;
}
