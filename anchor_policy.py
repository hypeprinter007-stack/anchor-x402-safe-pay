"""Fail-closed payment policy for x402 pre-payment hooks.

Port of the anchor-x402 reference guard. The guard reads the exact requirement
the client selected, caps the amount, optionally restricts recipients, screens
the payTo with Anchor, and only then consumes a cumulative budget.

Decision ownership: this module owns blockOn/onError. Use its screen adapter
(or any screen function returning a verdict) rather than also calling
``screen_allows`` with different rules.

Fail closed: missing fields, screen errors, unknown verdicts and partial
coverage block unless the caller explicitly sets on_error="allow".
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable

__all__ = [
    "Abort",
    "Budget",
    "InMemoryBudget",
    "PaymentGuard",
    "PaymentPolicy",
    "Screen",
    "guard_hook",
    "install_guard",
    "make_anchor_screen",
]


class Screen(Protocol):
    async def __call__(self, pay_to: str) -> dict: ...


@runtime_checkable
class Budget(Protocol):
    async def consume(self, key: str, amount: int) -> bool:
        """Reserve *amount* under *key*; False when exhausted."""


@dataclass(frozen=True)
class Abort:
    """Hook abort result. ``install_guard`` converts this to AbortResult."""

    reason: str


class InMemoryBudget:
    """Fixed-window budget in one process.

    There is no await between the balance check and the reservation, so the
    decision is atomic within an event loop. Serverless or multi-worker setups
    need a shared store behind the same interface.
    """

    def __init__(
        self,
        limit: int,
        window_seconds: int = 86_400,
        clock=time.time,
    ) -> None:
        if limit < 0:
            raise ValueError("limit must be non-negative")
        self.limit = limit
        self.window_seconds = window_seconds
        self._clock = clock
        self._entries: dict[str, list[tuple[float, int]]] = {}

    async def consume(self, key: str, amount: int) -> bool:
        now = self._clock()
        cutoff = now - self.window_seconds
        entries = [(t, a) for t, a in self._entries.get(key, []) if t >= cutoff]
        used = sum(a for _, a in entries)
        if used + amount > self.limit:
            self._entries[key] = entries
            return False
        entries.append((now, amount))
        self._entries[key] = entries
        return True


@dataclass(frozen=True)
class PaymentPolicy:
    """Local rules applied after Anchor screening."""

    block_on: tuple[str, ...] = ("block", "review")
    max_amount_atomic: int | None = None
    allowed_recipients: frozenset[str] | None = None
    budget: Budget | None = None
    budget_key: str = "default"
    on_error: str = "block"  # "block" or "allow"
    screen_timeout: float = 5.0

    def __post_init__(self) -> None:
        if self.on_error not in ("block", "allow"):
            raise ValueError("on_error must be 'block' or 'allow'")
        if self.max_amount_atomic is not None and self.max_amount_atomic < 0:
            raise ValueError("max_amount_atomic must be non-negative")
        if self.screen_timeout <= 0:
            raise ValueError("screen_timeout must be positive")


@dataclass(frozen=True)
class _Intent:
    pay_to: str
    amount: int
    network: str
    asset: str


def _requirement(context: Any) -> Any:
    req = getattr(context, "selected_requirements", None)
    if req is None:
        accepts = getattr(getattr(context, "payment_required", None), "accepts", None)
        if accepts:
            req = accepts[0]
    if req is None:
        raise ValueError("missing payment requirements")
    return req


def _intent(context: Any) -> _Intent:
    req = _requirement(context)
    pay_to = getattr(req, "pay_to", None) or getattr(req, "payTo", None)
    if not pay_to:
        raise ValueError("missing pay_to")
    raw = getattr(req, "amount", None)
    if raw is None:
        raw = getattr(req, "max_amount_required", None)
    if raw is None:
        raise ValueError("missing amount")
    text = str(raw)
    # Atomic units. Reject decimals rather than guessing asset decimals.
    if not text.isdigit():
        raise ValueError("amount is not atomic units")
    return _Intent(
        pay_to=str(pay_to),
        amount=int(text),
        network=str(getattr(req, "network", "") or ""),
        asset=str(getattr(req, "asset", "") or ""),
    )


class PaymentGuard:
    """Pre-payment hook combining screening with local policy."""

    def __init__(self, screen: Screen, policy: PaymentPolicy | None = None) -> None:
        self._screen = screen
        self._policy = policy or PaymentPolicy()

    @property
    def policy(self) -> PaymentPolicy:
        return self._policy

    async def __call__(self, context: Any) -> Abort | None:
        return await self.check(context)

    async def check(self, context: Any) -> Abort | None:
        policy = self._policy
        try:
            intent = _intent(context)
        except ValueError:
            return Abort("invalid_request")

        if (
            policy.max_amount_atomic is not None
            and intent.amount > policy.max_amount_atomic
        ):
            return Abort("exceeds_cap")

        if (
            policy.allowed_recipients is not None
            and intent.pay_to not in policy.allowed_recipients
        ):
            return Abort("recipient_not_allowed")

        try:
            verdict = await asyncio.wait_for(
                self._screen(intent.pay_to), timeout=policy.screen_timeout
            )
        except Exception:
            return None if policy.on_error == "allow" else Abort("screen_unavailable")

        if not isinstance(verdict, dict):
            return None if policy.on_error == "allow" else Abort("screen_unavailable")

        recommendation = str(verdict.get("recommendation", "")).lower()
        if verdict.get("partial") and recommendation == "allow":
            # Incomplete coverage is not a clean bill of health.
            recommendation = "review"

        if recommendation in policy.block_on:
            return Abort("flagged_recipient")
        if recommendation != "allow":
            return None if policy.on_error == "allow" else Abort("unrecognised_verdict")

        if policy.budget is not None:
            try:
                allowed = await policy.budget.consume(policy.budget_key, intent.amount)
            except Exception:
                return None if policy.on_error == "allow" else Abort("budget_unavailable")
            if not allowed:
                return Abort("budget_exceeded")

        return None


async def guard_hook(guard: PaymentGuard):
    """Return an async hook for x402 clients' pre-payment API.

    Imports x402 lazily so the core guard stays dependency-free. The x402
    client raises PaymentAbortedError on a non-None result.
    """
    from x402.schemas.hooks import AbortResult

    async def hook(context: Any) -> AbortResult | None:
        abort = await guard.check(context)
        return None if abort is None else AbortResult(reason=abort.reason)

    return hook


def install_guard(client, guard: PaymentGuard):
    """Register the guard on an x402 client and return it."""
    async def _hook(context):
        abort = await guard.check(context)
        return None if abort is None else _abort_result(abort.reason)

    return client.on_before_payment_creation(_hook)


def make_anchor_screen(
    fetch,
    *,
    endpoint: str | None = None,
    timeout: float = 4.0,
) -> Screen:
    """Build a screen from anchor-x402-safe-pay's paid x402 call.

    ``fetch`` must be an x402-capable POST that settles the $0.005 screen, and
    must not be the client that will pay the guarded request.
    """
    from anchor_safe_pay import screen as anchor_screen

    kwargs: dict[str, object] = {"fetch": fetch, "timeout": timeout}
    if endpoint is not None:
        kwargs["endpoint"] = endpoint

    async def screen(pay_to: str) -> dict:
        return await asyncio.to_thread(anchor_screen, pay_to, **kwargs)

    return screen
