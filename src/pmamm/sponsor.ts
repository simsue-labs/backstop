/**
 * Devnet fee sponsor.
 *
 * Solana devnet's public faucets are either closed to agents (the RPC faucet
 * returns 410) or behind a human check, and the pm-AMM faucet's SOL drip has
 * been dry since 2026-12-06. A visitor with 1,000 mUSDC and zero SOL cannot
 * sign a swap, so the desk sponsors the first transaction fees.
 *
 * This key is PUBLIC BY DESIGN and holds devnet SOL only: it exists to pay
 * ~0.008 SOL to a new browser wallet, nothing else. It is not a market
 * authority, so it cannot resolve anything. If it runs dry the app degrades to
 * quote-only mode and says so.
 */
import bs58 from "bs58";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";

/** Devnet-only sponsor keypair (bs58 secret). No mainnet value, ever. */
const SPONSOR_SECRET = "2FKKoYR1LfbvgUgMTnzmwYVVdRKu11UU7jJeZLXHwTzEc7zSP9H5cBzCyQ4NKvYEiKoeKD8cWRfgVGpLS6KaMRiT";

export const SPONSOR_ADDRESS = "BPzAo8o5ecaqAbyuMmsxTRYfgjiUkRYxERhV1E4yUi2X";

export const SPONSOR_AMOUNT = 0.012 * LAMPORTS_PER_SOL;

export async function sponsorFees(conn: Connection, to: PublicKey): Promise<{ ok: boolean; reason?: string }> {
  try {
    if (!SPONSOR_SECRET || SPONSOR_SECRET.startsWith("__")) return { ok: false, reason: "no sponsor key" };
    const sponsor = Keypair.fromSecretKey(bs58.decode(SPONSOR_SECRET));
    const balance = await conn.getBalance(sponsor.publicKey);
    if (balance < 0.02 * LAMPORTS_PER_SOL) return { ok: false, reason: "sponsor empty" };
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: to, lamports: SPONSOR_AMOUNT }),
    );
    tx.feePayer = sponsor.publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
    tx.sign(sponsor);
    const sig = await conn.sendRawTransaction(tx.serialize());
    await conn.confirmTransaction(sig, "confirmed");
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
