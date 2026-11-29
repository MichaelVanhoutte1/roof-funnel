/**
 * Where the disqualify rules come from (sprint roof-funnel-d1-retire, `settings.rules` → CSP `funnel_rules`).
 *
 * The rules are edited on Lead Scoring in the roof CSP. The Worker asks the CSP's signed `POST /webhook/funnel/rules`
 * (`rules.get`, Standard Webhooks with FUNNEL_LEADS_SECRET, the same caller and secret as the lead push):
 *   - the CSP holds rules           → those rules (origin "csp");
 *   - the CSP holds none yet        → this funnel's own D1 copy, `settings.rules` (origin "funnel"), so shipping this
 *                                     before the one-time copy changes nothing;
 *   - the CSP cannot be reached     → the last copy the CSP gave this isolate, else the D1 copy. Routing never waits on
 *                                     a CSP outage for more than one 3 s timeout per isolate per 30 s, and never falls
 *                                     back to the defaults while a stored copy exists.
 * Off (D1 only, as before) unless CSP_RULES_ENABLED = "true" with a valid CSP_LEADS_URL and FUNNEL_LEADS_SECRET.
 * Results are cached 30 s per isolate, as before. Logs carry codes only, never the rules.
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

/** "csp" = Lead Scoring in the CSP; "funnel" = this funnel's D1 copy; "default" = nothing stored anywhere. */
export type RulesOrigin = "csp" | "funnel" | "default";

export type LoadedRules = {
  rules: Rules;
  origin: RulesOrigin;
  /** What the CSP said: true = it holds rules, false = none yet, null = not asked (switch off) or not reachable. */
  cspStored: boolean | null;
};

export const RULES_TTL_MS = 30_000;
const CSP_TIMEOUT_MS = 3_000;
export const CSP_RULES_PATH = "/webhook/funnel/rules";

type Fetch = typeof fetch;

let cache: { loaded: LoadedRules; at: number } | null = null;
/** The last rules the CSP returned in this isolate: the fallback while it is unreachable. */
let lastCsp: Rules | null = null;

/** Test hook: forget the cache and the last CSP copy. */
export function resetRulesCache(): void {
  cache = null;
  lastCsp = null;
}

/** Put a just-saved D1 copy in the cache (the funnel /admin/ editor, only while the CSP holds no rules). */
export function cacheSavedRules(rules: Rules): void {
  cache = { loaded: { rules, origin: "funnel", cspStored: false }, at: Date.now() };
}

/** The signed rules URL and secret, or null when the CSP source is off or misconfigured. */
export function cspRulesConfig(env: RulesEnv): { url: string; secret: string } | null {
  if ((env.CSP_RULES_ENABLED ?? "").trim().toLowerCase() !== "true") return null;
  const secret = (env.FUNNEL_LEADS_SECRET ?? "").trim();
  if (secret.length < SECRET_MIN_LENGTH) return null;
  let base: URL;
  try {
    base = new URL((env.CSP_LEADS_URL ?? "").trim());
  } catch {
    return null;
  }
  if (base.protocol !== "https:" || !CSP_HOSTS.includes(base.hostname)) return null;
  return { url: new URL(CSP_RULES_PATH, base.origin).toString(), secret };
}

type CspAnswer = { ok: true; rules: Rules | null } | { ok: false; error: string };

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

/** This funnel's D1 copy; null = nothing stored. Throws on a database error. */
async function readD1(db: D1Database): Promise<Rules | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'rules'").first<{ value: string }>();
  return row?.value ? normalizeRules(JSON.parse(row.value)) : null;
}

/** The rules in force and where they came from. `fresh` skips the cache (the /admin/ editor). */
export async function loadRulesInfo(env: RulesEnv, opts: { fresh?: boolean; fetchImpl?: Fetch } = {}): Promise<LoadedRules> {
  if (!opts.fresh && cache && Date.now() - cache.at < RULES_TTL_MS) return cache.loaded;
  const cfg = cspRulesConfig(env);
  let cspStored: boolean | null = null;
  if (cfg) {
    const answer = await fetchCspRules(cfg, opts.fetchImpl);
    if (answer.ok && answer.rules) {
      lastCsp = answer.rules;
      return remember({ rules: answer.rules, origin: "csp", cspStored: true });
    }
    if (answer.ok) {
      cspStored = false;
      lastCsp = null; // the CSP row was removed: do not keep routing on an old copy of it
    } else {
      console.error("[rules] CSP rules not read:", answer.error);
      // Cached like any answer, so an outage costs one timeout per isolate per 30 s, not one per lead.
      if (lastCsp) return remember({ rules: lastCsp, origin: "csp", cspStored: null });
    }
  }
  let d1: Rules | null;
  try {
    d1 = await readD1(env.DB);
  } catch (err) {
    console.error("[rules] could not load, using defaults:", String(err).slice(0, 160));
    return { rules: DEFAULT_RULES, origin: "default", cspStored }; // not cached: try again on the next request
  }
  return remember(d1 ? { rules: d1, origin: "funnel", cspStored } : { rules: DEFAULT_RULES, origin: "default", cspStored });
}

function remember(loaded: LoadedRules): LoadedRules {
  cache = { loaded, at: Date.now() };
  return loaded;
}

/** The rules in force (see the header). */
export async function loadRules(env: RulesEnv): Promise<Rules> {
  return (await loadRulesInfo(env)).rules;
}
