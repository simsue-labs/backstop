import { describe, expect, it } from "vitest";
import {
  leverageOf,
  liqDistance,
  liqPrice,
  lossAtLiq,
  pickCover,
  simulateCover,
  terminalProbability,
} from "../src/core/risk";

describe("liquidation math", () => {
  it("matches the isolated-margin formula for a long", () => {
    // $2,000 notional / $200 collateral = 10x, 2% maintenance
    const p = { entry: 100, side: "long" as const, notional: 2000, collateral: 200, mmr: 0.02 };
    expect(leverageOf(p)).toBeCloseTo(10, 6);
    // loss allowed before maintenance = 200 - 40 = 160 → 8% of price at 10x
    expect(liqPrice(p)).toBeCloseTo(92, 6);
    expect(lossAtLiq(p)).toBeCloseTo(160, 6);
  });

  it("mirrors for a short", () => {
    const p = { entry: 100, side: "short" as const, notional: 1500, collateral: 500, mmr: 0.02 };
    expect(leverageOf(p)).toBeCloseTo(3, 6);
    expect(liqPrice(p)).toBeCloseTo(100 + (500 - 30) / 15, 6);
  });

  it("moves the liquidation level closer as leverage rises", () => {
    const base = { entry: 60, side: "long" as const, notional: 600, collateral: 200, mmr: 0.02 };
    const liq3 = liqPrice(base);
    const liq10 = liqPrice({ ...base, collateral: 60 }); // 10x
    // more leverage pulls the long's liquidation level up toward spot
    expect(liq10).toBeGreaterThan(liq3);
    expect(liqDistance(60, liq10)).toBeLessThan(liqDistance(60, liq3));
  });
});

describe("cover selection", () => {
  it("buys YES on the strike just above a long's liquidation level", () => {
    const c = pickCover("long", 55.6, [42, 50, 56]);
    expect(c).toEqual({ strike: 56, buy: "yes", payoutSide: "below" });
  });

  it("buys NO on the lowest strike at or above a short's liquidation level", () => {
    // short liquidates on the way up: cover just above that level, not far below it
    const c = pickCover("short", 66, [42, 50, 56, 80]);
    expect(c).toEqual({ strike: 80, buy: "no", payoutSide: "above" });
  });

  it("falls back to the highest strike when nothing sits above a short's liquidation", () => {
    const c = pickCover("short", 66, [42, 50, 56]);
    expect(c).toEqual({ strike: 56, buy: "no", payoutSide: "above" });
  });

  it("falls back to the closest strike when liquidation sits outside the shelf", () => {
    const c = pickCover("long", 30, [42, 50, 56]);
    expect(c?.strike).toBe(42);
    expect(c?.buy).toBe("yes");
  });
});

describe("Monte Carlo", () => {
  const base = { spot: 60, vol: 0.95, days: 14, liq: 55.6, strike: 56, payoutSide: "below" as const };

  it("agrees with the closed form on the terminal probability", () => {
    const mc = simulateCover({ ...base, paths: 40000, steps: 48 });
    const cf = terminalProbability(60, 56, 0.95, 14);
    expect(Math.abs(mc.pPayout - cf)).toBeLessThan(0.02);
  });

  it("puts touch risk above terminal risk for a 10x long", () => {
    const mc = simulateCover({ ...base, paths: 40000, steps: 64 });
    expect(mc.pTouch).toBeGreaterThan(mc.pPayout);
    expect(mc.pTouch).toBeGreaterThan(0.4);
  });

  it("is deterministic for a fixed seed", () => {
    const a = simulateCover({ ...base, paths: 5000, steps: 32, seed: 11 });
    const b = simulateCover({ ...base, paths: 5000, steps: 32, seed: 11 });
    expect(a).toEqual(b);
  });

  it("reports how much of the liquidation risk a cover actually removes", () => {
    const mc = simulateCover({ ...base, paths: 40000, steps: 64 });
    expect(mc.coverageOfLiq).toBeGreaterThan(0);
    expect(mc.coverageOfLiq).toBeLessThanOrEqual(1);
    expect(mc.coverageOfLiq + mc.pGap).toBeCloseTo(1, 6);
  });

  it("prices a short's cover on the other tail", () => {
    const mc = simulateCover({
      spot: 100,
      vol: 0.9,
      days: 7,
      liq: 108,
      strike: 105,
      payoutSide: "above",
      paths: 20000,
      steps: 48,
    });
    expect(mc.pTouch).toBeGreaterThan(0.3);
    expect(mc.pPayout).toBeGreaterThan(0);
  });
});
