/**
 * Devnet chain access: burner wallet, the pm-AMM client, batched market reads
 * and the two transactions the product needs (buy cover, claim payout).
 *
 * Everything here is devnet-only by construction: the program id, the collateral
 * mint and the RPC are the devnet deployment.
 */
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient, type MarketAccount, type SwapDirection } from "@pm-amm/sdk";
import bs58 from "bs58";
import { minOutput, quoteSwap } from "../core/quote";
import shelf from "../shelf.json";

export const DEVNET = {
  rpc: "https://api.devnet.solana.com",
  programId: new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
  usdcMint: new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),
  faucetUrl: "https://pm-amm-devnet.vercel.app/api/faucet",
  /** Second-chance devnet SOL source; the pm-AMM faucet's SOL drip is often dry. */
  solFaucetRpc: "https://solana-devnet.g.alchemy.com/v2/demo",
};

const KEY = "backstop-burner-v1";

export interface CoverMarket {
  asset: "SOL" | "BTC";
  strike: number;
  expiryTs: number;
  label: string;
  pda: string;
  marketId: string;
  yesMint: string;
  noMint: string;
  seedBps: number;
  seededUsdc: number;
  /** A short-dated market the desk keeps open so anyone can watch a full settle+claim. */
  demo?: boolean;
}

export const SHELF: CoverMarket[] = (shelf as { markets: CoverMarket[] }).markets;

// ---- burner wallet -------------------------------------------------------

export function loadBurner(): Keypair {
  const saved = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
  if (saved) {
    try {
      return Keypair.fromSecretKey(bs58.decode(saved));
    } catch {
      /* corrupted: replace */
    }
  }
  const kp = Keypair.generate();
  if (typeof localStorage !== "undefined") localStorage.setItem(KEY, bs58.encode(kp.secretKey));
  return kp;
}

export function resetBurner(): void {
  localStorage.removeItem(KEY);
}

function keypairWallet(kp: Keypair) {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
}

export function createClient(conn: Connection, kp: Keypair): PmAmmClient {
  const provider = new AnchorProvider(conn, keypairWallet(kp), { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, DEVNET.programId, DEVNET.usdcMint);
}

// ---- balances & funding --------------------------------------------------

export interface Balances {
  sol: number;
  usdc: number;
}

export async function getBalances(conn: Connection, owner: PublicKey): Promise<Balances> {
  const ata = getAssociatedTokenAddressSync(DEVNET.usdcMint, owner);
  const [lamports, usdc] = await Promise.all([
    conn.getBalance(owner).catch(() => 0),
    conn
      .getTokenAccountBalance(ata)
      .then((b) => Number(b.value.uiAmount ?? 0))
      .catch(() => 0),
  ]);
  return { sol: lamports / LAMPORTS_PER_SOL, usdc };
}

export type FundOutcome = {
  ok: boolean;
  usdc?: number;
  sol?: number;
  signature?: string;
  reason?: string;
};

/** Ask the pm-AMM faucet for 1,000 mUSDC (+ SOL when its reserve allows). */
export async function faucet(conn: Connection, owner: PublicKey): Promise<FundOutcome> {
  try {
    const res = await fetch(DEVNET.faucetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58(), role: "player" }),
    });
    const body = (await res.json()) as { ok?: boolean; error?: string; signature?: string; amount?: number; sol?: number };
    if (!res.ok || body.ok === false) return { ok: false, reason: body.error ?? `faucet ${res.status}` };
    if (body.signature) await conn.confirmTransaction(body.signature, "confirmed").catch(() => undefined);
    return { ok: true, usdc: body.amount, sol: body.sol ?? 0, signature: body.signature };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Public devnet SOL faucet, used only when the pm-AMM drip is dry. */
export async function solAirdrop(owner: PublicKey): Promise<boolean> {
  try {
    const alt = new Connection(DEVNET.solFaucetRpc, "confirmed");
    const sig = await alt.requestAirdrop(owner, 0.5 * LAMPORTS_PER_SOL);
    await alt.confirmTransaction(sig, "confirmed");
    return true;
  } catch {
    return false;
  }
}

// ---- markets -------------------------------------------------------------

export interface LiveMarket {
  meta: CoverMarket;
  account: MarketAccount;
}

/**
 * One batched RPC read for the whole shelf. The public devnet RPC rate-limits
 * hard, so callers poll no faster than every 20s and pause when the tab hides.
 */
export async function fetchShelf(client: PmAmmClient): Promise<(MarketAccount | null)[]> {
  const pdas = SHELF.map((m) => new PublicKey(m.pda));
  const ns = client.program.account as unknown as {
    market: { fetchMultiple(a: PublicKey[]): Promise<(MarketAccount | null)[]> };
  };
  return ns.market.fetchMultiple(pdas);
}

export async function tokenBalances(conn: Connection, owner: PublicKey, mints: string[]): Promise<Record<string, number>> {
  if (!mints.length) return {};
  const atas = mints.map((m) => getAssociatedTokenAddressSync(new PublicKey(m), owner));
  const out: Record<string, number> = {};
  try {
    const infos = await conn.getMultipleAccountsInfo(atas);
    infos.forEach((info, i) => {
      if (!info) {
        out[mints[i]] = 0;
        return;
      }
      // SPL token account: amount is a u64 at offset 64
      const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
      out[mints[i]] = Number(view.getBigUint64(64, true)) / 1e6;
    });
  } catch {
    mints.forEach((m) => (out[m] = 0));
  }
  return out;
}

// ---- transactions --------------------------------------------------------

export async function buyCover(
  client: PmAmmClient,
  market: PublicKey,
  buy: "yes" | "no",
  usdcRaw: number,
  account: MarketAccount,
): Promise<string> {
  const direction: SwapDirection = buy === "yes" ? "usdcToYes" : "usdcToNo";
  const q = quoteSwap(account, direction, usdcRaw);
  const sig = await client.send.swap(market, direction, usdcRaw, minOutput(q, 150));
  return String(sig);
}

export async function claimWinnings(client: PmAmmClient, market: PublicKey): Promise<string> {
  const sig = await client.send.claimWinnings(market);
  return String(sig);
}

export const solscanTx = (sig: string) => `https://solscan.io/tx/${sig}?cluster=devnet`;
export const solscanAccount = (addr: string) => `https://solscan.io/account/${addr}?cluster=devnet`;
