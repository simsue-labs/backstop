const fs = require("fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");

const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

(async () => {
  const minutes = Number(process.argv[2] || 8);
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("builder-wallet.json", "utf8"))));
  const conn = new Connection("https://api.devnet.solana.com", "confirmed");
  const client = PmAmmClient.fromProvider(
    new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }),
    PROGRAM_ID,
    USDC_MINT,
  );
  const now = Math.floor(Date.now() / 1000);
  const res = await client.send.createMarket({
    name: `SOL < $100 - ${minutes} min demo`,
    durationSecs: minutes * 60,
    initialPriceBps: 9900,
    depositUsdc: 200,
  });
  const m = await client.fetchMarket(new PublicKey(res.marketPda));
  const shelf = JSON.parse(fs.readFileSync("src/shelf.json", "utf8"));
  shelf.markets.push({
    asset: "SOL",
    strike: 100,
    expiryTs: now + minutes * 60,
    label: `SOL < $100 - ${minutes} min demo`,
    pda: res.marketPda,
    marketId: String(res.marketId),
    yesMint: m.yesMint.toBase58(),
    noMint: m.noMint.toBase58(),
    seedBps: 9900,
    seededUsdc: 200,
    createdAt: new Date().toISOString(),
    demo: true,
  });
  fs.writeFileSync("src/shelf.json", JSON.stringify(shelf, null, 2));
  console.log("created", res.marketPda, "expires", new Date((now + minutes * 60) * 1000).toISOString());
})();
