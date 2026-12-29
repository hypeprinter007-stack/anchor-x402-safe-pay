// Offline tests: node index.test.mjs
import assert from "node:assert";
import { guardedSend, screen, screenAllows, ScreenBlockedError, composeCapWithScreen } from "./index.js";
import { createPaymentGuard } from "./guard.js";

let fails = 0;
const ok = (name, fn) =>
  fn().then(
    () => console.log(`  PASS  ${name}`),
    (e) => {
      fails++;
      console.log(`  FAIL  ${name} — ${e.message}`);
    },
  );

// A fake x402 fetch that returns a fixed verdict, or throws (screen failure).
const fetchReturning = (verdict) => async () => ({ ok: true, json: async () => verdict });
const fetchFailing = () => async () => ({ ok: false, status: 402 });

const RECIPIENT = "0x1111111111111111111111111111111111111111";
let sent; // set by the send thunk so we can assert it ran (or didn't)
const send = () => {
  sent = true;
  return "tx-hash";
};

const run = async () => {
  await ok("allow → send runs, returns the send result", async () => {
    sent = false;
    const r = await guardedSend(RECIPIENT, send, { fetchImpl: fetchReturning({ recommendation: "allow", risk_score: 0, wallet: RECIPIENT }) });
    assert.equal(sent, true);
    assert.equal(r, "tx-hash");
  });

  await ok("block → throws ScreenBlockedError, send does NOT run", async () => {
    sent = false;
    await assert.rejects(
      () => guardedSend(RECIPIENT, send, { fetchImpl: fetchReturning({ recommendation: "block", risk_score: 100, wallet: RECIPIENT }) }),
      (e) => e instanceof ScreenBlockedError && e.verdict.recommendation === "block",
    );
    assert.equal(sent, false);
  });

  await ok("review → holds by default (fail-closed), send does NOT run", async () => {
    sent = false;
    await assert.rejects(
      () => guardedSend(RECIPIENT, send, { fetchImpl: fetchReturning({ recommendation: "review", risk_score: 40, wallet: RECIPIENT }) }),
      (e) => e instanceof ScreenBlockedError && e.verdict.recommendation === "review",
    );
    assert.equal(sent, false);
  });

  await ok("review + blockOn:['block'] → send runs (caller opted to proceed on review)", async () => {
    sent = false;
    await guardedSend(RECIPIENT, send, { blockOn: ["block"], fetchImpl: fetchReturning({ recommendation: "review", risk_score: 40, wallet: RECIPIENT }) });
    assert.equal(sent, true);
  });

  await ok("screen error + onError:'block' (default) → throws, send does NOT run", async () => {
    sent = false;
    await assert.rejects(
      () => guardedSend(RECIPIENT, send, { fetchImpl: fetchFailing() }),
      (e) => e instanceof ScreenBlockedError && e.verdict.recommendation === "error",
    );
    assert.equal(sent, false);
  });

  await ok("screen error + onError:'allow' → send runs (fail-open opt-in)", async () => {
    sent = false;
    const r = await guardedSend(RECIPIENT, send, { onError: "allow", fetchImpl: fetchFailing() });
    assert.equal(sent, true);
    assert.equal(r, "tx-hash");
  });

  await ok("unknown recommendation → error verdict, send does NOT run", async () => {
    sent = false;
    const fetchImpl = fetchReturning({ recommendation: "pending", wallet: RECIPIENT });
    const decision = await screenAllows(RECIPIENT, { fetchImpl });
    assert.equal(decision.ok, false);
    assert.equal(decision.verdict.recommendation, "error");
    assert.match(decision.verdict.notes, /invalid screen response: unknown recommendation "pending"/);
    await assert.rejects(
      () => guardedSend(RECIPIENT, send, { fetchImpl }),
      (e) => e instanceof ScreenBlockedError && e.verdict.recommendation === "error",
    );
    assert.equal(sent, false);
  });

  await ok("missing recommendation → error verdict, send does NOT run", async () => {
    sent = false;
    const fetchImpl = fetchReturning({ risk_score: 42, wallet: RECIPIENT });
    const decision = await screenAllows(RECIPIENT, { fetchImpl });
    assert.equal(decision.ok, false);
    assert.equal(decision.verdict.recommendation, "error");
    assert.match(decision.verdict.notes, /invalid screen response: missing recommendation/);
    await assert.rejects(
      () => guardedSend(RECIPIENT, send, { fetchImpl }),
      (e) => e instanceof ScreenBlockedError && e.verdict.recommendation === "error",
    );
    assert.equal(sent, false);
  });

  await ok("non-object verdict → error verdict, send does NOT run", async () => {
    sent = false;
    const fetchImpl = fetchReturning(null);
    const decision = await screenAllows(RECIPIENT, { fetchImpl });
    assert.equal(decision.ok, false);
    assert.equal(decision.verdict.recommendation, "error");
    await assert.rejects(() => guardedSend(RECIPIENT, send, { fetchImpl }), ScreenBlockedError);
    assert.equal(sent, false);
  });

  await ok("unknown recommendation + onError:'allow' → send runs (fail-open opt-in)", async () => {
    sent = false;
    const r = await guardedSend(RECIPIENT, send, {
      onError: "allow",
      fetchImpl: fetchReturning({ recommendation: "pending", wallet: RECIPIENT }),
    });
    assert.equal(sent, true);
    assert.equal(r, "tx-hash");
  });

  await ok("screen() surfaces the raw verdict for callers who branch themselves", async () => {
    const v = await screen(RECIPIENT, { fetchImpl: fetchReturning({ recommendation: "allow", risk_score: 3, wallet: RECIPIENT }) });
    assert.equal(v.recommendation, "allow");
    assert.equal(v.risk_score, 3);
  });

  await ok("screenAllows: allow → {ok:true}", async () => {
    const r = await screenAllows(RECIPIENT, { fetchImpl: fetchReturning({ recommendation: "allow", risk_score: 0, wallet: RECIPIENT }) });
    assert.equal(r.ok, true);
  });

  await ok("screenAllows: block → {ok:false} + verdict (for hook wiring)", async () => {
    const r = await screenAllows(RECIPIENT, { fetchImpl: fetchReturning({ recommendation: "block", risk_score: 100, wallet: RECIPIENT }) });
    assert.equal(r.ok, false);
    assert.equal(r.verdict.recommendation, "block");
  });

  await ok("screenAllows: screen error + onError:'allow' → {ok:true}", async () => {
    const r = await screenAllows(RECIPIENT, { onError: "allow", fetchImpl: fetchFailing() });
    assert.equal(r.ok, true);
  });

  await ok("screenAllows: screen error default → {ok:false, verdict.error}", async () => {
    const r = await screenAllows(RECIPIENT, { fetchImpl: fetchFailing() });
    assert.equal(r.ok, false);
    assert.equal(r.verdict.recommendation, "error");
  });

  // composeCapWithScreen — per-send amount cap composed with the recipient
  // verdict, evaluated at the pre-payment hook against the REAL challenge amount
  // (closes the plan-time TOCTOU). Contributed test path by @Sergio87Felix (#2).
  const clean = fetchReturning({ recommendation: "allow", risk_score: 0, wallet: RECIPIENT });

  await ok("cap: challenge-time amount bump over cap → abort exceeds_cap (fail-closed)", async () => {
    const gate = composeCapWithScreen({ maxAmount: "1000000", fetchImpl: clean }); // $0.01 cap
    const r = await gate({ payTo: RECIPIENT, amount: "10000000" }); // $0.10 demanded by the 402
    assert.equal(r.abort, true);
    assert.equal(r.reason, "exceeds_cap");
    assert.equal(r.amount, "10000000");
    assert.equal(r.cap, "1000000");
  });

  await ok("cap: amount exactly at cap → allow (maxAmount is inclusive; strictly-greater aborts)", async () => {
    const gate = composeCapWithScreen({ maxAmount: "1000000", fetchImpl: clean });
    const r = await gate({ payTo: RECIPIENT, amount: "1000000" });
    assert.equal(r.abort, false);
  });

  await ok("cap: amount under cap → allow", async () => {
    const gate = composeCapWithScreen({ maxAmount: "1000000", fetchImpl: clean });
    const r = await gate({ payTo: RECIPIENT, amount: "500000" });
    assert.equal(r.abort, false);
  });

  await ok("cap: flagged recipient under cap → abort flagged_recipient (verdict wins)", async () => {
    const gate = composeCapWithScreen({
      maxAmount: "1000000",
      fetchImpl: fetchReturning({ recommendation: "block", risk_score: 100, wallet: RECIPIENT }),
    });
    const r = await gate({ payTo: RECIPIENT, amount: "100" });
    assert.equal(r.abort, true);
    assert.equal(r.reason, "flagged_recipient");
  });

  await ok("cap: screen failure under cap → abort (onError default fail-closed)", async () => {
    const gate = composeCapWithScreen({ maxAmount: "1000000", fetchImpl: fetchFailing() });
    const r = await gate({ payTo: RECIPIENT, amount: "100" });
    assert.equal(r.abort, true);
    assert.equal(r.reason, "flagged_recipient");
  });

  await ok("cap: onError:'allow' + over-cap → still aborts on the cap (cap is independent of screen)", async () => {
    const gate = composeCapWithScreen({ maxAmount: "1000000", onError: "allow", fetchImpl: fetchFailing() });
    const r = await gate({ payTo: RECIPIENT, amount: "10000000" });
    assert.equal(r.abort, true);
    assert.equal(r.reason, "exceeds_cap");
  });

  await ok("cap: missing maxAmount → throws (misconfig, not a silent no-cap)", async () => {
    assert.throws(() => composeCapWithScreen({ fetchImpl: clean }), /requires opts\.maxAmount/);
  });

  // --- payment guard (pre-payment policy) ---
  const guardCtx = (payTo, amount) => ({
    selectedRequirements: { payTo, amount, network: "eip155:8453", asset: "usdc", scheme: "exact" },
    paymentRequired: { accepts: [] },
  });

  await ok("guard: allow -> hook returns undefined", async () => {
    const calls = [];
    const hook = createPaymentGuard(async (payTo) => { calls.push(payTo); return { recommendation: "allow" }; });
    const r = await hook(guardCtx(RECIPIENT, "1000"));
    assert.equal(r, undefined);
    assert.deepEqual(calls, [RECIPIENT]);
  });

  await ok("guard: block -> abort flagged_recipient", async () => {
    const hook = createPaymentGuard(async () => ({ recommendation: "block", risk_score: 100 }));
    const r = await hook(guardCtx(RECIPIENT, "1000"));
    assert.equal(r.abort, true);
    assert.equal(r.reason, "flagged_recipient");
  });

  await ok("guard: review held by default", async () => {
    const hook = createPaymentGuard(async () => ({ recommendation: "review", risk_score: 40 }));
    assert.equal((await hook(guardCtx(RECIPIENT, "1"))).reason, "flagged_recipient");
  });

  await ok("guard: partial allow held", async () => {
    const hook = createPaymentGuard(async () => ({ recommendation: "allow", partial: true }));
    assert.equal((await hook(guardCtx(RECIPIENT, "1"))).reason, "flagged_recipient");
  });

  await ok("guard: cap runs before the screen", async () => {
    let calls = 0;
    const hook = createPaymentGuard(async () => { calls++; return { recommendation: "allow" }; },
      { maxAmount: "1000" });
    const r = await hook(guardCtx(RECIPIENT, "1001"));
    assert.equal(r.reason, "exceeds_cap");
    assert.equal(calls, 0);
  });

  await ok("guard: allowlist miss -> recipient_not_allowed", async () => {
    const hook = createPaymentGuard(async () => ({ recommendation: "allow" }),
      { allowedRecipients: ["0xOther"] });
    assert.equal((await hook(guardCtx(RECIPIENT, "1"))).reason, "recipient_not_allowed");
  });

  await ok("guard: screen failure -> screen_unavailable", async () => {
    const hook = createPaymentGuard(async () => { throw new Error("anchor down"); });
    assert.equal((await hook(guardCtx(RECIPIENT, "1"))).reason, "screen_unavailable");
  });

  await ok("guard: onError allow -> proceeds", async () => {
    const hook = createPaymentGuard(async () => { throw new Error("anchor down"); },
      { onError: "allow" });
    assert.equal(await hook(guardCtx(RECIPIENT, "1")), undefined);
  });

  await ok("guard: budget allows then denies; blocked does not consume", async () => {
    const entries = new Map();
    const budget = { async consume(key, amount) {
      const used = entries.get(key) ?? 0n;
      if (used + amount > 1000n) return false;
      entries.set(key, used + amount);
      return true;
    } };
    const hook = createPaymentGuard(async () => ({ recommendation: "allow" }),
      { budget, budgetKey: "k" });
    assert.equal(await hook(guardCtx(RECIPIENT, "600")), undefined);
    assert.equal((await hook(guardCtx(RECIPIENT, "600"))).reason, "budget_exceeded");

    const blocked = createPaymentGuard(async () => ({ recommendation: "block" }),
      { budget, budgetKey: "empty" });
    assert.equal((await blocked(guardCtx(RECIPIENT, "600"))).reason, "flagged_recipient");
    assert.equal(await hook(guardCtx(RECIPIENT, "400")), undefined); // budget still has room
  });

  await ok("guard: missing amount -> invalid_request", async () => {
    const hook = createPaymentGuard(async () => ({ recommendation: "allow" }));
    const r = await hook({ selectedRequirements: { payTo: RECIPIENT, amount: null } });
    assert.equal(r.reason, "invalid_request");
  });

  await ok("guard: decimal amount -> invalid_request (no guessed decimals)", async () => {
    const hook = createPaymentGuard(async () => ({ recommendation: "allow" }));
    const r = await hook(guardCtx(RECIPIENT, "1.5"));
    assert.equal(r.reason, "invalid_request");
  });

  await ok("guard: V1 maxAmountRequired supported", async () => {
    const hook = createPaymentGuard(async () => ({ recommendation: "allow" }));
    const r = await hook({ selectedRequirements: { payTo: RECIPIENT, maxAmountRequired: "250" } });
    assert.equal(r, undefined);
  });

  console.log(fails ? `\n${fails} FAILED` : "\nall safe-pay (js) checks OK");
  if (fails) process.exit(1);
};
run();
