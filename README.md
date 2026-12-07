# roof-funnel

Static, dependency-free Start Roof Rejuvenating dealer funnel (originally a GoHighLevel funnel),
served from GitHub Pages at **https://startroofrejuvenating.com**.

Every page is the funnel's own custom-code block, captured verbatim from the live GHL page payload on
2026-10-14, wrapped in the same section / row / column shell and the same page-level CSS the page
builder applied, so the rendered result is the same pixel for pixel.

| Path | Source GHL page | Notes |
| --- | --- | --- |
| `/` | Funnel (`/`) | Opt-in: Cortana video VSL + dealer application survey |
| `/thankyou-page/` | Thankyou Page | post-booking page, 15 proof screenshots |
| `/thankyou/` | Thankyou (clone, 2026-10-11) | same page without the first two proof screenshots |
| `/privacy-policy/` | Privacy Policy | |
| `/terms/` | none (new page, 2026-11-19) | Terms of Service, incl. the SMS program terms (`/terms/#sms`) |

## Application survey (custom form)

The ROASForm embed on the opt-in page is replaced by a custom survey (`assets/survey.js` +
`assets/survey.css`, no build step) modelled on the Stone Systems funnel survey: one question per
screen, tap answers auto-advance, endowed progress bar, back button, Safari-safe slide strip, mobile
keyboard focus handling, honeypot, US/CA phone gating, and an abandonment partial-save once a valid
phone exists (tab hidden, page left, or 5 min idle).

Steps: timeline → business owner → capital → city → phone → email → name → **Check My Eligibility**.

Routing after submit (decided server-side):

| Answer / verdict | Result |
| --- | --- |
| capital = "No - I do not qualify to book a call" | not-a-fit panel, lead stored and sent to GHL with `qualified=false` |
| anything else | GHL booking calendar inline (prefilled), or the thanks panel while `data-calendar` is empty |
| honeypot, non US/CA IP, fake/test identity | thanks panel; nothing stored, nothing sent |

Configure on the `#dealer-survey` element in `index.html`:
`data-api` = Worker base URL, `data-calendar` = GHL booking-widget URL
(`https://api.leadconnectorhq.com/widget/booking/<calendarId>`). Set the calendar's post-booking
redirect to `https://startroofrejuvenating.com/thankyou-page/` so the Add To Calendar button works.

## API (`worker/`)

Cloudflare Worker at `https://api.startroofrejuvenating.com` with a D1 database (`roof-funnel-leads`).

- `POST /lead` and `POST /lead/partial`: CORS origin check → 8/min rate limit (binding) + 40/h (D1)
  → honeypot → IP country → validation gate (reject 400 / ghost silent / process) → D1 upsert by phone
  (a partial never overwrites a full; a full upgrades the partial, also under `superseded_phone`) →
  GHL inbound webhook pushed in the background with `ghl_status` recorded on the row.
- `GET /leads?since=<ISO>&limit=<n>` with `Authorization: Bearer <ADMIN_TOKEN>`: JSON export.
- Secrets (Doppler `roofreju-csp`/`prd`, synced on deploy): `GHL_WEBHOOK_URL` (LeadConnector inbound-webhook workflow URL;
  until set, rows get `ghl_status=skipped`), `ADMIN_TOKEN`, and `TWILIO_ACCOUNT_SID` + `TWILIO_API_KEY_SID` +
  `TWILIO_API_KEY_SECRET` for the carrier lookup of each applicant's phone (Twilio Lookup v2 line type; an
  unprovisioned number is refused at the phone step, VoIP / landline is shown on the Leads tab; unset = no lookups;
  Stone Systems' Twilio account for now — Michael, 2026-11-10). Optional vars:
  `FAKE_LEAD_TEST_PHONE_PREFIXES`, `FAKE_LEAD_INTERNAL_EMAIL_DOMAINS`.
- Laptop copies of the secrets live in Doppler project `roofreju-csp` (config `dev`; `doppler.yaml` in the repo root,
  `doppler setup --no-interactive` once per clone). The Worker itself reads `wrangler secret put` values, not Doppler;
  Doppler is for scripts and previews run from the laptop (`doppler run -- ...`). Never print values (`doppler secrets --only-names`).
- Dev: `cd worker && npm install && npm test && npm run typecheck`; `npx wrangler dev --local --port 8787`
  (add `--var "ALLOWED_COUNTRIES:US,<your country>"` when testing from outside the US — the geo gate is US only
  since 2026-11-10 and silently drops everything else); deploy with `npm run deploy`, migrations with `npm run migrate`.

Logs mask names, phones and emails.

## Lead push to the CSP

The roof CSP holds every lead as the system of record; D1 stays the Worker's working store and outbox
(`worker/src/csp-push.ts`, columns `worker/src/csp-push-columns.ts`, alerts `worker/src/csp-push-health.ts`, signer
`worker/src/webhook-signature.ts`, migration `0014_csp_lead_push.sql`). The Worker keeps creating the GHL contact and
booking exactly as before; the CSP never writes to GHL.

- **What is sent:** every row of `leads` and `email_captures`, as `{ source: "roof-funnel", schema: 2, records: [{ kind:
  "lead" | "email_capture", d1_id, row }] }`, at most 100 records and 900 KB per request, `POST` to `CSP_LEADS_URL`.
  `row` holds an explicit allowlist of columns under their D1 names (`csp-push-columns.ts`: the contract's columns,
  `tracking` parsed from its JSON, INTEGER columns rounded, plus `csp_changed_at`). `credit_identity` and the outbox
  bookkeeping are never sent, and a column a later migration adds is not sent until it is classified there (a test
  fails until then). Signed with Standard Webhooks v1 (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64
  HMAC-SHA256 of id.timestamp.body>`, key = the secret's UTF-8 bytes). Redirects are never followed. The CSP answers
  `applied` / `unchanged` / `rejected` per record.
- **Ordering (schema 2):** the CSP applies a record only when `row.csp_changed_at` is strictly newer than what it holds.
  `updated_at` moves only on a survey save or a booking, so ordering on it would drop the credit result, route, GHL
  status, outcome sync and identity wipes as "unchanged". A CSP that only accepts schema 1 answers 400, and the rows
  stay pending.
- **Change tracking:** `csp_changed_at` is moved forward by SQLite triggers on every write to a row (survey save,
  route, credit result, phone lookup, GHL status, booking, outcome sync, manual outcomes), so no write site has to
  remember the push and `updated_at` keeps its meaning. A row is pending while `csp_synced_updated_at` (the stamp the
  CSP last acknowledged) is empty or older; an acknowledgement or a failure only counts against the stamp that was sent.
  Failures count `csp_sync_attempts` and keep `csp_sync_error`; a record the CSP refuses waits `csp_next_attempt_at`
  (2 minutes doubling to 24 hours), cleared by any new write to the row.
- **When:** right after a visitor's write (lead submit once its route is settled, email capture, booking), in the
  background, and a cron every 2 minutes (`*/2 * * * *`) that drains what is pending: up to 3 × 100 rows per run, half
  of each batch kept for email captures, rows that never failed first, then oldest change. A run stops at the first
  failed request; a refused record does not stop it. The first run after switching on is the backfill of every
  historical row.
- **Alerts:** #lead-alerts (`SLACK_LEAD_ALERTS_WEBHOOK`) hears when the push has failed for 30 minutes straight (CSP
  down, secret mismatch, wrong schema, the switch on with a bad URL or secret) and when the CSP refuses records, each at
  most every 6 hours, with counts and error codes only. `GET /admin/report` carries the same numbers as `cspPush`.
- **Config:** `CSP_LEADS_PUSH_ENABLED` (`wrangler.toml` var, `"false"` by default), `CSP_LEADS_URL` (var, empty by
  default), secret `FUNNEL_LEADS_SECRET` (Doppler `roofreju-csp`/`prd`, synced on deploy; the same value as the CSP's,
  at least 32 characters). Nothing is sent unless all three are set. Keep the two vars in `wrangler.toml`, not in
  Doppler (the secret sync would clash with a var of the same name).
- **Target:** the production Worker sends to `https://csp-api.startroofrejuvenating.com/webhook/funnel-leads` only. It
  carries real lead PII and credit data, so it refuses any other host (`CSP_HOSTS`), roof staging included.
- **Deploy order:** the CSP side first (it must accept schema 2 and order on `csp_changed_at`), then `npm run migrate`,
  then `npm run deploy` (CI does both), then switch on. A Worker running without 0014 logs the push as failed (and
  alerts after 30 minutes if switched on) and captures leads as before.

## Video watch tracking (per lead)

Who watched which video, and how much, on each lead, so it can be set against show rate. Cortana keeps its own watch
data on its own server with no API to read it back, so the funnel measures it alongside (Cortana's embed is untouched).
Since 2026-11-24 the data lives in the roof CSP (Michael: "the video tracking should happen in Supabase, not in the
database of the funnel"): the pages post straight to the CSP, and the Worker has no video code.

- **Script:** `assets/video-watch.js` on `/`, `/info/` and `/thankyou-page/`. It tracks every Cortana player
  (`ckv_embed_<uuid>`, a plain `<video>`), every `<wistia-player media-id>` (Wistia Aurora events `time-update`, `play`,
  `pause`, `ended`, `seeking`, `seeked`; properties `currentTime`, `duration`, `muted`, `volume`, `state`) and the
  Vidalytics VSL (`vidalytics_embed_<embedId>`, a plain `<video>`).
- **Per video:** `key` (`cortana:<uuid>` | `wistia:<mediaId>` | `vidalytics:<embedId>`; the Cortana main video is
  `cortana:21b86bdd-8912-4522-825d-920c79c0f6ef`), `duration`, `max_pct` (the furthest position reached while playing ÷
  duration, 0–100) and `watched_seconds` (the union of the played ranges, so seeks and replays are not double-counted).
  Only audible playback counts: Cortana and Vidalytics start a silent muted preview on load. Ranges are kept in
  localStorage (`srr_vw_v1`), so a reload or a later visit on the same device adds up.
- **Identity:** Cortana's `ak_tid` (cookie, legacy cookie `ak_session_id`, localStorage `ak_fallback_ak_tid`), our own
  visitor id `srr_vid` (cookie on `.startroofrejuvenating.com` for a year + localStorage), and `?cid=` (GHL contact id; put
  `?cid={{contact.id}}` on the page link in GHL texts and emails), `?email=`, `?phone=` from the URL. The survey adds
  `ak_tid` and `srr_vid` to the lead's `tracking`.
- **Sent:** `POST https://csp-api.startroofrejuvenating.com/public/video-watch` (the script tag's `data-api` +
  `/public/video-watch`) as `text/plain` JSON (no preflight) every 15 s while a video plays, after a pause or the end,
  and by `sendBeacon` when the page is hidden or left; only videos whose figures moved. `?vw_debug=1` logs each payload.
- **The CSP side** (roofreju-csp `backend/src/modules/leads/videos/`, table `lead_video_watches`): only this site's two
  origins, 60 posts a minute per IP, 8 KB and 30 videos per post, catalog video keys only (a new Wistia or Cortana video
  needs a line in its `lead-video-catalog.ts`), monotonic merge, lead resolution by GHL contact id → phone → email → the
  viewer's linked rows → the lead's tracking ids, linked later when the lead is pushed; always 204. There is no geo gate
  there (no Cloudflare in front of the CSP API).
- **D1 leftovers:** the `video_watches` table and the `leads.video_watches` column (migration 0015) stay until D1 is
  retired; nothing writes them, and `video_watches` is no longer pushed to the CSP (held back in `csp-push-columns.ts`).
- **Deploy order:** the CSP release that serves `/public/video-watch` must be on prod BEFORE this site's change ships
  (a merge to main publishes the pages), or the beacons go nowhere.

## Soft credit check (SimpleCheck)

A completed application whose capital answer starts with "Yes" gets one SimpleCheck Qualify pre-qualification
(`worker/src/simplecheck.ts`, `POST https://api.simplecheck.ai/api/pre-qualification`, token in the JSON body).
It runs in the background after the lead is stored (`creditFlow` in `worker/src/index.ts`), so capture, routing
and booking never wait on it and never fail because of it.

- **Consent gate:** the survey shows the disclosure under its submit button and sends
  `credit_consent: "soft-pull-v2"` with the full submit. The flag counts only on `/lead` with an allowed `Origin`.
  The version, time and IP are stored (`credit_consent`, `credit_consent_at`, `credit_consent_ip`). Change the
  disclosure wording → bump the version in `assets/survey-consent.js` and `worker/src/credit-consent.ts` together.
  v2 (2026-12-06) is the same credit wording inside the combined disclosure that also covers calls and texts. The
  Worker accepts v1 (pages opened before that deploy) and v2 and records the version actually sent; an abandonment save
  (credit check by the 2026-11-10 ruling, no version sent) records `soft-pull-shown` (`worker/src/credit-consent.ts`).
  Remove `soft-pull-v1` from the accepted list 7 days after PR #49 deploys to prod.
- **SMS consent (sales off GHL Phase 14):** the same disclosure covers calls and texts about the application and
  scheduled calls. The phone step's Continue and the full submit also send `sms_consent: "sms-v1"` and
  `sms_consent_url` (origin + path); the Worker accepts only the current version from an allowed `Origin`, sent from a
  page that mounts the survey (`SURVEY_PATHS`, today `/`), and stores `sms_consent`, `sms_consent_at` (server time),
  `sms_consent_ip`, `sms_consent_phone` (the E.164 number consented) and `sms_consent_url` (`worker/src/sms-consent.ts`,
  migration 0017). An abandonment save never carries it, and only a tap on the phone step's own Continue (disclosure in
  view) sends it: a keyboard Done / Enter only scrolls the disclosure into view, focuses Continue and says "Press Continue
  to agree and continue.". An earlier idle or pagehide partial never swallows the consenting save (`consentSent`). The
  saves live in `assets/survey-consent.js` (loaded before `survey.js`), tested in jsdom by
  `worker/test/survey-consent.test.ts`. Pushed to the CSP with the other lead columns. Change the texting wording →
  bump `SMS_CONSENT` in `assets/survey-consent.js` and `SMS_CONSENT_VERSION` together.
- **Not checked:** not-qualified leads, partials, submits without the flag, non-US IP countries, names that are
  not a plain first + last name, and anything over the daily cap (`SIMPLECHECK_DAILY_CAP`, default 40 per 24 h).
- **One check per person:** rows are reused by phone, so `credit_identity` (SHA-256 of name + email + phone)
  records who was checked. A different person on the same row wipes the earlier consent and result; the same
  person on a new row within 30 days reuses the earlier result instead of pulling again.
- **Stored:** `credit_status` (`success` / `invalid` / `queued` / `skipped` / `error`), score, offer status and
  amounts, debt-to-income, income, credit freeze, `credit_prequal_id`. The address / alternate-email enrichment
  SimpleCheck returns is not read or stored. `error` and `skipped` release the row so a later submit can retry.
- **Shown to the team:** GHL custom fields written by contact id (Credit Score, Credit Offer Status, Credit
  Offer Amount, Debt To Income, Estimated Income, Credit Freeze) and a follow-up message in #lead-alerts. A
  paused account, rejected token, rate limit or reached cap posts one notice per 6 hours.
- **Config:** secret `SIMPLECHECK_API_TOKEN` (`npx wrangler secret put SIMPLECHECK_API_TOKEN`); unset = no checks.
  `SIMPLECHECK_MODE = "off"` in `wrangler.toml` pauses them. SimpleCheck bills per successful report and returns
  a cached result for the same person within 7 days; limit 100 requests/hour.
- **Deploy order:** `npm run migrate` first, then `npm run deploy`. (A Worker deployed without the columns still
  captures and routes leads; only the credit step fails, and logs it.)
- **Local run:** `--var SIMPLECHECK_API_TOKEN:stub --var SIMPLECHECK_API_URL:http://127.0.0.1:<port>/api/pre-qualification`
  against a stub (the override is honoured for localhost only), plus `--var "CORTANA_WEBHOOKS:{}"` so test leads
  never reach the real step webhooks.

## Lead tracking, rules and outcomes (admin page)

`/admin/` is a private page (noindex; sign in with the Worker's `ADMIN_TOKEN`, kept in that tab's sessionStorage so the
vendor scripts on the public funnel pages can never read it; the page itself loads no third-party script).
It calls the Worker's `/admin/*` endpoints (`worker/src/admin.ts`, bearer token, allowed `Origin` only).

- **Overview** (`report.ts`): leads, book %, setter show %, closer show %, close % and cash per booked call, per answer,
  credit band, funnel result, ad source and device.
- The page is laid out like CSP's shell: a 256px sidebar (Sales › Leaderboard / Appointments / Lead Scoring, then Leads,
  Rules, Sign out) and a page header with the date range; on narrow screens the sidebar slides in from a menu button.
- **Sales Leaderboard** and **Appointments** (`sales.ts`, `assets/admin-sales.js`, `GET /admin/sales`): the same views as
  CSP's `/commission-tracker` and `/sales-appointments`, read-only. One row per appointment (setter call from the funnel,
  closer call from the closer calendars), placed in the date range by its own start time. Leaderboard per closer
  (total appts, taken, show rate, closed, close rate, cash, AOV, $/taken, $/booked; "Ranked by" cash / close rate / AOV /
  $ per taken) and per setter (booked, showed, show rate, closed, close rate, cash basis, AOV); a close is attributed to
  the rep who held that lead's call. Reps are GHL users (`setter_host`, `closer_host`, names cached in `settings.ghl_users`).
- **Rules** (`rules.ts`, stored in D1 `settings.rules`): a disqualify switch per answer plus credit rules (minimum score,
  minimum financing offered, minimum income, no credit file, credit freeze). Defaults = only the "No" capital answer.
  Edited on Lead Scoring in the roof CSP: with `CSP_RULES_ENABLED`, the 2-minute cron copies the CSP's rules into
  `settings.rules` (`rules-source.ts`), and routing keeps reading D1 only. While the CSP holds no rules, this Rules tab
  stays the editor; once it does, the tab is read-only.
  A disqualified lead is stored with `route = 'dq'` and `dq_reason` (`answer:<question>` / `credit:<rule>`) and never sees
  the calendar; it is not alerted in Slack, not synced to GHL and not sent as a "qualified" event.
- **Credit rules** make the submit wait for the soft credit check (at most 10 s, `CREDIT_ROUTING_WAIT_MS`). A check that
  cannot run never disqualifies anyone; a late one lets the lead see the calendar, and `/book` judges the stored result
  again before a call is booked. A resubmit (with or without the consent flag) is judged on the stored result. With no
  credit rule on, the check stays in the background.
- **Deploy order:** `npm run migrate`, then `npm run deploy`. A Worker running without migration 0007 still captures and
  routes leads on the default rules (the route reason and the rules table are best effort).
- **Outcomes** (`outcomes.ts`, cron every 30 minutes and the page's "Sync outcomes now"; all read-only):
  1. GHL Sales Pipeline stage, status and value per contact (setter DQ, to closer, won, cash): the most recently changed
     opportunity of a contact, written to that contact's newest lead row only.
  2. GHL call log for booked leads. The setter call is a phone call: a completed call of 2 minutes or more = showed
     (`SHOW_MIN_CALL_SECONDS`; measured on 99 past booked leads: every lead moved past the setter had one, no no-show did).
  3. Appointments: the Setter Calendar (`GHL_CALENDAR_ID`, else a calendar named "…setter…"; last 7 days + next 30) refreshes
     `appointment_id/_start/_status` and `setter_host` on the row already holding that appointment, so Overview "booked"
     follows GHL (reschedules, cancellations, calls a setter books by hand for an applicant). A hand-set GHL status of
     showed / noshow counts as a witness for both setter and closer calls, below the measured signals. Closer appointments
     (calendars named "…closer…", Google Meet links, host = the GHL user the appointment is assigned to, stored as
     `closer_host`) and who attended: Google Meet participants, read as the host through a service account
     with domain-wide delegation (`GOOGLE_MEET_SERVICE_ACCOUNT` = the key JSON; scope `meetings.space.readonly` delegated
     in the roof Workspace admin console, `google.ts`). No per-person authorization: a new closer only needs a Workspace
     account. A conference is listed for everyone who joined it, so a call hosted from outside the Workspace (e.g. a
     @stonesystems.io account) is still read through the other closers' tokens when one of them sat in; otherwise it
     stays stage-based. The PIT needs the `users.readonly` scope for the host lookup. The attendance source is per run:
     Meet when the key parses, else Fathom (`FATHOM_API_KEY`), else nothing (the pipeline stage decides). Meet records
     expire after 30 days; the sync looks back 14. Verified live 2026-11-09 (Fathom path still unexercised). The key can
     act as any Workspace user for Meet data: treat the Worker secret as a Workspace-wide credential, rotate on exposure.
  4. Calls booked in the roof CSP (`csp-calls.ts`; their id is a UUID): the CSP is the truth for them. Step 3 writes
     over one only once it was cancelled or missed and GHL holds a live call that starts later; one signed `POST /webhook/funnel/booking/calls` per run (only while there are any, last 14 days and
     ahead, at most 100; more shows as a sync problem) copies their time, status, host and Meet code from the CSP, first.
- Pipeline stage names are mapped in `report.ts` (`STAGE_FACTS`). A renamed or new stage shows up on the page as
  "not recognised" until it is added there.
- A sync run is budgeted for the Workers free plan (under 50 subrequests, D1 calls included): 12 call logs per run
  (2 when Meet is on) and 2 closer calls; the arithmetic is in `runOutcomeSync`. Settings keys: `rules`, `sync_status`,
  `ghl_users` (GHL user email → name). Deploy order: migrations first (0009 adds the setter columns and indexes; the
  sales endpoint fails on its own until then and the other tabs keep working), then the Worker.

## Native booking step

After a qualified submit the widget calls `POST /slots` (an older Worker gets `GET /slots`) on the Worker. When `GHL_PIT`, `GHL_LOCATION_ID`
and `GHL_CALENDAR_ID` are set, it renders its own calendar (month grid, time list, time-zone picker)
from GHL's free-slots API and books through `POST /book`, which upserts the contact, creates the
appointment on the calendar, stores the appointment on the lead row and redirects to
`/thankyou-page/` with the `date` / `event_start_time` / `event_end_time` / `timezone` params the
Add To Calendar button reads. Until those three values exist, `/slots` answers `configured:false`
and the widget falls back to the `data-calendar` GHL widget URL, or the thanks panel if that is
empty too. Set them with `npx wrangler secret put GHL_PIT` and the two ids in `wrangler.toml`
(or as secrets), then `npm run deploy`.

**Booking in the roof CSP** (`worker/src/booking.ts` + `csp-booking.ts`, CSP sprint `roof-sales-off-ghl` Phase 11, off by
default): with `CSP_FUNNEL_BOOKING_ENABLED = "true"` and the secret `BOOKING_TOKEN_SECRET` set, `POST /lead` hands a
qualified applicant a 2-hour booking token bound to their lead row (`booking-token.ts`), and `POST /slots` and
`POST /book` identify the visitor ONLY by that token (no token, a bad one, or a lead not routed to the calendar all get
the same answer: a typed phone never books, blocks or reveals an applicant). They keep every check above (the credit
rule re-checked on `/book`, the IP rate limits; slot reads have their own `RL_SLOTS` budget) and then read the lead's
free times from, and book in, the CSP over its signed `POST /webhook/funnel/booking/{slots,book}` (the `CSP_LEADS_URL`
host, `FUNNEL_LEADS_SECRET`). A slot read sends only the GHL contact id already stored; the upsert happens only on
`/book`, after the credit re-check. The booking lands on the lead row exactly like a GHL one (setter or closer columns
by the configured calendar, the CSP appointment id, the Meet code for a closer call; the outcome sync then keeps it in
step with the CSP, host included), then the CSP push and Cortana's
step follow; when the CSP answers that the lead already has a call, that call is recorded on the row but the visitor
only hears "You already have a call booked" (no time, no host). The token binds to whoever submitted the application:
the phone is typed, never proven, accepted (Michael 2026-12-06, no SMS code; CSP finding RR-057). When a slot read or booking answers
"Please complete the application first." (an expired token), the page re-sends the application it still holds once
and retries. `GET /slots` answers 409 "refresh" in that mode. Off, nothing changes: no token, `GET` / `POST /slots` and `/book` as before (the
phone identifies the lead there, as it always has).

## What is real vs. placeholder

Nothing is a placeholder. All embeds are the originals (Cortana video VSL and thank-you video, Wistia players, Google Drive previews, Google Slides warranty deck) and all 17 images that were
inlined as base64 on the GHL pages were decoded into real files under `assets/`.

## Tracking and third-party hooks

Cortana (ad attribution) gets one webhook per step, `CORTANA_WEBHOOKS` in `wrangler.toml` (`worker/src/cortana.ts`):

- survey steps `q1`…`q5`, `email`, `phone`, `qualified`: relayed server-side as they happen (`POST /event`, the lead handlers);
- stage milestones `setter_self_booked`, `setter_qualified`, `setter_disqualified`, `closer_booked`: read off the lead row
  (the funnel's own booking = `booked_at`; the GHL pipeline stage and closer appointment the outcome sync copies) and posted
  once per lead by the second cron (`5-55/10 * * * *`, 14 posts per run, `cortana_sent` claim table; `/book` posts its own
  booking straight away). This is what fills Cortana's stage columns; leads that reached a milestone before the webhook
  existed are caught up a batch per run. A key with no https URL is never posted — paste the step's webhook URL from Cortana
  to switch that column on. Every body carries the lead at the top level (`email`, `phone`, `first_name`, `last_name`) plus
  the flattened tracking, with `timestamp` = when the milestone happened as far as the row knows.

The funnel-level HEAD tracking code (Spendback pixel, five Meta pixels, Callix attribution) is in
every page's `<head>` between the `Funnel HEAD tracking code` comments. The funnel-level BODY code
on GHL could only run through `<img onerror>` hacks; here its two effects are plain markup instead:
the footer **Contact** link on the opt-in page and the **Your Pre-Call Resources** section at the
bottom of both thank-you pages.

Leftovers from the original page, by design (1:1 copy):

- The "Add To My Calendar" button reads `date` / `event_start_time` / `event_end_time` query
  params, while ROASForm sends `roasform_start` / `roasform_end`, so the button stays a `#` link.
  Same behaviour as the live page.

## Deliberate differences from the live page

- The live opt-in page never loads Poppins / Montserrat (no font-face reaches it), so it renders in
  the browser's fallback sans-serif. This copy does the same; a commented-out Google Fonts `<link>` in
  `index.html` loads them if you want the intended fonts.
- Pages have a `<title>` (the GHL pages had none, apart from the thank-you and privacy pages, which
  set their own).

## Hosting

GitHub Pages, branch `main`, root. `CNAME` holds the custom domain. DNS is a flattened CNAME at the
apex of `startroofrejuvenating.com` (Cloudflare, DNS-only) pointing at `michaelvanhoutte1.github.io`.

### Deploys: merge to `main` and nothing else

- **Site + admin page:** GitHub Pages rebuilds from `main` on every push (bump `?v=` in `admin/index.html`
  when `assets/admin*.js|css` change, or browsers keep the old file).
- **Worker + D1:** `.github/workflows/worker.yml`. Pull requests run the typecheck and unit tests; a push to
  `main` touching `worker/` runs them again, then `wrangler d1 migrations apply --remote`, then
  `wrangler deploy`. Needs one repository secret, `CLOUDFLARE_API_TOKEN` (Cloudflare token with
  *Workers Scripts: Edit* + *D1: Edit* on the account); the account id is in the workflow.
- **Worker secrets:** Doppler project `roofreju-csp`, config `prd`, holds them under the Worker's own names
  (`ADMIN_TOKEN`, `GHL_PIT`, `SIMPLECHECK_API_TOKEN`, `SLACK_LEAD_ALERTS_WEBHOOK`,
  `GOOGLE_MEET_SERVICE_ACCOUNT`, `FATHOM_API_KEY`, …). The deploy job's last step downloads that config with
  the repository secret `DOPPLER_TOKEN` (a Doppler service token for `roofreju-csp`/`prd`) and pushes it with
  `wrangler secret bulk`, so a secret added or rotated in Doppler is on the Worker after the next merge — or
  right away via *Actions → Worker → Run workflow*. Never `wrangler secret put` by hand. Config `dev` keeps
  the laptop-side names (`ROOF_FUNNEL_*`) that the scripts read.
- **Branches:** one PR per piece of work, always against `main`. A PR stacked on another branch merges
  into *that branch* when its base is not re-targeted, and nothing ships.
