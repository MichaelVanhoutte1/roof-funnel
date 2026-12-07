/**
 * The survey's consent saves, run in jsdom with the REAL assets/survey-consent.js + assets/survey.js (fetch stubbed):
 * an idle save without consent never swallows the phone step's consenting save; a keyboard Enter / "Done" submit sends
 * no consent (it focuses Continue and says so); a tap on Continue sends consent exactly once; the application re-sent for
 * a fresh booking token (CSP booking) carries no SMS consent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const ASSETS = new URL("../../assets/", import.meta.url);
const CONSENT_JS = readFileSync(new URL("survey-consent.js", ASSETS), "utf8");
const SURVEY_JS = readFileSync(new URL("survey.js", ASSETS), "utf8");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Call = { path: string; body: Record<string, unknown> };

/** `answer` = what the API says to a path (default: a bare ok). */
async function openAtPhoneStep(answer?: (path: string) => { status?: number; body: unknown } | undefined) {
  const dom = new JSDOM(`<!doctype html><html><body><div id="dealer-survey" data-api="https://api.test"></div></body></html>`, {
    url: "https://startroofrejuvenating.com/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const w = dom.window as unknown as Window & typeof globalThis & { eval(code: string): unknown };
  const calls: Call[] = [];
  w.fetch = ((url: string, init?: { body?: string }) => {
    calls.push({ path: new URL(url).pathname, body: init?.body ? JSON.parse(init.body) : {} });
    const a = answer?.(new URL(url).pathname);
    return Promise.resolve(new Response(JSON.stringify(a?.body ?? { ok: true }), { status: a?.status ?? 200 }));
  }) as unknown as typeof fetch;
  w.eval(CONSENT_JS);
  w.eval(SURVEY_JS);
  const d = w.document;
  const field = (id: string) => d.getElementById(id) as HTMLInputElement;
  const ctaOf = (input: HTMLElement) => input.parentElement!.querySelector("button.sv-cta") as HTMLButtonElement;
  const type = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  const choose = async (label: string) => {
    const b = [...d.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith(label)) as HTMLButtonElement;
    b.click();
    await wait(350);
  };
  type(field("sv-city"), "Tampa, FL");
  ctaOf(field("sv-city")).click();
  await choose("I own a business");
  await choose("Yes, I have $25,000+");
  type(field("sv-name"), "Test Applicant");
  ctaOf(field("sv-name")).click();
  type(field("sv-email"), "test.applicant@example.com");
  ctaOf(field("sv-email")).click();
  const phone = field("sv-phone");
  await wait(300); // the step's own focus helper re-focuses the field at 50 and 200 ms
  type(phone, "3125021234");
  return { w, d, calls, choose, phone, phoneCta: ctaOf(phone), firstCta: ctaOf(field("sv-city")), close: () => w.close() };
}

const partials = (calls: Call[]) => calls.filter((c) => c.path === "/lead/partial");
const consenting = (calls: Call[]) => partials(calls).filter((c) => c.body.sms_consent === "sms-v1");

test("an idle save without consent, then Continue: the second save carries the consent", async () => {
  const s = await openAtPhoneStep();
  try {
    await wait(6_900); // the phone-settle timer (6 s + 0.5 s) sends an unforced save
    assert.equal(partials(s.calls).length, 1, "the idle save went out");
    assert.equal(partials(s.calls)[0].body.sms_consent, undefined, "the idle save carries no consent");
    s.phoneCta.click();
    await wait(50);
    const c = consenting(s.calls);
    assert.equal(c.length, 1, "the consenting save is not swallowed");
    assert.equal(c[0].body.credit_consent, "soft-pull-v2");
    assert.equal(c[0].body.sms_consent_url, "https://startroofrejuvenating.com/");
  } finally {
    s.close();
  }
});

test("Enter / Done in the field sends no consent: Continue gets focus and the note says to tap it", async () => {
  const s = await openAtPhoneStep();
  try {
    const form = s.phone.form!;
    form.requestSubmit(); // no submitter (keyboard Done on some browsers)
    form.requestSubmit(s.firstCta); // implicit submission: the form's default button, not this step's Continue
    await wait(50);
    assert.equal(consenting(s.calls).length, 0);
    assert.equal(partials(s.calls).length, 0);
    assert.equal(s.d.activeElement, s.phoneCta, "Continue has focus");
    assert.equal(s.d.getElementById("sv-phone-note")?.textContent, "Press Continue to agree and continue.");
    assert.equal(s.d.getElementById("sv-phone-note")?.getAttribute("aria-live"), "polite");
    assert.equal(s.phone.getAttribute("aria-describedby"), "sv-phone-consent");
    assert.equal(s.phoneCta.getAttribute("aria-describedby"), "sv-phone-consent");
  } finally {
    s.close();
  }
});

test("a tap on Continue sends the consent exactly once", async () => {
  const s = await openAtPhoneStep();
  try {
    s.phoneCta.click();
    s.phoneCta.click(); // a double tap
    await wait(50);
    assert.equal(consenting(s.calls).length, 1);
    assert.equal(partials(s.calls).length, 1);
  } finally {
    s.close();
  }
});

test("an expired booking token re-sends the application without its SMS consent, so the consent keeps its date", async () => {
  let tokens = 0;
  const s = await openAtPhoneStep((path) => {
    if (path === "/lead") return { body: { ok: true, route: "calendar", booking_token: `token-${++tokens}` } };
    if (path === "/slots") return tokens < 2 ? { status: 400, body: { ok: false, error: "Please complete the application first." } } : { body: { ok: true, configured: true, dates: {} } };
  });
  try {
    s.phoneCta.click();
    await wait(350);
    await s.choose("Right away");
    await wait(100);
    const [first, again, ...more] = s.calls.filter((c) => c.path === "/lead").map((c) => c.body);
    assert.equal(more.length, 0);
    assert.deepEqual([first.sms_consent, first.sms_consent_url], ["sms-v1", "https://startroofrejuvenating.com/"]);
    const { sms_consent: _v, sms_consent_url: _u, ...rest } = first;
    assert.deepEqual(again, rest, "the same application, SMS consent apart");
    assert.deepEqual(s.calls.filter((c) => c.path === "/slots").map((c) => c.body.booking_token), ["token-1", "token-2"]);
  } finally {
    s.close();
  }
});
