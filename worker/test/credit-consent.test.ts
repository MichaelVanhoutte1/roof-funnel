import { test } from "node:test";
import assert from "node:assert/strict";
import { CREDIT_CLAIM_SQL, CREDIT_CONSENT_SHOWN, CREDIT_CONSENT_STORED, creditConsentFrom } from "../src/credit-consent.ts";
import { insertLead, realDb } from "./csp-push-helpers.ts";

const SITE = "https://startroofrejuvenating.com";

test("v1 (cached pages) and v2 are accepted and kept as sent; anything else, or a foreign Origin, is no consent", () => {
  assert.equal(creditConsentFrom("soft-pull-v1", SITE, [SITE]), "soft-pull-v1");
  assert.equal(creditConsentFrom("soft-pull-v2", SITE, [SITE]), "soft-pull-v2");
  for (const v of [undefined, null, "", "soft-pull-v3", CREDIT_CONSENT_SHOWN, "SOFT-PULL-V2", 2]) {
    assert.equal(creditConsentFrom(v, SITE, [SITE]), null, String(v));
  }
  assert.equal(creditConsentFrom("soft-pull-v2", null, [SITE]), null);
  assert.equal(creditConsentFrom("soft-pull-v2", "https://evil.example", [SITE]), null);
});

test("the claim takes a row consented under v1, v2 or shown-without-version, once, and nothing else", async () => {
  const { db, d1 } = realDb();
  const values = [...CREDIT_CONSENT_STORED, "bogus", null];
  values.forEach((v, i) => insertLead(db, i + 1, { credit_consent: v, credit_identity: "id-x" }));
  const claim = async (id: number) =>
    (await d1.prepare(CREDIT_CLAIM_SQL).bind(id, CREDIT_CONSENT_STORED[0], CREDIT_CONSENT_STORED[1], CREDIT_CONSENT_STORED[2], "id-x").run()) as { meta: { changes: number } };
  const first = await Promise.all(values.map((_, i) => claim(i + 1)));
  assert.deepEqual(first.map((r) => r.meta.changes), [1, 1, 1, 0, 0]);
  const again = await Promise.all(values.map((_, i) => claim(i + 1)));
  assert.deepEqual(again.map((r) => r.meta.changes), [0, 0, 0, 0, 0], "once only");
  // another person's identity on the row is never claimed
  insertLead(db, 9, { credit_consent: "soft-pull-v2", credit_identity: "id-other" });
  assert.equal((await claim(9)).meta.changes, 0);
});
