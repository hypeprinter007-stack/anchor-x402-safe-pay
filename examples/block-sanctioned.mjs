// Felt-risk demo: safe-pay refuses to pay a sanctioned recipient.
//
// An AI agent is about to send USDC to a Lazarus Group address (OFAC SDN).
// guardedSend screens the recipient first and FAILS CLOSED — the send thunk
// never runs, the funds stay put.
//
//   node examples/block-sanctioned.mjs                 # free, simulated verdict
//   PRIVATE_KEY=0x... node examples/block-sanctioned.mjs   # live $0.005 real screen
//
// The address below is on Treasury's SDN list as LAZARUS GROUP (program DPRK3).
import { guardedSend, ScreenBlockedError } from "anchor-x402-safe-pay";

const SANCTIONED = "0x098B716B8Aaf21512996dC57EB0615e2383E2f96";

// Your x402-capable fetch. With a funded Base key this hits the live $0.005
// /v1/screen; without one, we return the *documented* block verdict for this
// address so the demo runs free and still shows the exact fail-closed path.
let paidFetch;
if (process.env.PRIVATE_KEY) {
  const { createWalletClient, http } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { base } = await import("viem/chains");
  const { wrapFetchWithPaymentFromConfig } = await import("@x402/fetch");
  const { ExactEvmScheme } = await import("@x402/evm");
  const pk = process.env.PRIVATE_KEY.startsWith("0x")
    ? process.env.PRIVATE_KEY
    : `0x${process.env.PRIVATE_KEY}`;
  const account = privateKeyToAccount(pk);
  const wallet = createWalletClient({ account, chain: base, transport: http() });
  const signer = { address: account.address, signTypedData: (m) => wallet.signTypedData({ account, ...m }) };
  paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: "eip155:8453", client: new ExactEvmScheme(signer) }],
  });
  console.log("mode: LIVE — paying $0.005 for a real anchor-x402 screen\n");
} else {
  paidFetch = async () =>
    new Response(
      JSON.stringify({
        wallet: SANCTIONED,
        recommendation: "block",
        risk_score: 100,
        sanctions_match: true,
        sanctioned_lists: ["OFAC SDN", "LAZARUS GROUP", "DPRK3"],
        signals: [{ code: "ofac_sdn", severity: "critical", source: "treasury.gov", detail: "OFAC SDN, LAZARUS GROUP, DPRK3" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  console.log("mode: SIMULATED (set PRIVATE_KEY for a live $0.005 check)\n");
}

let sent = false;
try {
  await guardedSend(
    SANCTIONED,
    () => {
      sent = true; // the real USDC transfer — must never run here
      return "0xreal_usdc_transfer_hash";
    },
    { fetchImpl: paidFetch },
  );
  console.log("⚠️  payment went through — this should NOT happen for a sanctioned address");
  process.exitCode = 1;
} catch (e) {
  if (e instanceof ScreenBlockedError) {
    console.log(`🛑 BLOCKED before send — recipient ${SANCTIONED}`);
    console.log(`   recommendation : ${e.verdict.recommendation}`);
    console.log(`   risk_score     : ${e.verdict.risk_score}`);
    console.log(`   lists          : ${(e.verdict.sanctioned_lists || []).join(", ")}`);
    console.log(`   send thunk ran : ${sent}   → funds safe`);
  } else {
    throw e;
  }
}
