"""Offline tests: python test_anchor_policy.py

No real funds, no chains, no live 402s. The screen is a fake; the paid fetch is
a fake; x402 contexts use the real schema types when x402 is installed.
"""
import asyncio
import sys

from anchor_policy import (
    InMemoryBudget,
    PaymentGuard,
    PaymentPolicy,
    make_anchor_screen,
)

FAILS = 0


def ok(name, cond):
    global FAILS
    if cond:
        print(f"  PASS  {name}")
    else:
        FAILS += 1
        print(f"  FAIL  {name}")


class Req:
    def __init__(self, pay_to="0xRecipient", amount="1000000", **extra):
        self.pay_to = pay_to
        self.amount = amount
        self.network = "eip155:8453"
        self.asset = "usdc"
        for k, v in extra.items():
            setattr(self, k, v)


class Ctx:
    def __init__(self, req):
        self.selected_requirements = req
        self.payment_required = None


class Screen:
    def __init__(self, verdict=None, error=None):
        self.verdict = verdict or {"recommendation": "allow", "risk_score": 0}
        self.error = error
        self.calls = []

    async def __call__(self, pay_to):
        self.calls.append(pay_to)
        if self.error:
            raise self.error
        return self.verdict


def run(coro):
    return asyncio.run(coro)


def main():
    screen = Screen()
    guard = PaymentGuard(screen)
    ok("policy: allow -> None", run(guard(Ctx(Req(pay_to="0xRecipient", amount="1000")))) is None)
    ok("policy: screens the exact payTo", screen.calls == ["0xRecipient"])

    blocked = PaymentGuard(Screen({"recommendation": "block", "risk_score": 100}))
    ok("policy: block -> flagged_recipient", run(blocked(Ctx(Req()))).reason == "flagged_recipient")

    review = PaymentGuard(Screen({"recommendation": "review", "risk_score": 40}))
    ok("policy: review held by default", run(review(Ctx(Req()))).reason == "flagged_recipient")

    partial = PaymentGuard(Screen({"recommendation": "allow", "partial": True}))
    ok("policy: partial allow held", run(partial(Ctx(Req()))).reason == "flagged_recipient")

    cap_screen = Screen()
    cap = PaymentGuard(cap_screen, PaymentPolicy(max_amount_atomic=1000))
    ok("policy: over cap -> exceeds_cap", run(cap(Ctx(Req(amount="1001")))).reason == "exceeds_cap")
    ok("policy: cap runs before the screen", cap_screen.calls == [])

    allowlist = PaymentGuard(
        Screen(), PaymentPolicy(allowed_recipients=frozenset({"0xOther"}))
    )
    ok("policy: allowlist miss -> recipient_not_allowed",
       run(allowlist(Ctx(Req(pay_to="0xRecipient")))).reason == "recipient_not_allowed")

    err = PaymentGuard(Screen(error=RuntimeError("anchor down")))
    ok("policy: screen failure blocks", run(err(Ctx(Req()))).reason == "screen_unavailable")

    lenient = PaymentGuard(
        Screen(error=RuntimeError("anchor down")), PaymentPolicy(on_error="allow")
    )
    ok("policy: on_error=allow proceeds", run(lenient(Ctx(Req()))) is None)

    budget = InMemoryBudget(limit=1000)
    budgeted = PaymentGuard(Screen(), PaymentPolicy(budget=budget, budget_key="k"))
    ok("policy: budget allows first payment",
       run(budgeted(Ctx(Req(amount="600")))) is None)
    ok("policy: budget denies second payment",
       run(budgeted(Ctx(Req(amount="600")))).reason == "budget_exceeded")

    b2 = InMemoryBudget(limit=1000)
    blocked_budget = PaymentGuard(
        Screen({"recommendation": "block"}),
        PaymentPolicy(budget=b2, budget_key="k"),
    )
    ok("policy: blocked payment consumes no budget",
       run(blocked_budget(Ctx(Req(amount="600")))).reason == "flagged_recipient")
    ok("policy: budget still full after block",
       run(PaymentGuard(Screen(), PaymentPolicy(budget=b2, budget_key="k"))(Ctx(Req(amount="600")))) is None)

    ok("policy: missing amount -> invalid_request",
       run(PaymentGuard(Screen())(Ctx(Req(amount=None, max_amount_required=None)))).reason
       == "invalid_request")

    v1 = Req()
    del v1.amount
    v1.max_amount_required = "250"
    ok("policy: V1 max_amount_required supported",
       run(PaymentGuard(Screen())(Ctx(v1))) is None)

    # Anchor screen adapter with a fake paid x402 fetch (no network, no funds).
    calls = []

    def fake_fetch(url, body):
        calls.append((url, body))
        return {"recommendation": "allow", "risk_score": 0, "wallet": body["wallet"]}

    adapter = make_anchor_screen(fake_fetch)
    ok("adapter: returns allow verdict", run(adapter("0xRecipient"))["recommendation"] == "allow")
    ok("adapter: posts the exact payTo as wallet",
       len(calls) == 1 and calls[0][1] == {"wallet": "0xRecipient"})
    ok("adapter: uses the /v1/screen endpoint",
       calls[0][0].endswith("/v1/screen"))

    block_adapter = make_anchor_screen(lambda _u, _b: {"recommendation": "block", "risk_score": 100})
    ok("adapter: block verdict aborts the guard",
       run(PaymentGuard(block_adapter)(Ctx(Req()))).reason == "flagged_recipient")

    # Adapter to a real x402 client hook, if x402 is installed.
    try:
        from x402.schemas.hooks import PaymentCreationContext
        from x402.schemas.payments import PaymentRequirements, PaymentRequired
    except Exception:
        print("  SKIP  adapter: x402 not installed (pip install 'anchor-x402-safe-pay[guard]')")
    else:
        from anchor_policy import guard_hook

        requirement = PaymentRequirements(
            scheme="exact",
            network="eip155:8453",
            asset="usdc",
            amount="250000",
            pay_to="0xRecipient",
            max_timeout_seconds=60,
        )
        context = PaymentCreationContext(
            payment_required=PaymentRequired(accepts=[requirement]),
            selected_requirements=requirement,
        )

        allow = run(guard_hook(PaymentGuard(Screen())))
        ok("adapter: real context allow -> None", run(allow(context)) is None)

        block = run(guard_hook(PaymentGuard(Screen({"recommendation": "block"}))))
        result = run(block(context))
        ok("adapter: real context block -> AbortResult",
           result is not None and result.reason == "flagged_recipient")

    print(f"\n{FAILS} FAILED" if FAILS else "\nall anchor_policy checks OK")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
