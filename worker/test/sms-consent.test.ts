import { test } from "node:test";
import assert from "node:assert/strict";
import { consentPageUrl, SMS_CONSENT_VERSION, smsConsentFrom, storeSmsConsent } from "../src/sms-consent.ts";
import { SENT_COLUMNS } from "../src/csp-push-columns.ts";
import { insertLead, plain, realDb } from "./csp-push-helpers.ts";

const SITE = "https://startroofrejuvenating.com";
const ALLOWED = [SITE, "https://www.startroofrejuvenating.com"];

test("only the current version from an allowed Origin is consent", () => {
  assert.deepEqual(smsConsentFrom("sms-v1", `${SITE}/`, SITE, ALLOWED), { version: "sms-v1", url: `${SITE}/` });
  assert.equal(SMS_CONSENT_VERSION, "sms-v1");
  for (const v of [undefined, null, "", "sms-v0", "sms-v2", "SMS-V1", " sms-v1", 1, true, ["sms-v1"]]) {
    assert.equal(smsConsentFrom(v, `${SITE}/`, SITE, ALLOWED), null, String(v));
  }
  assert.equal(smsConsentFrom("sms-v1", `${SITE}/`, null, ALLOWED), null, "no Origin");
  assert.equal(smsConsentFrom("sms-v1", `${SITE}/`, "https://evil.example", ALLOWED), null, "foreign Origin");
});

test("the page URL keeps origin + path only, and only on the request's own origin", () => {
  assert.equal(consentPageUrl(`${SITE}/?utm_source=fb&fbclid=abc#x`, SITE), `${SITE}/`);
  assert.equal(consentPageUrl(`${SITE}/index.html?email=a@b.co`, SITE), `${SITE}/index.html`);
  // only pages that mount the survey
  assert.equal(consentPageUrl(`${SITE}/terms/`, SITE), null);
  assert.equal(consentPageUrl(`${SITE}/thankyou/`, SITE), null);
  assert.equal(consentPageUrl("https://evil.example/", SITE), null, "another origin");
  assert.equal(consentPageUrl("javascript:alert(1)", SITE), null);
  assert.equal(consentPageUrl("not a url", SITE), null);
  assert.equal(consentPageUrl(42, SITE), null);
  // consent needs the survey page: no page, or another page, is no consent
  assert.equal(smsConsentFrom("sms-v1", undefined, SITE, ALLOWED), null);
  assert.equal(smsConsentFrom("sms-v1", `${SITE}/privacy-policy/`, SITE, ALLOWED), null);
});

test("the evidence is written to the row (server time, IP, number) and the push sends it", async () => {
  const { db, d1 } = realDb();
  insertLead(db, 1);
  const before = plain(db.prepare("SELECT csp_changed_at FROM leads WHERE id = 1").get());
  assert.equal(await storeSmsConsent(d1, 1, "+15555550123", "203.0.113.9", { version: "sms-v1", url: `${SITE}/` }), true);
  const row = plain(db.prepare("SELECT sms_consent, sms_consent_at, sms_consent_ip, sms_consent_phone, sms_consent_url, csp_changed_at FROM leads WHERE id = 1").get());
  assert.equal(row.sms_consent, "sms-v1");
  assert.match(String(row.sms_consent_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(row.sms_consent_ip, "203.0.113.9");
  assert.equal(row.sms_consent_phone, "+15555550123");
  assert.equal(row.sms_consent_url, `${SITE}/`);
  assert.ok(String(row.csp_changed_at) > String(before.csp_changed_at), "the push trigger marks the row changed");
  for (const c of ["sms_consent", "sms_consent_at", "sms_consent_ip", "sms_consent_phone", "sms_consent_url"]) {
    assert.ok(SENT_COLUMNS.lead.includes(c), `${c} is pushed`);
  }
  assert.ok(!SENT_COLUMNS.email_capture.includes("sms_consent"), "captures carry no consent");
});

test("a write failure is reported, never thrown", async () => {
  const broken = { prepare() { return { bind() { return { run: async () => { throw new Error("D1 down"); } }; } }; } };
  const orig = console.error;
  console.error = () => {};
  try {
    assert.equal(await storeSmsConsent(broken, 1, "+15555550123", null, { version: "sms-v1", url: `${SITE}/` }), false);
  } finally {
    console.error = orig;
  }
});
