/**
 * Live market data for the desk: spot, 24h change, and realised volatility.
 *
 * OKX is the primary source (it echoes CORS for the browser and is reachable
 * from Korea); Coinbase is the fallback. Everything carries its own timestamp
 * so the UI can say how old a number is instead of implying it is live forever.
 */

export type Asset = "SOL" | "BTC";

export interface MarketData {
  asset: Asset;
  spot: number;
  change24h: number;
  /** Annualised realised vol from hourly candles. */
  vol: number;
  volWindowDays: number;
  source: string;
  asOf: number;
  live: boolean;
}

const PAIRS: Record<Asset, { okx: string; coinbase: string }> = {
  SOL: { okx: "SOL-USDT", coinbase: "SOL-USD" },
  BTC: { okx: "BTC-USDT", coinbase: "BTC-USD" },
};

/** Snapshot taken at build time — used only if every live source is blocked. */
const SNAPSHOT: Record<Asset, { spot: number; vol: number; asOf: string }> = {
  SOL: { spot: 60.17, vol: 0.95, asOf: "2026-12-06T11:10Z" },
  BTC: { spot: 45312, vol: 0.92, asOf: "2026-12-06T11:10Z" },
};

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map<Asset, MarketData>();

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return (await res.json()) as T;
}

function realisedVol(closes: number[]): number {
  if (closes.length < 10) return 0;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(rets.length - 1, 1);
  return Math.sqrt(varr) * Math.sqrt(24 * 365);
}

async function fromOkx(asset: Asset): Promise<MarketData> {
  const p = PAIRS[asset];
  const [ticker, candles] = await Promise.all([
    getJson<{ data: { last: string; open24h: string }[] }>(`https://www.okx.com/api/v5/market/ticker?instId=${p.okx}`),
    getJson<{ data: string[][] }>(`https://www.okx.com/api/v5/market/candles?instId=${p.okx}&bar=1H&limit=300`),
  ]);
  const row = ticker.data[0];
  const spot = Number(row.last);
  const open = Number(row.open24h);
  const closes = candles.data.map((c) => Number(c[4])).reverse();
  const hours = closes.length;
  return {
    asset,
    spot,
    change24h: open > 0 ? spot / open - 1 : 0,
    vol: realisedVol(closes),
    volWindowDays: Math.round(hours / 24),
    source: "OKX spot",
    asOf: Date.now(),
    live: true,
  };
}

async function fromCoinbase(asset: Asset): Promise<MarketData> {
  const p = PAIRS[asset];
  const [ticker, candles] = await Promise.all([
    getJson<{ price: string; open: string }>(`https://api.exchange.coinbase.com/products/${p.coinbase}/ticker`),
    getJson<number[][]>(`https://api.exchange.coinbase.com/products/${p.coinbase}/candles?granularity=3600`),
  ]);
  const spot = Number(ticker.price);
  const open = Number(ticker.open);
  const closes = candles
    .slice()
    .sort((a, b) => a[0] - b[0])
    .map((c) => c[4]);
  return {
    asset,
    spot,
    change24h: open > 0 ? spot / open - 1 : 0,
    vol: realisedVol(closes),
    volWindowDays: Math.round(closes.length / 24),
    source: "Coinbase spot",
    asOf: Date.now(),
    live: true,
  };
}

export async function loadMarketData(asset: Asset): Promise<MarketData> {
  const hit = cache.get(asset);
  if (hit && Date.now() - hit.asOf < CACHE_MS) return hit;
  for (const source of [fromOkx, fromCoinbase]) {
    try {
      const data = await source(asset);
      if (data.spot > 0 && data.vol > 0) {
        cache.set(asset, data);
        return data;
      }
    } catch {
      /* next source */
    }
  }
  const snap = SNAPSHOT[asset];
  const fallback: MarketData = {
    asset,
    spot: snap.spot,
    change24h: 0,
    vol: snap.vol,
    volWindowDays: 12,
    source: "build-time snapshot",
    asOf: new Date(snap.asOf).getTime(),
    live: false,
  };
  cache.set(asset, fallback);
  return fallback;
}

/** Days from now until a unix-seconds timestamp. */
export function daysUntil(ts: number): number {
  return Math.max((ts * 1000 - Date.now()) / 86_400_000, 0);
}

export function fmtUsd(n: number, digits = 2): string {
  if (!isFinite(n)) return "—";
  if (Math.abs(n) >= 1000) return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtPct(n: number, digits = 1): string {
  return (n * 100).toFixed(digits) + "%";
}

export function fmtCents(n: number): string {
  return (n * 100).toFixed(1) + "¢";
}
