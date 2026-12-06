#!/usr/bin/env node
/**
 * Move test collateral from a helper wallet to the desk wallet.
 *   node scripts/fund-desk.cjs lp3.json 1000
 * Claims the pm-AMM faucet for the helper wallet, then transfers mUSDC to the
 * desk so a single authority can seed deeper markets.
 */
const fs = require("fs");
const {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createTransferInstruction } = require("@solana/spl-token");

const RPC = "https://api.devnet.solana.com";
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

function load(file) {
  if (fs.existsSync(file)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}

(async () => {
  const [file, amountArg] = process.argv.slice(2);
  const amount = Number(amountArg ?? 1000);
  const desk = load("builder-wallet.json");
  const kp = load(file);
  const conn = new Connection(RPC, "confirmed");
  console.log("helper", kp.publicKey.toBase58());

  const res = await fetch(FAUCET, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: kp.publicKey.toBase58(), role: "builder" }),
  });
  console.log("  faucet", res.status, (await res.text()).slice(0, 120));
  await new Promise((r) => setTimeout(r, 4000));

  if ((await conn.getBalance(kp.publicKey)) < 0.002 * LAMPORTS_PER_SOL) {
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: desk.publicKey, toPubkey: kp.publicKey, lamports: 0.01 * LAMPORTS_PER_SOL }),
    );
    await conn.sendTransaction(tx, [desk]);
    await new Promise((r) => setTimeout(r, 1500));
  }

  const from = getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey);
  const to = getAssociatedTokenAddressSync(USDC_MINT, desk.publicKey);
  const tx = new Transaction().add(createTransferInstruction(from, to, kp.publicKey, Math.round(amount * 1e6)));
  const sig = await conn.sendTransaction(tx, [kp]);
  await conn.confirmTransaction(sig, "confirmed");
  console.log(`  moved ${amount} mUSDC → desk · ${sig}`);
})().catch((e) => {
  console.error(e.message?.slice(0, 300) ?? e);
  process.exit(1);
});
