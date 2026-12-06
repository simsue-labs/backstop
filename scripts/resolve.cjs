#!/usr/bin/env node
/**
 * Settlement daemon for the Backstop shelf.
 *
 *   node scripts/resolve.cjs            # settle every expired market on the shelf
 *   node scripts/resolve.cjs <pda>      # settle one market
 *   node scripts/resolve.cjs --dry      # print what would happen
 *
 * Rule (published in the app): a market resolves YES when the Coinbase
 * <ASSET>-USD spot at the settlement timestamp is strictly below the strike,
 * otherwise NO. The print is fetched from Coinbase's public candles API; every
 * settlement is appended to docs/settlements.json with the print it used.
 *
 * The authority must be the wallet that created the market, so run this from
 * that wallet's keypair. Devnet only.
 */
const fs = require("fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET = process.env.WALLET || "builder-wallet.json";
const RECORD = "docs/settlements.json";

function loadWallet() {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET, "utf8"))));
}

async function coinbasePrint(asset, ts) {
  // 60-second candles around the settlement time; the close of the candle that
  // contains `ts` is the print.
  const pair = `${asset}-USD`;
  const start = ts - 120;
  const end = ts + 60;
  const url = `https://api.exchange.coinbase.com/products/${pair}/candles?granularity=60&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`coinbase ${res.status}`);
  const rows = await res.json();
  if (!rows.length) throw new Error("coinbase returned no candles");
  // rows: [time, low, high, open, close, volume], newest first
  const at = rows.reduce((best, r) => (Math.abs(r[0] - ts) < Math.abs(best[0] - ts) ? r : best), rows[0]);
  return { close: Number(at[4]), candleTs: at[0], source: "coinbase 60s candle close" };
}

(async () => {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  const only = args.find((a) => !a.startsWith("--"));
  const shelf = JSON.parse(fs.readFileSync("src/shelf.json", "utf8"));
  const kp = loadWallet();
  const conn = new Connection(RPC, "confirmed");
  const client = PmAmmClient.fromProvider(
    new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }),
    PROGRAM_ID,
    USDC_MINT,
  );
  const now = Math.floor(Date.now() / 1000);
  const targets = shelf.markets.filter(
    (m) => (!only || m.pda === only) && m.expiryTs <= now,
  );
  if (!targets.length) {
    console.log("nothing to settle");
    return;
  }

  const records = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : [];
  for (const m of targets) {
    const acc = await client.fetchMarket(new PublicKey(m.pda));
    if (!acc) {
      console.log(`${m.label}: account missing`);
      continue;
    }
    if (acc.resolved) {
      console.log(`${m.label}: already resolved ${acc.winningSide === 1 ? "YES" : "NO"}`);
      continue;
    }
    if (now < acc.endTs.toNumber()) {
      console.log(`${m.label}: not expired yet`);
      continue;
    }
    const print = await coinbasePrint(m.asset, acc.endTs.toNumber());
    const side = print.close < m.strike ? "yes" : "no";
    console.log(`${m.label}: ${m.asset} ${print.close} vs ${m.strike} → ${side.toUpperCase()}`);
    if (dry) continue;
    const sig = await client.send.resolveMarket(new PublicKey(m.pda), side);
    records.push({
      market: m.label,
      pda: m.pda,
      strike: m.strike,
      settlementTs: acc.endTs.toNumber(),
      print: print.close,
      candleTs: print.candleTs,
      source: print.source,
      outcome: side,
      signature: sig,
      resolvedBy: kp.publicKey.toBase58(),
      resolvedAt: new Date().toISOString(),
    });
    fs.writeFileSync(RECORD, JSON.stringify(records, null, 2));
    console.log(`  resolved on-chain · ${sig}`);
    await new Promise((r) => setTimeout(r, 1200));
  }
})().catch((e) => {
  console.error(e.message?.slice(0, 400) ?? e);
  process.exit(1);
});
