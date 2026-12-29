// Register the fail-closed guard on the official @x402 JS client.
//
// The screen is itself a paid x402 call ($0.005). Use a paidFetch that is NOT
// the client being guarded, or screening a payment will recurse into itself.
//
// Run only with a real x402-capable client and a funded wallet; this file is a
// wiring reference, not a script that pays anything on import.
import { createPaymentGuard } from "anchor-x402-safe-pay";

const SCREEN_ENDPOINT = "https://api.anchor-x402.com/v1/screen";

export function guardedPaymentHook(paidFetch, policy = {}) {
  const screen = async (payTo) => {
    const res = await paidFetch(SCREEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: payTo }),
    });
    if (!res.ok) throw new Error(`screen failed: HTTP ${res.status}`);
    return res.json();
  };

  return createPaymentGuard(screen, policy);
}

// Usage:
//
//   import { x402Client } from "@x402/core";
//   import { guardedPaymentHook } from "./examples/official-x402-client-guarded.mjs";
//
//   x402Client.onBeforePaymentCreation(
//     guardedPaymentHook(paidFetch, {
//       maxAmount: "5000000",                 // 5 USDC, atomic units
//       allowedRecipients: ["0xMerchant"],     // or omit to allow any screened payee
//       budget: myBudget,                     // async (key, amount) => boolean
//       budgetKey: "agent-42",
//     }),
//   );
//
// The hook returns undefined to pay or { abort: true, reason } to stop before
// a signature is created.
