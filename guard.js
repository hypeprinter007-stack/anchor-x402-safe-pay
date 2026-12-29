/**
 * Fail-closed payment policy for @x402 JavaScript pre-payment hooks.
 *
 * Reads the exact selected requirement, caps the amount, optionally restricts
 * recipients, screens the payTo with Anchor, and only then consumes a budget.
 * This owns blockOn/onError; do not also call screenAllows with different rules.
 *
 * The hook returns undefined to pay or { abort: true, reason } to stop before
 * a signature is created.
 */

const DEFAULT_BLOCK_ON = ["block", "review"];

function abort(reason, verdict) {
  return verdict ? { abort: true, reason, verdict } : { abort: true, reason };
}

function isDecimalString(value) {
  return /^\d+$/.test(String(value));
}

export class PaymentGuard {
  constructor(screen, policy = {}) {
    if (typeof screen !== "function") {
      throw new TypeError("PaymentGuard requires a screen function");
    }
    const blockOn = policy.blockOn ?? DEFAULT_BLOCK_ON;
    if (!Array.isArray(blockOn) || !blockOn.every((r) => typeof r === "string")) {
      throw new TypeError("blockOn must be an array of recommendation strings");
    }
    if (policy.onError !== undefined && !["block", "allow"].includes(policy.onError)) {
      throw new TypeError("onError must be 'block' or 'allow'");
    }
    if (policy.maxAmount != null && BigInt(policy.maxAmount) < 0n) {
      throw new RangeError("maxAmount must be non-negative");
    }
    if (policy.screenTimeoutMs != null && !(policy.screenTimeoutMs > 0)) {
      throw new RangeError("screenTimeoutMs must be positive");
    }

    this.screen = screen;
    this.blockOn = new Set(blockOn);
    this.maxAmount = policy.maxAmount == null ? null : BigInt(policy.maxAmount);
    this.allowedRecipients = policy.allowedRecipients
      ? new Set(policy.allowedRecipients)
      : null;
    this.budget = policy.budget ?? null;
    this.budgetKey = policy.budgetKey ?? "default";
    this.onError = policy.onError ?? "block";
    this.screenTimeoutMs = policy.screenTimeoutMs ?? 5000;
  }

  async withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("screen timeout")), ms);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async check(context) {
    const req =
      context?.selectedRequirements ??
      context?.paymentRequired?.accepts?.[0] ??
      null;
    if (!req) return abort("invalid_request");

    const payTo = req.payTo ?? req.pay_to ?? context?.payTo;
    if (!payTo) return abort("invalid_request");

    const raw =
      req.amount ??
      req.maxAmountRequired ??
      req.max_amount_required ??
      context?.amount;
    if (raw === undefined || raw === null) return abort("invalid_request");
    if (!isDecimalString(raw)) return abort("invalid_request");

    const amount = BigInt(String(raw));
    if (this.maxAmount !== null && amount > this.maxAmount) {
      return abort("exceeds_cap");
    }
    if (
      this.allowedRecipients !== null &&
      !this.allowedRecipients.has(payTo)
    ) {
      return abort("recipient_not_allowed");
    }

    let verdict;
    try {
      verdict = await this.withTimeout(
        this.screen(payTo),
        this.screenTimeoutMs,
      );
    } catch {
      return this.onError === "allow" ? undefined : abort("screen_unavailable");
    }

    if (!verdict || typeof verdict !== "object") {
      return this.onError === "allow" ? undefined : abort("screen_unavailable");
    }

    let recommendation = String(verdict.recommendation ?? "").toLowerCase();
    if (verdict.partial === true && recommendation === "allow") {
      // Incomplete coverage is not a clean bill of health.
      recommendation = "review";
    }

    if (this.blockOn.has(recommendation)) {
      return abort("flagged_recipient", verdict);
    }
    if (recommendation !== "allow") {
      return this.onError === "allow" ? undefined : abort("unrecognised_verdict", verdict);
    }

    if (this.budget) {
      let allowed;
      try {
        allowed = await this.budget.consume(this.budgetKey, amount);
      } catch {
        return this.onError === "allow" ? undefined : abort("budget_unavailable");
      }
      if (!allowed) return abort("budget_exceeded", verdict);
    }

    return undefined;
  }
}

/**
 * Build an @x402 pre-payment hook from a screen function.
 *
 * @param {(payTo: string) => Promise<object>} screen Async screen returning
 *   a verdict with `recommendation` (and optional `partial`).
 * @param {object} [policy] blockOn, maxAmount (atomic units), allowedRecipients,
 *   budget (async {consume(key, amount)} => boolean), budgetKey, onError,
 *   screenTimeoutMs.
 */
export function createPaymentGuard(screen, policy) {
  const guard = new PaymentGuard(screen, policy);
  return async function paymentGuardHook(context) {
    const result = await guard.check(context);
    if (!result || !result.abort) return undefined;
    return { abort: true, reason: result.reason };
  };
}

export { PaymentGuard as default };
