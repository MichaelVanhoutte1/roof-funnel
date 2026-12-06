/**
 * The Worker's small HTTP helpers (moved out of index.ts unchanged, 2026-12-06, so the booking handlers in booking.ts
 * share them without importing index.ts): CORS, the JSON answer, the client IP, string and body reading, the IANA zone
 * check and the per-IP rate limits.
 */

export type RateLimitBinding = { limit(opts: { key: string }): Promise<{ success: boolean }> };

/** D1's "now" as the funnel stores timestamps. */
export const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const HOURLY_LIMIT = 40;
const MAX_BODY_BYTES = 16_384;
const IANA_RE = /^[A-Za-z_]+(?:\/[A-Za-z_+-]+){0,2}$/;

export function csv(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

export function corsHeaders(request: Request, env: { ALLOWED_ORIGINS: string }): Record<string, string> {
  const origin = request.headers.get("Origin") ?? "";
  const allowed = csv(env.ALLOWED_ORIGINS);
  const ok = allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0] ?? "",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export function originAllowed(request: Request, env: { ALLOWED_ORIGINS: string }): boolean {
  const origin = request.headers.get("Origin");
  // Non-browser clients (no Origin) are allowed through; the gates below still apply.
  if (!origin) return true;
  return csv(env.ALLOWED_ORIGINS).includes(origin);
}

export function json(data: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

export function str(v: unknown, max = 200): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
}

/** A JSON object body of at most 16 KB, or null. */
export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const len = Number(request.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function validTz(tz: string | null): string | null {
  if (!tz || tz.length > 64 || !IANA_RE.test(tz)) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { return null; }
}

/* ---------------- rate limiting ---------------- */

export async function rateLimited(env: { DB: D1Database; RL_MINUTE?: RateLimitBinding }, ip: string): Promise<boolean> {
  if (env.RL_MINUTE) {
    try {
      const { success } = await env.RL_MINUTE.limit({ key: `ip:${ip}` });
      if (!success) return true;
    } catch (err) {
      console.warn("[rl] binding failed (failing open):", String(err));
    }
  }
  try {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM leads WHERE ip = ?1 AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')",
    )
      .bind(ip)
      .first<{ n: number }>();
    if ((row?.n ?? 0) >= HOURLY_LIMIT) return true;
  } catch (err) {
    console.warn("[rl] hourly count failed (failing open):", String(err));
  }
  return false;
}

/** The slot reads' own per-IP budget (RL_SLOTS), so browsing months never eats the submit / book budget. */
export async function slotsRateLimited(env: { RL_SLOTS?: RateLimitBinding }, ip: string): Promise<boolean> {
  if (!env.RL_SLOTS) return false;
  try {
    const { success } = await env.RL_SLOTS.limit({ key: `slots:${ip}` });
    return !success;
  } catch (err) {
    console.warn("[rl] slots binding failed (failing open):", String(err));
    return false;
  }
}
