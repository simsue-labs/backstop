import { describe, expect, it } from "vitest";
import { bn, type MarketAccount } from "@pm-amm/sdk";
import { capitalPhi, phi } from "@pm-amm/sdk/math";
import { costForTokens, exitValue, marketState, quoteSwap } from "../src/core/quote";

const SCALE = 2 ** 48;

/** Build the exact pm-AMM reserves for a market seeded at price `p` with TVL `v`. */
function fakeMarket(p: number, tvlUsdc: number, secondsLeft = 14 * 86_400): MarketAccount {
  // u = Phi^-1(p) found by bisection on capitalPhi
  let lo = -8;
  let hi = 8;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (capitalPhi(mid) < p) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  const L = (tvlUsdc * 1e6) / phi(u);
  const base = u * capitalPhi(u) + phi(u);
  const x = L * (base - u);
  const y = L * base;
  const lZero = L / Math.sqrt(secondsLeft);
  const now = 1_796_554_000;

  const i80 = (v: number) => bn(BigInt(Math.round(v * SCALE)));
  const raw = (v: number) => bn(BigInt(Math.round(v)));
  const nowBn = raw(now);

  return {
    endTs: raw(now + secondsLeft),
    lastAccrualTs: nowBn,
    startTs: raw(now - 60),
    lZero: i80(lZero),
    reserveYes: i80(x),
    reserveNo: i80(y),
    winningSide: 0,
    resolved: false,
  } as unknown as MarketAccount;
}

describe("market state", () => {
  it("reconstructs the seeded price", () => {
    for (const p of [0.16, 0.35, 0.5, 0.8]) {
      const m = fakeMarket(p, 250);
      expect(marketState(m, 1_796_554_000).price).toBeCloseTo(p, 3);
    }
  });

  it("reports the pool's sell depth from its reserves", () => {
    const m = fakeMarket(0.35, 250);
    const s = marketState(m, 1_796_554_000);
    // at 35% the NO side is the deep one: y = L*base(u), L = TVL/phi(u)
    expect(s.depth).toBeGreaterThan(400);
    expect(s.depth).toBeLessThan(440);
  });
});

describe("swaps", () => {
  const now = 1_796_554_000;

  it("charges 2% on the USDC leg", () => {
    const m = fakeMarket(0.35, 250);
    const q = quoteSwap(m, "usdcToYes", 10_000_000, now); // 10 mUSDC in
    expect(q.fee).toBe(200_000); // 0.2 mUSDC
    expect(q.out).toBeGreaterThan(0);
  });

  it("moves the price against the buyer", () => {
    const m = fakeMarket(0.35, 250);
    const before = marketState(m, now).price;
    const q = quoteSwap(m, "usdcToYes", 20_000_000, now);
    // tokens bought must cost more than the spot price per token
    expect(20_000_000 / q.out).toBeGreaterThan(before);
  });

  it("prices a cover: costForTokens buys at least the requested payout", () => {
    const m = fakeMarket(0.35, 250);
    const tokens = 200_000_000; // 200 tokens = $200 of payout
    const cost = costForTokens(m, "yes", tokens);
    expect(cost).not.toBeNull();
    expect(cost!.tokens).toBeGreaterThanOrEqual(tokens);
    expect(cost!.premium).toBeGreaterThan(200 * 0.35); // more than the no-impact price
    expect(cost!.slippage).toBeGreaterThan(0);
    // the solver should find a tight input: one dollar less buys fewer tokens
    const cheaper = quoteSwap(m, "usdcToYes", cost!.amountIn - 1_000_000, now);
    expect(cheaper.out).toBeLessThan(tokens);
  });

  it("refuses to quote more payout than the pool can sell", () => {
    const m = fakeMarket(0.02, 100);
    expect(costForTokens(m, "yes", 900_000_000_000)).toBeNull();
  });

  it("quotes the NO side against the NO price, not the YES price", () => {
    const m = fakeMarket(0.15, 500);
    const cost = costForTokens(m, "no", 50_000_000)!;
    expect(cost.avgPrice).toBeGreaterThan(0.85);
    expect(cost.slippage).toBeGreaterThan(0);
  });

  it("an exit before expiry is worth less than the premium paid", () => {
    const m = fakeMarket(0.35, 250);
    const cost = costForTokens(m, "yes", 100_000_000)!;
    const back = exitValue(m, "yes", cost.tokens);
    expect(back).toBeGreaterThan(0);
    expect(back).toBeLessThan(cost.premium);
  });

  it("will not quote a resolved market", () => {
    const m = fakeMarket(0.35, 250);
    (m as unknown as { resolved: boolean }).resolved = true;
    expect(() => quoteSwap(m, "usdcToYes", 1_000_000, now)).toThrow();
  });
});
