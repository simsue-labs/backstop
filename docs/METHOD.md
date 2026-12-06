# Method

Everything Backstop displays is computed in the browser from two inputs: your position and
the pool's on-chain reserves. This document derives the numbers so they can be checked.

## 1. Where a position dies

Linear perp, isolated margin. Notional `N`, collateral `C`, entry `E`, maintenance margin
rate `m` (fraction of notional), size `q = N / E`.

Equity is `C + (S − E)·q` for a long. The venue liquidates when equity falls to the
maintenance requirement `m·N`:

```
C + (S − E)·q = m·N
S_liq = E − (C − m·N)/q          (long)
S_liq = E + (C − m·N)/q          (short)
```

Substituting `q = N/E` gives the familiar form `S_liq = E·(1 ∓ 1/L + m)` with `L = N/C`.

The cash the trader actually loses at liquidation is `C − m·N` — the collateral minus the
maintenance buffer the venue never lets you touch. That is the loss a cover has to match,
and it is the default payout Backstop buys.

## 2. What can happen before settlement

Under geometric Brownian motion with zero expected return (a martingale: log-drift
`−σ²/2`), the app simulates `20,000` paths on `64` grid points with a fixed seed, so the
same inputs always produce the same numbers.

For a cover side `pay ∈ {below, above}` and strike `K`:

| quantity | meaning |
| --- | --- |
| `p_touch` | paths where the mark reaches `S_liq` at some grid point |
| `p_pay` | paths where the settlement print is on the paying side of `K` |
| `p_joint` | paths that both touch and pay |
| `coverage` | `p_joint / p_touch` — share of liquidation scenarios the cover actually pays |
| `gap` | `1 − coverage` — basis risk, shown as a percentage |

A closed-form `Φ((ln(K/S) + σ²T/2)/(σ√T))` is used in tests to check the simulation to
within 2 percentage points.

The distinction matters: an expiry binary pays on the **terminal** print. A wick through
your liquidation level that recovers by settlement pays nothing. Backstop reports that gap
instead of selling around it.

## 3. What the pool charges

pm-AMM (Moallemi & Robinson, 2024) holds YES and NO reserves `(x, y)` on

```
x = L(u·Φ(u) + φ(u) − u)
y = L(u·Φ(u) + φ(u))
price P = Φ((y − x)/L)
```

with dynamic liquidity `L_eff = L₀·√(T − t)`: the pool withdraws liquidity as expiry
approaches, so LPs are not holding the bag when the event resolves.

Backstop reproduces the curve exactly (`src/core/quote.ts`), including

- **2% fee** on the USDC leg (YES↔NO swaps are free),
- reserves rescaled to *now* (`lastAccrualTs` → `t`) before quoting, which the program does
  on every swap,
- the program's `z` clamp at ±5.9 on the sell side.

To price a cover, the app solves for the smallest USDC input that returns at least the
requested number of tokens (bisection over `quote`), then reports:

```
premium          = USDC in
average price    = USDC in / tokens
slippage         = average price / pool price − 1   (fee + curve impact)
premium / collateral, coverage ratio (tokens / loss at liquidation)
```

The desk read also compares `p_pay` (model) with the pool price: `edge = p_pay − pool price`.
A positive edge means the pool is cheaper than the model; negative means richer.

## 4. Which market to buy

For a long, the cover must pay when price ends below the liquidation level, so Backstop
buys **YES** on the lowest strike at or above `S_liq`. For a short it buys **NO** on the
highest strike at or below `S_liq`. When the shelf has no strike on the right side, it
falls back to the closest one and says so through the coverage numbers.

Buying the strike *above* liquidation over-covers a thin band between `S_liq` and `K`
(you collect the payout and are not liquidated). The payoff chart shows that band as the
small plateau next to the liquidation line — it is real, not a drawing error.

## 5. Assumptions and what they cost

| Assumption | Effect | Mitigation in the build |
| --- | --- | --- |
| Zero drift | crypto has regime drift; a trending market makes terminal probabilities biased | volatility is shown with its window; the model is presented as a reference, not a forecast |
| Constant vol over the horizon | understates tail risk after vol shocks | vol is re-estimated every 5 min from hourly candles |
| Discrete monitoring (64 steps) | slightly understates `p_touch` | stated in the UI; more steps is a parameter |
| No funding, no borrow fees on the perp | small drift the model ignores | disclosed here |
| Manual resolution | the desk key can, in principle, resolve dishonestly | published rule, per-market links, all settlements recorded in `docs/settlements.json` |
| Thin devnet pools | large covers pay visible impact | impact is quoted before the fill, never hidden in a "market order" |

## 6. References

1. C. Moallemi, D. Robinson. *pm-AMM: A Uniform AMM for Prediction Markets*. Paradigm, 2024.
2. J. Milionis, C. Moallemi, T. Roughgarden, A. L. Zhang. *Automated Market Making and
   Loss-Versus-Rebalancing*. arXiv:2208.06046.
3. Predict pm-AMM implementation and SDK: https://predict-pm-amm.dev
