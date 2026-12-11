import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  type KoiosSupportedNetworks,
  MeshWallet,
  NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { VestingContract } from "./contract.js";

// Node-only helpers: reading configuration from the environment and wiring up a
// provider + wallet. Importing this in a browser bundle would pull in `node:fs`
// (via dotenv); frontends import the package root ("." → ./contract), which
// already carries the bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// Koios network names Mesh expects, by our network name.
const koiosNetwork = (network: Network): KoiosSupportedNetworks =>
  network === "mainnet" ? "api" : network;

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam — this code never names the tool that wrote it:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • BLOCKFROST_API_KEY set → Blockfrost directly (project id; the network
//     is inferred from its prefix: preprod… / preview… / mainnet…).
//   • KOIOS_URL set → Koios at a custom base URL (no key needed).
//   • KOIOS_API_KEY set → Koios hosted API for the configured network.
//   • DEMETER_API_KEY set → Demeter's Blockfrost-compatible API (legacy).
export type ChainProvider = BlockfrostProvider | KoiosProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string }
  | { kind: "blockfrost-project"; projectId: string }
  | { kind: "koios"; network: KoiosSupportedNetworks; token: string }
  | { kind: "koios-url"; url: string };

export type VestingEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: VestingEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection details,
 * and the gitignored `.env.local` for secrets) without overriding anything
 * already set in `process.env`.
 *
 * Connecting to a local devnet (INDEXER_URL set): requires MNEMONIC.
 * Connecting to a public network: requires MNEMONIC plus one provider key —
 * BLOCKFROST_API_KEY, KOIOS_API_KEY (or KOIOS_URL), or DEMETER_API_KEY.
 * CARDANO_NETWORK is optional (preview | preprod | mainnet; default preview).
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL) wins over public providers.
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if ((process.env.BLOCKFROST_API_KEY ?? "").trim()) {
    provider = {
      kind: "blockfrost-project",
      projectId: process.env.BLOCKFROST_API_KEY!.trim(),
    };
  } else if ((process.env.KOIOS_URL ?? "").trim()) {
    provider = { kind: "koios-url", url: process.env.KOIOS_URL!.trim() };
  } else if ((process.env.KOIOS_API_KEY ?? "").trim()) {
    provider = {
      kind: "koios",
      network: koiosNetwork(network in NETWORK_IDS ? network : "preview"),
      token: process.env.KOIOS_API_KEY!.trim(),
    };
  } else if ((process.env.DEMETER_API_KEY ?? "").trim()) {
    provider = {
      kind: "blockfrost",
      url: demeterUrl(network in NETWORK_IDS ? network : "preview", process.env.DEMETER_API_KEY!.trim()),
    };
  } else {
    missing.push(
      "a provider key: BLOCKFROST_API_KEY, KOIOS_API_KEY (or KOIOS_URL), or DEMETER_API_KEY (or start a local devnet: INDEXER_URL)",
    );
    // Placeholder; loadEnv reports `missing`, so this is never used.
    provider = { kind: "blockfrost", url: "" };
  }

  // A signing wallet is needed in both modes.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  switch (config.kind) {
    case "yaci":
      // Two-arg form wires up the faucet/topup admin API when available.
      return config.adminUrl
        ? new YaciProvider(config.url, config.adminUrl)
        : new YaciProvider(config.url);
    case "blockfrost-project":
      // A project id selects Mesh's hosted-Blockfrost mode (network inferred
      // from the id's prefix).
      return new BlockfrostProvider(config.projectId);
    case "koios":
      return new KoiosProvider(config.network, config.token);
    case "koios-url": {
      // Mesh's KoiosProvider(url) always sends `Authorization: Bearer
      // undefined` when no token is given, which the public Koios API
      // rejects with 403. For a standard Koios host, use the network-name
      // constructor instead, which omits the header entirely (keyless).
      const standard = config.url.match(
        /^https:\/\/(preprod|preview|api)\.koios\.rest\/api\/v1\/?$/,
      );
      return standard
        ? new KoiosProvider(standard[1]!)
        : new KoiosProvider(config.url);
    }
    case "blockfrost":
      // A URL (not a project id) selects Mesh's custom-endpoint mode.
      return new BlockfrostProvider(config.url);
  }
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: VestingEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Wire up a provider (Yaci devnet or a public provider, per the environment),
 * a mnemonic-backed MeshWallet, and a VestingContract. The contract uses the
 * blueprint bundled at build time. The wallet is initialized and ready to use.
 * Backend convenience; a frontend passes its CIP-30 wallet API and constructs
 * VestingContract directly.
 */
export async function createVestingContractFromEnv(options: {
  env: VestingEnv;
}): Promise<{
  contract: VestingContract;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env } = options;
  // The wallet and the contract share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and each transaction's submit() clears that cache, so the next
  // build sees the UTxOs the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();

  const contract = new VestingContract({
    provider,
    network: await resolveNetwork(env, provider),
    wallet,
  });

  return { contract, wallet, provider };
}
/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on public providers (use a pre-funded
 * wallet there). Requires YACI_ADMIN_URL to have been published to ../.env by
 * the devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
