/*
 * Dealer application survey: the lead saves before the full submit, and the consent they carry (loaded before
 * survey.js, which creates one saver). The phone step's Continue sends the disclosure versions; an idle / pagehide /
 * hidden-tab save sends none and never swallows the consenting one (consentSent is tracked apart from partialSent).
 * Consent comes only from a tap on the phone step's own Continue: survey.js asks ctaRecently() when the submit event
 * carries no submitter.
 */
(function () {
  "use strict";
  /* Version of the soft credit check disclosure shown under the phone step's button. */
  var CREDIT_CONSENT = "soft-pull-v2";
  /* Version of the SMS / call consent in the same disclosure; the page is sent as origin + path only. */
  var SMS_CONSENT = "sms-v1";

  function consentFields() {
    return { credit_consent: CREDIT_CONSENT, sms_consent: SMS_CONSENT, sms_consent_url: location.origin + location.pathname };
  }

  /*
   * opts: api (base URL), readContact(), payloadBase(), busy() (the full submit is on its way), editedAt() (last phone
   * edit), settleMs (how long a phone must rest before an unforced save).
   */
  function create(opts) {
    var partialSent = false, partialPhone = null, consentSent = false, ctaAt = 0;
    function send(force, withConsent) {
      if (opts.busy()) return; /* the full submit is on its way (it can take ~10 s) */
      if (withConsent ? consentSent : partialSent) return;
      var c = opts.readContact();
      if (!c.phone || c.digits.length !== 10) return;
      if (!force && Date.now() - opts.editedAt() < opts.settleMs) return;
      var body = opts.payloadBase();
      body.survey_partial = true;
      if (withConsent) { var f = consentFields(); Object.keys(f).forEach(function (k) { body[k] = f[k]; }); }
      try {
        fetch(opts.api + "/lead/partial", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true })
          .then(function (r) { if (r.ok) { partialSent = true; partialPhone = c.phone; if (withConsent) consentSent = true; } }).catch(function () {});
      } catch (e) {}
    }
    return {
      send: send,
      fields: consentFields,
      partialSent: function () { return partialSent; },
      partialPhone: function () { return partialPhone; },
      markCta: function () { ctaAt = Date.now(); },
      ctaRecently: function () { return Date.now() - ctaAt < 1000; },
    };
  }

  window.svConsent = { create: create };
})();
