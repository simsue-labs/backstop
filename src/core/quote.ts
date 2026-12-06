/**
 * pm-AMM quoting, ported from the protocol's reference helpers and extended
 * with a solver: "how much USDC does it cost to buy exactly N cover tokens?"
 *
 * The AMM's stored reserves are as of `lastAccrualTs` and every swap accrues
 * first (liquidity decays as L_eff = L0 * sqrt(T - t)), so we rescale reserves
 * to now before quoting. Quoting the raw stored reserves over-promises output
 * and the swap then fails with SlippageExceeded.
 */
import type { MarketAccount, SwapDirection } from "@pm-amm/sdk";
import { capitalPhi, i80f48ToNumber, phi } from "@pm-amm/sdk/math";

export const FEE_BPS = 200; // 2% on the USDC leg; YES<->NO is free
const Z_CLAMP = 5.9;

export interface MarketState {
  x: number;
  y: number;
  lEff: number;
  price: number;
  secondsLeft: number;
  expired: boolean;
  resolved: boolean;
  winner: "yes" | "no" | null;
  /** Outcome tokens the pool holds on its deep side — its sell capacity, in USD. */
  depth: number;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

export function marketState(m: MarketAccount, now = nowSecs()): MarketState {
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale;
  const y = i80f48ToNumber(m.reserveNo) * scale;
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return {
    x,
    y,
    lEff,
    price,
    secondsLeft,
    expired: secondsLeft === 0,
    resolved: m.resolved,
    winner,
    depth: Math.max(x, y) / 1e6,
  };
}

const base = (u: number) => u * capitalPhi(u) + phi(u);

function solveU(f: (u: number) => number, target: number, increasing: boolean): number {
  let lo = -40;
  let hi = 40;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < target : v > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
const xFromY = (y: number, L: number) => y - L * solveU(base, y / L, true);
const yFromX = (x: number, L: number) =>
  x + solveU((v) => base(v) - v, x / L, false) * L;

function curveOut(s: MarketState, dir: SwapDirection, dIn: number): number {
  const { x, y, lEff: L } = s;
  const clampZ = (z: number) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
  switch (dir) {
    case "usdcToYes":
      return dIn + (x - xFromY(y + dIn, L));
    case "usdcToNo":
      return dIn + (y - yFromX(x + dIn, L));
    case "yesToUsdc":
      return y - L * base(clampZ((y - x - dIn) / L));
    case "noToUsdc": {
      const z = clampZ((y - x + dIn) / L);
      return x - L * (base(z) - z);
    }
    case "yesToNo":
      return y - yFromX(x + dIn, L);
    case "noToYes":
      return x - xFromY(y + dIn, L);
  }
}

export interface SwapQuote {
  /** Raw 6-dp units received, net of the 2% fee. */
  out: number;
  /** Fee paid on the USDC leg, raw units. */
  fee: number;
  avgPrice: number;
}

/** Exact quote for `client.send.swap(market, direction, amountIn, minOutput)`. */
export function quoteSwap(m: MarketAccount, direction: SwapDirection, amountIn: number, now = nowSecs()): SwapQuote {
  const s = marketState(m, now);
  if (s.resolved || s.expired) throw new Error("market is resolved or expired");
  const usdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const usdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = usdcIn ? Math.floor((amountIn * FEE_BPS) / 10_000) : 0;
  const gross = Math.max(Math.floor(curveOut(s, direction, amountIn - feeIn)), 0);
  const feeOut = usdcOut ? Math.floor((gross * FEE_BPS) / 10_000) : 0;
  const out = gross - feeOut;
  return { out, fee: feeIn + feeOut, avgPrice: amountIn > 0 ? out / amountIn : 0 };
}

export function minOutput(q: SwapQuote, slippageBps = 100): number {
  return Math.floor((q.out * (10_000 - slippageBps)) / 10_000);
}

export interface CoverCost {
  direction: SwapDirection;
  /** USDC paid, raw 6-dp. */
  amountIn: number;
  /** Tokens received, raw 6-dp. */
  tokens: number;
  /** Fee + curve cost, USDC human units. */
  premium: number;
  /** Average price paid per $1 of payout. */
  avgPrice: number;
  /** Average price vs. spot AMM price, as a fraction (impact + fee). */
  slippage: number;
  feeUsdc: number;
}

/**
 * Cheapest USDC input that yields at least `tokens` (raw units) of the chosen
 * side. Returns null when the pool cannot supply that many tokens.
 */
export function costForTokens(
  m: MarketAccount,
  buy: "yes" | "no",
  tokens: number,
  capUsdc = 50_000_000_000,
): CoverCost | null {
  const s = marketState(m);
  if (s.resolved || s.expired) return null;
  const direction: SwapDirection = buy === "yes" ? "usdcToYes" : "usdcToNo";

  let hi = 1_000_000;
  let out = quoteSwap(m, direction, hi).out;
  while (out < tokens) {
    hi *= 2;
    if (hi > capUsdc) return null;
    out = quoteSwap(m, direction, hi).out;
  }
  let lo = Math.min(hi, 1);
  for (let i = 0; i < 60; i++) {
    const mid = Math.floor((lo + hi) / 2);
    const q = quoteSwap(m, direction, mid);
    if (q.out >= tokens) hi = mid;
    else lo = mid;
  }
  const q = quoteSwap(m, direction, hi);
  // compare against the price of the side being bought, not the YES price
  const spotSide = buy === "yes" ? s.price : 1 - s.price;
  return {
    direction,
    amountIn: hi,
    tokens: q.out,
    premium: hi / 1e6,
    avgPrice: q.out > 0 ? hi / q.out : 0,
    slippage: spotSide > 0 ? (hi / q.out - spotSide) / spotSide : 0,
    feeUsdc: q.fee / 1e6,
  };
}

/** Largest payout the pool will sell, in tokens, before blowing through the cap. */
export function maxTokensOut(m: MarketAccount, buy: "yes" | "no", capUsdc = 5_000_000_000): number {
  const direction: SwapDirection = buy === "yes" ? "usdcToYes" : "usdcToNo";
  try {
    return quoteSwap(m, direction, capUsdc).out;
  } catch {
    return 0;
  }
}

/** Value of `tokens` if sold back now (exit before expiry), USDC human units. */
export function exitValue(m: MarketAccount, buy: "yes" | "no", tokens: number): number {
  const direction: SwapDirection = buy === "yes" ? "yesToUsdc" : "noToUsdc";
  try {
    return quoteSwap(m, direction, Math.max(Math.floor(tokens), 0)).out / 1e6;
  } catch {
    return 0;
  }
}
