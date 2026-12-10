import {
  applyCborEncoding,
  type Asset,
  BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  assertValidBundle,
  cancelParts,
  claimParts,
  type Credential,
  lockParts,
  type ScriptAuthorizer,
  sortVestingBundle,
  vestedQuantity,
  vestingScript,
  vestingScriptAddress,
  type VestedAsset,
  type VestingDatum,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the linear vesting contract. This
// module has no Node-only dependencies (no `fs`), so it is safe to import in a
// browser frontend as well as a backend. The on-chain blueprint is bundled in
// at build time from ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs),
// and the transaction parts come from `@contracts-library/meshjs` — the
// upstream off-chain SDK for the same ContractsLibrary validator our on-chain
// code wraps (`contracts_library/vesting/linear`, package
// `contracts-library-aiken` v0.2.0).
//
// Why the SDK instead of hand-rolled Mesh builders: the SDK's bundled vesting
// validator is byte-identical to ours — `applyCborEncoding` of our blueprint's
// `linear_vesting.spend` compiled code equals the SDK's `vestingScript().code`
// (same script hash `22de5b9b…`), same datum/redeemer layout, same schedule
// math (`vestedQuantity` floors exactly like on-chain `vested_quantity`), and
// it already handles the sharp edges (min-ada floor on continuations,
// required-signer authorization for key credentials, withdraw-0 for script
// credentials, slot rounding of validity bounds). Re-implementing that here
// would only add drift risk. The constructor verifies the blueprint against
// the SDK on every construction, so a future validator change fails loudly
// instead of building transactions for the wrong script.

// Re-export the datum types and schedule helpers callers need, under this
// package's names, so consumers never import the SDK directly.
export type { Credential, ScriptAuthorizer, VestedAsset, VestingDatum } from "@contracts-library/meshjs";
export {
  assertValidBundle,
  requiredRemainder,
  sortVestingBundle,
  vestedQuantity,
  vestingDatumToData,
} from "@contracts-library/meshjs";

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

// Aiken prefixes validator titles with their module name, e.g.
// "linear_vesting.linear_vesting.spend". We match on the
// "<validator>.<purpose>" suffix so the lookup is independent of the module
// (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/**
 * The `linear_vesting` spend validator's compiled code from the bundled
 * blueprint. Throws if none was bundled — build the on-chain component and
 * run the off-chain `just build`, or pass `blueprint` to the contract
 * explicitly.
 */
export function getBundledVestingCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `blueprint` to VestingContract.",
    );
  }
  return findValidator(bundledBlueprint, "linear_vesting.spend");
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, KoiosProvider, YaciProvider, ...) is both.
 */
export type VestingProvider = IFetcher & ISubmitter;

/**
 * A credential identifying who may act: a key hash, a script hash, or a
 * bech32 address (its payment credential is used). Hashes are 56 hex chars
 * (28-byte blake2b-224).
 */
export type CredentialInput =
  | Credential
  | string;

/** A 28-byte hash as 56 hex characters. */
const HASH_56 = /^[0-9a-fA-F]{56}$/;

/**
 * Normalize a credential input to the SDK's `Credential` shape. A bech32
 * address contributes its payment credential (key or script); a 56-hex string
 * is a key hash; an object is validated as-is.
 */
export function toCredential(input: CredentialInput): Credential {
  if (typeof input === "string") {
    const s = input.trim();
    if (HASH_56.test(s)) return { kind: "key", hash: s.toLowerCase() };
    let address;
    try {
      address = deserializeAddress(s);
    } catch {
      throw new Error(
        `Invalid credential "${input}": expected a 56-hex key hash or a bech32 address.`,
      );
    }
    if (address.scriptHash) {
      return { kind: "script", hash: address.scriptHash.toLowerCase() };
    }
    if (address.pubKeyHash) {
      return { kind: "key", hash: address.pubKeyHash.toLowerCase() };
    }
    throw new Error(
      `Invalid credential "${input}": address has no payment credential.`,
    );
  }
  if (input.kind !== "key" && input.kind !== "script") {
    throw new Error(
      `Invalid credential: kind must be "key" or "script", got ${JSON.stringify(input)}.`,
    );
  }
  if (!HASH_56.test(input.hash)) {
    throw new Error(
      `Invalid credential hash "${input.hash}": expected 56 hex characters.`,
    );
  }
  return { kind: input.kind, hash: input.hash.toLowerCase() };
}

/** One asset in a vesting bundle, as accepted by `lock` (totals may be numbers). */
export type VestedAssetInput = {
  /** Policy id (hex), or "" for ada. */
  policyId: string;
  /** Asset name (hex), or "" for ada. */
  assetName: string;
  /** Original total quantity vested over the schedule. */
  total: bigint | number;
};

function normalizeAsset(a: VestedAssetInput): VestedAsset {
  const policyId = a.policyId.toLowerCase();
  const assetName = a.assetName.toLowerCase();
  for (const [name, value] of [
    ["policyId", policyId],
    ["assetName", assetName],
  ] as const) {
    if (!/^[0-9a-f]*$/.test(value) || value.length % 2 !== 0) {
      throw new Error(
        `Invalid vesting bundle: ${name} "${value}" is not even-length hex.`,
      );
    }
  }
  let total: bigint;
  try {
    total = typeof a.total === "bigint" ? a.total : BigInt(a.total);
  } catch {
    throw new Error(
      `Invalid vesting bundle: total "${String(a.total)}" is not an integer.`,
    );
  }
  if (total < 0n) {
    throw new Error(
      `Invalid vesting bundle: negative total ${total} for ${policyId || "ada"}${assetName ? `.${assetName}` : ""}.`,
    );
  }
  return { policyId, assetName, total };
}

// --- Datum decoding -----------------------------------------------------------
// `deserializeDatum` returns plain objects: Constr as
// `{ constructor: 0n, fields: [...] }`, integers as `{ int: 1000n }`, byte
// strings as `{ bytes: "…" }`, lists as `{ list: [...] }`. These helpers
// narrow them with clear errors instead of trusting the shape.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function asConStr(v: unknown, what: string): { constructor: bigint | number; fields: unknown[] } {
  if (
    !isRecord(v) ||
    !("constructor" in v) ||
    !Array.isArray((v as { fields?: unknown }).fields)
  ) {
    throw new Error(`Invalid VestingDatum: expected a constructor for ${what}.`);
  }
  return v as { constructor: bigint | number; fields: unknown[] };
}

function constrIndex(v: unknown, what: string): number {
  const c = asConStr(v, what);
  return typeof c.constructor === "bigint"
    ? Number(c.constructor)
    : c.constructor;
}

function asList(v: unknown, what: string): unknown[] {
  if (!isRecord(v) || !Array.isArray((v as { list?: unknown }).list)) {
    throw new Error(`Invalid VestingDatum: expected a list for ${what}.`);
  }
  return (v as { list: unknown[] }).list;
}

function asInt(v: unknown, what: string): bigint {
  if (!isRecord(v) || !("int" in v)) {
    throw new Error(`Invalid VestingDatum: expected an integer for ${what}.`);
  }
  const n = (v as { int: unknown }).int;
  if (typeof n === "bigint") return n;
  if (typeof n === "number" && Number.isInteger(n)) return BigInt(n);
  throw new Error(`Invalid VestingDatum: expected an integer for ${what}.`);
}

function asBytes(v: unknown, what: string): string {
  if (!isRecord(v) || typeof (v as { bytes?: unknown }).bytes !== "string") {
    throw new Error(`Invalid VestingDatum: expected bytes for ${what}.`);
  }
  return (v as { bytes: string }).bytes;
}

function parseCredential(v: unknown, what: string): Credential {
  const c = asConStr(v, what);
  const index = constrIndex(v, what);
  if (c.fields.length !== 1) {
    throw new Error(
      `Invalid VestingDatum: ${what} must have exactly 1 field, got ${c.fields.length}.`,
    );
  }
  const hash = asBytes(c.fields[0], `${what} hash`).toLowerCase();
  if (index === 0) return { kind: "key", hash };
  if (index === 1) return { kind: "script", hash };
  throw new Error(
    `Invalid VestingDatum: ${what} has unknown constructor ${index}.`,
  );
}

/**
 * Decode a `VestingDatum` from its CBOR hex (the inline datum of a vesting
 * UTxO). Throws a descriptive error when the bytes are not a well-formed
 * datum — e.g. a datum-hash-only UTxO was passed by mistake.
 */
export function parseVestingDatum(datumCbor: string): VestingDatum {
  let data: unknown;
  try {
    data = deserializeDatum<Data>(datumCbor);
  } catch (err) {
    throw new Error(
      `Invalid VestingDatum: datum is not valid Plutus data (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  const root = asConStr(data, "datum");
  if (constrIndex(data, "datum") !== 0 || root.fields.length !== 6) {
    throw new Error(
      "Invalid VestingDatum: expected Constr 0 with 6 fields " +
        "(beneficiary, locker, vesting, start_time, end_time, recovery_time).",
    );
  }
  const [beneficiary, locker, vestingRaw, startRaw, endRaw, recoveryRaw] =
    root.fields;
  const vesting = asList(vestingRaw, "vesting").map((entry, i) => {
    const a = asConStr(entry, `vesting[${i}]`);
    if (constrIndex(entry, `vesting[${i}]`) !== 0 || a.fields.length !== 3) {
      throw new Error(
        `Invalid VestingDatum: vesting[${i}] must be Constr 0 with 3 fields (policy, name, total).`,
      );
    }
    return {
      policyId: asBytes(a.fields[0], `vesting[${i}].policy`).toLowerCase(),
      assetName: asBytes(a.fields[1], `vesting[${i}].name`).toLowerCase(),
      total: asInt(a.fields[2], `vesting[${i}].total`),
    };
  });
  return {
    beneficiary: parseCredential(beneficiary, "beneficiary"),
    locker: parseCredential(locker, "locker"),
    vesting,
    startTime: Number(asInt(startRaw, "start_time")),
    endTime: Number(asInt(endRaw, "end_time")),
    recoveryTime: Number(asInt(recoveryRaw, "recovery_time")),
  };
}

/**
 * Decode the inline datum of a vesting UTxO. Throws when the UTxO carries no
 * inline datum — the validator rejects datum-hash inputs (spec C2).
 */
export function parseVestingDatumFromUtxo(utxo: UTxO): VestingDatum {
  const cbor = utxo.output.plutusData;
  if (typeof cbor !== "string" || cbor.length === 0) {
    throw new Error(
      "Vesting UTxO carries no inline datum (datum hash only). " +
        "The linear vesting validator requires an inline datum.",
    );
  }
  return parseVestingDatum(cbor);
}

/**
 * Quantity of an asset vested by `now`, mirroring on-chain
 * `vested_quantity` (spec §3): 0 at or before `start`, `total` at or after
 * `end`, otherwise `floor(total * (now - start) / (end - start))`. All times
 * are POSIX milliseconds. Caller guarantees `start < end`.
 */
export const vestedAmount = vestedQuantity;

/** Quantity that must stay locked at `now`: `total - vested(now)`. */
export function remainingAmount(
  total: bigint,
  start: number,
  end: number,
  now: number,
): bigint {
  return total - vestedQuantity(total, start, end, now);
}

/**
 * The parameter-free scripts and derived identifiers for the vesting
 * validator. One script address serves every instance; instances are
 * distinguished by their datum.
 */
export type VestingScripts = {
  /** Double-CBOR-encoded script, as Mesh expects it. */
  vestingScript: string;
  /** Blake2b-224 hash of the validator. */
  scriptHash: string;
  /** Bech32 script address for the network. */
  scriptAddress: string;
  /** Network id the address was derived for (0 = testnet, 1 = mainnet). */
  networkId: 0 | 1;
};

/** Derive the vesting scripts for a network, without a wallet or provider. */
export function getVestingScripts(network: NetworkInput): VestingScripts {
  const networkId = networkConfig(network).networkId;
  const code = vestingScript().code;
  return {
    vestingScript: code,
    scriptHash: resolveScriptHash(code, LANGUAGE_VERSION),
    scriptAddress: vestingScriptAddress(networkId),
    networkId,
  };
}

/**
 * Input to `VestingContract.lock`. The bundle is sorted into the ascending
 * order the validator requires; `value` defaults to the bundle itself (ada
 * floored to the min-UTxO, see `minUtxoLovelace`).
 */
export type LockInput = {
  beneficiary: CredentialInput;
  locker: CredentialInput;
  vesting: VestedAssetInput[];
  /** POSIX ms the schedule starts. */
  startTime: number;
  /** POSIX ms the schedule ends (fully vested). */
  endTime: number;
  /** POSIX ms after which the locker may cancel. Must be > endTime. */
  recoveryTime: number;
  /**
   * Exact assets to lock, as Mesh `Asset`s (`lovelace` or policy id +
   * asset-name hex). Defaults to the datum bundle with ada floored to
   * `minUtxoLovelace`. A shortfall of any listed asset, or value above the
   * scheduled totals, is rejected unless `allowUnprotectedValue` is set —
   * surplus is not schedule-protected and the beneficiary could sweep it on
   * the first claim.
   */
  value?: Asset[];
  /** Opt in to locking value beyond the scheduled totals (see `value`). */
  allowUnprotectedValue?: boolean;
  /** Ada floor for the lock output, in lovelace. Default 1_500_000. */
  minUtxoLovelace?: bigint;
};

export type ClaimOptions = {
  /**
   * POSIX ms used as the validity lower bound — the on-chain "now" the
   * vested amount is computed at. Defaults to `Date.now()`.
   */
  now?: number;
  /**
   * When true (default), claim the vested portion and return the remainder
   * to the script in a continuation output with the same datum. When false,
   * claim everything and close the position — only valid once
   * `now >= endTime`, otherwise it throws. At or after `endTime` a partial
   * claim is already a full claim (no continuation is built).
   */
  partial?: boolean;
  /**
   * Required only when the datum's beneficiary is a **script** credential:
   * how to invoke its approving script (withdraw-0). Ignored for key
   * beneficiaries, who authorize by signing.
   */
  beneficiaryAuthorizer?: ScriptAuthorizer;
  /** Ada floor for the continuation output, in lovelace. Default 1_500_000. */
  minUtxoLovelace?: bigint;
};

export type CancelOptions = {
  /**
   * POSIX ms used as the validity lower bound. Defaults to `Date.now()`.
   * Must be strictly greater than the datum's `recoveryTime`.
   */
  now?: number;
  /**
   * Required only when the datum's locker is a **script** credential: how to
   * invoke its approving script (withdraw-0). Ignored for key lockers.
   */
  lockerAuthorizer?: ScriptAuthorizer;
};

export type VestingContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: VestingProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend).
   */
  wallet: TxWallet;
  /**
   * Blueprint to verify the SDK's bundled validator against. Defaults to the
   * blueprint bundled at build time; `null` skips verification (the SDK
   * bundles the same validator — its hash was pinned when this package was
   * built — so transactions still target the right script).
   */
  blueprint?: Blueprint | null;
};

export class VestingContract {
  private readonly provider: VestingProvider;
  private readonly wallet: TxWallet;
  private readonly network: NetworkInput;
  private readonly builder: TxBuilder;

  constructor(input: VestingContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.network = input.network;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });

    // The blueprint is the on-chain → off-chain contract: the validator it
    // carries must be the one the SDK builds transactions for. A mismatch
    // fails here, at construction, instead of producing transactions the
    // deployed script rejects.
    const blueprint = input.blueprint ?? bundledBlueprint;
    if (blueprint !== null) {
      const code = findValidator(blueprint, "linear_vesting.spend");
      if (applyCborEncoding(code) !== vestingScript().code) {
        throw new Error(
          "Blueprint drift: ../blueprint/plutus.json validator " +
            "linear_vesting.spend does not match the @contracts-library/meshjs " +
            "vesting validator. Rebuild the on-chain component " +
            "(just -f ../on-chain/Justfile build) or upgrade " +
            "@contracts-library/meshjs to the matching release.",
        );
      }
    }
  }

  /**
   * The parameter-free vesting scripts for this contract's network. Pure: no
   * wallet or network access, so it is safe to call from a frontend to
   * display the script address.
   */
  getScripts(): VestingScripts {
    return getVestingScripts(this.network);
  }

  /**
   * Build a transaction that locks a vesting bundle at the script address
   * with an inline `VestingDatum`. Returns the built, UNSIGNED transaction:
   * `await built.sign()` then `await built.submit()` (the wallet signs), or
   * hand `built.tx` to your own signer.
   *
   * Validates up front (before touching the builder): the schedule
   * `startTime < endTime < recoveryTime`, every total `>= 0`, the bundle
   * strictly ascending by `(policyId, assetName)` (sorted automatically),
   * and the locked value covering the datum totals with no unprotected
   * surplus unless `allowUnprotectedValue` is set.
   */
  lock = async (input: LockInput): Promise<BuiltTx> => {
    const beneficiary = toCredential(input.beneficiary);
    const locker = toCredential(input.locker);
    const vesting = sortVestingBundle(input.vesting.map(normalizeAsset));
    const { startTime, endTime, recoveryTime } = input;
    if (
      ![startTime, endTime, recoveryTime].every(
        (t) => typeof t === "number" && Number.isFinite(t),
      )
    ) {
      throw new Error(
        "Invalid schedule: startTime, endTime and recoveryTime must be finite POSIX ms numbers.",
      );
    }
    if (!(startTime < endTime && endTime < recoveryTime)) {
      throw new Error(
        `Invalid schedule: require startTime < endTime < recoveryTime (got ${startTime} < ${endTime} < ${recoveryTime}).`,
      );
    }
    // Totals >= 0 and strictly ascending (the sort above already ordered them).
    assertValidBundle(vesting);
    const datum: VestingDatum = {
      beneficiary,
      locker,
      vesting,
      startTime,
      endTime,
      recoveryTime,
    };
    const { networkId } = this.getScripts();

    return this.builder.build(
      lockParts({
        datum,
        lockAssets: input.value,
        allowUnprotectedValue: input.allowUnprotectedValue,
        networkId,
        minUtxoLovelace: input.minUtxoLovelace,
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that claims the vested portion of a vesting UTxO
   * (`Claim` redeemer). The validity lower bound is `now` (default: the
   * current time); the vested amount is computed at that bound. Before
   * `endTime` the unvested remainder returns to the script in a continuation
   * output with the datum reproduced byte-for-byte; at or after `endTime`
   * there is no continuation and the whole bundle is released. The claimed
   * assets go to the payer's change address. Returns the built, UNSIGNED
   * transaction, as `lock` does.
   */
  claim = async (
    vestingUtxo: UTxO,
    options: ClaimOptions = {},
  ): Promise<BuiltTx> => {
    const datum = parseVestingDatumFromUtxo(vestingUtxo);
    const { scriptAddress } = this.getScripts();
    if (vestingUtxo.output.address !== scriptAddress) {
      throw new Error(
        `Vesting UTxO is not at the vesting script address ${scriptAddress}.`,
      );
    }
    const now = options.now ?? Date.now();
    if (typeof now !== "number" || !Number.isFinite(now)) {
      throw new Error("Invalid claim time: now must be a finite POSIX ms number.");
    }
    if (options.partial === false && now < datum.endTime) {
      throw new Error(
        `Full claim is only possible once now >= endTime (${datum.endTime}); now is ${now}. ` +
          "Use a partial claim instead.",
      );
    }
    return this.builder.build(
      claimParts({
        vestingUtxo,
        datum,
        validFrom: now,
        authorizer: options.beneficiaryAuthorizer,
        minUtxoLovelace: options.minUtxoLovelace,
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that recovers the remainder of a vesting UTxO
   * (`Cancel` redeemer) to the payer. Only the locker may cancel, and only
   * strictly after `recoveryTime` — the validity lower bound is `now`
   * (default: the current time), which must be `> recoveryTime`. No
   * continuation output. Returns the built, UNSIGNED transaction, as `lock`
   * does.
   */
  cancel = async (
    vestingUtxo: UTxO,
    options: CancelOptions = {},
  ): Promise<BuiltTx> => {
    const datum = parseVestingDatumFromUtxo(vestingUtxo);
    const { scriptAddress } = this.getScripts();
    if (vestingUtxo.output.address !== scriptAddress) {
      throw new Error(
        `Vesting UTxO is not at the vesting script address ${scriptAddress}.`,
      );
    }
    const now = options.now ?? Date.now();
    if (typeof now !== "number" || !Number.isFinite(now)) {
      throw new Error("Invalid cancel time: now must be a finite POSIX ms number.");
    }
    if (now <= datum.recoveryTime) {
      throw new Error(
        `Cannot cancel yet: recoveryTime is ${datum.recoveryTime} but now is ${now}. ` +
          "The locker may cancel only strictly after recoveryTime.",
      );
    }
    return this.builder.build(
      cancelParts({
        vestingUtxo,
        datum,
        validFrom: now,
        authorizer: options.lockerAuthorizer,
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Find the vesting UTxO produced by a `lock` transaction: the output at
   * the script address carrying an inline datum.
   */
  getVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const { scriptAddress } = this.getScripts();
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find(
      (u) =>
        u.output.address === scriptAddress &&
        u.output.plutusData !== undefined,
    );
  };
}
