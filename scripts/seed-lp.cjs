#!/usr/bin/env node
/**
 * Seed LP liquidity into shelf markets.
 *
 *   node scripts/seed-lp.cjs lp1.json <pda>:<usdc> [<pda>:<usdc> ...]
 *
 * The wallet is created on first use, given a little SOL for fees from the desk
 * wallet and 1,000 mUSDC from the pm-AMM faucet, then deposits into each market.
 */
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL, SystemProgram, Transaction } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = "https://api.devnet.solana.com";
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

function load(file) {
  if (fs.existsSync(file)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}

(async () => {
  const [file, ...pairs] = process.argv.slice(2);
  const desk = load("builder-wallet.json");
  const kp = load(file);
  const conn = new Connection(RPC, "confirmed");
  console.log("lp", kp.publicKey.toBase58());

  if ((await conn.getBalance(kp.publicKey)) < 0.004 * LAMPORTS_PER_SOL) {
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: desk.publicKey, toPubkey: kp.publicKey, lamports: 0.012 * LAMPORTS_PER_SOL }),
    );
    await conn.sendTransaction(tx, [desk]);
    console.log("  funded fees from desk");
  }
  const res = await fetch(FAUCET, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: kp.publicKey.toBase58(), role: "builder" }),
  });
  console.log("  faucet", res.status, (await res.text()).slice(0, 160));
  await new Promise((r) => setTimeout(r, 4000));

  const client = PmAmmClient.fromProvider(
    new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }),
    PROGRAM_ID,
    USDC_MINT,
  );
  for (const pair of pairs) {
    const [pda, amount] = pair.split(":");
    const sig = await client.send.depositLiquidity(new PublicKey(pda), Number(amount));
    console.log(`  +${amount} USDC → ${pda.slice(0, 8)}… ${sig}`);
    await new Promise((r) => setTimeout(r, 1200));
  }
})().catch((e) => {
  console.error(e.message?.slice(0, 300) ?? e);
  process.exit(1);
});
