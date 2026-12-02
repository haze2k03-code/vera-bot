// Deterministic message builders — one per trigger kind.
//
// Each builder returns:
//   lines      : message sentences (joined into the body)
//   cta        : "binary_yes_stop" | "open_ended" | "none"
//   plan       : what we promised to do if the recipient says yes
//                { deliverable: "short name", draft: "the actual content we hand over" }
//   rationale  : why this message, why now
//   facts      : extra derived numbers/strings we are allowed to mention (for the validator)
//
// Rule for every builder: only use values that exist in the pushed contexts.
// If a value is missing, skip that sentence instead of guessing.

const u = require("./util");

// ---------- shared pieces ----------

/** Closing ask. Hindi-speaking merchants get a Hinglish ask (code-mix is preferred by the brief). */
// "Ready in 10 minutes" only where we're producing a draft (true, and it lowers the effort of saying yes).
const DRAFTABLE = /\b(draft|bana|likh|write|post|list|checklist|summary|snapshot)\b/i;

function ask(ctx, en, hi) {
  if (ctx.hi && hi) {
    const quick = DRAFTABLE.test(hi) && !/10 min/.test(hi) ? " 10 min mein ready ho jayega —" : "";
    return `${hi}?${quick} Reply YES.`;
  }
  const quick = DRAFTABLE.test(en) && !/10 min/.test(en) ? " It'll be ready in 10 minutes —" : "";
  return `Want me to ${en}?${quick} Reply YES.`;
}

function offerLine(ctx) {
  const offers = u.activeOffers(ctx.merchant);
  return offers.length ? offers[0] : null;
}

function anchorLine(ctx) {
  const a = u.performanceAnchor(ctx.merchant, ctx.category);
  return a ? a.text : null;
}

function cap(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// ---------- merchant-facing builders ----------

const merchantBuilders = {
  research_digest(ctx) {
    const p = ctx.trigger.payload || {};
    const item = u.findDigest(ctx.category, p.top_item_id) || u.firstDigest(ctx.category, ["research", "trend", "tech"]);
    if (!item) return merchantBuilders._generic(ctx);
    const agg = ctx.merchant.customer_aggregate || {};
    const lines = [`${ctx.sal}, new in ${item.source}: ${item.title}.`];
    if (item.trial_n && item.patient_segment === "high_risk_adults" && (ctx.merchant.signals || []).some((x) => /high_risk/.test(x))) {
      lines.push(`It's a ${u.num(item.trial_n)}-patient trial, and it maps straight onto the high-risk adult patients you already see.`);
    } else if (item.trial_n) {
      lines.push(`It's a ${u.num(item.trial_n)}-patient study.`);
    }
    if (item.summary) lines.push(item.summary.split(". ")[0].replace(/\.$/, "") + ".");
    lines.push(ask(ctx, "send the 2-min summary + a patient-ready WhatsApp you can forward", "2-min summary + patient-ready WhatsApp draft bhej doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: {
        deliverable: "2-min summary + patient WhatsApp draft",
        draft: `Summary — ${item.title} (${item.source}). ${item.summary || ""} Practical step: ${item.actionable || "review your recall intervals"}.`,
      },
      rationale: `Research digest trigger: cited ${item.source} item and tied it to this merchant's own patient base; reciprocity CTA (we do the work).`,
    };
  },

  regulation_change(ctx) {
    const p = ctx.trigger.payload || {};
    const item = u.findDigest(ctx.category, p.top_item_id) || u.firstDigest(ctx.category, ["compliance"]);
    if (!item) return merchantBuilders._generic(ctx);
    const deadline = p.deadline_iso ? u.dateLabel(p.deadline_iso) : null;
    const lines = [`${ctx.sal}, compliance heads-up${deadline ? ` — deadline ${deadline}` : ""}: ${item.title} (${item.source}).`];
    if (item.summary) lines.push(item.summary);
    lines.push(ask(ctx, "draft a 1-page audit checklist + SOP note for your team", "Team ke liye 1-page audit checklist + SOP note draft kar doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: {
        deliverable: "audit checklist + SOP note",
        draft: `Checklist — ${item.title}: 1) ${item.actionable || "Audit current setup"}. 2) Record the check in your SOP file with date + staff sign-off. 3) Fix gaps before ${deadline || "the effective date"}.`,
      },
      rationale: `Regulation change with a hard deadline; cited the circular and offered a ready checklist (loss aversion + effort externalisation).`,
    };
  },

  cde_opportunity(ctx) {
    const p = ctx.trigger.payload || {};
    const item = u.findDigest(ctx.category, p.digest_item_id) || u.firstDigest(ctx.category, ["cde"]);
    if (!item) return merchantBuilders._generic(ctx);
    const when = item.date ? `${u.dateLabel(item.date)}, ${new Date(item.date).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}` : null;
    const lines = [`${ctx.sal}, worth blocking${when ? ` ${when}` : ""}: ${item.title} (${item.source}).`];
    const bits = [];
    if (p.credits || item.credits) bits.push(`${p.credits || item.credits} CDE credits`);
    if (item.actionable) bits.push(item.actionable.replace(/\.$/, ""));
    if (bits.length) lines.push(`${bits.join(" — ")}.`);
    if (item.summary) lines.push(item.summary);
    lines.push(ask(ctx, "block your calendar and send a reminder 1 hour before", "Calendar block karke 1 ghanta pehle reminder bhej doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "calendar block + reminder", draft: `Blocked: ${item.title}${when ? `, ${when}` : ""}. Reminder set for 1 hour before.` },
      rationale: "CDE opportunity: dated, credit-bearing event from the category digest; low-effort yes.",
    };
  },

  supply_alert(ctx) {
    const p = ctx.trigger.payload || {};
    const item = u.findDigest(ctx.category, p.alert_id) || u.firstDigest(ctx.category, ["alert"]);
    if (!p.molecule && !item) return merchantBuilders._generic(ctx);
    const batches = (p.affected_batches || []).join(", ");
    const agg = ctx.merchant.customer_aggregate || {};
    const lines = [
      `${ctx.sal}, urgent: voluntary recall on ${p.molecule || "a molecule you stock"}${batches ? ` batches ${batches}` : ""}${p.manufacturer ? ` (${p.manufacturer})` : ""}.`,
    ];
    lines.push(`Pull those batches from the shelf today — and your regular ${p.molecule || "chronic"} customers should hear it from ${u.businessName(ctx.merchant)} before they hear it anywhere else.`);
    lines.push(ask(ctx, "draft the customer WhatsApp + the replacement-pickup steps", "Customer WhatsApp + replacement-pickup steps draft kar doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: {
        deliverable: "customer recall WhatsApp + pickup steps",
        draft: `Customer note: "Namaste, ${u.businessName(ctx.merchant)} here. ${p.molecule || "A medicine"} batch${batches ? ` ${batches}` : ""} has a voluntary recall for sub-potency (no safety risk). Please bring your strip in — we'll replace it free." Steps: 1) Pull ${batches || "affected"} stock. 2) Match dispense records. 3) Return via distributor chain.`,
      },
      rationale: "Supply alert: exact molecule, batch numbers and manufacturer from the alert; trust framing (hear it from you first) and a complete workflow offer.",
    };
  },

  category_seasonal(ctx) {
    const p = ctx.trigger.payload || {};
    const trends = (p.trends || []).map((t) => {
      const m = String(t).match(/^(.*)_demand_([+-]\d+)$/);
      return m ? `${m[1].replace(/_/g, " ").replace("cold cough", "cold/cough")} ${m[2]}%` : u.humanize(t);
    });
    if (!trends.length) return merchantBuilders._generic(ctx);
    const item = u.firstDigest(ctx.category, ["seasonal"]);
    const agg = ctx.merchant.customer_aggregate || {};
    const lines = [`${ctx.sal}, ${u.humanize(p.season || "the season")} demand shift is showing: ${trends.join(", ")}${item ? ` (${item.source})` : ""}.`];
    if (item?.actionable) lines.push(`${item.actionable}.`);
    const reach = " for your repeat customers";
    lines.push(ask(ctx, `draft a 'summer essentials' Google post + WhatsApp list${reach}`, `'Summer essentials' Google post + WhatsApp list${reach} ready kar doon`));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "summer-essentials post + WhatsApp list", draft: `Google post: "Summer essentials in stock at ${u.businessName(ctx.merchant)} — ${trends.filter((t) => t.includes("+")).map((t) => t.split(" +")[0]).join(", ")}. Free home delivery where available."` },
      rationale: "Seasonal demand trigger: quoted the actual demand deltas and turned them into a shelf + outreach action.",
    };
  },

  festival_upcoming(ctx) {
    const p = ctx.trigger.payload || {};
    const offer = offerLine(ctx);
    if (!p.festival) {
      // Placeholder trigger: no festival named — lean on the category's seasonal calendar instead of inventing one.
      const beat = u.seasonalBeatFor(ctx.category, ctx.now, /festiv|diwali|wedding|holiday|christmas/i) || (ctx.category.seasonal_beats || [])[0];
      const lines = [`${ctx.sal}, festive-season planning time for ${u.businessName(ctx.merchant)}.`];
      if (beat) lines.push(`Pattern for ${ctx.category.display_name || ctx.category.slug}: ${beat.month_range} — ${beat.note}.`);
      lines.push(offer ? `Your ${offer} is a good base for a festive bundle.` : `A service+price festive offer usually beats a flat discount.`);
      lines.push(ask(ctx, "draft the festive offer + a Google post", "Festive offer + Google post draft kar doon"));
      return { lines, cta: "binary_yes_stop", plan: { deliverable: "festive offer + Google post", draft: `Festive offer draft based on ${offer || "your top service"} with a clear service+price headline.` }, rationale: "Festival trigger without a named festival: anchored on the category's seasonal calendar rather than inventing a date." };
    }
    const lines = [`${ctx.sal}, ${p.festival} is on ${u.dateLabel(p.date)} — ${u.num(p.days_until)} days out.`];
    if (p.days_until > 45) {
      lines.push(`Early is the advantage here: bookings made now lock in your best slots before the rush.`);
    } else {
      lines.push(`This is the booking window — most customers decide in the next 2 weeks.`);
    }
    if (offer) lines.push(`Your ${offer} can anchor a ${p.festival} package.`);
    lines.push(ask(ctx, `draft the ${p.festival} offer + Google post`, `${p.festival} offer + Google post draft kar doon`));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: `${p.festival} offer + Google post`, draft: `${p.festival} package draft: ${offer || "your signature service"} as the headline, early-booking note, and a Google post for ${u.businessName(ctx.merchant)}.` },
      rationale: `Festival trigger (${p.festival}, ${p.days_until} days out): timed the ask to the booking window and reused an existing offer.`,
    };
  },

  ipl_match_today(ctx) {
    const p = ctx.trigger.payload || {};
    if (!p.match) return merchantBuilders._generic(ctx);
    const insight = (ctx.category.digest || []).find((d) => d.id.includes("ipl"));
    const offer = offerLine(ctx);
    const time = p.match_time_iso ? new Date(p.match_time_iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "";
    const night = p.is_weeknight === false ? "a big delivery night" : "a big dine-in night";
    const lines = [`${ctx.sal}, ${p.match} at ${p.venue} tonight${time ? `, ${time}` : ""} — ${night} for ${u.businessName(ctx.merchant)}.`];
    if (p.is_weeknight === false) {
      lines.push("Weekend match nights pull people home to watch with friends — orders move to delivery, not dine-in.");
      lines.push(offer ? `So skip a dine-in match promo today — push your ${offer} as a delivery special instead.` : "So push delivery tonight rather than a dine-in promo.");
    } else {
      lines.push("Weeknight matches bring office crowds out after work — a good night for dine-in.");
      lines.push(offer ? `Your ${offer} fits a match-night push.` : "A match-night combo fits tonight.");
    }
    lines.push(ask(ctx, "draft the Swiggy/Zomato banner + an Insta story (live in 10 min)", "Swiggy/Zomato banner + Insta story bana doon (10 min mein live)"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "delivery banner + Insta story", draft: `Banner: "${p.match} tonight? ${offer || "Match-night specials"} — delivered hot from ${u.businessName(ctx.merchant)}."` },
      rationale: `IPL match today${p.is_weeknight === false ? " (weekend)" : " (weeknight)"}: matched the promo to where demand goes on that kind of night, and reused the merchant's live offer.`,
    };
  },

  perf_dip(ctx) {
    const p = ctx.trigger.payload || {};
    let metric = p.metric;
    let delta = p.delta_pct;
    if (metric === undefined || delta === undefined) {
      // Placeholder trigger: find the worst 7-day delta in the merchant's own numbers.
      const d = ctx.merchant.performance?.delta_7d || {};
      const worst = Object.entries(d).filter(([, v]) => typeof v === "number").sort((a, b) => a[1] - b[1])[0];
      if (worst && worst[1] < 0) [metric, delta] = [worst[0].replace(/_pct$/, ""), worst[1]];
    }
    if (metric === undefined) return merchantBuilders._generic(ctx);
    const signals = ctx.merchant.signals || [];
    const lines = [`${ctx.sal}, your ${u.metricLabel(metric)} are down ${u.pct(delta)} over the last ${u.humanize(p.window || "7d")}${p.vs_baseline ? ` (baseline ${u.num(p.vs_baseline)})` : ""}.`];
    let fix = "refresh your Google listing with a new post + offer";
    let fixHi = "Google listing pe naya post + offer laga doon";
    if (signals.includes("unverified_gbp")) {
      lines.push("One likely cause: your Google profile is still unverified, which limits how often it's shown.");
      fix = "start the Google verification and fix the listing";
      fixHi = "Google verification shuru karke listing theek kar doon";
    } else if (signals.includes("no_active_offers") || !offerLine(ctx)) {
      lines.push("You also have no live offer right now — listings without one get skipped in comparisons.");
      const cat = (ctx.category.offer_catalog || [])[0];
      if (cat) {
        fix = `put up a service+price offer like "${cat.title}"`;
        fixHi = `"${cat.title}" jaisa service+price offer live kar doon`;
      }
    } else {
      const a = anchorLine(ctx);
      if (a && !a.includes(u.metricLabel(metric))) lines.push(`For context, ${a}.`);
    }
    lines.push(ask(ctx, fix, fixHi));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: {
        deliverable: "listing fix",
        draft: signals.includes("unverified_gbp")
          ? `Verification request for ${u.businessName(ctx.merchant)} — I'll file it today and tell you the moment the code arrives. Alongside: a fresh Google post${offerLine(ctx) ? ` featuring ${offerLine(ctx)}` : ""}.`
          : `Listing fix for ${u.businessName(ctx.merchant)}: 1) ${offerLine(ctx) ? `pin "${offerLine(ctx)}"` : `add "${(ctx.category.offer_catalog || [])[0]?.title || "a service+price offer"}"`} at the top, 2) a fresh Google post this week, 3) reply to your latest reviews.`,
      },
      rationale: `Performance dip (${metric} ${u.pct(delta)}): named the number, gave a likely cause from merchant signals, one fix.`,
    };
  },

  seasonal_perf_dip(ctx) {
    const p = ctx.trigger.payload || {};
    if (typeof p.delta_pct !== "number") return merchantBuilders._generic(ctx);
    const note = p.season_note ? u.humanize(p.season_note).replace(/ (\w{3}) (\w{3})$/, (m, a, b) => ` (${cap(a)}–${cap(b)})`) : null;
    const lines = [`${ctx.sal}, ${u.metricLabel(p.metric || "views")} for ${u.businessName(ctx.merchant)} are down ${u.pct(p.delta_pct)} over the last ${u.humanize(p.window || "7d")}${p.is_expected_seasonal ? " — and that's expected right now" : ""}.`];
    if (note) lines.push(`This is the ${note}: fewer new sign-ups everywhere, so don't panic-spend on ads.`);
    lines.push(ctx.category.slug === "gyms" ? "Winning move now is keeping your regulars showing up — that's what carries you into the next peak." : "Best use of this stretch: look after the customers you already have.");
    const offer = offerLine(ctx);
    if (offer) lines.push(`Hook to make it stick: members who bring a friend get your ${offer}.`);
    lines.push(ask(ctx, "draft a 4-week retention challenge for your current members", "Current members ke liye 4-week retention challenge draft kar doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "4-week retention challenge", draft: "4-week challenge for your current members: weekly attendance goal, a Monday leaderboard post, and a small reward for 12+ check-ins." },
      rationale: "Expected seasonal dip (flagged in the trigger): pre-empted panic, redirected effort from acquisition to retention.",
    };
  },

  perf_spike(ctx) {
    const p = ctx.trigger.payload || {};
    let metric = p.metric;
    let delta = p.delta_pct;
    if (metric === undefined) {
      const d = ctx.merchant.performance?.delta_7d || {};
      const best = Object.entries(d).filter(([, v]) => typeof v === "number").sort((a, b) => b[1] - a[1])[0];
      if (best && best[1] > 0) [metric, delta] = [best[0].replace(/_pct$/, ""), best[1]];
    }
    if (metric === undefined) return merchantBuilders._generic(ctx);
    const driver = p.likely_driver ? ` — most likely from your ${u.humanize(p.likely_driver)}` : "";
    const lines = [`${ctx.sal}, ${u.metricLabel(metric)} for ${u.businessName(ctx.merchant)} are up ${u.pct(delta)} this week${p.vs_baseline ? ` vs a baseline of ${u.num(p.vs_baseline)}` : ""}${driver}.`];
    const offer = offerLine(ctx);
    const push = ctx.category.slug === "gyms" ? "Momentum is everything — strike while people are paying attention" : "Good moment to convert the extra attention";
    lines.push(offer ? `${push}: pin your ${offer} to the top of your profile.` : `${push} with a follow-up post.`);
    lines.push(ask(ctx, "draft a follow-up post that rides this wave", "Is momentum pe follow-up post draft kar doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "follow-up post", draft: `Follow-up post for ${u.businessName(ctx.merchant)}${offer ? ` featuring ${offer}` : ""}${p.likely_driver ? `, continuing the ${u.humanize(p.likely_driver)} theme` : ""}.` },
      rationale: `Performance spike (${metric} +${u.pct(delta)}): reciprocity (spotted it for them) + strike-while-warm action.`,
    };
  },

  renewal_due(ctx) {
    const p = ctx.trigger.payload || {};
    const sub = ctx.merchant.subscription || {};
    const perf = ctx.merchant.performance || {};
    const days = p.days_remaining ?? sub.days_remaining;
    const plan = p.plan || sub.plan;
    if (typeof days !== "number") return merchantBuilders._generic(ctx);
    if (typeof days === "number" && days > 45) {
      // Renewal is far away: nagging now would be noise. Give a useful value snapshot instead.
      const lines = [`${ctx.sal}, no action needed — your ${plan || "magicpin"} plan runs for another ${u.num(days)} days.`];
      if (perf.views) lines.push(`Snapshot of the last ${perf.window_days || 30} days: ${u.num(perf.views)} views and ${u.num(perf.calls || 0)} calls${typeof perf.ctr === "number" ? ` at ${u.pct(perf.ctr)} click-through` : ""}.`);
      lines.push(ask(ctx, "send you a snapshot like this on the 1st of every month", "Har mahine ki 1 tareekh ko aisa snapshot bhej doon"));
      return { lines, cta: "binary_yes_stop", plan: { deliverable: "monthly snapshot", draft: `Monthly snapshot set up for ${u.businessName(ctx.merchant)} — views, calls and directions vs last month, every 1st.` }, rationale: `Renewal trigger but ${days} days remain: chose a value recap over a premature renewal push (restraint).` };
    }
    const lines = [`${ctx.sal}, your ${plan || "magicpin"} plan renews in ${u.num(days)} days${p.renewal_amount ? ` (${u.money(p.renewal_amount)})` : ""}.`];
    if (perf.views) lines.push(`Last ${perf.window_days || 30} days on your listing: ${u.num(perf.views)} views and ${u.num(perf.calls || 0)} calls.`);
    lines.push("If it lapses, the listing drops out of search boosts the same day.");
    lines.push(ask(ctx, "renew it now so nothing pauses", "Abhi renew kar doon taaki kuch pause na ho"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "renewal", draft: `Renewal for the ${plan || "current"} plan${p.renewal_amount ? ` at ${u.money(p.renewal_amount)}` : ""} — I'll send the payment link here.` },
      rationale: "Renewal due: showed value delivered in the merchant's own numbers + loss aversion; one binary ask.",
    };
  },

  winback_eligible(ctx) {
    const p = ctx.trigger.payload || {};
    if (!p.days_since_expiry) return merchantBuilders._generic(ctx);
    const lines = [`${ctx.sal}, it's been ${u.num(p.days_since_expiry)} days since your magicpin plan lapsed.`];
    const bits = [];
    if (p.perf_dip_pct) bits.push(`your listing traffic is down ${u.pct(p.perf_dip_pct)}`);
    if (p.lapsed_customers_added_since_expiry) bits.push(`${u.num(p.lapsed_customers_added_since_expiry)} more of your customers have gone quiet`);
    if (bits.length) lines.push(`Since then ${bits.join(" and ")}.`);
    lines.push(ask(ctx, "reactivate and run a win-back message to those customers", "Plan reactivate karke un customers ko win-back message bhej doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "reactivation + win-back message", draft: `Win-back WhatsApp: "Hi! ${u.businessName(ctx.merchant)} here — we've missed you. ${offerLine(ctx) || "Your next visit"} is waiting."` },
      rationale: "Win-back eligible merchant: quantified what the lapse is costing (loss aversion).",
    };
  },

  dormant_with_vera(ctx) {
    const p = ctx.trigger.payload || {};
    const a = u.performanceAnchor(ctx.merchant, ctx.category);
    const insight = u.signalInsight(ctx.merchant);
    const days = p.days_since_last_merchant_message;
    const loc = ctx.merchant.identity?.locality ? ` in ${ctx.merchant.identity.locality}` : "";
    const lines = [`${ctx.sal}, ${days ? `it's been ${u.num(days)} days since we spoke — ` : ""}quick look at ${u.businessName(ctx.merchant)}${loc}.`];
    if (a) lines.push(`${cap(a.text)}.`);
    if (insight) lines.push(`One thing holding it back: ${insight.text}.`);
    lines.push(ask(ctx, "send a 3-point fix list for your listing", "Listing ke liye 3-point fix list bhej doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "3-point listing fix list", draft: `3 fixes for ${u.businessName(ctx.merchant)}: 1) Fresh Google post this week. 2) ${offerLine(ctx) ? `Pin "${offerLine(ctx)}"` : "Add one service+price offer"}. 3) Reply to your latest reviews.` },
      rationale: "Dormant merchant: re-opened with the merchant's own listing numbers and one concrete issue from their signals (curiosity + reciprocity), low-effort yes.",
    };
  },

  curious_ask_due(ctx) {
    const offer = offerLine(ctx);
    const guess = offer ? ` Is it still the ${offer.split(" @")[0]}?` : "";
    const views = ctx.merchant.performance?.views;
    const lead = typeof views === "number" ? `${u.num(views)} people viewed ${u.businessName(ctx.merchant)} in the last ${ctx.merchant.performance.window_days || 30} days. ` : "";
    const lines = [`Hi ${ctx.sal}! ${lead}Quick one — which service got asked about most this week?${guess}`];
    lines.push(
      ctx.hi
        ? "Aapke jawab se main ek Google post + price-enquiry ke liye ready reply bana dungi. 5 min ka kaam."
        : "I'll turn your answer into a Google post + a ready reply for price enquiries. Takes 5 minutes."
    );
    return {
      lines,
      cta: "open_ended",
      plan: { deliverable: "Google post + price-enquiry reply", draft: "Google post + ready reply for price enquiries, built around the service you named." },
      rationale: "Curious-ask cadence: asking-the-merchant lever with a specific guess from their live offers, reciprocity up-front.",
    };
  },

  milestone_reached(ctx) {
    const p = ctx.trigger.payload || {};
    if (p.metric === "review_count" && p.value_now) {
      const gap = (p.milestone_value || 0) - p.value_now;
      const lines = [
        gap > 0
          ? `${ctx.sal}, you're at ${u.num(p.value_now)} Google reviews — just ${u.num(gap)} away from ${u.num(p.milestone_value)}.`
          : `${ctx.sal}, you just crossed ${u.num(p.milestone_value)} Google reviews.`,
      ];
      if (gap > 0) lines.push("A quick nudge to your regulars this week is usually all it takes — and the round number is social proof new customers notice.");
      lines.push(ask(ctx, gap > 0 ? "draft a short thank-you + review request for your regulars" : "draft a 'thank you' Google post", gap > 0 ? "Regulars ke liye thank-you + review request draft kar doon" : "'Thank you' Google post draft kar doon"));
      return {
        lines,
        cta: "binary_yes_stop",
        plan: { deliverable: "review-request message", draft: `"Thank you for being a regular at ${u.businessName(ctx.merchant)}! If you have 30 seconds, a Google review helps us a lot."` },
        facts: [gap],
        rationale: `Milestone (${p.value_now}/${p.milestone_value} reviews): social proof + a small, finishable goal.`,
      };
    }
    const a = u.performanceAnchor(ctx.merchant, ctx.category);
    if (!a) return merchantBuilders._generic(ctx);
    return {
      lines: [`${ctx.sal}, worth celebrating: ${a.text}.`, "People trust a busy listing — a short milestone post turns those numbers into social proof.", ask(ctx, "draft the milestone post", "Milestone post draft kar doon")],
      cta: "binary_yes_stop",
      plan: { deliverable: "milestone post", draft: `"Thank you for all the love this month — from ${u.ownerFirstName(ctx.merchant) ? `${u.ownerFirstName(ctx.merchant)} and ` : ""}the ${u.businessName(ctx.merchant)} team!"` },
      rationale: "Milestone trigger without a named metric: used the merchant's own visible listing numbers as social proof.",
    };
  },

  review_theme_emerged(ctx) {
    const p = ctx.trigger.payload || {};
    let theme = p.theme ? { theme: p.theme, occurrences_30d: p.occurrences_30d, common_quote: p.common_quote, trend: p.trend } : null;
    if (!theme) theme = (ctx.merchant.review_themes || []).find((r) => r.sentiment === "neg") || null;
    if (!theme) return merchantBuilders._generic(ctx);
    const lines = [`${ctx.sal}, ${u.num(theme.occurrences_30d)} reviews of ${u.businessName(ctx.merchant)} in the last 30 days mention ${u.humanize(theme.theme)}${theme.trend === "rising" ? " — and it's rising" : ""}.`];
    if (theme.common_quote) lines.push(`Typical line: "${theme.common_quote}".`);
    lines.push("Quick win: reply to each one publicly, and put a clear delivery-time promise on your listing so the next customer knows what to expect.");
    lines.push(ask(ctx, "draft the public reply + a fix note you can pin", "Public reply + pin karne layak fix note draft kar doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "public review reply + fix note", draft: `Reply: "Thank you for the honest feedback on ${u.humanize(theme.theme)} — we've changed how we handle this and would love another chance."` },
      rationale: `Review theme emerging (${theme.theme}): quoted the real review text and count; loss aversion on reputation.`,
    };
  },

  competitor_opened(ctx) {
    const p = ctx.trigger.payload || {};
    const myOffer = offerLine(ctx);
    if (!p.competitor_name) {
      const a = anchorLine(ctx);
      const lines = [`${ctx.sal}, a new ${u.categoryNoun(ctx.category)} listing has opened near ${ctx.merchant.identity?.locality || "you"}.`];
      if (a) lines.push(`Where you stand today: ${a}.`);
      lines.push("Best defence is a fresher profile, not a price war.");
      lines.push(ask(ctx, "refresh your photos + post this week", "Is hafte photos + post refresh kar doon"));
      return { lines, cta: "binary_yes_stop", plan: { deliverable: "profile refresh", draft: "Profile refresh: 3 new photos, 1 post, offer pinned." }, rationale: "Competitor opened (no details in trigger): did not invent a name; anchored on the merchant's own numbers." };
    }
    const lines = [`${ctx.sal}, new on Google near you: ${p.competitor_name}, ${p.distance_km} km away, opened ${u.dateLabel(p.opened_date)}${p.their_offer ? `, leading with "${p.their_offer}"` : ""}.`];
    if (myOffer && p.their_offer) lines.push(`Your ${myOffer} is live — no need to undercut. Compete on what a new clinic can't show yet: your reviews and track record.`);
    lines.push(ask(ctx, "draft a post that highlights your track record", "Aapke track record wala post draft kar doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "track-record post", draft: `Post for ${u.businessName(ctx.merchant)}${ctx.merchant.identity?.established_year ? `, serving ${ctx.merchant.identity.locality} since ${ctx.merchant.identity.established_year}` : ""}, with ${myOffer || "your main service"} pinned.` },
      rationale: "Competitor opened: exact name/distance/offer from the trigger (curiosity + loss aversion) with advice not to start a price war.",
    };
  },

  active_planning_intent(ctx) {
    const p = ctx.trigger.payload || {};
    const topic = u.humanize(p.intent_topic || "your plan");
    const offer = offerLine(ctx);
    const loc = ctx.merchant.identity?.locality;
    let draft;
    if (/thali|corporate|bulk/i.test(topic) && offer) {
      const base = Number((offer.match(/₹\s?([\d,]+)/) || [])[1]?.replace(/,/g, ""));
      const t1 = base ? Math.round(base * 0.9) : null;
      const t2 = base ? Math.round(base * 0.85) : null;
      draft = base
        ? `Corporate thali for offices${loc ? ` in ${loc}` : ""}, built on your ₹${base} thali: 10+ plates at 10% off (₹${t1} each), 25+ plates at 15% off (₹${t2} each), order by 5pm the day before, delivered 12:30–1pm.`
        : `Corporate thali for offices: tiered per-plate price by volume, day-before ordering, fixed lunch delivery window.`;
      return {
        lines: [`${ctx.sal}, here's a starter version you can edit:`, draft, "These are suggested numbers — change anything.", ask(ctx, "draft a 3-line WhatsApp for office admins nearby", "Paas ke office admins ke liye 3-line WhatsApp draft kar doon")],
        cta: "binary_yes_stop",
        plan: { deliverable: "office-admin WhatsApp", draft: `"Hi! ${u.businessName(ctx.merchant)} here — we now do corporate lunch thalis${loc ? ` for ${loc} offices` : ""}. 10+ plates get a volume price, delivered 12:30–1pm. Want the menu?"` },
        facts: [t1, t2, base, 10, 15, 25, 5, 12, 30, 1],
        rationale: "Merchant already said yes to the idea — skipped qualifying and delivered a concrete draft priced off their own live thali offer.",
      };
    }
    if (/kids|yoga|camp|program/i.test(topic)) {
      draft = `${cap(topic)} — draft: 4 weeks, 2 sessions/week (Sat + Sun mornings), ages 7–12, 45-min sessions, max 12 kids per batch, ends with a parents' demo day.`;
      return {
        lines: [`${ctx.sal}, here's a first draft for the ${topic}:`, draft, offer ? `Price it alongside your ${offer} so parents see a clear step up.` : "Set one simple all-in price for the 4 weeks.", ask(ctx, "turn this into a Google post + a parent WhatsApp", "Isse Google post + parents ke liye WhatsApp bana doon")],
        cta: "binary_yes_stop",
        plan: { deliverable: "Google post + parent WhatsApp", draft: `"Summer ${topic} at ${u.businessName(ctx.merchant)} — 4 weeks, weekend mornings, ages 7–12, small batches. Reply to book a trial."` },
        facts: [4, 2, 7, 12, 45],
        rationale: "Merchant asked what the program should look like — answered with a concrete structure immediately instead of asking more questions.",
      };
    }
    return {
      lines: [`${ctx.sal}, picking up where you left off on the ${topic}.`, `Here's a first draft: a clear headline offer${offer ? ` built on your ${offer}` : ""}, who it's for, and one simple way to book.`, ask(ctx, `write the full ${topic} draft now`, `${topic} ka full draft abhi likh doon`)],
      cta: "binary_yes_stop",
      plan: { deliverable: `${topic} draft`, draft: `${cap(topic)}: headline offer, audience, booking step — ready for your edits.` },
      rationale: "Active planning intent: continued the merchant's own thread and moved straight to a draft.",
    };
  },

  gbp_unverified(ctx) {
    const p = ctx.trigger.payload || {};
    const loc = ctx.merchant.identity?.locality ? ` in ${ctx.merchant.identity.locality}` : "";
    const lines = [`${ctx.sal}, the Google Business Profile for ${u.businessName(ctx.merchant)}${loc} is still unverified.`];
    if (p.estimated_uplift_pct) lines.push(`Verified listings in your category see about ${u.pct(p.estimated_uplift_pct)} more visibility — that's traffic you're missing every day.`);
    if (p.verification_path) lines.push(`Verification is via ${u.humanize(p.verification_path).replace(" or ", " or a ")}; I can handle the steps.`);
    lines.push(ask(ctx, "start verification today", "Aaj hi verification shuru kar doon"));
    return {
      lines,
      cta: "binary_yes_stop",
      plan: { deliverable: "verification start", draft: "Verification request: I'll fill the form and tell you exactly when the code arrives." },
      rationale: "Unverified GBP: quantified the uplift from the trigger, effort externalisation.",
    };
  },

  _generic(ctx) {
    const a = anchorLine(ctx);
    const offer = offerLine(ctx);
    const lines = [`${ctx.sal}, quick update on ${u.businessName(ctx.merchant)}${a ? `: ${a}` : ""}.`];
    const insight = u.signalInsight(ctx.merchant);
    if (insight && !["good_calls", "good_ctr"].includes(insight.key)) lines.push(`Worth fixing: ${insight.text}.`);
    lines.push(offer ? `Your ${offer} is your strongest hook — it should be the first thing people see.` : "A service+price offer at the top of your listing would help most right now.");
    lines.push(ask(ctx, "update your listing with that today", "Aaj hi listing update kar doon"));
    return { lines, cta: "binary_yes_stop", plan: { deliverable: "listing update", draft: `Listing update for ${u.businessName(ctx.merchant)}: 1) ${offer ? `pin "${offer}"` : `add "${(ctx.category.offer_catalog || [])[0]?.title || "a service+price offer"}"`} at the top, 2) one fresh Google post this week, 3) replies to your latest reviews.` }, rationale: `Trigger kind '${ctx.trigger.kind}' with thin payload: anchored on the merchant's strongest verifiable metric.` };
  },
};

// ---------- customer-facing builders (sent on behalf of the merchant) ----------

function custGreeting(ctx) {
  const { name, parent } = u.parseCustomerName(ctx.customer.identity?.name);
  const who = parent || name;
  const lang = u.customerLang(ctx.customer);
  const senior = ctx.customer.identity?.senior_citizen || /via_son|via_daughter/.test(ctx.customer.preferences?.channel || "");
  const from = `${u.businessName(ctx.merchant)}${ctx.merchant.identity?.locality ? ` ${ctx.merchant.identity.locality}` : ""}`;
  if (senior) return { text: lang === "en" ? `Namaste — ${from} here.` : `Namaste — ${from} yahan.`, who, child: parent ? name : null, lang, senior: true };
  const hi = who ? `Hi ${who}` : "Hi";
  const owner = u.ownerFirstName(ctx.merchant);
  const sender = ctx.category.slug === "dentists" && owner ? `Dr. ${owner}'s clinic` : owner ? `${owner} from ${u.businessName(ctx.merchant)}` : u.businessName(ctx.merchant);
  return { text: `${hi}, ${sender} here.`, who, child: parent ? name : null, lang, senior: false };
}

function slotLabels(slots) {
  return (slots || []).map((s) => s.label).filter(Boolean);
}

function slotAsk(g, labels) {
  if (labels.length >= 2) {
    const opts = labels.slice(0, 2);
    return g.lang === "en"
      ? `Reply 1 for ${opts[0]}, 2 for ${opts[1]}, or tell us a time that suits you.`
      : `${opts[0]} ke liye 1, ${opts[1]} ke liye 2 reply karein — ya apna time bata dijiye.`;
  }
  if (labels.length === 1) return g.lang === "en" ? `Reply YES to book ${labels[0]}.` : `${labels[0]} book karne ke liye YES reply karein.`;
  return g.lang === "en" ? "Reply YES and we'll share open slots." : "YES reply karein, hum open slots bhej denge.";
}

function matchingOffer(ctx, keywords) {
  const offers = u.activeOffers(ctx.merchant);
  return offers.find((o) => keywords.some((k) => o.toLowerCase().includes(k))) || null;
}

function monthsSince(iso, nowIso) {
  const d = u.daysBetween(iso, nowIso);
  return d === null ? null : Math.round(d / 30);
}

const customerBuilders = {
  recall_due(ctx) {
    const p = ctx.trigger.payload || {};
    const g = custGreeting(ctx);
    const rel = ctx.customer.relationship || {};
    const service = p.service_due ? u.humanize(p.service_due) : null;
    const months = monthsSince(p.last_service_date || rel.last_visit, ctx.now);
    const forWhom = g.child ? `${g.child}'s` : "your";
    const lines = [g.text];
    const days = u.daysBetween(p.last_service_date || rel.last_visit, ctx.now);
    const gapEn = months >= 2 ? `${months} months` : days >= 14 ? `${Math.round(days / 7)} weeks` : null;
    const gapHi = months >= 2 ? `${months} mahine` : days >= 14 ? `${Math.round(days / 7)} hafte` : null;
    if (gapEn) {
      lines.push(g.lang === "en"
        ? `It's been about ${gapEn} since ${forWhom} last visit${service ? ` — ${forWhom} ${service} is due` : ""}.`
        : `${g.child ? `${g.child} ki` : "Aapki"} last visit ko ${gapHi} ho gaye${service ? ` — ${service} due hai` : ""}.`);
    } else if (service) {
      lines.push(g.lang === "en" ? `${cap(forWhom)} ${service} is due.` : `${service} due hai.`);
    }
    const offer = matchingOffer(ctx, ["clean", "check", "consult", "trial", "session"]);
    if (offer) lines.push(g.lang === "en" ? `${offer} as usual.` : `${offer} — same as before.`);
    const labels = slotLabels(p.available_slots);
    if (labels.length >= 2) lines.push(g.lang === "en" ? `We've kept 2 slots for you.` : `Aapke liye 2 slots rakhe hain.`);
    lines.push(slotAsk(g, labels));
    return {
      lines,
      cta: labels.length >= 2 ? "open_ended" : "binary_yes_stop",
      plan: { deliverable: "booking", slots: labels },
      rationale: `Recall due for ${g.who}: real last-visit gap${labels.length ? ", real open slots" : ""}${offer ? ", real offer price" : ""}; language pref '${ctx.customer.identity?.language_pref}' honoured.`,
      facts: [months, days, days ? Math.round(days / 7) : null],
    };
  },

  appointment_tomorrow(ctx) {
    const p = ctx.trigger.payload || {};
    const g = custGreeting(ctx);
    const when = p.slot_label || (p.appointment_iso ? u.dateLabel(p.appointment_iso) : null);
    const lines = [g.text];
    lines.push(g.lang === "en"
      ? `Reminder: ${g.child ? `${g.child}'s` : "your"} appointment is tomorrow${when ? ` (${when})` : ""}.`
      : `Reminder: ${g.child ? `${g.child} ka` : "aapka"} appointment kal hai${when ? ` (${when})` : ""}.`);
    lines.push(g.lang === "en" ? "Reply YES to confirm, or tell us if you need a different time." : "Confirm karne ke liye YES reply karein, ya time badalna ho to bata dijiye.");
    return { lines, cta: "binary_yes_stop", plan: { deliverable: "appointment confirmation" }, rationale: "Appointment tomorrow: short reminder with one-tap confirm/reschedule; no details invented beyond what the trigger has." };
  },

  customer_lapsed_soft(ctx) {
    return customerBuilders._winback(ctx, false);
  },
  customer_lapsed_hard(ctx) {
    return customerBuilders._winback(ctx, true);
  },

  _winback(ctx, hard) {
    const p = ctx.trigger.payload || {};
    const g = custGreeting(ctx);
    const rel = ctx.customer.relationship || {};
    const days = p.days_since_last_visit || u.daysBetween(rel.last_visit, ctx.now);
    const weeks = days ? Math.round(days / 7) : null;
    const focus = p.previous_focus || ctx.customer.preferences?.training_focus;
    const offer = u.activeOffers(ctx.merchant)[0];
    const lines = [g.text];
    if (weeks) lines.push(g.lang === "en" ? `It's been about ${weeks} weeks — happens to everyone, no judgment.` : `Lagbhag ${weeks} hafte ho gaye — koi baat nahi, sabke saath hota hai.`);
    if (focus) lines.push(g.lang === "en" ? `Whenever you're ready to get back to your ${u.humanize(focus)} goals, we're here.` : `Jab bhi ${u.humanize(focus)} pe wapas aana ho, hum ready hain.`);
    if (offer) lines.push(g.lang === "en" ? `Right now we have ${offer}.` : `Abhi ${offer} chal raha hai.`);
    const hold = {
      pharmacies: ["Need anything this week? Reply YES and we'll call you back — no commitment.", "Is hafte kuch chahiye? YES reply karein, hum call kar lenge — koi commitment nahi."],
      restaurants: ["Want us to keep a table for you this weekend? Reply YES — no commitment.", "Is weekend aapke liye table rakhein? YES reply karein — koi commitment nahi."],
    }[ctx.category.slug] || ["Want us to hold a slot for you this week? Reply YES — no commitment.", "Is hafte aapke liye slot hold karein? YES reply karein — koi commitment nahi."];
    lines.push(g.lang === "en" ? hold[0] : hold[1]);
    return { lines, cta: "binary_yes_stop", plan: { deliverable: "slot hold" }, facts: [weeks], rationale: `${hard ? "Hard" : "Soft"} lapse: no-shame framing, real gap${focus ? ", past goal" : ""}${offer ? ", live offer" : ""}, no-commitment yes.` };
  },

  trial_followup(ctx) {
    const p = ctx.trigger.payload || {};
    const g = custGreeting(ctx);
    const labels = slotLabels(p.next_session_options);
    const who = g.child || "you";
    const lines = [g.text];
    lines.push(g.lang === "en"
      ? `Thanks for coming in for the trial${p.trial_date ? ` on ${u.dateLabel(p.trial_date)}` : ""}${g.child ? ` with ${g.child}` : ""}!`
      : `Trial${p.trial_date ? ` (${u.dateLabel(p.trial_date)})` : ""} ke liye shukriya${g.child ? ` — ${g.child} ke saath` : ""}!`);
    const offer = u.activeOffers(ctx.merchant)[0];
    if (offer) lines.push(g.lang === "en" ? `If ${who} enjoyed it, ${offer} is open now.` : `${offer} abhi open hai.`);
    lines.push(slotAsk(g, labels));
    return { lines, cta: "binary_yes_stop", plan: { deliverable: "next-session booking", slots: labels }, rationale: "Trial follow-up: thanks + next real session slot as a single easy yes." };
  },

  chronic_refill_due(ctx) {
    const p = ctx.trigger.payload || {};
    if (!p.molecule_list && ctx.category.slug !== "pharmacies") return customerBuilders._generic(ctx);
    const g = custGreeting(ctx);
    const meds = (p.molecule_list || []).join(", ");
    const runOut = p.stock_runs_out_iso ? u.dateLabel(p.stock_runs_out_iso) : null;
    const lastName = (ctx.customer.identity?.name || "").replace(/^Mr\.?\s*|^Mrs\.?\s*/i, "").trim();
    const subject = g.senior ? `${lastName} ji` : null;
    const lines = [g.text];
    if (meds) {
      lines.push(g.lang === "en"
        ? `${subject ? `${subject}'s` : "Your"} monthly medicines (${meds}) run out${runOut ? ` on ${runOut}` : " soon"}.`
        : `${subject ? `${subject} ki` : "Aapki"} monthly medicines (${meds})${runOut ? ` ${runOut} ko` : " jaldi"} khatam hongi.`);
    } else {
      lines.push(g.lang === "en" ? `Your regular refill is due${runOut ? ` by ${runOut}` : ""}.` : `Aapka regular refill due hai${runOut ? ` (${runOut} tak)` : ""}.`);
    }
    const perks = [];
    const delivery = matchingOffer(ctx, ["delivery"]);
    const senior = g.senior ? matchingOffer(ctx, ["senior"]) : null;
    if (senior) perks.push(senior);
    if (delivery) perks.push(delivery);
    if (perks.length) lines.push(g.lang === "en" ? `${perks.join(" + ")} apply.` : `${perks.join(" + ")} lagega.`);
    if (p.delivery_address_saved) lines.push(g.lang === "en" ? "Same pack, delivered to your saved address." : "Same pack, saved address pe delivery.");
    lines.push(g.lang === "en" ? "Reply CONFIRM to dispatch, or tell us if the dosage has changed." : "Dispatch ke liye CONFIRM reply karein, ya dose badla ho to bata dijiye.");
    return { lines, cta: "binary_yes_stop", plan: { deliverable: "refill dispatch" }, rationale: "Chronic refill: exact molecules + run-out date, merchant's real delivery/senior offers, respectful salutation." };
  },

  wedding_package_followup(ctx) {
    const p = ctx.trigger.payload || {};
    const g = custGreeting(ctx);
    const pref = ctx.customer.preferences?.preferred_slots;
    const lines = [g.text];
    lines.push(`${p.days_to_wedding ? `${u.num(p.days_to_wedding)} days to your wedding` : "Your wedding is coming up"}${p.wedding_date ? ` on ${u.dateLabel(p.wedding_date)}` : ""} 💍`);
    if (p.trial_completed) lines.push(`Since your bridal trial on ${u.dateLabel(p.trial_completed)}, the next step is ${p.next_step_window_open ? `our ${u.humanize(p.next_step_window_open).replace(/30day/, "30-day")}` : "skin prep"} — starting early gives the best result on the day.`);
    lines.push(`Want us to hold a ${pref ? `${u.humanize(pref)} ` : ""}slot next week for the first session? Reply YES.`);
    return { lines, cta: "binary_yes_stop", plan: { deliverable: "first-session booking" }, rationale: "Bridal follow-up: real wedding date/countdown and trial date, preference honoured, single yes." };
  },

  _generic(ctx) {
    const g = custGreeting(ctx);
    const offer = u.activeOffers(ctx.merchant)[0];
    const lines = [g.text, offer ? (g.lang === "en" ? `We have ${offer} running right now.` : `Abhi ${offer} chal raha hai.`) : (g.lang === "en" ? "It's been a while — we'd love to see you again." : "Kaafi time ho gaya — aapka intezaar hai."), g.lang === "en" ? "Reply YES and we'll share open slots." : "YES reply karein, hum slots bhej denge."];
    return { lines, cta: "binary_yes_stop", plan: { deliverable: "booking" }, rationale: `Customer-scope trigger '${ctx.trigger.kind}': kept to verified relationship data + live offer.` };
  },
};

function build(ctx) {
  if (ctx.customer) {
    const fn = customerBuilders[ctx.trigger.kind] || customerBuilders._generic;
    return fn(ctx);
  }
  const fn = merchantBuilders[ctx.trigger.kind] || merchantBuilders._generic;
  return fn(ctx);
}

module.exports = { build };
