-- SMS consent evidence (sales off GHL Phase 14, Michael 2026-12-06: the disclosure under the phone step is approved as
-- written). The phone step's Continue and the full submit send the disclosure version; the Worker accepts only the
-- current version from an allowed Origin and stamps the rest itself. An abandonment save never writes these.
--   sms_consent       = the disclosure version the visitor agreed to ('sms-v1')
--   sms_consent_at    = server time of the latest consenting save (ISO-8601, UTC)
--   sms_consent_ip    = the request IP of that save
--   sms_consent_phone = the E.164 number consented (the row's phone at that moment, so a later edit stays visible)
--   sms_consent_url   = the page the disclosure was shown on (origin + path, never the query string)
-- Pushed to the CSP with the other lead columns (csp-push-columns.ts); the push triggers stamp the change.
ALTER TABLE leads ADD COLUMN sms_consent TEXT;
ALTER TABLE leads ADD COLUMN sms_consent_at TEXT;
ALTER TABLE leads ADD COLUMN sms_consent_ip TEXT;
ALTER TABLE leads ADD COLUMN sms_consent_phone TEXT;
ALTER TABLE leads ADD COLUMN sms_consent_url TEXT;
