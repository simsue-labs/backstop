#!/usr/bin/env node
/**
 * Backstop underwriting desk — operator CLI for the pm-AMM devnet cover shelf.
 *
 *   node scripts/desk.cjs status
 *   node scripts/desk.cjs create            # creates the shelf in shelf.spec.json
 *   node scripts/desk.cjs quote  <pda> usdcToYes 5000000
 *   node scripts/desk.cjs resolve <pda> yes|no
 *   node scripts/desk.cjs buy    <pda> usdcToYes 5000000
 *
 * Devnet only. The builder keypair lives in builder-wallet.json (gitignored).
 */
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const { i80f48ToNumber, capitalPhi } = require("@pm-amm/sdk/math");

const ROOT = path.resolve(__dirname, "..");
const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET_FILE = path.join(ROOT, "builder-wallet.json");
const SHELF_FILE = path.join(ROOT, "src", "shelf.json");
const SPEC_FILE = path.join(ROOT, "shelf.spec.json");

function loadWallet() {
  if (!fs.existsSync(WALLET_FILE)) {
    const kp = Keypair.generate();
    fs.writeFileSync(WALLET_FILE, JSON.stringify(Array.from(kp.secretKey)));
    console.log(`created ${WALLET_FILE} — back it up, it is the desk authority`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
}

function state(m, now = Math.floor(Date.now() / 1000)) {
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale;
  const y = i80f48ToNumber(m.reserveNo) * scale;
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return { price, lEff, endTs, secondsLeft: Math.max(endTs - now, 0), resolved: m.resolved, winner, tvlUsdc: Math.sqrt(Math.max(endTs - now, 1)) * lZero };
}

function client(conn, kp) {
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
}

async function usdcBalance(conn, owner) {
  try {
    return Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, owner))).value.uiAmount);
  } catch {
    return 0;
  }
}

async function main() {
  const cmd = process.argv[2] || "status";
  const conn = new Connection(RPC, "confirmed");
  const kp = loadWallet();
  const pm = client(conn, kp);
  console.log(`desk ${kp.publicKey.toBase58()} · ${(await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL} SOL · ${await usdcBalance(conn, kp.publicKey)} mUSDC`);

  if (cmd === "faucet") {
    const r = await fetch(FAUCET, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: kp.publicKey.toBase58(), role: "builder" }),
    });
    console.log(r.status, (await r.text()).slice(0, 300));
  }

  if (cmd === "create") {
    const spec = JSON.parse(fs.readFileSync(SPEC_FILE, "utf8"));
    const loaded = fs.existsSync(SHELF_FILE) ? JSON.parse(fs.readFileSync(SHELF_FILE, "utf8")) : null;
    const shelf = loaded && Array.isArray(loaded.markets) ? loaded : { network: "devnet", programId: PROGRAM_ID.toBase58(), markets: [] };
    for (const s of spec.markets) {
      const exists = shelf.markets.find((m) => m.asset === s.asset && m.strike === s.strike && m.expiryTs === s.expiryTs);
      if (exists) {
        console.log(`skip ${s.label} — already on the shelf (${exists.pda})`);
        continue;
      }
      const now = Math.floor(Date.now() / 1000);
      const durationSecs = Math.max(s.expiryTs - now, 600);
      const res = await pm.send.createMarket({
        name: s.label,
        durationSecs,
        initialPriceBps: s.seedBps,
        depositUsdc: s.liquidity,
      });
      const m = await pm.fetchMarket(new PublicKey(res.marketPda));
      shelf.markets.push({
        asset: s.asset,
        strike: s.strike,
        expiryTs: s.expiryTs,
        label: s.label,
        pda: res.marketPda,
        marketId: String(res.marketId),
        yesMint: m.yesMint.toBase58(),
        noMint: m.noMint.toBase58(),
        seedBps: s.seedBps,
        seededUsdc: s.liquidity,
        createdAt: new Date().toISOString(),
      });
      fs.writeFileSync(SHELF_FILE, JSON.stringify(shelf, null, 2));
      console.log(`created ${s.label} → ${res.marketPda}`);
    }
  }

  if (cmd === "status") {
    const shelf = JSON.parse(fs.readFileSync(SHELF_FILE, "utf8"));
    const pdas = shelf.markets.map((m) => new PublicKey(m.pda));
    const accounts = await pm.program.account.market.fetchMultiple(pdas);
    shelf.markets.forEach((m, i) => {
      const acc = accounts[i];
      if (!acc) return console.log(m.label, "missing account");
      const st = state(acc);
      const when = new Date(st.endTs * 1000).toISOString().slice(0, 16);
      console.log(
        `${m.label.padEnd(28)} ${(st.price * 100).toFixed(1).padStart(5)}%  end ${when}  ${st.secondsLeft > 0 ? "live" : st.resolved ? `resolved ${st.winner}` : "awaiting resolution"}  tvl≈${st.tvlUsdc.toFixed(0)}`,
      );
    });
  }

  if (cmd === "resolve") {
    const pda = new PublicKey(process.argv[3]);
    const side = process.argv[4] === "no" ? "no" : "yes";
    const sig = await pm.send.resolveMarket(pda, side);
    console.log("resolved", side, sig);
  }

  if (cmd === "buy") {
    const pda = new PublicKey(process.argv[3]);
    const dir = process.argv[4] || "usdcToYes";
    const amount = Number(process.argv[5] || 5_000_000);
    const sig = await pm.send.swap(pda, dir, amount, 0);
    console.log("swap", dir, sig);
  }

  if (cmd === "quote") {
    const pda = new PublicKey(process.argv[3]);
    const m = await pm.fetchMarket(pda);
    console.log(m);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
