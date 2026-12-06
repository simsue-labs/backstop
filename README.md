# Backstop

**Tail cover for Solana perpetuals — priced by prediction markets, settled on-chain.**

Live app: **https://simsue-labs.github.io/backstop/** · Demo video: [**backstop-demo.mp4**](https://simsue-labs.github.io/backstop/demo.mp4) (100 s)
Program: `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (pm-AMM, Solana devnet)

---

## 1. The problem

Perp traders on Solana lose to one thing more than any other: liquidation. A 10× SOL
long is dead on an 8% move, and those moves now happen inside a single day. The
"insurance" available is a protocol backstop fund — a pool priced by governance, sized
by luck, and paid out at the venue's discretion.

Prediction markets solve the pricing problem that insurance has: they turn a belief into a
tradable probability. But prediction-market liquidity has always lived on order books,
which cannot quote tail strikes cheaply, and generic AMMs (constant product, LMSR) are the
wrong shape for outcome tokens — their LPs bleed at expiry.

**pm-AMM** is the exception: an AMM whose LPs lose value at a uniform rate regardless of
price, because liquidity is concentrated where outcome tokens actually trade. That is
exactly the property an underwriter needs.

## 2. What Backstop does

Backstop is a **cover desk**: it takes a perp position, works out where it dies, and buys
the binary outcome that pays off in that state of the world.

| Step | What you see | What it runs on |
| --- | --- | --- |
| 1. Position | entry, notional, collateral, leverage → **liquidation price** for isolated margin | `src/core/risk.ts` |
| 2. Risk read | **P(liquidated by settlement)**, loss at liquidation, and the cover that matches | Monte Carlo GBM + closed form |
| 3. Shelf | live binary markets (SOL, BTC strikes) with price, depth and model-vs-pool edge | batched pm-AMM account reads |
| 4. Ticket | exact fill: tokens, average price, 2% AMM fee, price impact, premium | pm-AMM curve reproduced in `src/core/quote.ts` |
| 5. Fill | one tap → a signed `swap` on Solana devnet, linked on Solscan | `@pm-amm/sdk`, burner wallet |
| 6. Book | live mark, P&L, resolution state, one-tap `claimWinnings` | on-chain balances + pool state |

Nobody has to install a wallet: a visitor gets a browser burner wallet, funded from the
pm-AMM faucet, and trades in one tap.

## 3. Why this is a pm-AMM product, not a wrapper

- **The price *is* the product.** A cover quote is a probability. Backstop reproduces the
  on-chain curve (`x = L(uΦ(u)+φ(u)−u)`, `y = L(uΦ(u)+φ(u))`), the 2% USDC-leg fee and the
  liquidity decay `L_eff = L₀√(T−t)` client-side, so the ticket the user sees is the fill
  they get — no slippage surprises, no oracle in between.
- **It sells the thing the curve is good at.** Buying a tail binary is buying convexity; the
  dynamic pm-AMM withdraws liquidity as expiry nears so LPs are not the bagholder when the
  event resolves. Backstop shows that cost honestly as "cents per $1 of payout".
- **Full lifecycle, not a read-only dashboard.** Markets are created and seeded by the desk
  (`scripts/desk.cjs`), quoted and traded in the app, and resolved + claimed on-chain.
- **It names the primitive's limit.** An expiry binary is not path insurance. Backstop
  computes the gap (`P(touched AND pays) / P(touched)`) and shows it, rather than selling a
  hedge that silently fails on a wick.

### Compared with the alternatives

| Liquidity design | Why it fails for tail cover |
| --- | --- |
| Order book | no resting bid at 5–20¢ strikes on a 7-day event; the trader who needs cover is the only one there |
| Constant-product AMM | pool value collapses as the outcome token becomes certain — LPs are short a lottery ticket at the wrong price |
| LMSR | bounded loss is a subsidy; nobody underwrites it commercially |
| **pm-AMM (this)** | uniform LVR across prices, liquidity decays with √(T−t), fees fund the LP |

## 4. The cover shelf (devnet)

Ten live markets — eight downside strikes for longs, two upside strikes for shorts — seeded at model-fair value by the desk and resolvable by the desk key:

| Market | Strike | Settles (UTC) | Seed | PDA |
| --- | --- | --- | --- | --- |
| SOL < $56 | 56 | 2026-12-20 | 600 | `41b7UDyz…tJJT` |
| SOL < $50 | 50 | 2026-12-20 | 600 | `EKk91nS5…Wz2o` |
| SOL < $42 | 42 | 2026-12-20 | 500 | `FJFGxNSe…NARx` |
| BTC < $42,000 | 42,000 | 2026-12-20 | 500 | `F8VvSW8a…AJfx` |
| BTC < $38,000 | 38,000 | 2026-12-20 | 500 | `CZLpTfPb…51yu` |
| BTC < $32,000 | 32,000 | 2026-12-20 | 500 | `A8Qod5of…8Drz` |
| SOL < $56 | 56 | 2026-12-13 | 500 | `2wkRAiaB…fadT` |
| BTC < $42,000 | 42,000 | 2026-12-13 | 500 | `37W27Gce…PHKy` |
| SOL < $80 | 80 | 2026-12-20 | 1000 | `91mt97t7…rQB4` |
| BTC < $60,000 | 60,000 | 2026-12-20 | 1000 | `FuNFPyLt…6i9L` |

Full addresses and seed data: [`src/shelf.json`](src/shelf.json).

## 5. Run it

```bash
npm install
npm test          # 19 unit tests: liquidation math, cover selection, Monte Carlo, pm-AMM quotes
npm run dev       # http://127.0.0.1:5173
npm run build     # static build → dist/
```

Desk operations (needs `builder-wallet.json`, a devnet keypair — never commit it):

```bash
node scripts/desk.cjs status          # live shelf: prices, TVL, expiries
node scripts/desk.cjs create          # create the markets in shelf.spec.json
node scripts/desk.cjs resolve <pda> yes|no
```

Pricing data comes from OKX spot/candles with a Coinbase fallback and a build-time
snapshot as the last resort; the source and timestamp are always shown in the UI.

## 6. Demo

- **Live app**: https://simsue-labs.github.io/backstop/
- **Video (100 s)**: https://simsue-labs.github.io/backstop/demo.mp4
- **Real fills on devnet** (verified with `getTransaction`, no error):
  - cover: [160 YES on SOL<$56 for $62.25](https://solscan.io/tx/UGNPsPCfaF44ZyAVbQXGUit4ViV6NiXHHJ8mnRueCJ9pqHfo7z2DonKy33kNnVkLvXfyDPZqP8a924EhgyRqdUU?cluster=devnet)
  - lifecycle demo: [20 YES on SOL<$100 for $20.26](https://solscan.io/tx/37rqQKssw3NJ1TKSHBAyHMwbHh6XiJDhy4YCbHFEXYxBTUjKxk3BXgWpigVn67XJgddiQuWVfQnxsN6Y6by7TKEY?cluster=devnet)
  - settlement: [SOL<$100 resolved YES on a $60.05 Coinbase print](https://solscan.io/tx/3vBRyDmQaeTaz2NisLdY85jx6v1K32PNVGCVSps9q7Pw7GbzGkaod8F57ziqZBkG4jC7Pbqz6nQaXQ8jBnHdrNJD?cluster=devnet)
  - claim: [20 winning tokens redeemed for 20 mUSDC](https://solscan.io/tx/4HU2uczsVRGVMXmWmr63pEb2YTtcbzriNqmur2xEnBWCPdt7Hxss3qe9RaBCaHXB6iTH66vTWJ13ybx1a863A99u?cluster=devnet)

| | |
| --- | --- |
| ![hero](docs/shots/01-hero.jpg) | ![desk read](docs/shots/02-desk.jpg) |
| ![cover ticket](docs/shots/03-ticket.jpg) | ![cover book](docs/shots/04-book.jpg) |

A burner wallet is created on first load and funded from the pm-AMM faucet (1,000 mUSDC).
The faucet's SOL drip has been dry since 2026-12-06, so the desk also sponsors the first
0.012 SOL of fees from a **public devnet key** (`src/pmamm/sponsor.ts`) — it is not a market
authority and holds devnet SOL only. If it runs dry the app says so and stays in quote
mode: pricing, sizing and payoff math never depend on a wallet.

## 7. What is new (built during the hackathon)

Everything: this is a new project. The pm-AMM program and SDK are the protocol's
(`GV1FMGHRY…`, `@pm-amm/sdk`); the risk engine, quote solver, shelf design, underwriting
desk CLI, UI and tests are new.

## 8. Limits we know about

- **Resolution is manual.** pm-AMM's market authority is a key, not an oracle. Backstop is
  that key for its own shelf and publishes the rule (Coinbase print at expiry). The next
  build is a price-report oracle adapter with a dispute window — the protocol's own
  roadmap calls this the missing piece.
- **Basis risk is structural.** A settlement binary does not pay on a wick. The UI says so
  in numbers.
- **Devnet liquidity is thin and seeded by the desk**, so large covers show real price impact.
- **Position import is manual** (any venue's numbers work). Drift/Jupiter account reads are
  next — the cover does not depend on the venue, which is the point.

## 9. Layout

```
src/core/risk.ts      liquidation math + Monte Carlo (path vs terminal risk)
src/core/quote.ts     pm-AMM curve, exact swap quotes, payout→cost solver
src/core/pricing.ts   spot + realised vol (OKX → Coinbase → snapshot)
src/pmamm/chain.ts    burner wallet, batched market reads, swap, claim
src/main.ts           the desk: state, renders, chart, book
scripts/desk.cjs      underwriting desk CLI (create / status / resolve)
scripts/resolve.cjs   settlement: reads the print, resolves the market on-chain
docs/METHOD.md        derivation and assumptions
```

## 10. Read next

- [`docs/METHOD.md`](docs/METHOD.md) — derivations, simulation parameters, assumptions, and
  what each one costs.
- [`docs/settlements.json`](docs/settlements.json) — every settlement the desk has signed,
  with the print it used.
- [`src/shelf.json`](src/shelf.json) — the live shelf, machine-readable.

MIT licensed.
