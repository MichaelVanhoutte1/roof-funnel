/**
 * Dealer application survey — vanilla port of the Stone Systems opt-in survey.
 *
 * Mount: <div id="dealer-survey" data-api="https://api.example.com" data-calendar="<GHL booking widget URL>">
 *
 * Flow: city → owner → capital → name → email → phone → timeline → POST /lead → calendar | not-a-fit | thanks.
 * The phone step's Continue saves the lead (POST /lead/partial with the credit-check and SMS consent) so the soft credit check
 * runs while the visitor answers the timeline question; the final submit then finds the result already stored.
 * Abandonment: the same partial save, without consent, once a valid phone exists and the visitor leaves or idles.
 * The saves and their consent live in assets/survey-consent.js (load it first; tested in worker/test/survey-consent.test.ts).
 */
(function () {
  "use strict";

  var mount = document.getElementById("dealer-survey");
  if (!mount) return;

  var API = (mount.getAttribute("data-api") || "").replace(/\/+$/, "");
  var CALENDAR_URL = mount.getAttribute("data-calendar") || "";
  var THANKYOU_URL = mount.getAttribute("data-thankyou") || "/thankyou-page/";
  var HONEYPOT_FIELD = "contact_fax";
  var PREVIEW = /[?&]sv_preview=calendar/.test(window.location.search);

  var STEPS = [
    { key: "city", type: "text", q: "What city are you located in?", placeholder: "e.g. Tampa, FL", autocomplete: "address-level2", aria: "Your city" },
    { key: "business_owner", type: "choice", q: "Are you currently a business owner or looking to start one?",
      options: ["I own a business", "I want to start one"], aria: "Business owner" },
    { key: "capital", type: "choice",
      q: "To launch a roof rejuvenation business properly, you must have a minimum of $25,000 in accessible capital. Do you currently have this available?",
      options: ["Yes, I have $25,000+ available right now.", "Yes, I will use financing.", "No, I do not qualify to book a call."], aria: "Capital" },
    { key: "name", type: "text", q: "What is your full name?", placeholder: "First and last name", autocomplete: "name", aria: "Your name" },
    { key: "email", type: "email", q: "What is your email?", placeholder: "you@example.com", autocomplete: "email", aria: "Your email" },
    { key: "phone", type: "tel", q: "What is your personal phone number?", placeholder: "(555) 123-4567", autocomplete: "tel-national", aria: "Your mobile phone" },
    /* Last on purpose: the credit check started at the phone step finishes while this is answered. */
    { key: "timeline", type: "choice", q: "How soon are you planning to become a dealer/applicator in your city?",
      options: ["Right away", "Within 30 days", "More than 30 days"], aria: "Timeline", submit: true },
  ];
  var TOTAL = STEPS.length;
  var PHONE_STEP = 5;
  var ENDOWED_PROGRESS = [50, 60, 70, 78, 86, 92, 98];
  var AUTO_ADVANCE_MS = 250;
  var SURVEY_ABANDON_MS = 300000;
  var PHONE_SETTLE_MS = 6000;

  /* ---------------- tracking capture (first touch, sessionStorage) ---------------- */
  var TRACK_KEY = "funnel_tracking";
  var SESSION_KEY = "funnel_session_id";
  var TRACK_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid", "gclid",
    "campaign_id", "medium_id", "content_id", "fbc_id", "h_ad_id"];

  function sessionGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function sessionSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) {} }

  function sessionId() {
    var id = sessionGet(SESSION_KEY);
    if (!id) {
      id = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : "s" + Date.now() + "-" + Math.random().toString(36).slice(2, 11);
      sessionSet(SESSION_KEY, id);
    }
    return id;
  }

  function inferredSource(referrer, href) {
    if (/facebook\.com|fb\.com/.test(referrer) || href.indexOf("fbclid") !== -1) return "facebook";
    if (/google\./.test(referrer)) return "google";
    return undefined;
  }

  function contextTracking() {
    var w = window.innerWidth;
    var out = { viewport_width: w, viewport_height: window.innerHeight,
      device_type: w < 768 ? "mobile" : w < 1024 ? "tablet" : "desktop", session_id: sessionId() };
    try { out.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) {}
    if (document.referrer) out.referrer = document.referrer;
    return out;
  }

  function urlTracking() {
    var params = new URLSearchParams(window.location.search);
    var out = { landing_url: window.location.href, entry_page: window.location.pathname };
    TRACK_PARAMS.forEach(function (k) { var v = params.get(k); if (v) out[k] = v; });
    return out;
  }

  function captureTracking() {
    var fromUrl = urlTracking();
    var referrer = document.referrer || "";
    if (!fromUrl.utm_source) { var s = inferredSource(referrer, window.location.href); if (s) fromUrl.utm_source = s; }
    var existing = null;
    try { existing = JSON.parse(sessionGet(TRACK_KEY) || "null"); } catch (e) {}
    var hasParams = !!(fromUrl.utm_source || fromUrl.utm_medium || fromUrl.fbclid || fromUrl.gclid);
    var merged;
    if (existing && existing.landing_url && !hasParams) merged = Object.assign({}, existing, contextTracking());
    else merged = Object.assign({}, existing || {}, fromUrl, contextTracking(), {
      landing_url: fromUrl.landing_url || (existing && existing.landing_url),
      entry_page: fromUrl.entry_page || (existing && existing.entry_page),
      referrer: referrer || (existing && existing.referrer) });
    // Callix session (attribution pixel already on the page) when present.
    try { var cs = window.localStorage && localStorage.getItem("callix_sid"); if (cs) merged.callix_sid = cs; } catch (e) {}
    sessionSet(TRACK_KEY, JSON.stringify(merged));
  }

  function localGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function viewerCookie(name) {
    try {
      var parts = document.cookie ? document.cookie.split("; ") : [];
      for (var i = 0; i < parts.length; i++) {
        var eq = parts[i].indexOf("=");
        if (eq > 0 && parts[i].slice(0, eq) === name) return decodeURIComponent(parts[i].slice(eq + 1));
      }
    } catch (e) {}
    return null;
  }

  function trackingForSubmit() {
    var stored = null;
    try { stored = JSON.parse(sessionGet(TRACK_KEY) || "null"); } catch (e) {}
    var fromUrl = urlTracking();
    var out = Object.assign({}, contextTracking(), fromUrl, stored || {});
    out.landing_url = (stored && stored.landing_url) || fromUrl.landing_url;
    out.entry_page = (stored && stored.entry_page) || fromUrl.entry_page;
    out.utm_source = (stored && stored.utm_source) || fromUrl.utm_source || inferredSource(document.referrer || "", window.location.href);
    out.referrer = (stored && stored.referrer) || document.referrer || undefined;
    out.submitted_at = new Date().toISOString();
    // VSL hook test: which video option this visitor was shown (set by the inline script in index.html).
    var vsl = window.FUNNEL_VSL;
    if (vsl && vsl.hook) { out.vsl_hook = vsl.hook; out.vsl_cut = vsl.cut; }
    // Viewer ids, so the lead is linked to the videos this visitor watched (assets/video-watch.js posts them to the CSP,
    // which links its watch rows to the lead through these tracking ids):
    // Cortana's ak_tid and our own srr_vid (set by video-watch.js).
    var ak = viewerCookie("ak_tid") || viewerCookie("ak_session_id") || localGet("ak_fallback_ak_tid");
    if (ak && /^[A-Za-z0-9._:-]{8,128}$/.test(ak)) out.ak_tid = ak;
    var vid = viewerCookie("srr_vid") || localGet("srr_vid");
    if (vid && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(vid)) out.srr_vid = vid.toLowerCase();
    Object.keys(out).forEach(function (k) { if (out[k] === undefined || out[k] === "") delete out[k]; });
    return out;
  }

  captureTracking();
  window.addEventListener("load", captureTracking);

  /* ---------------- validation (client side; the API re-checks everything) ---------------- */
  /* Digits only; a leading country-code 1 is dropped (NANP area codes never start with 1). */
  function nationalDigits(v) { var d = (v || "").replace(/\D/g, ""); return d.length > 10 && d.charAt(0) === "1" ? d.slice(1) : d; }
  function formatPhone(d) {
    d = d.replace(/\D/g, "");
    if (d.length > 10) return d;
    if (d.length <= 3) return d.length ? "(" + d : "";
    if (d.length <= 6) return "(" + d.slice(0, 3) + ") " + d.slice(3);
    return "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + "-" + d.slice(6);
  }
  /** NANP shape: 10 digits, area + exchange start 2–9, no 555-01XX; toll-free passes here (ghosted server-side). */
  function phoneE164(digits) {
    if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
    if (digits.slice(0, 3) === "555" && digits.slice(3, 5) === "01") return null;
    return "+1" + digits;
  }
  function isValidEmail(v) { v = (v || "").trim(); return v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v); }

  /* ---------------- DOM ---------------- */
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "class") n.className = attrs[k];
      else if (k === "text") n.textContent = attrs[k];
      else if (k === "html") n.innerHTML = attrs[k];
      else if (attrs[k] != null && attrs[k] !== false) n.setAttribute(k, attrs[k] === true ? "" : attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }

  var isSafari = /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(navigator.userAgent);
  mount.classList.add("sv");
  if (isSafari) mount.classList.add("is-safari");

  var state = { step: 0, advancing: false, submitting: false, answers: {}, phone: "" };
  var refs = { inputs: {}, errors: {}, choices: {} };
  var advanceTimer = null, abandonTimer = null;
  var fullSent = false, phoneEditedAt = 0;
  /* The full application as last submitted, re-sent once for a fresh booking token (withFreshToken). Without its SMS
     consent: that was stored with the submit, and a re-send nobody tapped must not date it again. */
  var lastLeadBody = null;

  var form = el("form", { novalidate: true, autocomplete: "on" });
  var back = el("button", { type: "button", class: "sv-back", text: "← Back", hidden: true });
  var hp = el("div", { class: "sv-hp", "aria-hidden": "true" });
  hp.appendChild(el("label", { for: HONEYPOT_FIELD, text: "Fax" }));
  var hpInput = el("input", { id: HONEYPOT_FIELD, name: HONEYPOT_FIELD, type: "text", tabindex: "-1", autocomplete: "off" });
  hp.appendChild(hpInput);
  var mirrors = {};
  ["timeline", "business_owner", "capital"].forEach(function (k) {
    mirrors[k] = el("input", { type: "text", name: k, tabindex: "-1", autocomplete: "off", readonly: true });
    hp.appendChild(mirrors[k]);
  });

  var progressWrap = el("div", { class: "sv-progress-wrap" });
  var progressFill = el("div", { class: "sv-progress-fill" });
  var progressLabel = el("span", { class: "sv-progress-label" });
  progressFill.appendChild(progressLabel);
  progressFill.appendChild(el("span", { class: "sv-progress-stripes" }));
  var progress = el("div", { class: "sv-progress", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, [progressFill]);
  progressWrap.appendChild(progress);

  var viewport = el("div", { class: "sv-viewport" });
  var track = el("div", { class: "sv-track" });
  viewport.appendChild(track);

  STEPS.forEach(function (s, idx) {
    var slide = el("section", { class: "sv-slide", "aria-label": s.aria });
    slide.appendChild(el("h3", { class: "sv-q", text: s.q }));
    if (s.type === "choice") {
      var list = el("div", { class: "sv-choices" });
      refs.choices[s.key] = [];
      s.options.forEach(function (opt) {
        var b = el("button", { type: "button", class: "sv-choice", text: opt });
        b.addEventListener("click", function () { pickChoice(idx, s.key, opt); });
        refs.choices[s.key].push(b);
        list.appendChild(b);
      });
      slide.appendChild(list);
      if (s.submit) {
        var status = el("p", { class: "sv-status", role: "status", "aria-live": "polite" });
        refs.status = status;
        slide.appendChild(status);
        var cerr = el("p", { class: "sv-error", role: "alert", id: "sv-" + s.key + "-error" });
        refs.errors[s.key] = cerr;
        slide.appendChild(cerr);
      }
    } else {
      var input = el("input", {
        id: "sv-" + s.key, name: s.key, type: s.type === "tel" ? "tel" : s.type, class: "sv-field",
        placeholder: s.placeholder, autocomplete: s.autocomplete, enterkeyhint: "done",
        maxlength: s.type === "tel" ? "14" : undefined, pattern: s.type === "tel" ? "[0-9() -]*" : undefined,
        inputmode: s.type === "tel" ? "numeric" : s.type === "email" ? "email" : undefined, "aria-label": s.aria,
        "aria-describedby": s.type === "tel" ? "sv-phone-consent" : undefined,
      });
      if (s.type === "tel") {
        input.addEventListener("keydown", function (e) {
          if (e.key.length === 1 && !/[0-9]/.test(e.key) && !e.metaKey && !e.ctrlKey) e.preventDefault();
        });
        input.addEventListener("input", function () {
          // North American numbers only: 10 digits, a pasted leading 1 is dropped, anything past 10 is ignored.
          var d = nationalDigits(input.value).slice(0, 10);
          state.phone = d;
          phoneEditedAt = Date.now();
          input.value = formatPhone(d);
          setError(s.key, "");
          if (refs.phoneNote) refs.phoneNote.textContent = "";
        });
      } else {
        input.addEventListener("input", function () { setError(s.key, ""); });
      }
      refs.inputs[s.key] = input;
      slide.appendChild(el("label", { for: "sv-" + s.key, class: "sv-hp", text: s.aria }));
      slide.appendChild(input);
      var err = el("p", { class: "sv-error", role: "alert", id: "sv-" + s.key + "-error" });
      refs.errors[s.key] = err;
      slide.appendChild(err);
      var cta = el("button", { type: "submit", class: "sv-cta", text: "Continue", "aria-describedby": s.type === "tel" ? "sv-phone-consent" : undefined });
      slide.appendChild(cta);
      if (s.type === "tel") {
        refs.phoneCta = cta;
        /* Shown when a keyboard "Done" / Enter submit is stopped: consent needs the tap on Continue. */
        slide.appendChild(refs.phoneNote = el("p", { class: "sv-note", "aria-live": "polite", id: "sv-phone-note" }));
        cta.addEventListener("click", function () { saver.markCta(); });
      }
      if (s.type === "tel") slide.appendChild(refs.phoneConsent = el("p", { class: "sv-hint", id: "sv-phone-consent", html: 'By continuing, you agree to our <a href="/privacy-policy/" target="_blank" rel="noopener">Privacy Policy</a> and <a href="/terms/" target="_blank" rel="noopener">Terms</a>, including a soft credit check to pre&#8209;qualify you (it won\'t affect your credit score), and to calls and texts from Start Roof Rejuvenating about your application and your scheduled calls at the number above. Message frequency varies. Msg &amp; data rates may apply. Reply STOP to opt out, HELP for help. Agreeing to texts is not a condition of purchase.' }));
    }
    track.appendChild(slide);
  });

  form.appendChild(back);
  form.appendChild(hp);
  form.appendChild(progressWrap);
  form.appendChild(viewport);
  mount.appendChild(form);

  /* ---------------- layout: pixel-measured strip (non-Safari) ---------------- */
  var slidePx = 0;
  function layout() {
    if (isSafari) {
      Array.prototype.forEach.call(track.children, function (sl, i) { sl.classList.toggle("is-active", i === state.step); });
      return;
    }
    var w = viewport.getBoundingClientRect().width;
    if (w > 0) slidePx = w;
    Array.prototype.forEach.call(track.children, function (sl) { sl.style.width = slidePx + "px"; sl.style.flex = "0 0 " + slidePx + "px"; });
    track.style.width = slidePx * TOTAL + "px";
    track.style.transform = "translate3d(-" + state.step * slidePx + "px,0,0)";
  }
  if (!isSafari && window.ResizeObserver) new ResizeObserver(layout).observe(viewport);
  window.addEventListener("resize", layout);

  function render() {
    var pct = ENDOWED_PROGRESS[Math.min(state.step, TOTAL - 1)];
    progressFill.style.width = pct + "%";
    progressLabel.textContent = pct + "%";
    progress.setAttribute("aria-valuenow", String(pct));
    progress.setAttribute("aria-label", "Survey progress " + pct + " percent");
    back.hidden = state.step < 1;
    mount.classList.toggle("has-back", state.step >= 1);
    layout();
  }

  function setError(key, msg) {
    var e = refs.errors[key], i = refs.inputs[key];
    if (e) e.textContent = msg || "";
    if (i) { i.classList.toggle("is-error", !!msg); i.setAttribute("aria-invalid", msg ? "true" : "false"); }
  }

  function focusStep(step) {
    var s = STEPS[step];
    if (!s || s.type === "choice") return;
    var i = refs.inputs[s.key];
    var f = function () { try { i.focus({ preventScroll: true }); } catch (e) { i.focus(); } };
    f(); setTimeout(f, 50); setTimeout(f, 200);
  }

  function goTo(step) {
    state.step = Math.max(0, Math.min(TOTAL - 1, step));
    render();
    if (state.step >= PHONE_STEP) scheduleAbandonTimer(); else clearAbandonTimer();
  }

  function pickChoice(idx, key, value) {
    if (state.advancing) return;
    state.answers[key] = value;
    mirrors[key].value = value;
    trackStep(key, value);
    refs.choices[key].forEach(function (b) { b.classList.toggle("is-selected", b.textContent === value); });
    state.advancing = true;
    refs.choices[key].forEach(function (b) { b.disabled = true; });
    focusStep(idx + 1); // inside the tap so iOS raises the keyboard for the next typing step
    clearTimeout(advanceTimer);
    advanceTimer = setTimeout(function () {
      state.advancing = false;
      refs.choices[key].forEach(function (b) { b.disabled = false; });
      if (STEPS[idx].submit) { submitSurvey(); return; } // the last question: the answer is the submit
      goTo(idx + 1);
      focusStep(idx + 1);
    }, AUTO_ADVANCE_MS);
  }

  back.addEventListener("click", function () {
    clearTimeout(advanceTimer); state.advancing = false;
    Object.keys(refs.choices).forEach(function (k) { refs.choices[k].forEach(function (b) { b.disabled = false; }); });
    goTo(state.step - 1);
  });

  /* ---------------- contact read + partial save ---------------- */
  function readContact() {
    var digits = nationalDigits(refs.inputs.phone.value || state.phone);
    return {
      name: (refs.inputs.name.value || "").trim(),
      email: (refs.inputs.email.value || "").trim(),
      city: (refs.inputs.city.value || "").trim(),
      digits: digits,
      phone: phoneE164(digits),
    };
  }

  function payloadBase() {
    var c = readContact();
    var p = {};
    ["timeline", "business_owner", "capital"].forEach(function (k) { if (state.answers[k]) p[k] = state.answers[k]; });
    if (c.city) p.city = c.city;
    if (c.name) p.name = c.name;
    if (c.email) p.email = c.email;
    if (c.phone) p.phone = c.phone;
    p[HONEYPOT_FIELD] = hpInput.value || "";
    p.tracking = trackingForSubmit();
    return p;
  }

  /* The saves before the full submit and their consent (assets/survey-consent.js): sendPartial(force, withConsent). */
  var saver = window.svConsent ? window.svConsent.create({
    api: API, readContact: readContact, payloadBase: payloadBase, settleMs: PHONE_SETTLE_MS,
    busy: function () { return fullSent || state.submitting; }, editedAt: function () { return phoneEditedAt; },
  }) : null;
  if (!saver) console.warn("survey: assets/survey-consent.js did not load; no saves before the full submit, no consent");
  function sendPartial(force, withConsent) { if (saver) saver.send(force, withConsent); }

  function clearAbandonTimer() { if (abandonTimer) { clearTimeout(abandonTimer); abandonTimer = null; } }
  function scheduleAbandonTimer() {
    clearAbandonTimer();
    abandonTimer = setTimeout(function fire() {
      if (Date.now() - phoneEditedAt < PHONE_SETTLE_MS) { abandonTimer = setTimeout(fire, PHONE_SETTLE_MS); return; }
      abandonTimer = null;
      sendPartial(false);
    }, SURVEY_ABANDON_MS);
  }
  window.addEventListener("pagehide", function () { if (state.step >= PHONE_STEP) sendPartial(true); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden" && state.step >= PHONE_STEP) sendPartial(false);
  });

  /* ---------------- step webhooks (relayed by the API) ---------------- */
  var sentEvents = {};
  function trackEvent(event, once, extra) {
    if (PREVIEW || !API) return;
    if (once && sentEvents[once]) return;
    if (once) sentEvents[once] = true;
    var body = payloadBase();
    body.event = event;
    if (extra) { Object.keys(extra).forEach(function (k) { body[k] = extra[k]; }); }
    try {
      fetch(API + "/event", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true }).catch(function () {});
    } catch (e) {}
  }
  var STEP_EVENTS = { city: "q1", timeline: "q2", business_owner: "q3", capital: "q4", name: "q5" };
  function questionText(key) { for (var i = 0; i < STEPS.length; i++) if (STEPS[i].key === key) return STEPS[i].q; return ""; }
  /** One webhook per step; a changed answer (Back, then a different pick) fires it again with the new value. */
  function trackStep(key, value) {
    var ev = STEP_EVENTS[key];
    trackEvent(ev, ev + ":" + String(value).toLowerCase(), { question_key: key, question: questionText(key), answer: value });
  }

  /* Email: captured as soon as a valid address settles, even if Continue is never pressed. */
  var emailTimer = null;
  function captureEmail(immediate) {
    var v = (refs.inputs.email.value || "").trim();
    if (!isValidEmail(v)) return;
    clearTimeout(emailTimer);
    var fire = function () {
      trackEvent("email", "email:" + v.toLowerCase(), { question_key: "email", question: questionText("email"), answer: v });
      saveEmailContact(v);
      /* Qualified (Yes on capital + an email) is sent by the API together with the phone when the lead is stored.
         If the phone never comes, the fallback below sends it with just the email and the answers. */
      if (/^Yes/.test(state.answers.capital || "")) armQualifiedFallback();
    };
    if (immediate) fire(); else emailTimer = setTimeout(fire, 2500);
  }
  refs.inputs.email.addEventListener("input", function () { captureEmail(false); });
  refs.inputs.email.addEventListener("blur", function () { captureEmail(true); });
  /* Email-only contact: created in the CRM as soon as a valid email settles; the phone upgrades it later. */
  var emailContacts = {};
  function saveEmailContact(v) {
    if (PREVIEW || !API) return;
    var k = v.toLowerCase(); if (emailContacts[k]) return; emailContacts[k] = true;
    var body = payloadBase(); body.email = v;
    try { fetch(API + "/contact", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true }).catch(function () {}); } catch (e) {}
  }

  /* Qualified fallback: no phone captured within the abandonment window, or the visitor leaves → send with the email. */
  var qualifiedTimer = null, qualifiedFired = false;
  function fireQualifiedWithEmail() {
    if (qualifiedFired || (saver && saver.partialSent()) || fullSent) return;
    if (phoneE164(nationalDigits(refs.inputs.phone.value || ""))) return; // a phone exists: the lead save carries it instead
    var v = (refs.inputs.email.value || "").trim();
    if (!isValidEmail(v) || !/^Yes/.test(state.answers.capital || "")) return;
    qualifiedFired = true;
    trackEvent("qualified", "qualified:" + v.toLowerCase(), { question_key: "capital", question: questionText("capital"), answer: state.answers.capital, qualified: true });
  }
  function armQualifiedFallback() { clearTimeout(qualifiedTimer); qualifiedTimer = setTimeout(fireQualifiedWithEmail, SURVEY_ABANDON_MS); }
  window.addEventListener("pagehide", fireQualifiedWithEmail);

  /* Phone: a valid number left idle is banked as a partial lead (the API fires the phone webhook). */
  var phoneIdle = null;
  refs.inputs.phone.addEventListener("input", function () {
    clearTimeout(phoneIdle);
    if (phoneE164(nationalDigits(refs.inputs.phone.value))) phoneIdle = setTimeout(function () { sendPartial(false); }, PHONE_SETTLE_MS + 500);
  });
  window.addEventListener("pagehide", function () { captureEmail(true); });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") captureEmail(true); });

  /* ---------------- typing steps ---------------- */
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var s = STEPS[state.step];
    if (!s || s.type === "choice" || state.submitting) return;
    var c = readContact();
    if (s.key === "city") {
      if (c.city.length < 2) { setError("city", "Please enter your city."); return; }
      setError("city", ""); trackStep("city", c.city); goTo(state.step + 1); focusStep(state.step); return;
    }
    if (s.key === "name") {
      if (!c.name) { setError("name", "Please enter your full name"); return; }
      if (c.name.split(/\s+/).length < 2) { setError("name", "Please enter your first and last name"); return; }
      setError("name", ""); trackStep("name", c.name); goTo(state.step + 1); focusStep(state.step); return;
    }
    if (s.key === "email") {
      if (!isValidEmail(c.email)) { setError("email", "Please enter a valid email address"); return; }
      setError("email", ""); captureEmail(true); goTo(state.step + 1); focusStep(state.step); return;
    }
    if (s.key === "phone") {
      if (!c.phone) { setError("phone", "Enter a valid 10-digit phone number"); return; }
      setError("phone", "");
      // Consent comes only from pressing THIS step's Continue with the disclosure in view: a keyboard "Done" / Enter
      // submit (the submitter is then the form's default button, or none) only brings the disclosure into view.
      var viaCta = e.submitter ? e.submitter === refs.phoneCta : !!saver && saver.ctaRecently();
      if (!viaCta) {
        if (refs.phoneConsent && refs.phoneConsent.scrollIntoView) refs.phoneConsent.scrollIntoView({ block: "nearest" });
        refs.phoneCta.focus();
        refs.phoneNote.textContent = "Press Continue to agree and continue.";
        return;
      }
      // Save the lead now, with consent: the API starts the credit check while the last question is answered.
      if (!PREVIEW) sendPartial(true, true);
      goTo(state.step + 1); return;
    }
  });

  /* ---------------- final submit + routing ---------------- */
  var lastKey = STEPS[TOTAL - 1].key;
  function setSubmitting(on) {
    state.submitting = on;
    (refs.choices[lastKey] || []).forEach(function (b) { b.disabled = on; });
    if (refs.status) refs.status.textContent = on ? "Checking your eligibility…" : "";
  }

  function submitSurvey() {
    var c = readContact();
    if (!c.phone) { setError("phone", "Enter a valid 10-digit phone number"); goTo(PHONE_STEP); return; }
    if (!state.answers.timeline || !state.answers.business_owner || !state.answers.capital) { goTo(0); return; }
    if (PREVIEW) { fullSent = true; clearAbandonTimer(); startBooking(c); return; }
    setError(lastKey, "");
    setSubmitting(true);
    var body = payloadBase();
    if (saver) { var cf = saver.fields(); Object.keys(cf).forEach(function (k) { body[k] = cf[k]; }); }
    var partialPhone = saver && saver.partialPhone();
    if (partialPhone && partialPhone !== c.phone) body.superseded_phone = partialPhone;
    lastLeadBody = {};
    Object.keys(body).forEach(function (k) { if (k.indexOf("sms_consent") !== 0) lastLeadBody[k] = body[k]; });
    fetch(API + "/lead", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (data) { return { res: res, data: data || {} }; });
      })
      .then(function (r) {
        if (!r.res.ok) {
          var msg = typeof r.data.error === "string" ? r.data.error
            : r.res.status === 429 ? "Too many submissions. Please wait a moment and try again." : "Something went wrong. Please try again.";
          // A rejected phone or email is fixed on its own step; anything else is shown under the last question.
          if (/phone/i.test(msg)) { setError("phone", msg); goTo(PHONE_STEP); focusStep(PHONE_STEP); }
          else if (/email/i.test(msg)) { setError("email", msg); goTo(PHONE_STEP - 1); focusStep(PHONE_STEP - 1); }
          else if (/name/i.test(msg)) { setError("name", msg); goTo(PHONE_STEP - 2); focusStep(PHONE_STEP - 2); }
          else setError(lastKey, msg);
          return;
        }
        fullSent = true; clearAbandonTimer();
        if (r.data.silent) showPanel("thanks", c);
        else if (r.data.route === "dq") showPanel(r.data.dq === "capital" || !r.data.dq ? "dq" : "nofit", c);
        else { c.bookingToken = typeof r.data.booking_token === "string" ? r.data.booking_token : null; startBooking(c); }
      })
      .catch(function () { setError(lastKey, "Something went wrong. Please try again."); })
      .then(function () { setSubmitting(false); });
  }

  function firstName(c) { return (c.name || "").trim().split(/\s+/)[0] || ""; }

  function showPanel(kind, c) {
    form.remove();
    var panel = el("div", { class: "sv-panel", role: "status" });
    if (kind === "dq") {
      panel.appendChild(el("div", { class: "sv-panel-icon", text: "🙏" }));
      panel.appendChild(el("h3", { text: "Thanks for your honesty" + (firstName(c) ? ", " + firstName(c) : "") + "." }));
      panel.appendChild(el("p", { html: "Our dealer program requires a minimum of <strong>$25,000 in accessible capital</strong>, so a strategy session wouldn't be a good use of your time right now. When that changes, come back and apply again — we'd love to talk." }));
    } else if (kind === "nofit") {
      /* Turned away by another rule (an answer or the pre-qualification): one neutral message, no reason given. */
      panel.appendChild(el("div", { class: "sv-panel-icon", text: "🙏" }));
      panel.appendChild(el("h3", { text: "Thanks for applying" + (firstName(c) ? ", " + firstName(c) : "") + "." }));
      panel.appendChild(el("p", { text: "We've reviewed your application and can't offer a strategy session right now. If your situation changes, come back and apply again — we'd love to talk." }));
    } else {
      panel.appendChild(el("div", { class: "sv-panel-icon", text: "✅" }));
      panel.appendChild(el("h3", { text: "Your application is in" + (firstName(c) ? ", " + firstName(c) : "") + "!" }));
      panel.appendChild(el("p", { html: "Someone from our team will reach out to you shortly at <strong>" + (c.phone ? formatPhone(c.digits) : "the number you entered") + "</strong> to go over your territory and next steps." }));
    }
    mount.appendChild(panel);
    scrollIntoView();
  }

  /* ---------------- native booking calendar (slots + book via the API) ---------------- */
  var TZ_CHOICES = [
    ["America/New_York", "Eastern"], ["America/Chicago", "Central"], ["America/Denver", "Mountain"], ["America/Phoenix", "Arizona"],
    ["America/Los_Angeles", "Pacific"], ["America/Anchorage", "Alaska"], ["Pacific/Honolulu", "Hawaii"],
    ["America/Halifax", "Atlantic"], ["America/St_Johns", "Newfoundland"], ["America/Toronto", "Toronto"], ["America/Vancouver", "Vancouver"],
    ["America/Edmonton", "Edmonton"], ["America/Winnipeg", "Winnipeg"]
  ];
  var MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];

  function browserTz() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York"; } catch (e) { return "America/New_York"; } }
  function tzLabel(tz) {
    var city = tz.split("/").pop().replace(/_/g, " ");
    var off = "";
    try {
      var parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(new Date());
      var p = parts.filter(function (x) { return x.type === "timeZoneName"; })[0];
      if (p) off = p.value.replace("GMT", "UTC");
    } catch (e) {}
    return city + (off ? " (" + off + ")" : "");
  }
  function fmtInTz(iso, tz, opts) { return new Intl.DateTimeFormat("en-US", Object.assign({ timeZone: tz }, opts)).format(new Date(iso)); }
  function ymdInTz(iso, tz) {
    var parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(iso));
    var o = {}; parts.forEach(function (x) { o[x.type] = x.value; });
    return o.year + "-" + o.month + "-" + o.day;
  }
  function hmsInTz(iso, tz) {
    var parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(new Date(iso));
    var o = {}; parts.forEach(function (x) { o[x.type] = x.value; });
    return (o.hour === "24" ? "00" : o.hour) + ":" + o.minute + ":" + o.second;
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function ymd(y, m, d) { return y + "-" + pad(m + 1) + "-" + pad(d); }

  /** ?sv_preview=calendar skips the API and shows the calendar with demo slots (design review only; booking is disabled). */
  function previewSlots(y, m) {
    var out = {}, days = new Date(y, m + 1, 0).getDate();
    for (var d = 1; d <= days; d++) {
      var dt = new Date(y, m, d); if (dt.getDay() === 0 || dt < new Date(new Date().setHours(0, 0, 0, 0))) continue;
      var arr = []; for (var h = 9; h < 17; h++) { arr.push(new Date(y, m, d, h, 0).toISOString()); arr.push(new Date(y, m, d, h, 30).toISOString()); }
      out[ymd(y, m, d)] = arr;
    }
    return out;
  }

  /**
   * The lead's free times: POST /slots with the booking token /lead gave this visitor (the API books in the CSP for
   * that lead when it is switched on). An API from before POST /slots existed answers 404 / 405; it then gets the GET
   * it has always answered.
   */
  function fetchSlots(c, start, end, tz) {
    return withFreshToken(c, function () {
      return fetch(API + "/slots", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ booking_token: c.bookingToken || null, start: start, end: end, tz: tz }) })
        .then(function (r) {
          if (r.status !== 404 && r.status !== 405) return r;
          return fetch(API + "/slots?start=" + start + "&end=" + end + "&tz=" + encodeURIComponent(tz));
        });
    });
  }

  /**
   * Booking in the CSP: an expired booking token reads as "Please complete the application first.". If this page got a
   * token (CSP mode; GHL mode never mints one) and still holds the application it submitted, it is re-sent ONCE for a
   * fresh token and the request is retried; otherwise the answer stands.
   */
  var NOT_APPLIED = "Please complete the application first.";
  function withFreshToken(c, send) {
    return send().then(function (r) {
      if (r.status !== 400 || c.tokenRenewed || !lastLeadBody || !c.bookingToken) return r; /* only a page that got a token */
      return r.clone().json().catch(function () { return {}; }).then(function (d) {
        if (!d || d.error !== NOT_APPLIED) return r;
        c.tokenRenewed = true;
        return fetch(API + "/lead", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(lastLeadBody) })
          .then(function (lr) { return lr.json().catch(function () { return {}; }); })
          .then(function (ld) {
            if (!ld || typeof ld.booking_token !== "string") return r;
            c.bookingToken = ld.booking_token;
            return send();
          })
          .catch(function () { return r; });
      });
    });
  }

  function startBooking(c) {
    if (PREVIEW) { var n = new Date(); return renderBooking(c, browserTz(), { y: n.getFullYear(), m: n.getMonth(), dates: previewSlots(n.getFullYear(), n.getMonth()), preview: true }); }
    if (!API) { return CALENDAR_URL ? showCalendar(c) : showPanel("thanks", c); }
    var tz = browserTz();
    var now = new Date();
    fetchSlots(c, ymd(now.getFullYear(), now.getMonth(), 1), ymd(now.getFullYear(), now.getMonth(), new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()), tz)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok && d.configured) renderBooking(c, tz, { y: now.getFullYear(), m: now.getMonth(), dates: d.dates || {} });
        else if (CALENDAR_URL) showCalendar(c);
        else showPanel("thanks", c);
      })
      .catch(function () { if (CALENDAR_URL) showCalendar(c); else showPanel("thanks", c); });
  }

  function renderBooking(c, tz, first) {
    form.remove();
    var st = { tz: tz, y: first.y, m: first.m, dates: first.dates, day: null, slot: null, loading: false };
    var cache = {}; cache[st.y + "-" + st.m + "-" + tz] = first.dates;

    var root = el("div", { class: "sv-cal" });
    var left = el("div", { class: "sv-cal-left" });
    left.appendChild(el("div", { class: "sv-cal-thanks" }, [el("h3", { text: "Thank you!" }), el("p", { text: "Your submission has been received." })]));
    var nav = el("div", { class: "sv-cal-nav" });
    var prevBtn = el("button", { type: "button", class: "sv-cal-arrow", "aria-label": "Previous month", text: "‹" });
    var monthLbl = el("span", { class: "sv-cal-month" });
    var nextBtn = el("button", { type: "button", class: "sv-cal-arrow", "aria-label": "Next month", text: "›" });
    nav.appendChild(prevBtn); nav.appendChild(monthLbl); nav.appendChild(nextBtn);
    left.appendChild(nav);
    var grid = el("div", { class: "sv-cal-grid", role: "grid" });
    left.appendChild(grid);
    var foot = el("div", { class: "sv-cal-foot" });
    var tzSel = el("select", { class: "sv-cal-tz", "aria-label": "Time zone" });
    var choices = TZ_CHOICES.slice();
    if (!choices.some(function (x) { return x[0] === tz; })) choices.unshift([tz, tz.split("/").pop().replace(/_/g, " ")]);
    choices.forEach(function (x) { var o = el("option", { value: x[0], text: "🌐 " + tzLabel(x[0]) }); if (x[0] === tz) o.selected = true; tzSel.appendChild(o); });
    var clock = el("span", { class: "sv-cal-now" });
    foot.appendChild(tzSel); foot.appendChild(clock);
    left.appendChild(foot);

    var right = el("div", { class: "sv-cal-right" });
    var dayH = el("h3", { class: "sv-cal-day" });
    var countP = el("p", { class: "sv-cal-count" });
    var times = el("div", { class: "sv-cal-times" });
    var err = el("p", { class: "sv-error", role: "alert" });
    var selectBtn = el("button", { type: "button", class: "sv-cta sv-cal-select", text: "Select Timeslot", disabled: true });
    right.appendChild(dayH); right.appendChild(countP); right.appendChild(times); right.appendChild(err); right.appendChild(selectBtn);
    root.appendChild(left); root.appendChild(right);
    mount.appendChild(root);

    function tick() { clock.textContent = fmtInTz(new Date(), st.tz, { hour: "numeric", minute: "2-digit" }); }
    tick(); var clockTimer = setInterval(tick, 30000);

    function todayYmd() { return ymdInTz(new Date(), st.tz); }
    function slotsFor(day) { return (st.dates[day] || []).filter(function (iso) { return new Date(iso).getTime() > Date.now(); }); }

    function drawMonth() {
      monthLbl.textContent = MONTHS[st.m] + " " + st.y;
      grid.innerHTML = "";
      ["S", "M", "T", "W", "T", "F", "S"].forEach(function (d) { grid.appendChild(el("div", { class: "sv-cal-dow", text: d })); });
      var firstDow = new Date(st.y, st.m, 1).getDay();
      var daysIn = new Date(st.y, st.m + 1, 0).getDate();
      var prevDays = new Date(st.y, st.m, 0).getDate();
      var today = todayYmd();
      for (var i = 0; i < 42; i++) {
        var n = i - firstDow + 1;
        var cell;
        if (n < 1) cell = el("div", { class: "sv-cal-cell is-outside", text: String(prevDays + n) });
        else if (n > daysIn) cell = el("div", { class: "sv-cal-cell is-outside", text: String(n - daysIn) });
        else {
          var key = ymd(st.y, st.m, n);
          var avail = slotsFor(key).length > 0;
          cell = el("button", { type: "button", class: "sv-cal-cell" + (avail ? " is-avail" : " is-off") + (key === today ? " is-today" : "") + (key === st.day ? " is-selected" : ""), text: String(n), disabled: !avail });
          if (avail) cell.addEventListener("click", (function (k) { return function () { st.day = k; st.slot = null; drawMonth(); drawTimes(); }; })(key));
        }
        grid.appendChild(cell);
        if (n > daysIn && (i + 1) % 7 === 0) break;
      }
      var nowD = new Date();
      prevBtn.disabled = st.y < nowD.getFullYear() || (st.y === nowD.getFullYear() && st.m <= nowD.getMonth());
    }

    function drawTimes() {
      times.innerHTML = ""; times.scrollTop = 0; err.textContent = ""; selectBtn.disabled = true;
      if (!st.day) { dayH.textContent = "Pick a day"; countP.textContent = "Choose a highlighted date to see times."; return; }
      var list = slotsFor(st.day);
      dayH.textContent = fmtInTz(st.day + "T12:00:00", st.tz, { weekday: "long", month: "short", day: "numeric" });
      countP.textContent = list.length + (list.length === 1 ? " time available" : " times available");
      list.forEach(function (iso) {
        var b = el("button", { type: "button", class: "sv-cal-time" + (iso === st.slot ? " is-selected" : ""), text: fmtInTz(iso, st.tz, { hour: "numeric", minute: "2-digit" }) });
        b.addEventListener("click", function () { st.slot = iso; selectBtn.disabled = false; Array.prototype.forEach.call(times.children, function (x) { x.classList.toggle("is-selected", x === b); }); });
        times.appendChild(b);
      });
    }

    function pickFirstDay() {
      var keys = Object.keys(st.dates).sort();
      for (var i = 0; i < keys.length; i++) { if (slotsFor(keys[i]).length) { st.day = keys[i]; return; } }
      st.day = null;
    }

    function loadMonth() {
      var key = st.y + "-" + st.m + "-" + st.tz;
      var apply = function (dates) { st.dates = dates; if (!st.day || st.day.slice(0, 7) !== ymd(st.y, st.m, 1).slice(0, 7)) pickFirstDay(); drawMonth(); drawTimes(); };
      if (cache[key]) { apply(cache[key]); return; }
      if (first.preview) { cache[key] = previewSlots(st.y, st.m); apply(cache[key]); return; }
      st.loading = true; grid.classList.add("is-loading");
      fetchSlots(c, ymd(st.y, st.m, 1), ymd(st.y, st.m, new Date(st.y, st.m + 1, 0).getDate()), st.tz)
        .then(function (r) { return r.json(); })
        .then(function (d) { cache[key] = (d && d.ok && d.dates) || {}; apply(cache[key]); })
        .catch(function () { apply({}); err.textContent = "Could not load availability. Please try again."; })
        .then(function () { st.loading = false; grid.classList.remove("is-loading"); });
    }

    prevBtn.addEventListener("click", function () { if (st.m === 0) { st.m = 11; st.y--; } else st.m--; st.day = null; loadMonth(); });
    nextBtn.addEventListener("click", function () { if (st.m === 11) { st.m = 0; st.y++; } else st.m++; st.day = null; loadMonth(); });
    tzSel.addEventListener("change", function () { st.tz = tzSel.value; st.day = null; st.slot = null; tick(); loadMonth(); });

    selectBtn.addEventListener("click", function () {
      if (!st.slot) return;
      if (first.preview) { err.textContent = "Preview only — booking is switched on once the GHL calendar is connected."; return; }
      selectBtn.disabled = true; selectBtn.textContent = "Booking…"; err.textContent = "";
      withFreshToken(c, function () { return fetch(API + "/book", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: c.phone, booking_token: c.bookingToken || null, start: st.slot, tz: st.tz }) }); })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, data: d }; }); })
        .then(function (r) {
          if (!r.ok || !r.data.ok) {
            err.textContent = r.data.error || "Could not book that time. Please pick another slot.";
            selectBtn.textContent = "Select Timeslot"; selectBtn.disabled = false;
            delete cache[st.y + "-" + st.m + "-" + st.tz]; st.slot = null; loadMonth();
            return;
          }
          clearInterval(clockTimer);
          var a = r.data.appointment;
          var q = new URLSearchParams();
          q.set("event_type_name", a.title || "Dealer Strategy Session");
          q.set("date", ymdInTz(a.start, st.tz));
          q.set("event_start_time", hmsInTz(a.start, st.tz));
          q.set("event_end_time", hmsInTz(a.end, st.tz));
          q.set("timezone", st.tz);
          if (c.name) q.set("full_name", c.name);
          if (c.email) q.set("email", c.email);
          if (c.phone) q.set("phone", c.phone);
          window.location.href = THANKYOU_URL + "?" + q.toString();
        })
        .catch(function () { err.textContent = "Something went wrong. Please try again."; selectBtn.textContent = "Select Timeslot"; selectBtn.disabled = false; });
    });

    pickFirstDay(); drawMonth(); drawTimes(); scrollIntoView();
  }

  function showCalendar(c) {
    form.remove();
    var parts = (c.name || "").trim().split(/\s+/);
    var url = new URL(CALENDAR_URL);
    if (parts[0]) url.searchParams.set("first_name", parts[0]);
    if (parts.length > 1) url.searchParams.set("last_name", parts.slice(1).join(" "));
    if (c.email) url.searchParams.set("email", c.email);
    if (c.phone) url.searchParams.set("phone", c.phone);
    var wrap = el("div", { class: "sv-calendar" });
    var head = el("div", { class: "sv-calendar-head" });
    head.appendChild(el("h3", { text: "You're pre-qualified" + (parts[0] ? ", " + parts[0] : "") + "!" }));
    head.appendChild(el("p", { text: "Pick a time for your Dealer Strategy Session below." }));
    wrap.appendChild(head);
    var frame = el("div", { class: "sv-calendar-frame" });
    var iframe = el("iframe", { src: url.toString(), title: "Book your Dealer Strategy Session", scrolling: "no", id: "sv-ghl-calendar" });
    frame.appendChild(iframe);
    wrap.appendChild(frame);
    mount.appendChild(wrap);
    if (!document.querySelector('script[src*="form_embed.js"]')) {
      var s = document.createElement("script"); s.src = "https://link.msgsndr.com/js/form_embed.js"; s.async = true; document.body.appendChild(s);
    }
    scrollIntoView();
  }

  function scrollIntoView() {
    try { (mount.closest(".typeform-container") || mount).scrollIntoView({ behavior: "smooth", block: "start" }); } catch (e) {}
  }

  render();
})();
