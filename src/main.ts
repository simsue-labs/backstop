/**
 * Backstop — the cover desk.
 *
 * One screen: your perp position, the liquidation math, the live pm-AMM cover
 * shelf, a priced ticket, and the on-chain fill. Everything numeric is computed
 * in the browser from on-chain pool state; nothing is mocked.
 */
import "./polyfills";
import { Connection, PublicKey } from "@solana/web3.js";
import type { MarketAccount } from "@pm-amm/sdk";
import {
  DEVNET,
  SHELF,
  type CoverMarket,
  type LiveMarket,
  buyCover,
  claimWinnings,
  createClient,
  faucet,
  fetchShelf,
  getBalances,
  loadBurner,
  resetBurner,
  solAirdrop,
  solscanAccount,
  solscanTx,
  tokenBalances,
  type Balances,
} from "./pmamm/chain";
import { sponsorFees } from "./pmamm/sponsor";
import { costForTokens, exitValue, marketState, type CoverCost } from "./core/quote";
import {
  type Asset,
  daysUntil,
  fmtCents,
  fmtPct,
  fmtUsd,
  loadMarketData,
  type MarketData,
} from "./core/pricing";
import {
  type CoverChoice,
  type Position,
  type Side,
  type SimResult,
  leverageOf,
  liqDistance,
  liqPrice,
  lossAtLiq,
  pickCover,
  simulateCover,
  terminalProbability,
} from "./core/risk";

// ---------------------------------------------------------------- state

interface State {
  asset: Asset;
  side: Side;
  entry: number;
  notional: number;
  collateral: number;
  mmr: number;
  expiryTs: number;
  selectedPda: string | null;
  coverUsd: number;
  data: MarketData | null;
  accounts: Record<string, MarketAccount | null>;
  balances: Balances;
  address: string;
  book: BookEntry[];
  busy: string | null;
  lastTx: string | null;
}

interface BookEntry {
  pda: string;
  label: string;
  asset: Asset;
  buy: "yes" | "no";
  strike: number;
  expiryTs: number;
  tokens: number;
  premium: number;
  tx: string;
  ts: number;
  claimed?: boolean;
}

const BOOK_KEY = "backstop-book-v1";

const state: State = {
  asset: "SOL",
  side: "long",
  entry: 0,
  notional: 2000,
  collateral: 200,
  mmr: 0.02,
  expiryTs: 0,
  selectedPda: null,
  coverUsd: 0,
  data: null,
  accounts: {},
  balances: { sol: 0, usdc: 0 },
  address: "",
  book: loadBook(),
  busy: null,
  lastTx: null,
};

const conn = new Connection(DEVNET.rpc, "confirmed");
const burner = loadBurner();
const client = createClient(conn, burner);
state.address = burner.publicKey.toBase58();

function loadBook(): BookEntry[] {
  try {
    const raw = localStorage.getItem(BOOK_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveBook(): void {
  localStorage.setItem(BOOK_KEY, JSON.stringify(state.book));
}

const $ = <T extends Element = HTMLElement>(sel: string): T => document.querySelector(sel) as T;

// ---------------------------------------------------------------- helpers

function expiries(): number[] {
  return [...new Set(SHELF.filter((m) => m.asset === state.asset && !m.demo).map((m) => m.expiryTs))].sort((a, b) => a - b);
}

function demoMarkets(): CoverMarket[] {
  return SHELF.filter((m) => m.demo && m.asset === state.asset);
}

function shelfFor(): CoverMarket[] {
  return SHELF.filter((m) => m.asset === state.asset && m.expiryTs === state.expiryTs).sort((a, b) => a.strike - b.strike);
}

function accountOf(meta: CoverMarket | undefined): MarketAccount | null {
  if (!meta) return null;
  return state.accounts[meta.pda] ?? null;
}

function selectedMarket(): CoverMarket | undefined {
  return SHELF.find((m) => m.pda === state.selectedPda);
}

/** The cover the desk would put on this position, ignoring the demo rows. */
function recommendedMarket(): CoverMarket | undefined {
  const markets = shelfFor().filter((m) => !m.demo);
  const choice = pickCover(state.side, liqPrice(position()), markets.map((m) => m.strike));
  return markets.find((m) => m.strike === choice?.strike) ?? markets[0];
}

function position(): Position {
  return {
    asset: state.asset,
    side: state.side,
    entry: state.entry,
    notional: state.notional,
    collateral: state.collateral,
    mmr: state.mmr,
  };
}

function fmtPrice(n: number): string {
  if (n >= 1000) return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  return "$" + n.toFixed(2);
}

function shortAddr(a: string): string {
  return a.slice(0, 4) + "…" + a.slice(-4);
}

function toast(html: string, ms = 6000): void {
  const el = $("#toast");
  el.innerHTML = html;
  el.classList.add("show");
  window.clearTimeout((toast as unknown as { t?: number }).t);
  (toast as unknown as { t?: number }).t = window.setTimeout(() => el.classList.remove("show"), ms);
}

// ---------------------------------------------------------------- model

interface RiskView {
  spot: number;
  liq: number;
  lev: number;
  dist: number;
  lossAtLiq: number;
  days: number;
  choice: CoverChoice | null;
  sim: SimResult | null;
  fairProb: number;
  marketPrice: number;
  cost: CoverCost | null;
  tokens: number;
  premium: number;
  premiumPctOfCollateral: number;
  coverageRatio: number;
  edge: number;
  residual: number;
}

function computeView(useSelection = true): RiskView | null {
  const data = state.data;
  const meta = useSelection ? selectedMarket() : recommendedMarket();
  const acc = accountOf(meta);
  if (!data || !meta || !acc) return null;

  const pos = position();
  const liq = liqPrice(pos);
  const lev = leverageOf(pos);
  const strike = meta.strike;
  const choice: CoverChoice = {
    strike,
    buy: pos.side === "long" ? "yes" : "no",
    payoutSide: pos.side === "long" ? "below" : "above",
  };
  // A long needs the payout below its liquidation level; buying YES on a strike
  // above liq pays on part of that region. A short mirrors it with NO.
  const days = daysUntil(meta.expiryTs);
  const sim = simulateCover({
    spot: data.spot,
    vol: data.vol,
    days,
    liq,
    strike,
    payoutSide: choice.payoutSide,
  });

  const ms = marketState(acc);
  const marketPrice = choice.buy === "yes" ? ms.price : 1 - ms.price;

  const tokens = Math.max(state.coverUsd, 0);
  const cost = tokens > 0 ? costForTokens(acc, choice.buy, Math.round(tokens * 1e6)) : null;
  const premium = cost ? cost.premium : 0;
  const avg = cost ? cost.avgPrice : marketPrice;

  const loss = lossAtLiq(pos);
  return {
    spot: data.spot,
    liq,
    lev,
    dist: liqDistance(data.spot, liq),
    lossAtLiq: loss,
    days,
    choice,
    sim,
    fairProb: sim.pPayout,
    marketPrice,
    cost,
    tokens,
    premium,
    premiumPctOfCollateral: pos.collateral > 0 ? premium / pos.collateral : 0,
    coverageRatio: loss > 0 ? Math.min(tokens / loss, 9.99) : 0,
    edge: sim.pPayout - avg,
    residual: loss - tokens,
  };
}

// ---------------------------------------------------------------- render: header

function renderWallet(): void {
  $("#wallet-label").textContent = `${shortAddr(state.address)} · ${state.balances.usdc.toFixed(0)} mUSDC`;
  const dot = $("#wallet-dot");
  dot.className = "dot " + (state.balances.usdc >= 1 ? "ok" : "warn");
}

function renderHeroStats(): void {
  const data = state.data;
  const live = SHELF.filter((m) => state.accounts[m.pda] && !marketState(state.accounts[m.pda]!).expired).length;
  const depth = SHELF.reduce((sum, m) => {
    const acc = state.accounts[m.pda];
    return acc ? sum + marketState(acc).depth : sum;
  }, 0);
  const spot = data ? fmtPrice(data.spot) : "—";
  const chg = data ? (data.change24h >= 0 ? "+" : "") + fmtPct(data.change24h, 1) : "—";
  $("#hero-stats").innerHTML = `
    <div class="hstat"><b>${spot}</b><span>${state.asset} spot</span></div>
    <div class="hstat"><b>${chg}</b><span>24h change</span></div>
    <div class="hstat"><b>${data ? fmtPct(data.vol, 0) : "—"}</b><span>realised vol</span></div>
    <div class="hstat"><b>${live}</b><span>live covers</span></div>
    <div class="hstat"><b>${fmtUsd(depth, 0)}</b><span>cover depth</span></div>`;
}

function renderDeskStatus(): void {
  const data = state.data;
  const rows = SHELF.map((m) => {
    const acc = state.accounts[m.pda];
    if (!acc) return "";
    const ms = marketState(acc);
    return `<div class="tm-row" style="padding:5px 0;border-bottom:1px solid var(--line-soft)">
      <span style="font-family:var(--mono);font-size:11.5px">${m.label}</span>
      <span style="font-family:var(--mono);font-size:11.5px;color:var(--ink-dim)">${(ms.price * 100).toFixed(1)}¢ · ${fmtUsd(ms.depth, 0)} depth</span>
    </div>`;
  }).join("");
  $("#desk-status").innerHTML = `
    <div style="font-family:var(--mono);font-size:11px;color:var(--ink-faint);margin-bottom:8px">
      ${data ? `${data.source} · ${data.live ? "live" : "snapshot"} · ${new Date(data.asOf).toLocaleTimeString("en-GB")}` : "loading"}
    </div>
    ${rows || '<div class="skeleton">no markets</div>'}
    <div style="margin-top:10px;font-family:var(--mono);font-size:10.5px;color:var(--ink-faint)">
      desk authority <a href="${solscanAccount(burner.publicKey.toBase58())}" target="_blank" rel="noreferrer" style="color:var(--teal)">${shortAddr(burner.publicKey.toBase58())}</a>
    </div>`;
}

// ---------------------------------------------------------------- render: verdict

function renderVerdict(): void {
  const v = computeView(false);
  const el = $("#verdict");
  if (!v || !state.data) {
    el.innerHTML = `<div class="skeleton">waiting for a live market…</div>`;
    return;
  }
  const p = position();
  const liqWord = p.side === "long" ? "below" : "above";
  const poolEdge = v.fairProb - v.marketPrice;
  const verdict =
    poolEdge > 0.04
      ? { cls: "good", text: "cheap vs model" }
      : poolEdge < -0.04
        ? { cls: "bad", text: "rich vs model" }
        : { cls: "", text: "in line with model" };

  el.innerHTML = `
    <div class="board-head">
      <h2><span class="num">·</span> Desk read</h2>
      <span class="muted">${v.days.toFixed(1)}d to settlement</span>
    </div>
    <div class="verdict-hero">
      <div class="verdict-label">liquidated ${liqWord}</div>
      <div class="verdict-liq">${fmtPrice(v.liq)} <span>${fmtPct(v.dist, 1)} away</span></div>
      <div class="verdict-sub">${p.side} ${fmtUsd(p.notional, 0)} at ${v.lev.toFixed(1)}× · ${fmtUsd(p.collateral, 0)} collateral · entry ${fmtPrice(p.entry)}</div>
    </div>
    <div class="metrics">
      <div class="metric">
        <span>P(liquidated by settlement)</span>
        <b class="bad">${fmtPct(v.sim!.pTouch, 0)}</b>
        <small>${v.sim!.pTouch > 0.35 ? "the real risk of this leverage" : "survivable, but not free"}</small>
      </div>
      <div class="metric">
        <span>loss if liquidated</span>
        <b>${fmtUsd(v.lossAtLiq, 0)}</b>
        <small>capped at your collateral</small>
      </div>
      <div class="metric">
        <span>model says cover pays</span>
        <b>${fmtPct(v.sim!.pPayout, 0)}</b>
        <small>P(${state.asset} ends ${v.choice!.payoutSide} ${fmtPrice(v.choice!.strike)})</small>
      </div>
      <div class="metric">
        <span>pool asks</span>
        <b class="${verdict.cls}">${fmtCents(v.marketPrice)}</b>
        <small>${verdict.text}</small>
      </div>
    </div>
    <div class="readout">
      ${readout(v)}
    </div>`;
}

function readout(v: RiskView): string {
  const p = position();
  const coverPays = v.sim!.pPayout;
  const touch = v.sim!.pTouch;
  const gap = v.sim!.pGap;
  const premiumNow = v.premium;
  if (p.side === "long") {
    return `At <strong>${v.lev.toFixed(1)}×</strong> a <strong>${fmtPct(v.dist, 0)}</strong> drop liquidates you.
      ${fmtPrice(v.choice!.strike)} cover pays on <strong>${fmtPct(v.sim!.pJoint / Math.max(touch, 1e-9), 0)}</strong> of the paths that liquidate you,
      and costs <strong>${premiumNow > 0 ? fmtCents(v.premium / Math.max(v.tokens, 1e-9)) : fmtCents(v.marketPrice)}</strong> per $1 of payout.
      ${gap > 0.25 ? `The other <strong>${fmtPct(gap, 0)}</strong> is basis risk: price touches your liquidation level, then recovers above the strike by settlement.` : ""}`;
  }
  return `At <strong>${v.lev.toFixed(1)}×</strong> a <strong>${fmtPct(v.dist, 0)}</strong> rally liquidates you.
    Buying NO on ${fmtPrice(v.choice!.strike)} pays on <strong>${fmtPct(v.sim!.pJoint / Math.max(touch, 1e-9), 0)}</strong> of the paths that liquidate you.
    ${gap > 0.25 ? `<strong>${fmtPct(gap, 0)}</strong> of liquidation paths recover below the strike by settlement — basis risk an expiry binary cannot remove.` : ""}`;
}

// ---------------------------------------------------------------- render: ticket

function renderTicket(): void {
  const v = computeView();
  const meta = selectedMarket();
  const acc = accountOf(meta);
  const el = $("#ticket");
  if (!v || !meta || !acc) {
    el.innerHTML = `<div class="skeleton">select a cover market…</div>`;
    return;
  }
  const ms = marketState(acc);
  const sideWord = v.choice!.buy === "yes" ? "YES" : "NO";

  el.innerHTML = `
    <div class="ticket-market">
      <div class="tm-row">
        <div>
          <div class="tm-label">${meta.label}</div>
          <div class="tm-meta">${sideWord} · pays $1 if ${state.asset} settles ${v.choice!.payoutSide} ${fmtPrice(meta.strike)} · ${v.days < 0.05 ? Math.max(1, Math.round(ms.secondsLeft / 60)) + "m" : v.days.toFixed(1) + "d"}</div>
        </div>
        <span class="pill ${ms.resolved ? "lose" : "live"}">${ms.resolved ? "resolved" : ms.expired ? "ended" : "live"}</span>
      </div>
    </div>
    <div class="size-row">
      <label class="field" style="flex:1">
        <span>Payout sought <em>USD</em></span>
        <input id="cover-size" type="number" step="10" inputmode="decimal" value="${Math.round(state.coverUsd)}" />
      </label>
      <div style="display:flex;gap:6px;margin-top:16px">
        <button class="ghost" type="button" data-size="${Math.round(v.lossAtLiq)}">full</button>
        <button class="ghost" type="button" data-size="${Math.round(v.lossAtLiq / 2)}">half</button>
      </div>
    </div>
    <table class="quote-table" id="quote-table"></table>
    <button class="btn-primary" id="buy-btn" type="button"></button>
    <div class="btn-note" id="ticket-note"></div>
    ${state.lastTx ? `<div class="btn-note"><a href="${solscanTx(state.lastTx)}" target="_blank" rel="noreferrer" style="color:var(--teal)">last fill on solscan ↗</a></div>` : ""}
  `;

  const size = $("#cover-size") as HTMLInputElement | null;
  size?.addEventListener("input", () => {
    state.coverUsd = Math.max(Number(size.value) || 0, 0);
    updateQuote();
  });
  size?.addEventListener("blur", () => {
    state.coverUsd = Math.max(Number(size.value) || 0, 0);
    updateQuote();
  });
  el.querySelectorAll("[data-size]").forEach((b) =>
    b.addEventListener("click", () => {
      state.coverUsd = Number((b as HTMLElement).dataset.size) || 0;
      if (size) size.value = String(Math.round(state.coverUsd));
      updateQuote();
    }),
  );
  $("#buy-btn")?.addEventListener("click", () => void doBuy());
  updateQuote();
}

/** Refresh only the numbers, so typing in the size field never loses focus. */
function updateQuote(): void {
  const v = computeView();
  const meta = selectedMarket();
  const acc = accountOf(meta);
  const table = document.getElementById("quote-table");
  const btn = document.getElementById("buy-btn") as HTMLButtonElement | null;
  const note = document.getElementById("ticket-note");
  if (!v || !meta || !acc || !table || !btn || !note) return;
  const ms = marketState(acc);
  const average = v.cost && v.cost.avgPrice > 0 ? fmtCents(v.cost.avgPrice) : "—";
  const fee = v.cost ? fmtUsd(v.cost.feeUsdc, 2) : "—";
  const impact = v.cost ? fmtPct(v.cost.slippage, 1) : "—";
  const insufficient = state.coverUsd > 0 && !v.cost;

  table.innerHTML = `
    <tr><td>Cover tokens (payout if it hits)</td><td>${v.tokens.toFixed(0)} × $1</td></tr>
    <tr><td>Pool price now</td><td>${fmtCents(v.marketPrice)}</td></tr>
    ${v.cost ? `<tr><td>Average fill price</td><td>${average}</td></tr>
    <tr><td>Price impact + 2% AMM fee</td><td>${impact} · ${fee}</td></tr>` : ""}
    <tr class="total"><td>Premium due</td><td>${v.cost ? fmtUsd(v.premium, 2) : "—"}</td></tr>
    <tr class="sub"><td>${fmtPct(v.premiumPctOfCollateral, 1)} of collateral · ${v.coverageRatio.toFixed(2)}× of loss at liquidation</td><td>${insufficient ? "pool too thin" : ""}</td></tr>`;

  const disabled = Boolean(state.busy) || insufficient || state.coverUsd <= 0 || ms.expired || ms.resolved;
  btn.disabled = disabled;
  btn.textContent = state.busy ? state.busy : `Buy cover · ${v.cost ? fmtUsd(v.premium, 2) : "—"}`;
  note.textContent = `${state.balances.usdc.toFixed(0)} mUSDC · ${state.balances.sol.toFixed(3)} SOL in your devnet wallet · settles ${new Date(meta.expiryTs * 1000).toISOString().slice(0, 10)}`;
}

function renderLadder(): void {
  const el = $("#ladder");
  el.classList.add("ladder");
  const rows = shelfFor().map((m) => {
    const acc = accountOf(m);
    if (!acc) return "";
    const ms = marketState(acc);
    const buy: "yes" | "no" = state.side === "long" ? "yes" : "no";
    const price = buy === "yes" ? ms.price : 1 - ms.price;
    const sim = state.data
      ? simulateCover({
          spot: state.data.spot,
          vol: state.data.vol,
          days: daysUntil(m.expiryTs),
          liq: liqPrice(position()),
          strike: m.strike,
          payoutSide: state.side === "long" ? "below" : "above",
          paths: 6000,
          steps: 48,
        })
      : null;
    const edge = sim ? sim.pPayout - price : 0;
    const recommended = pickCover(state.side, liqPrice(position()), shelfFor().map((x) => x.strike));
    const tag = recommended && recommended.strike === m.strike ? "recommended" : "";
    return `<tr data-pda="${m.pda}" class="${state.selectedPda === m.pda ? "on" : ""}">
      <td>${fmtPrice(m.strike)}<span class="tag">${tag}</span></td>
      <td>${fmtCents(price)}</td>
      <td>${sim ? fmtPct(sim.pPayout, 0) : "—"}</td>
      <td class="${edge >= 0 ? "edge-pos" : "edge-neg"}">${edge >= 0 ? "+" : ""}${(edge * 100).toFixed(1)}</td>
      <td>${fmtUsd(ms.depth, 0)}</td>
    </tr>`;
  }).join("");

  const demoRows = demoMarkets()
    .map((m) => {
      const acc = accountOf(m);
      if (!acc) return "";
      const ms = marketState(acc);
      const mins = Math.max(0, Math.round(ms.secondsLeft / 60));
      const buy: "yes" | "no" = state.side === "long" ? "yes" : "no";
      const price = buy === "yes" ? ms.price : 1 - ms.price;
      return `<tr data-pda="${m.pda}" data-expiry="${m.expiryTs}" class="${state.selectedPda === m.pda ? "on" : ""}">
        <td>${fmtPrice(m.strike)}<span class="tag">demo · ${ms.resolved ? "settled" : ms.expired ? "settling" : mins + "m left"}</span></td>
        <td>${fmtCents(price)}</td>
        <td>—</td>
        <td>—</td>
        <td>${fmtUsd(ms.depth, 0)}</td>
      </tr>`;
    })
    .join("");

  el.innerHTML = `
    <div style="font-family:var(--mono);font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-faint);margin-bottom:8px">strike ladder · ${new Date(state.expiryTs * 1000).toISOString().slice(0, 10)}</div>
    <table>
      <thead><tr><th>strike</th><th>pool</th><th>model</th><th>edge</th><th>depth</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="skeleton">no markets</td></tr>'}</tbody>
    </table>
    ${demoRows ? `<div style="font-family:var(--mono);font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-faint);margin:14px 0 8px">lifecycle demo · settles in minutes</div>
    <table><tbody>${demoRows}</tbody></table>` : ""}`;
  el.querySelectorAll("tr[data-pda]").forEach((tr) =>
    tr.addEventListener("click", () => {
      state.selectedPda = (tr as HTMLElement).dataset.pda ?? null;
      const exp = (tr as HTMLElement).dataset.expiry;
      if (exp) state.expiryTs = Number(exp);
      ticketKey = "";
      renderCover();
    }),
  );
}

let ticketKey = "";

function renderCover(): void {
  const key = `${state.selectedPda}|${state.expiryTs}`;
  if (key === ticketKey && document.getElementById("cover-size")) updateQuote();
  else {
    ticketKey = key;
    renderTicket();
  }
  renderLadder();
  renderChart();
}

// ---------------------------------------------------------------- chart

function renderChart(): void {
  const canvas = $("#chart") as HTMLCanvasElement;
  const v = computeView(!selectedMarket()?.demo);
  const data = state.data;
  if (!v || !data) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = 300;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const p = position();
  const qty = p.notional / p.entry;
  const lo = Math.min(v.liq, v.choice!.strike) * 0.88;
  const hi = Math.max(v.spot, v.liq) * 1.14;
  const padL = 54;
  const padR = 14;
  const padT = 16;
  const padB = 30;

  const losses: number[] = [];
  const gains: number[] = [];
  for (let i = 0; i <= 120; i++) {
    const s = lo + ((hi - lo) * i) / 120;
    const raw = p.side === "long" ? (s - p.entry) * qty : (p.entry - s) * qty;
    const liqHit = p.side === "long" ? s <= v.liq : s >= v.liq;
    const unhedged = liqHit ? -p.collateral : raw;
    const payout = v.choice!.payoutSide === "below" ? (s < v.choice!.strike ? v.tokens : 0) : s >= v.choice!.strike ? v.tokens : 0;
    const hedged = (liqHit ? -p.collateral : raw) + payout - v.premium;
    losses.push(unhedged, hedged);
    gains.push(0);
  }
  const yMin = Math.min(...losses, -p.collateral) * 1.06;
  const yMax = Math.max(...gains, ...losses, p.collateral * 0.4) * 1.05;
  const x = (s: number) => padL + ((s - lo) / (hi - lo)) * (w - padL - padR);
  const y = (val: number) => padT + ((yMax - val) / (yMax - yMin)) * (h - padT - padB);

  // grid
  ctx.strokeStyle = "#1a1e23";
  ctx.lineWidth = 1;
  ctx.font = "10px 'IBM Plex Mono', monospace";
  ctx.fillStyle = "#6b7076";
  for (let i = 0; i <= 4; i++) {
    const val = yMin + ((yMax - yMin) * i) / 4;
    const yy = y(val);
    ctx.beginPath();
    ctx.moveTo(padL, yy);
    ctx.lineTo(w - padR, yy);
    ctx.stroke();
    ctx.fillText(`${val >= 0 ? "+" : "−"}$${Math.abs(val).toFixed(0)}`, 6, yy + 3);
  }
  // zero line
  ctx.strokeStyle = "#2a3037";
  ctx.beginPath();
  ctx.moveTo(padL, y(0));
  ctx.lineTo(w - padR, y(0));
  ctx.stroke();

  // shaded band where the cover pays
  ctx.fillStyle = "rgba(103,226,198,0.045)";
  const bandEdge = v.choice!.payoutSide === "below" ? x(v.choice!.strike) : x(v.choice!.strike);
  if (v.choice!.payoutSide === "below") ctx.fillRect(padL, padT, bandEdge - padL, h - padT - padB);
  else ctx.fillRect(bandEdge, padT, w - padR - bandEdge, h - padT - padB);
  ctx.fillStyle = "rgba(103,226,198,0.55)";
  ctx.font = "10px 'IBM Plex Mono', monospace";
  ctx.fillText("cover pays", v.choice!.payoutSide === "below" ? padL + 6 : bandEdge + 6, padT + 26);

  // markers
  const marker = (s: number, label: string, color: string) => {
    ctx.strokeStyle = color;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(x(s), padT);
    ctx.lineTo(x(s), h - padB);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.fillText(label, x(s) + 4, padT + 11);
  };
  marker(v.spot, "spot", "#3c434b");
  marker(v.liq, "liq", "rgba(255,122,107,.55)");
  marker(v.choice!.strike, "strike", "rgba(240,180,103,.55)");

  // curves
  const draw = (fn: (s: number) => number, color: string, width: number, dash: number[] = []) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.beginPath();
    for (let i = 0; i <= 120; i++) {
      const s = lo + ((hi - lo) * i) / 120;
      const yy = y(fn(s));
      if (i === 0) ctx.moveTo(x(s), yy);
      else ctx.lineTo(x(s), yy);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  };

  const unhedged = (s: number) => {
    const raw = p.side === "long" ? (s - p.entry) * qty : (p.entry - s) * qty;
    const liqHit = p.side === "long" ? s <= v.liq : s >= v.liq;
    return liqHit ? -p.collateral : raw;
  };
  const hedged = (s: number) => {
    const payout = v.choice!.payoutSide === "below" ? (s < v.choice!.strike ? v.tokens : 0) : s >= v.choice!.strike ? v.tokens : 0;
    return unhedged(s) + payout - v.premium;
  };

  draw(unhedged, "#6b7076", 1.4, [5, 4]);
  draw(hedged, "#67e2c6", 2.2);

  // x labels
  ctx.fillStyle = "#6b7076";
  const seen = new Set<number>();
  [lo, v.liq, v.choice!.strike, v.spot, hi].forEach((s) => {
    const px = Math.min(Math.max(x(s) - 18, padL), w - 54);
    if ([...seen].some((p) => Math.abs(p - px) < 60)) return;
    seen.add(px);
    ctx.fillText(fmtPrice(s), px, h - 8);
  });

  const note = `Position PnL at settlement (USD). Cover: ${v.tokens.toFixed(0)} × $1 on ${fmtPrice(v.choice!.strike)} ${v.choice!.buy.toUpperCase()}, premium ${fmtUsd(v.premium, 2)}. Liquidation caps the unhedged loss at the collateral; the cover pays on top.`;
  $("#chart-note").textContent = note;
}

// ---------------------------------------------------------------- book

function renderBook(): void {
  const el = $("#book-body");
  if (!state.book.length) {
    el.innerHTML = `<div class="book-empty">No covers yet. Buy one above — it will show here with its live mark and settlement status.</div>`;
    return;
  }
  const rows = state.book
    .slice()
    .sort((a, b) => b.ts - a.ts)
    .map((entry) => {
      const meta = SHELF.find((m) => m.pda === entry.pda);
      const acc = state.accounts[entry.pda];
      let mark = "—";
      let status = `<span class="pill live">live</span>`;
      let action = "";
      if (acc) {
        const ms = marketState(acc);
        const px = entry.buy === "yes" ? ms.price : 1 - ms.price;
        const value = entry.tokens * px;
        const pnl = value - entry.premium;
        mark = `${fmtUsd(value, 2)} <span style="color:${pnl >= 0 ? "var(--teal)" : "var(--red)"}">${pnl >= 0 ? "+" : ""}${fmtUsd(pnl, 2)}</span>`;
        if (ms.resolved) {
          const won = ms.winner === entry.buy;
          status = `<span class="pill ${won ? "win" : "lose"}">${won ? "won" : "lost"}</span>`;
          if (won && !entry.claimed) action = `<button class="claim-btn" data-claim="${entry.pda}">claim</button>`;
          else if (won && entry.claimed) action = `<span class="pill win">claimed</span>`;
        } else if (ms.expired) {
          status = `<span class="pill live">settling</span>`;
        }
      }
      return `<div class="book-row">
        <div class="bk-name">${entry.label}<small>${entry.buy.toUpperCase()} · ${entry.tokens.toFixed(0)} tokens · <a href="${solscanTx(entry.tx)}" target="_blank" rel="noreferrer" style="color:var(--teal)">tx ↗</a></small></div>
        <div>${fmtUsd(entry.premium, 2)}</div>
        <div>${mark}</div>
        <div>${status}</div>
        <div>${action}</div>
      </div>`;
    })
    .join("");

  el.innerHTML = `
    <div class="book-row head"><div>cover</div><div>premium</div><div>mark</div><div>status</div><div></div></div>
    ${rows}
    <div style="margin-top:14px;font-family:var(--mono);font-size:11px;color:var(--ink-faint)">
      Book total premium: ${fmtUsd(state.book.reduce((s, e) => s + e.premium, 0), 2)} · stored in this browser only
    </div>`;

  el.querySelectorAll("[data-claim]").forEach((b) =>
    b.addEventListener("click", () => void doClaim((b as HTMLElement).dataset.claim!)),
  );
}

// ---------------------------------------------------------------- settlement

function renderSettle(): void {
  const markets = shelfFor().map(
    (m) => `<tr><td style="font-family:var(--mono);font-size:11.5px">${m.label}</td>
      <td style="text-align:right;font-family:var(--mono);font-size:11px"><a href="${solscanAccount(m.pda)}" target="_blank" rel="noreferrer" style="color:var(--teal)">${m.pda.slice(0, 6)}…${m.pda.slice(-4)}</a></td></tr>`,
  );
  $("#settle-body").innerHTML = `
    <div class="settle-grid">
      <div class="settle-card">
        <h3>how a cover pays</h3>
        <ul class="timeline">
          <li><span class="step">01</span><span><b>You buy tokens.</b> The AMM mints YES/NO outcome tokens against 2% fee + curve; the fill is an on-chain swap, verifiable on Solscan.</span></li>
          <li><span class="step">02</span><span><b>Settlement snapshot.</b> At expiry the desk prints ${state.asset}/USD from the Coinbase ${state.asset}-USD candle and compares it to the strike.</span></li>
          <li><span class="step">03</span><span><b>Resolution on-chain.</b> The market authority signs <code>resolveMarket</code>; the winning token becomes worth exactly 1 mUSDC.</span></li>
          <li><span class="step">04</span><span><b>Claim.</b> One click redeems every winning token from the vault. Losers keep nothing; YES+NO can always be merged back 1:1.</span></li>
        </ul>
      </div>
      <div class="settle-card">
        <h3>the honest part</h3>
        <p>Resolution on pm-AMM is <strong>manual</strong>: the market authority is a key, not an oracle. Backstop is that authority for every market on this shelf, and publishes the rule it follows (label, snapshot source, deadline). If you do not trust the desk, do not buy the cover — that is the whole trust model, stated up front.</p>
        <p>An expiry binary is not insurance. It pays on the <strong>settlement print</strong>, so a wick through your liquidation level that recovers pays nothing. The desk read above shows that gap as basis risk.</p>
        <h3 style="margin-top:14px">shelf</h3>
        <table style="width:100%;border-collapse:collapse">${markets.join("")}</table>
      </div>
    </div>`;
}

// ---------------------------------------------------------------- actions

async function refreshMarkets(): Promise<void> {
  try {
    const accounts = await fetchShelf(client);
    SHELF.forEach((m, i) => (state.accounts[m.pda] = accounts[i] ?? null));
  } catch {
    /* keep the last good read */
  }
  renderAll();
}

async function refreshBalances(): Promise<void> {
  try {
    state.balances = await getBalances(conn, burner.publicKey);
  } catch {
    /* ignore */
  }
  renderWallet();
}

async function ensureFunded(): Promise<boolean> {
  if (state.balances.usdc < 20) {
    state.busy = "requesting test mUSDC…";
    renderTicket();
    const res = await faucet(conn, burner.publicKey);
    if (!res.ok) toast(`Faucet: ${res.reason ?? "unavailable"} — using what you have.`);
    await refreshBalances();
  }
  if (state.balances.sol < 0.004) {
    state.busy = "requesting devnet SOL…";
    renderTicket();
    const airdropped = await solAirdrop(burner.publicKey).catch(() => false);
    if (!airdropped) {
      const sponsored = await sponsorFees(conn, burner.publicKey);
      if (!sponsored.ok) console.warn("sponsor:", sponsored.reason);
    }
    await refreshBalances();
  }
  state.busy = null;
  if (state.balances.sol < 0.002) {
    toast("No devnet SOL: the fee sponsor is empty and the public faucet is rate-limited. Quotes stay live; the app can still size and price a cover.");
    return false;
  }
  return true;
}

async function doBuy(): Promise<void> {
  const v = computeView();
  const meta = selectedMarket();
  const acc = accountOf(meta);
  if (!v || !meta || !acc || !v.cost) return;
  if (state.busy) return;
  state.busy = "checking devnet funds…";
  renderTicket();
  const funded = await ensureFunded();
  if (!funded) {
    state.busy = null;
    renderTicket();
    return;
  }
  if (state.balances.usdc < v.premium) {
    state.busy = null;
    renderTicket();
    toast(`Need ${fmtUsd(v.premium, 2)} mUSDC, wallet has ${fmtUsd(state.balances.usdc, 2)}.`);
    return;
  }
  try {
    state.busy = "sending swap…";
    renderTicket();
    const sig = await buyCover(client, new PublicKey(meta.pda), v.choice!.buy, Math.round(v.cost.amountIn), acc);
    state.lastTx = sig;
    state.book.push({
      pda: meta.pda,
      label: meta.label,
      asset: meta.asset,
      buy: v.choice!.buy,
      strike: meta.strike,
      expiryTs: meta.expiryTs,
      tokens: v.tokens,
      premium: v.premium,
      tx: sig,
      ts: Date.now(),
    });
    saveBook();
    toast(`Cover filled · ${v.tokens.toFixed(0)} tokens for ${fmtUsd(v.premium, 2)} · <a href="${solscanTx(sig)}" target="_blank" rel="noreferrer">solscan ↗</a>`, 9000);
    await refreshMarkets();
    await refreshBalances();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(`Swap failed: ${msg.slice(0, 120)}`);
  } finally {
    state.busy = null;
    renderAll();
  }
}

async function doClaim(pda: string): Promise<void> {
  try {
    toast("claiming…");
    const sig = await claimWinnings(client, new PublicKey(pda));
    const entry = state.book.find((e) => e.pda === pda);
    if (entry) {
      entry.claimed = true;
      saveBook();
    }
    toast(`Claimed · <a href="${solscanTx(sig)}" target="_blank" rel="noreferrer">solscan ↗</a>`, 9000);
    await refreshMarkets();
    await refreshBalances();
  } catch (e) {
    toast(`Claim failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
  }
}

// ---------------------------------------------------------------- wiring

function renderAll(): void {
  renderHeroStats();
  renderDeskStatus();
  renderWallet();
  renderVerdict();
  renderCover();
  renderBook();
  renderSettle();
}

function syncExpiryButtons(): void {
  const el = $("#expiry-seg");
  el.innerHTML = expiries()
    .map(
      (ts) =>
        `<button type="button" data-expiry="${ts}" class="${ts === state.expiryTs ? "on" : ""}">${new Date(ts * 1000).toISOString().slice(5, 10)}</button>`,
    )
    .join("");
  el.querySelectorAll("[data-expiry]").forEach((b) =>
    b.addEventListener("click", () => {
      state.expiryTs = Number((b as HTMLElement).dataset.expiry);
      pickDefaultMarket();
      syncExpiryButtons();
      renderCover();
      renderSettle();
    }),
  );
}

function pickDefaultMarket(): void {
  const markets = shelfFor();
  const choice = pickCover(state.side, liqPrice(position()), markets.map((m) => m.strike));
  const pick = markets.find((m) => m.strike === choice?.strike) ?? markets[0];
  state.selectedPda = pick?.pda ?? null;
}

function syncInputs(): void {
  ($("#entry") as HTMLInputElement).value = state.entry ? String(Number(state.entry.toFixed(2))) : "";
  ($("#notional") as HTMLInputElement).value = String(Math.round(state.notional));
  ($("#collateral") as HTMLInputElement).value = String(Math.round(state.collateral));
  ($("#lev-out") as HTMLElement).textContent = leverageOf(position()).toFixed(1) + "×";
  const lev = $("#leverage") as HTMLInputElement;
  lev.value = String(Math.min(Math.max(leverageOf(position()), 1.5), 25));
  lev.style.setProperty("--fill", `${((Number(lev.value) - 1.5) / 23.5) * 100}%`);
  ($("#mmr") as HTMLSelectElement).value = String(state.mmr);
}

function recompute(): void {
  const prevCover = state.coverUsd;
  const prevLiq = liqPrice(position());
  pickDefaultMarket();
  const loss = lossAtLiq(position());
  if (!prevCover || Math.abs(prevCover - lossAtLiq({ ...position(), notional: prevLiq ? state.notional : state.notional })) > loss * 0.6) {
    // keep the user's size unless it was the old "full loss" default
    if (prevCover === 0 || Math.abs(prevCover - loss * 0.5) > loss * 0.6) state.coverUsd = Math.round(loss);
  }
  renderAll();
  syncInputs();
}

function bindForm(): void {
  $("#asset-seg").querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => {
      state.asset = (b as HTMLElement).dataset.asset as Asset;
      $("#asset-seg").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      state.data = null;
      state.entry = 0;
      state.coverUsd = 0;
      void bootData();
    }),
  );

  $("#side-seg").querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => {
      state.side = (b as HTMLElement).dataset.side as Side;
      $("#side-seg").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      state.coverUsd = 0;
      recompute();
    }),
  );

  const entry = $("#entry") as HTMLInputElement;
  entry.addEventListener("input", () => {
    state.entry = Number(entry.value) || 0;
    renderVerdict();
    renderCover();
  });

  const notional = $("#notional") as HTMLInputElement;
  notional.addEventListener("input", () => {
    state.notional = Math.max(Number(notional.value) || 0, 0);
    const lev = Math.min(Math.max(state.notional / Math.max(state.collateral, 1), 1), 50);
    state.collateral = state.notional / lev;
    recompute();
  });

  const collateral = $("#collateral") as HTMLInputElement;
  collateral.addEventListener("input", () => {
    state.collateral = Math.max(Number(collateral.value) || 0, 1);
    recompute();
  });

  const lev = $("#leverage") as HTMLInputElement;
  lev.addEventListener("input", () => {
    const l = Number(lev.value);
    state.notional = state.collateral * l;
    recompute();
  });

  ($("#mmr") as HTMLSelectElement).addEventListener("change", (e) => {
    state.mmr = Number((e.target as HTMLSelectElement).value);
    recompute();
  });

  document.querySelectorAll("[data-preset]").forEach((b) =>
    b.addEventListener("click", () => {
      const preset = (b as HTMLElement).dataset.preset;
      if (preset === "degen") Object.assign(state, { side: "long", notional: 2000, collateral: 200 });
      if (preset === "swing") Object.assign(state, { side: "long", notional: 2000, collateral: 400 });
      if (preset === "short") Object.assign(state, { side: "short", notional: 1500, collateral: 500 });
      $("#side-seg").querySelectorAll("button").forEach((x) => x.classList.toggle("on", (x as HTMLElement).dataset.side === state.side));
      state.coverUsd = 0;
      recompute();
    }),
  );

  $("#book-refresh").addEventListener("click", () => void refreshMarkets());

  $("#wallet-btn").addEventListener("click", () => {
    toast(
      `burner ${shortAddr(state.address)} · ${state.balances.sol.toFixed(3)} SOL · ${state.balances.usdc.toFixed(0)} mUSDC · <a href="${solscanAccount(state.address)}" target="_blank" rel="noreferrer">solscan ↗</a>`,
      8000,
    );
  });
}

// ---------------------------------------------------------------- boot

async function bootData(): Promise<void> {
  try {
    state.data = await loadMarketData(state.asset);
  } catch {
    /* pricing.ts has its own fallback */
  }
  if (!state.entry && state.data) state.entry = state.data.spot;
  if (!state.expiryTs || !expiries().includes(state.expiryTs)) state.expiryTs = expiries()[expiries().length - 1] ?? 0;
  pickDefaultMarket();
  const loss = lossAtLiq(position());
  if (!state.coverUsd) state.coverUsd = Math.round(loss);
  syncExpiryButtons();
  syncInputs();
  renderAll();
}

async function boot(): Promise<void> {
  bindForm();
  await bootData();
  await refreshBalances();
  await refreshMarkets();
  // top up quietly in the background the first time
  if (state.balances.usdc < 10) {
    void faucet(conn, burner.publicKey).then(async (r) => {
      if (r.ok) {
        await refreshBalances();
        toast(`Test funds: ${r.usdc ?? 1000} mUSDC → ${shortAddr(state.address)}`);
      }
    });
  }
  if (state.balances.sol < 0.003) {
    void solAirdrop(burner.publicKey)
      .then(async (ok) => {
        if (!ok) await sponsorFees(conn, burner.publicKey);
        await refreshBalances();
      });
  }
  setInterval(() => {
    if (!document.hidden) void refreshMarkets();
  }, 25_000);
  setInterval(() => {
    if (!document.hidden) void refreshBalances();
  }, 40_000);
}

void boot();

// keep the burner importable for debugging from the console
(window as unknown as { backstopReset: () => void }).backstopReset = () => {
  resetBurner();
  location.reload();
};
