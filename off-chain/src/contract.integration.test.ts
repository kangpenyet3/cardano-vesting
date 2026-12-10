import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, VestingContract } from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: a full lock → partial claim → full claim →
// cancel round-trip against a real local devnet (Yaci DevKit). It is gated so
// it runs ONLY when a devnet is available and the on-chain blueprint has been
// built:
//
//   • INDEXER_URL — written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.
//
// The schedule is anchored to the devnet's own clock (its latest block time),
// not wall-clock time, because a fresh devnet starts its slot clock at
// genesis. Times are short (tens of seconds) so the round-trip finishes in
// about a minute once the devnet is up.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) — a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Vesting round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 120,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

/** The devnet's current time in POSIX ms (its latest block time). */
async function devnetTimeMs(provider: YaciProvider): Promise<number> {
  const block = await provider.get("blocks/latest");
  const time = Number(block?.time);
  if (!Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block time");
  }
  return time * 1000;
}

(canRun ? describe : describe.skip)("Vesting round-trip on a Yaci devnet", () => {
  it("locks, partially claims, fully claims, then cancels", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // A fresh throwaway wallet — no seed phrase needed, the devnet faucet funds
    // it. (brew() returns the mnemonic words; tolerate string or string[].)
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();

    // Fund from the faucet: a small UTxO usable as collateral + a large one to
    // spend. NOTE: Yaci's topup amount is in ADA, not lovelace. Wait until both
    // UTxOs are indexed before building a transaction.
    await provider.addressTopup(address, "10"); // 10 ADA (collateral)
    await provider.addressTopup(address, "10000"); // 10,000 ADA (funds)
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 2,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const contract = new VestingContract({ provider, network, wallet });

    // Anchor the schedule to the devnet clock: vesting starts in ~20 s so the
    // lock lands first, ends ~20 s later, recovery ~20 s after that.
    const t0 = await devnetTimeMs(provider);
    const startTime = t0 + 20_000;
    const endTime = t0 + 40_000;
    const recoveryTime = t0 + 60_000;

    // Lock: 5 ADA to self (beneficiary = locker = this wallet).
    const lock = await contract.lock({
      beneficiary: address,
      locker: address,
      vesting: [{ policyId: "", assetName: "", total: 5_000_000n }],
      startTime,
      endTime,
      recoveryTime,
    });
    await lock.sign();
    await lock.submit();
    await confirmed(provider, lock.txHash);

    const vestingUtxo = await contract.getVestingUtxo(lock.txHash);
    expect(vestingUtxo, "the lock tx should produce a vesting UTxO").toBeDefined();

    // Partial claim: wait until the devnet passes startTime, then claim the
    // vested portion. The remainder must continue at the script address.
    await poll(() => devnetTimeMs(provider), (t) => t > startTime);
    const nowPartial = await devnetTimeMs(provider);
    const partial = await contract.claim(vestingUtxo!, { now: nowPartial });
    await partial.sign();
    await partial.submit();
    await confirmed(provider, partial.txHash);
    expect(partial.txHash).toMatch(/^[0-9a-f]{64}$/);

    const continued = await contract.getVestingUtxo(partial.txHash);
    expect(
      continued,
      "the partial claim should leave a continuation UTxO",
    ).toBeDefined();

    // Full claim: wait until the devnet passes endTime, then claim the rest
    // with no continuation.
    await poll(() => devnetTimeMs(provider), (t) => t >= endTime);
    const nowFull = await devnetTimeMs(provider);
    const full = await contract.claim(continued!, { now: nowFull });
    await full.sign();
    await full.submit();
    await confirmed(provider, full.txHash);
    expect(full.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      await contract.getVestingUtxo(full.txHash),
      "the full claim should leave no continuation UTxO",
    ).toBeUndefined();

    // Cancel: lock a second, small instance and recover it after recoveryTime.
    const t1 = await devnetTimeMs(provider);
    const lock2 = await contract.lock({
      beneficiary: address,
      locker: address,
      vesting: [{ policyId: "", assetName: "", total: 2_000_000n }],
      startTime: t1 + 5_000,
      endTime: t1 + 10_000,
      recoveryTime: t1 + 15_000,
    });
    await lock2.sign();
    await lock2.submit();
    await confirmed(provider, lock2.txHash);
    const vestingUtxo2 = await contract.getVestingUtxo(lock2.txHash);
    expect(vestingUtxo2, "the second lock should produce a vesting UTxO").toBeDefined();

    await poll(() => devnetTimeMs(provider), (t) => t > t1 + 15_000);
    const nowCancel = await devnetTimeMs(provider);
    const cancel = await contract.cancel(vestingUtxo2!, { now: nowCancel });
    await cancel.sign();
    await cancel.submit();
    await confirmed(provider, cancel.txHash);
    expect(cancel.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 300_000);
});
