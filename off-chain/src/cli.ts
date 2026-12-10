import {
  applyCborEncoding,
  resolveScriptHash,
} from "@meshsdk/core";

import {
  getBundledVestingCode,
  getVestingScripts,
  hasBundledBlueprint,
  parseVestingDatumFromUtxo,
  vestedAmount,
  type VestingDatum,
} from "./contract.js";
import {
  createVestingContractFromEnv,
  loadEnv,
  topupOnDevnet,
  type Network,
} from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the lock / claim /
// cancel commands. It submits real transactions when the blueprint is bundled
// and the required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before this
// runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                                     # status
//   npx tsx src/cli.ts address [--network preprod]
//   npx tsx src/cli.ts lock --start <ms|ISO> --end <ms|ISO> --recovery <ms|ISO> --ada <lovelace> [--asset <unit:qty>...] [--beneficiary <addr>] [--locker <addr>]
//   npx tsx src/cli.ts claim <lockTxHash> [--now <ms|ISO>] [--full]
//   npx tsx src/cli.ts cancel <lockTxHash> [--now <ms|ISO>]
//
// Times accept POSIX milliseconds or an ISO date (e.g. 2026-12-14T00:00:00Z).

function parseFlags(args: string[]): {
  positionals: string[];
  flags: Map<string, string | true>;
  multi: Map<string, string[]>;
} {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const multi = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = arg.slice(2, eq === -1 ? undefined : eq);
      const value =
        eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (value === undefined) {
        flags.set(key, true);
      } else if (flags.has(key) || multi.has(key)) {
        const list = multi.get(key) ?? [flags.get(key) as string];
        list.push(value);
        multi.set(key, list);
        flags.delete(key);
      } else {
        flags.set(key, value);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, multi };
}

function flag(
  flags: Map<string, string | true>,
  name: string,
): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function flagValues(
  flags: Map<string, string | true>,
  multi: Map<string, string[]>,
  name: string,
): string[] {
  const list = multi.get(name);
  if (list) return list;
  const single = flag(flags, name);
  return single === undefined ? [] : [single];
}

/** POSIX ms from a flag value: plain milliseconds or an ISO date. */
function parseTime(value: string, name: string): number {
  if (/^-?\d+$/.test(value)) return Number(value);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(
      `Invalid ${name} "${value}": expected POSIX milliseconds or an ISO date.`,
    );
  }
  return ms;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function formatAssets(
  assets: { policyId: string; assetName: string; total: bigint }[],
): string {
  return assets
    .map((a) => {
      const unit =
        a.policyId === "" ? "ada" : `${a.policyId}.${a.assetName || "(empty name)"}`;
      return `    - ${unit}: ${a.total.toString()}`;
    })
    .join("\n");
}

function printDatum(datum: VestingDatum): void {
  console.log("Vesting datum:");
  console.log(
    `  beneficiary: ${datum.beneficiary.kind} ${datum.beneficiary.hash}`,
  );
  console.log(`  locker:      ${datum.locker.kind} ${datum.locker.hash}`);
  console.log("  vesting:");
  console.log(formatAssets(datum.vesting));
  console.log(`  start:       ${iso(datum.startTime)} (${datum.startTime})`);
  console.log(`  end:         ${iso(datum.endTime)} (${datum.endTime})`);
  console.log(
    `  recovery:    ${iso(datum.recoveryTime)} (${datum.recoveryTime})`,
  );
}

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const code = getBundledVestingCode();
  const hash = resolveScriptHash(applyCborEncoding(code), "V3");
  console.log("Bundled on-chain blueprint:");
  console.log(`  linear_vesting (spend): ${code.length} hex chars`);
  console.log(`  validator hash:         ${hash}`);
  console.log("  script address:");
  for (const network of ["preview", "preprod", "mainnet"] as const) {
    console.log(`    ${network.padEnd(8)} ${getVestingScripts(network).scriptAddress}`);
  }
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log(`Environment ready (network: ${env.env.network}).`);
    console.log("Run a transaction:");
    console.log(
      "  npx tsx src/cli.ts lock --start <ms|ISO> --end <ms|ISO> --recovery <ms|ISO> --ada <lovelace>",
    );
    console.log("  npx tsx src/cli.ts claim <lockTxHash>");
    console.log("  npx tsx src/cli.ts cancel <lockTxHash>");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

function requireNetwork(args: string[]): Network {
  const { flags } = parseFlags(args);
  const network = flag(flags, "network") ?? "preprod";
  if (network !== "preview" && network !== "preprod" && network !== "mainnet") {
    throw new Error(
      `Invalid --network "${network}": expected preview, preprod or mainnet.`,
    );
  }
  return network;
}

async function lock(args: string[]): Promise<void> {
  const { flags, multi } = parseFlags(args);
  const startRaw = flag(flags, "start");
  const endRaw = flag(flags, "end");
  const recoveryRaw = flag(flags, "recovery");
  if (!startRaw || !endRaw || !recoveryRaw) {
    throw new Error(
      "usage: lock --start <ms|ISO> --end <ms|ISO> --recovery <ms|ISO> " +
        "--ada <lovelace> [--asset <unit:qty>...] [--beneficiary <addr>] [--locker <addr>]",
    );
  }
  const startTime = parseTime(startRaw, "--start");
  const endTime = parseTime(endRaw, "--end");
  const recoveryTime = parseTime(recoveryRaw, "--recovery");

  // Bundle: ada from --ada plus repeatable --asset <unit:quantity> entries.
  // Lovelace entries merge into the ada total.
  let ada = 0n;
  const adaRaw = flag(flags, "ada");
  if (adaRaw !== undefined) ada = BigInt(adaRaw);
  const vesting: { policyId: string; assetName: string; total: bigint }[] = [];
  for (const entry of flagValues(flags, multi, "asset")) {
    const sep = entry.lastIndexOf(":");
    if (sep <= 0) {
      throw new Error(
        `Invalid --asset "${entry}": expected <unit>:<quantity>, e.g. <policyId><assetName>:1000.`,
      );
    }
    const unit = entry.slice(0, sep);
    const qty = BigInt(entry.slice(sep + 1));
    if (unit === "lovelace") {
      ada += qty;
    } else {
      if (unit.length < 56 || !/^[0-9a-fA-F]+$/.test(unit)) {
        throw new Error(
          `Invalid --asset "${entry}": unit must be a policy id + asset name in hex (56+ chars).`,
        );
      }
      vesting.push({
        policyId: unit.slice(0, 56),
        assetName: unit.slice(56),
        total: qty,
      });
    }
  }
  if (ada > 0n) {
    vesting.unshift({ policyId: "", assetName: "", total: ada });
  }
  if (vesting.length === 0) {
    throw new Error(
      "Nothing to lock: pass --ada <lovelace> and/or --asset <unit:qty>.",
    );
  }

  const env = requireEnv();
  const { contract, wallet, provider } = await createVestingContractFromEnv({ env });
  const changeAddress = await wallet.getChangeAddress();

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on public providers.
  const topped = await topupOnDevnet(provider, changeAddress, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${changeAddress.slice(0, 20)}… from the devnet faucet.`);

  const beneficiary = flag(flags, "beneficiary") ?? changeAddress;
  const locker = flag(flags, "locker") ?? changeAddress;
  const allowUnprotectedValue = flags.has("allow-unprotected");
  const minUtxoRaw = flag(flags, "min-utxo");
  const minUtxoLovelace =
    minUtxoRaw === undefined ? undefined : BigInt(minUtxoRaw);

  const built = await contract.lock({
    beneficiary,
    locker,
    vesting,
    startTime,
    endTime,
    recoveryTime,
    allowUnprotectedValue,
    minUtxoLovelace,
  });
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;
  const { scriptAddress } = contract.getScripts();

  console.log("Vesting locked.");
  console.log(`  tx:             ${txHash}`);
  console.log(`  script address: ${scriptAddress}`);
  console.log(`  beneficiary:    ${beneficiary}`);
  console.log(`  locker:         ${locker}`);
  console.log(`  start:          ${iso(startTime)}`);
  console.log(`  end:            ${iso(endTime)}`);
  console.log(`  recovery:       ${iso(recoveryTime)}`);
  console.log("Once it is confirmed on chain, claim it with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
  console.log("Or cancel it after recovery with:");
  console.log(`  npx tsx src/cli.ts cancel ${txHash}`);
}

async function claim(args: string[]): Promise<void> {
  const { positionals, flags } = parseFlags(args);
  const lockTxHash = positionals[0];
  if (!lockTxHash) {
    throw new Error("usage: claim <lockTxHash> [--now <ms|ISO>] [--full]");
  }
  const env = requireEnv();
  const { contract } = await createVestingContractFromEnv({ env });

  const vestingUtxo = await contract.getVestingUtxo(lockTxHash);
  if (vestingUtxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum at the script address) found in tx ${lockTxHash}.`,
    );
  }
  const datum = parseVestingDatumFromUtxo(vestingUtxo);
  const nowRaw = flag(flags, "now");
  const now = nowRaw === undefined ? Date.now() : parseTime(nowRaw, "--now");
  const full = flags.has("full");

  printDatum(datum);
  console.log(`Claiming at now = ${iso(now)} (${now}):`);
  for (const a of datum.vesting) {
    const vested = vestedAmount(a.total, datum.startTime, datum.endTime, now);
    const unit = a.policyId === "" ? "ada" : `${a.policyId}.${a.assetName}`;
    console.log(
      `  ${unit}: vested ${vested} / total ${a.total} (remainder ${a.total - vested})`,
    );
  }
  if (now >= datum.endTime) {
    console.log("Fully vested: no continuation output will be created.");
  }

  const built = await contract.claim(vestingUtxo, { now, partial: !full });
  await built.sign();
  await built.submit();
  const { txHash } = built;

  console.log("Claim submitted.");
  console.log(`  tx: ${txHash}`);
  if (now < datum.endTime) {
    console.log("The remainder stays locked; the next claim spends the new UTxO:");
    console.log(`  npx tsx src/cli.ts claim ${txHash}`);
  }
}

async function cancel(args: string[]): Promise<void> {
  const { positionals, flags } = parseFlags(args);
  const lockTxHash = positionals[0];
  if (!lockTxHash) {
    throw new Error("usage: cancel <lockTxHash> [--now <ms|ISO>]");
  }
  const env = requireEnv();
  const { contract } = await createVestingContractFromEnv({ env });

  const vestingUtxo = await contract.getVestingUtxo(lockTxHash);
  if (vestingUtxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum at the script address) found in tx ${lockTxHash}.`,
    );
  }
  const datum = parseVestingDatumFromUtxo(vestingUtxo);
  const nowRaw = flag(flags, "now");
  const now = nowRaw === undefined ? Date.now() : parseTime(nowRaw, "--now");

  printDatum(datum);
  console.log(`Cancelling at now = ${iso(now)} (${now}).`);

  const built = await contract.cancel(vestingUtxo, { now });
  await built.sign();
  await built.submit();
  const { txHash } = built;

  console.log("Cancel submitted; the remainder returns to the locker.");
  console.log(`  tx: ${txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "address": {
      const network = requireNetwork(args);
      const scripts = getVestingScripts(network);
      console.log(`Vesting script address (${network}):`);
      console.log(`  ${scripts.scriptAddress}`);
      console.log(`  script hash: ${scripts.scriptHash}`);
      break;
    }
    case "lock":
      await lock(args);
      break;
    case "claim":
      await claim(args);
      break;
    case "cancel":
      await cancel(args);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | address | lock | claim | cancel`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
