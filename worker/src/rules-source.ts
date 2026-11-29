/**
 * Where the disqualify rules come from (sprint roof-funnel-d1-retire, `settings.rules` → CSP `funnel_rules`).
 *
 * The rules are edited on Lead Scoring in the roof CSP. Every two minutes (the lead-push cron) the Worker asks the CSP's
 * signed `POST /webhook/funnel/rules` (`rules.get`, Standard Webhooks with FUNNEL_LEADS_SECRET, the same caller and
 * secret as the lead push) and writes the answer through to this funnel's own copy, D1 `settings.rules`:
 *   - the CSP holds rules         → `settings.rules` becomes those rules (written only when they differ);
 *   - the CSP holds none yet      → `settings.rules` is left alone, so shipping this before the one-time copy changes
 *                                   nothing and the /admin/ Rules tab stays the editor;
 *   - the CSP cannot be reached   → left alone: routing keeps the last copy the CSP gave (at most ~2 minutes old).
 * Routing (`loadRules`) reads only D1, cached 30 s per isolate, exactly as before: a lead never waits on the CSP.
 * Off unless CSP_RULES_ENABLED = "true" with a valid CSP_LEADS_URL and FUNNEL_LEADS_SECRET. Logs carry codes only.
 */
import { CSP_HOSTS, SECRET_MIN_LENGTH } from "./csp-push.ts";
import { DEFAULT_RULES, normalizeRules, type Rules } from "./rules.ts";
import { standardWebhookHeaders } from "./webhook-signature.ts";

export type RulesEnv = {
  DB: D1Database;
  CSP_RULES_ENABLED?: string;
  CSP_LEADS_URL?: string;
  FUNNEL_LEADS_SECRET?: string;
};

export const RULES_TTL_MS = 30_000;
const CSP_TIMEOUT_MS = 5_000;
export const CSP_RULES_PATH = "/webhook/funnel/rules";
const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

type Fetch = typeof fetch;

let cache: { rules: Rules; at: number } | null = null;

/** Test hook: forget the cache. */
export function resetRulesCache(): void {
  cache = null;
}

/** The rules routing uses: this funnel's D1 copy; a missing or unreadable row means the defaults. */
export async function loadRules(env: Pick<RulesEnv, "DB">): Promise<Rules> {
  if (cache && Date.now() - cache.at < RULES_TTL_MS) return cache.rules;
  let rules = DEFAULT_RULES;
  try {
    const stored = await readD1(env.DB);
    if (stored) rules = stored;
  } catch (err) {
    console.error("[rules] could not load, using defaults:", String(err).slice(0, 160));
    return DEFAULT_RULES; // not cached: try again on the next request
  }
  cache = { rules, at: Date.now() };
  return rules;
}

/** Save the D1 copy and put it in force in this isolate at once (other isolates within 30 s). */
export async function saveD1Rules(db: D1Database, rules: Rules): Promise<void> {
  await db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('rules', ?1, ${SQL_NOW})
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(JSON.stringify(rules)).run();
  cache = { rules, at: Date.now() };
}

/** This funnel's D1 copy; null = nothing stored. Throws on a database error. */
async function readD1(db: D1Database): Promise<Rules | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'rules'").first<{ value: string }>();
  return row?.value ? normalizeRules(JSON.parse(row.value)) : null;
}

export type CspRulesSetup = { cfg: { url: string; secret: string } } | { off: string };

/** The signed rules URL and secret, or why there are none: "off" (switch not "true"), else a misconfiguration. */
export function cspRulesSetup(env: RulesEnv): CspRulesSetup {
  if ((env.CSP_RULES_ENABLED ?? "").trim().toLowerCase() !== "true") return { off: "off" };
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
  return { cfg: { url: new URL(CSP_RULES_PATH, base.origin).toString(), secret } };
}

export type CspAnswer = { ok: true; rules: Rules | null } | { ok: false; error: string };

/** One signed `rules.get`. `rules: null` = the CSP holds no rules yet. */
export async function fetchCspRules(cfg: { url: string; secret: string }, fetchImpl: Fetch = fetch): Promise<CspAnswer> {
  const body = "{}";
  let res: Response;
  try {
    res = await fetchImpl(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await standardWebhookHeaders(cfg.secret, body)) },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(CSP_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, error: `network: ${String(err).slice(0, 120)}` };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, error: `http_${res.status}` };
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    return { ok: false, error: "bad_response" };
  }
  if (!data || typeof data !== "object" || !("rules" in data)) return { ok: false, error: "bad_response" };
  const raw = (data as { rules: unknown }).rules;
  if (raw === null) return { ok: true, rules: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "bad_response" };
  return { ok: true, rules: normalizeRules(raw) };
}

export type RulesSync =
  | { status: "off" }
  | { status: "misconfigured"; error: string }
  | { status: "unreachable"; error: string }
  | { status: "csp_empty" }
  | { status: "unchanged" }
  | { status: "copied" };

/** Ask the CSP once and write its rules through to D1 when they differ (the cron, and the /admin/ tab). */
export async function syncRulesFromCsp(env: RulesEnv, fetchImpl: Fetch = fetch): Promise<RulesSync> {
  const setup = cspRulesSetup(env);
  if ("off" in setup) {
    if (setup.off === "off") return { status: "off" };
    console.error("[rules] CSP rules switched on but not configured:", setup.off);
    return { status: "misconfigured", error: setup.off };
  }
  const answer = await fetchCspRules(setup.cfg, fetchImpl);
  if (!answer.ok) {
    console.error("[rules] CSP rules not read:", answer.error);
    return { status: "unreachable", error: answer.error };
  }
  if (!answer.rules) return { status: "csp_empty" };
  let current: Rules | null;
  try {
    current = await readD1(env.DB);
  } catch (err) {
    console.error("[rules] could not read the D1 copy:", String(err).slice(0, 160));
    return { status: "unreachable", error: "d1_read" };
  }
  if (current && JSON.stringify(current) === JSON.stringify(answer.rules)) return { status: "unchanged" };
  try {
    await saveD1Rules(env.DB, answer.rules);
  } catch (err) {
    console.error("[rules] could not write the D1 copy:", String(err).slice(0, 160));
    return { status: "unreachable", error: "d1_write" };
  }
  console.log("[rules] copied the CSP rules into D1");
  return { status: "copied" };
}
