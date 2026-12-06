/**
 * Risk engine.
 *
 * A perp trader's real risk is a *path* object: you are liquidated the moment
 * the mark touches your maintenance level, even if price recovers by expiry.
 * A binary cover only pays on the *terminal* print. Backstop therefore prices
 * both and reports the gap, instead of pretending an expiry binary is an
 * insurance contract (see docs/METHOD.md).
 */

export type Side = "long" | "short";

export interface Position {
  asset: "SOL" | "BTC";
  side: Side;
  /** Entry price in USD. */
  entry: number;
  /** Position notional in USD. */
  notional: number;
  /** Collateral posted, USD. */
  collateral: number;
  /** Maintenance margin rate (fraction of notional). */
  mmr: number;
}

/** Isolated-margin liquidation price for a linear perp. */
export function liqPrice(p: Pick<Position, "entry" | "side" | "notional" | "collateral" | "mmr">): number {
  const { entry, side, notional, collateral, mmr } = p;
  if (notional <= 0) return 0;
  // Equity hits maintenance when loss = collateral - mmr * notional.
  const lossAtLiq = collateral - mmr * notional;
  const perUnit = lossAtLiq / (notional / entry);
  const liq = side === "long" ? entry - perUnit : entry + perUnit;
  return Math.max(liq, 0);
}

/** Effective leverage implied by notional / collateral. */
export function leverageOf(p: Pick<Position, "notional" | "collateral">): number {
  return p.collateral > 0 ? p.notional / p.collateral : 0;
}

/** Distance from spot to liquidation, as a fraction of spot. */
export function liqDistance(spot: number, liq: number): number {
  return spot > 0 ? Math.abs(spot - liq) / spot : 0;
}

export interface SimInput {
  spot: number;
  /** Annualised volatility, e.g. 0.95 = 95%. */
  vol: number;
  /** Days until the cover market's resolution snapshot. */
  days: number;
  /** Price at which the position is liquidated. */
  liq: number;
  /** Cover market strike. */
  strike: number;
  /** Which side of the market the cover pays on. */
  payoutSide: "below" | "above";
  paths?: number;
  steps?: number;
  seed?: number;
}

export interface SimResult {
  /** P(mark touches the liquidation level before expiry). */
  pTouch: number;
  /** P(cover pays at expiry). */
  pPayout: number;
  /** P(touched AND cover pays). */
  pJoint: number;
  /** Share of liquidation scenarios the cover actually pays out on. */
  coverageOfLiq: number;
  /** P(touched but cover does not pay) — the basis risk. */
  pGap: number;
  /** Model-fair probability used for the payout side. */
  fair: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rand: () => number): number {
  // Box-Muller, one draw.
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Monte Carlo under geometric Brownian motion with zero drift.
 * Paths are sampled on `steps` grid points; touch is checked at each grid
 * point (a discrete monitor, which is what a keeper/venue oracle does in
 * practice). Deterministic for a given seed.
 */
export function simulateCover(input: SimInput): SimResult {
  const paths = input.paths ?? 20000;
  const steps = input.steps ?? 64;
  const rand = mulberry32(input.seed ?? 20261206);
  const t = Math.max(input.days / 365, 1e-9);
  const dt = t / steps;
  const sig = Math.max(input.vol, 1e-6);
  const drift = -0.5 * sig * sig * dt;
  const scale = sig * Math.sqrt(dt);

  let touch = 0;
  let payout = 0;
  let joint = 0;

  for (let i = 0; i < paths; i++) {
    let logS = Math.log(input.spot);
    let touched = false;
    for (let s = 0; s < steps; s++) {
      logS += drift + scale * gauss(rand);
      const price = Math.exp(logS);
      if (!touched) {
        if (input.payoutSide === "below" ? price <= input.liq : price >= input.liq) touched = true;
      }
    }
    const terminal = Math.exp(logS);
    const pays = input.payoutSide === "below" ? terminal < input.strike : terminal >= input.strike;
    if (touched) touch++;
    if (pays) payout++;
    if (touched && pays) joint++;
  }

  const pTouch = touch / paths;
  const pPayout = payout / paths;
  return {
    pTouch,
    pPayout,
    pJoint: joint / paths,
    coverageOfLiq: touch > 0 ? joint / touch : 0,
    pGap: touch > 0 ? (touch - joint) / touch : 0,
    fair: pPayout,
  };
}

/**
 * Closed-form P(S_T < strike) under a martingale GBM (zero expected return, so
 * log-drift = -vol^2/2) — a check on the Monte Carlo.
 */
export function terminalProbability(spot: number, strike: number, vol: number, days: number): number {
  const t = Math.max(days / 365, 1e-9);
  const s = Math.max(vol, 1e-9) * Math.sqrt(t);
  const z = (Math.log(strike / spot) + 0.5 * vol * vol * t) / s;
  const phi = 0.5 * (1 + erf(z / Math.SQRT2));
  return phi;
}

function erf(x: number): number {
  // Abramowitz & Stegun 7.1.26
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}

export interface CoverChoice {
  strike: number;
  /** Which market side to buy. */
  buy: "yes" | "no";
  /** Payout condition of the side being bought. */
  payoutSide: "below" | "above";
}

/**
 * Pick the cover for a position: the lowest strike at or above the liquidation
 * level, because that is the cheapest strike that still pays once the position
 * is dead.
 *
 * A long buys YES on it (pays when price ends below the strike — just below
 * liquidation). A short buys NO on it (pays when price ends at or above the
 * strike — just above liquidation). When the shelf has no strike above
 * liquidation, it falls back to the highest strike available and the coverage
 * numbers show that it is no longer a tail cover.
 */
export function pickCover(side: Side, liq: number, strikes: number[]): CoverChoice | null {
  if (!strikes.length) return null;
  const above = strikes.filter((s) => s >= liq).sort((a, b) => a - b);
  const pick = above.length ? above[0] : [...strikes].sort((a, b) => b - a)[0];
  return side === "long"
    ? { strike: pick, buy: "yes", payoutSide: "below" }
    : { strike: pick, buy: "no", payoutSide: "above" };
}

/** Max loss the position can take at liquidation (before the maintenance haircut). */
export function lossAtLiq(p: Pick<Position, "notional" | "collateral" | "mmr">): number {
  return Math.max(p.collateral - p.mmr * p.notional, 0);
}
