import { describe, expect, it } from "vitest";

import {
  applyCborEncoding,
  deserializeAddress,
  mConStr0,
  MeshWallet,
  resolveScriptHash,
  serializeData,
  type BuiltTx,
  type UTxO,
} from "@meshsdk/core";
import {
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
  type VestingDatum,
} from "@contracts-library/meshjs";

import {
  getBundledVestingCode,
  getVestingScripts,
  hasBundledBlueprint,
  parseVestingDatum,
  parseVestingDatumFromUtxo,
  toCredential,
  vestedAmount,
  VestingContract,
} from "./contract.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — script derivation, datum
// encoding, schedule math and validation are pure; transaction building is
// checked by capturing the parts handed to a stub builder.
const bundled = hasBundledBlueprint();

// Same schedule as the on-chain tests (see on-chain/validators/linear_vesting.ak):
// 2_000_000 lovelace + 1_000 VEST, start = 1000, end = 2000, recovery = 3000.
// At now = 1500 exactly half has vested (500 VEST + 1_000_000 lovelace).
const BENEFICIARY = "aa".repeat(28);
const LOCKER = "bb".repeat(28);
const POLICY = "cc".repeat(28);
const TOKEN = "56455354"; // "VEST"

const DATUM: VestingDatum = {
  beneficiary: { kind: "key", hash: BENEFICIARY },
  locker: { kind: "key", hash: LOCKER },
  vesting: [
    { policyId: "", assetName: "", total: 2_000_000n },
    { policyId: POLICY, assetName: TOKEN, total: 1000n },
  ],
  startTime: 1000,
  endTime: 2000,
  recoveryTime: 3000,
};

const SCRIPT_ADDRESS = vestingScriptAddress(0);

/** A vesting UTxO carrying DATUM inline, as `lock` produces it. */
function makeVestingUtxo(datum: VestingDatum = DATUM): UTxO {
  return {
    input: { txHash: "00".repeat(32), outputIndex: 0 },
    output: {
      address: SCRIPT_ADDRESS,
      amount: [
        { unit: "lovelace", quantity: "2000000" },
        { unit: POLICY + TOKEN, quantity: "1000" },
      ],
      plutusData: serializeData(vestingDatumToData(datum)),
    },
  } as UTxO;
}

type CapturedBuild = { parts: unknown; options: unknown };

/**
 * A contract whose builder is a stub that records the parts it is asked to
 * build instead of touching a provider. Proves the contract hands the builder
 * the right script, datum, redeemer and validity bound — without a network.
 */
function stubContract(
  network: "preprod" | "preview" | "mainnet" = "preprod",
): { contract: VestingContract; builds: CapturedBuild[] } {
  const contract = new VestingContract({
    // Pure derivation / validation does not touch these; cast for the offline test.
    provider: undefined as never,
    wallet: undefined as never,
    network,
  });
  const builds: CapturedBuild[] = [];
  const stubBuilder = {
    build: async (parts: unknown, options: unknown) => {
      builds.push({ parts, options });
      return { txHash: "ff".repeat(32) } as unknown as BuiltTx;
    },
  };
  (contract as unknown as { builder: unknown }).builder = stubBuilder;
  return { contract, builds };
}

/** Flatten the (possibly nested) parts arrays `claimParts`/`cancelParts` return. */
function flatParts(parts: unknown): Record<string, any>[] {
  if (Array.isArray(parts)) return parts.flatMap(flatParts);
  if (parts && typeof parts === "object") return [parts as Record<string, any>];
  return [];
}

function part(parts: unknown, kind: string): Record<string, any> | undefined {
  return flatParts(parts).find((p) => p.kind === kind);
}

const BASE_LOCK = {
  beneficiary: BENEFICIARY,
  locker: LOCKER,
  vesting: DATUM.vesting,
  startTime: 1000,
  endTime: 2000,
  recoveryTime: 3000,
};

describe("Vesting off-chain", () => {
  it.runIf(bundled)(
    "bundles the linear_vesting validator and it matches the SDK",
    () => {
      const code = getBundledVestingCode();
      expect(code.length).toBeGreaterThan(0);
      // The SDK's bundled validator is byte-identical to ours.
      expect(applyCborEncoding(code)).toBe(vestingScript().code);
      expect(resolveScriptHash(vestingScript().code, "V3")).toBe(
        "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
      );
    },
  );

  it.runIf(bundled)("derives the script address from the bundled blueprint", () => {
    const contract = new VestingContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preprod",
    });
    const scripts = contract.getScripts();
    expect(scripts.scriptHash).toBe(
      "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
    );
    expect(scripts.scriptAddress).toBe(vestingScriptAddress(0));
    expect(scripts.scriptAddress.startsWith("addr_test")).toBe(true);
    expect(scripts.networkId).toBe(0);

    const mainnet = new VestingContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "mainnet",
    });
    expect(mainnet.getScripts().scriptAddress).toBe(vestingScriptAddress(1));
    expect(mainnet.getScripts().scriptAddress.startsWith("addr1")).toBe(true);
    expect(getVestingScripts("preprod").scriptAddress).toBe(
      vestingScriptAddress(0),
    );
  });

  it("constructor rejects a blueprint that drifts from the SDK", () => {
    expect(
      () =>
        new VestingContract({
          provider: undefined as never,
          wallet: undefined as never,
          network: "preprod",
          blueprint: {
            validators: [
              {
                title: "linear_vesting.linear_vesting.spend",
                compiledCode: "00",
              },
            ],
          },
        }),
    ).toThrow(/Blueprint drift/);
  });

  it("datum encoding round-trips through CBOR", () => {
    const cbor = serializeData(vestingDatumToData(DATUM));
    expect(parseVestingDatum(cbor)).toEqual(DATUM);
    expect(parseVestingDatumFromUtxo(makeVestingUtxo())).toEqual(DATUM);
  });

  it("vestedAmount follows the on-chain schedule", () => {
    expect(vestedAmount(1000n, 1000, 2000, 999)).toBe(0n);
    expect(vestedAmount(1000n, 1000, 2000, 1000)).toBe(0n);
    expect(vestedAmount(1000n, 1000, 2000, 1500)).toBe(500n);
    // floor(3 * 1 / 2) = 1, never over-releases.
    expect(vestedAmount(3n, 0, 2, 1)).toBe(1n);
    expect(vestedAmount(1000n, 1000, 2000, 2000)).toBe(1000n);
    expect(vestedAmount(1000n, 1000, 2000, 9999)).toBe(1000n);
  });

  it("toCredential accepts hashes, addresses and credential objects", async () => {
    expect(toCredential(BENEFICIARY)).toEqual({ kind: "key", hash: BENEFICIARY });
    expect(toCredential({ kind: "script", hash: BENEFICIARY })).toEqual({
      kind: "script",
      hash: BENEFICIARY,
    });
    expect(toCredential(BENEFICIARY.toUpperCase())).toEqual({
      kind: "key",
      hash: BENEFICIARY,
    });

    // A real bech32 address contributes its payment credential.
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    const { pubKeyHash } = deserializeAddress(address);
    expect(toCredential(address)).toEqual({ kind: "key", hash: pubKeyHash });

    expect(() => toCredential("not-an-address")).toThrow(/Invalid credential/);
    expect(() => toCredential("aa".repeat(10))).toThrow(/Invalid credential/);
    expect(() =>
      toCredential({ kind: "key", hash: "zz" } as never),
    ).toThrow(/56 hex/);
  });

  it("lock rejects bad schedules before building", async () => {
    const { contract, builds } = stubContract();
    await expect(
      contract.lock({ ...BASE_LOCK, startTime: 2000, endTime: 2000 }),
    ).rejects.toThrow(/startTime < endTime < recoveryTime/);
    await expect(
      contract.lock({ ...BASE_LOCK, endTime: 3000, recoveryTime: 3000 }),
    ).rejects.toThrow(/startTime < endTime < recoveryTime/);
    await expect(
      contract.lock({ ...BASE_LOCK, startTime: 3000 }),
    ).rejects.toThrow(/startTime < endTime < recoveryTime/);
    expect(builds).toHaveLength(0);
  });

  it("lock rejects a negative total and duplicate assets", async () => {
    const { contract, builds } = stubContract();
    await expect(
      contract.lock({
        ...BASE_LOCK,
        vesting: [{ policyId: "", assetName: "", total: -1n }],
      }),
    ).rejects.toThrow(/negative total/);
    await expect(
      contract.lock({
        ...BASE_LOCK,
        vesting: [
          { policyId: POLICY, assetName: TOKEN, total: 1000n },
          { policyId: POLICY, assetName: TOKEN, total: 1000n },
        ],
      }),
    ).rejects.toThrow(/strictly ascending/);
    expect(builds).toHaveLength(0);
  });

  it("lock builds a lock output at the script address with the inline datum", async () => {
    const { contract, builds } = stubContract();
    const built = await contract.lock(BASE_LOCK);
    expect(built.txHash).toBe("ff".repeat(32));
    expect(builds).toHaveLength(1);

    const parts = flatParts(builds[0]!.parts);
    const out = part(builds[0]!.parts, "output");
    expect(out).toBeDefined();
    expect(out!.output.address).toBe(SCRIPT_ADDRESS);
    expect(out!.output.amount.coin).toBe("2000000");
    expect(out!.output.amount.multiasset[POLICY][TOKEN]).toBe("1000");
    // The inline datum decodes back to exactly the datum that was locked.
    expect(parseVestingDatum(out!.output.plutus_data.value.hex)).toEqual(DATUM);
    // A lock spends no script and mints nothing.
    expect(parts.some((p) => p.kind === "spend")).toBe(false);
    expect(parts.some((p) => p.kind === "mint")).toBe(false);
  });

  it("lock rejects unprotected surplus unless explicitly allowed", async () => {
    const { contract, builds } = stubContract();
    const surplus = {
      ...BASE_LOCK,
      value: [
        { unit: "lovelace", quantity: "2000000" },
        { unit: POLICY + TOKEN, quantity: "1000" },
        { unit: `${"dd".repeat(28)}5350414d`, quantity: "1" }, // "SPAM" token, unlisted
      ],
    };
    await expect(contract.lock(surplus)).rejects.toThrow(/exceeds the datum totals/);
    expect(builds).toHaveLength(0);

    await contract.lock({ ...surplus, allowUnprotectedValue: true });
    expect(builds).toHaveLength(1);
  });

  it("claim builds a partial claim with continuation, validity and signer", async () => {
    const { contract, builds } = stubContract();
    await contract.claim(makeVestingUtxo(), { now: 1500 });
    expect(builds).toHaveLength(1);

    const parts = builds[0]!.parts;
    const spend = part(parts, "spend");
    expect(spend).toBeDefined();
    expect(spend!.witness.type).toBe("plutus");
    expect(spend!.witness.script.version).toBe("V3");
    expect(spend!.witness.script.cbor).toBe(vestingScript().code);
    // Claim redeemer: Constr 0 [].
    expect(spend!.witness.redeemer.data.hex).toBe("d87980");
    expect(spend!.input.transaction_id).toBe("00".repeat(32));

    // Continuation: same address, same datum, remainder (1M ada floored to
    // the 1.5M min-UTxO, 500 VEST).
    const out = part(parts, "output");
    expect(out).toBeDefined();
    expect(out!.output.address).toBe(SCRIPT_ADDRESS);
    expect(out!.output.amount.coin).toBe("1500000");
    expect(out!.output.amount.multiasset[POLICY][TOKEN]).toBe("500");
    expect(parseVestingDatum(out!.output.plutus_data.value.hex)).toEqual(DATUM);

    // The beneficiary authorizes by signing.
    const guard = part(parts, "guard");
    expect(guard).toBeDefined();
    expect(guard!.credential).toEqual({ type: "KEY", value: BENEFICIARY });

    // The validity lower bound is the requested "now".
    expect(part(parts, "validity")).toEqual({ kind: "validity", from: 1500 });
  });

  it("claim builds a full claim with no continuation at endTime", async () => {
    const { contract, builds } = stubContract();
    await contract.claim(makeVestingUtxo(), { now: 2000 });
    expect(builds).toHaveLength(1);
    const parts = builds[0]!.parts;
    expect(part(parts, "output")).toBeUndefined();
    expect(part(parts, "spend")).toBeDefined();
    expect(part(parts, "validity")).toEqual({ kind: "validity", from: 2000 });
  });

  it("claim with partial=false before endTime throws", async () => {
    const { contract, builds } = stubContract();
    await expect(
      contract.claim(makeVestingUtxo(), { now: 1500, partial: false }),
    ).rejects.toThrow(/Full claim is only possible/);
    expect(builds).toHaveLength(0);
  });

  it("cancel before/at recoveryTime throws; after recovery it builds", async () => {
    const { contract, builds } = stubContract();
    await expect(
      contract.cancel(makeVestingUtxo(), { now: 2500 }),
    ).rejects.toThrow(/Cannot cancel yet/);
    await expect(
      contract.cancel(makeVestingUtxo(), { now: 3000 }),
    ).rejects.toThrow(/Cannot cancel yet/);
    expect(builds).toHaveLength(0);

    await contract.cancel(makeVestingUtxo(), { now: 3001 });
    expect(builds).toHaveLength(1);
    const parts = builds[0]!.parts;
    const spend = part(parts, "spend");
    expect(spend).toBeDefined();
    // Cancel redeemer: Constr 1 [].
    expect(spend!.witness.redeemer.data.hex).toBe("d87a80");
    expect(part(parts, "output")).toBeUndefined();
    expect(part(parts, "validity")).toEqual({ kind: "validity", from: 3001 });
    // The locker authorizes by signing.
    expect(part(parts, "guard")!.credential).toEqual({
      type: "KEY",
      value: LOCKER,
    });
  });

  it("parseVestingDatum rejects malformed data", () => {
    expect(() => parseVestingDatum("zz")).toThrow(/Invalid VestingDatum/);
    // Constr 0 with no fields — not a VestingDatum.
    expect(() => parseVestingDatum(serializeData(mConStr0([])))).toThrow(
      /6 fields/,
    );
  });

  it("getVestingUtxo finds the script output with an inline datum", async () => {
    const scriptNoDatum = {
      input: { txHash: "11".repeat(32), outputIndex: 0 },
      output: { address: SCRIPT_ADDRESS, amount: [{ unit: "lovelace", quantity: "1" }] },
    } as UTxO;
    const otherAddress = {
      input: { txHash: "22".repeat(32), outputIndex: 0 },
      output: {
        address: "addr_test1qz...",
        amount: [{ unit: "lovelace", quantity: "1" }],
        plutusData: serializeData(vestingDatumToData(DATUM)),
      },
    } as UTxO;
    const wanted = makeVestingUtxo();
    const contract = new VestingContract({
      provider: {
        fetchUTxOs: async () => [scriptNoDatum, otherAddress, wanted],
      } as never,
      wallet: undefined as never,
      network: "preprod",
    });
    await expect(contract.getVestingUtxo("00".repeat(32))).resolves.toBe(wanted);
  });
});
