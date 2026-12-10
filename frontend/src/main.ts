// cardano-vesting frontend — minimal preprod dApp (Vite + vanilla TypeScript).
//
// Wiring: the chain provider is Koios (preprod) by default — no API key — or
// Blockfrost when VITE_BLOCKFROST_API_KEY is set (see .env.example). The
// wallet is a CIP-30 browser wallet (Eternl / Lace / Nami, …) via MeshJS
// BrowserWallet. All transactions are built by VestingContract from the
// off-chain package (imported, never copied) and signed + submitted by the
// connected wallet. Network: preprod.
import {
  BlockfrostProvider,
  BrowserWallet,
  deserializeAddress,
  KoiosProvider,
  type IFetcher,
  type ISubmitter,
  type UTxO,
} from "@meshsdk/core";
import {
  getVestingScripts,
  parseVestingDatumFromUtxo,
  vestedQuantity,
  VestingContract,
  type VestingDatum,
} from "cardano-vesting-off-chain";

const NETWORK = "preprod" as const;
const LOVELACE_PER_ADA = 1_000_000n;
const EXPLORER_TX = "https://preprod.cardanoscan.io/transaction/";

type Provider = IFetcher & ISubmitter;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

// --- Provider ---------------------------------------------------------------

function createProvider(): { provider: Provider; label: string } {
  const blockfrostKey = (import.meta.env.VITE_BLOCKFROST_API_KEY as string | undefined ?? "").trim();
  if (blockfrostKey) {
    return {
      provider: new BlockfrostProvider(blockfrostKey),
      label: "Blockfrost (preprod)",
    };
  }
  return { provider: new KoiosProvider(NETWORK), label: "Koios (preprod)" };
}

const { provider, label: providerLabel } = createProvider();
const { scriptAddress, scriptHash } = getVestingScripts(NETWORK);

// --- State ------------------------------------------------------------------

let wallet: BrowserWallet | null = null;
let walletAddress = "";
let walletPkh = "";
let contract: VestingContract | null = null;

// --- Small helpers ----------------------------------------------------------

function fmtAda(lovelace: bigint): string {
  const whole = lovelace / LOVELACE_PER_ADA;
  const frac = lovelace % LOVELACE_PER_ADA;
  return `${whole}.${frac.toString().padStart(6, "0").replace(/0+$/, "") || "0"}`;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c] ?? c);
}

function log(message: string, kind: "info" | "ok" | "error" = "info"): void {
  const logEl = $("log");
  const p = document.createElement("p");
  p.className = kind === "info" ? "" : kind;
  p.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  logEl.prepend(p);
}

function txLink(txHash: string): string {
  return `${EXPLORER_TX}${txHash}`;
}

function showTxStatus(el: HTMLElement, txHash: string, what: string): void {
  el.innerHTML = "";
  el.append(document.createTextNode(`${what} submitted: `));
  const a = document.createElement("a");
  a.href = txLink(txHash);
  a.target = "_blank";
  a.rel = "noreferrer";
  a.textContent = txHash;
  el.append(a);
  log(`${what} tx: ${txHash}`, "ok");
}

// --- Wallet -----------------------------------------------------------------

async function detectWallets(): Promise<void> {
  const listEl = $("walletList");
  listEl.innerHTML = "";
  let available: Awaited<ReturnType<typeof BrowserWallet.getAvailableWallets>> = [];
  try {
    available = await BrowserWallet.getAvailableWallets();
  } catch (err) {
    console.error(err);
  }
  if (available.length === 0) {
    listEl.innerHTML =
      "<p class=\"muted\">No CIP-30 wallet detected in this browser. " +
      "Install one — e.g. <a href=\"https://eternl.io\" target=\"_blank\" rel=\"noreferrer\">Eternl</a>, " +
      "<a href=\"https://www.lace.io\" target=\"_blank\" rel=\"noreferrer\">Lace</a> or " +
      "<a href=\"https://namiwallet.io\" target=\"_blank\" rel=\"noreferrer\">Nami</a> — " +
      "switch it to the <strong>preprod</strong> network, fund it with preprod tADA, then reload this page.</p>";
    return;
  }
  for (const w of available) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "secondary";
    if (w.icon) {
      const img = document.createElement("img");
      img.src = w.icon;
      img.alt = "";
      btn.append(img);
    }
    btn.append(document.createTextNode(`Connect ${w.name}`));
    btn.addEventListener("click", () => void connectWallet(w.id, w.name));
    listEl.append(btn);
  }
}

async function connectWallet(id: string, name: string): Promise<void> {
  const statusEl = $("walletStatus");
  try {
    statusEl.textContent = `Connecting to ${name}…`;
    const w = await BrowserWallet.enable(id);
    const address = await w.getChangeAddress();
    const networkId = await w.getNetworkId();
    if (networkId !== 0) {
      throw new Error(
        `Wallet is on network id ${networkId} — switch it to preprod (testnet, id 0) and reconnect.`,
      );
    }
    const { pubKeyHash } = deserializeAddress(address);
    if (!pubKeyHash) throw new Error("Connected address has no payment key hash.");

    wallet = w;
    walletAddress = address;
    walletPkh = pubKeyHash.toLowerCase();
    contract = new VestingContract({ provider, network: NETWORK, wallet });

    $("walletAddress").textContent = address;
    $("walletInfo").hidden = false;
    $("disconnectBtn").hidden = false;
    $("walletList").innerHTML = "";
    statusEl.textContent = `Connected: ${name}`;
    try {
      const lovelace = await w.getLovelace();
      $("walletBalance").textContent = `${fmtAda(BigInt(lovelace))} ADA`;
    } catch {
      $("walletBalance").textContent = "—";
    }
    // Default the lock form's beneficiary to your own address.
    const beneficiaryInput = $("beneficiary") as HTMLInputElement;
    if (!beneficiaryInput.value) beneficiaryInput.value = address;
    $("lockStatus").textContent = "Ready — fill in the form and lock.";
    log(`Connected ${name} (${address.slice(0, 20)}…)`, "ok");
    await refreshPositions();
  } catch (err) {
    wallet = null;
    contract = null;
    statusEl.textContent = `Connection failed: ${err instanceof Error ? err.message : String(err)}`;
    log(`Wallet connection failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    await detectWallets();
  }
}

function disconnectWallet(): void {
  wallet = null;
  walletAddress = "";
  walletPkh = "";
  contract = null;
  $("walletInfo").hidden = true;
  $("disconnectBtn").hidden = true;
  $("walletStatus").textContent = "Not connected.";
  $("lockStatus").textContent = "Connect a wallet first — you lock as the locker.";
  log("Wallet disconnected.");
  void detectWallets();
  void refreshPositions();
}

// --- Lock -------------------------------------------------------------------

function defaultSchedule(): void {
  const toLocal = (ms: number): string => {
    const d = new Date(ms);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const now = Date.now();
  ( $("startTime") as HTMLInputElement).value = toLocal(now + 60 * 60 * 1000);
  ( $("endTime") as HTMLInputElement).value = toLocal(now + 30 * 24 * 60 * 60 * 1000);
  ( $("recoveryTime") as HTMLInputElement).value = toLocal(now + 37 * 24 * 60 * 60 * 1000);
}

async function onLock(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const statusEl = $("lockStatus");
  if (!wallet || !contract) {
    statusEl.textContent = "Connect a wallet first.";
    return;
  }
  const beneficiary = ($("beneficiary") as HTMLInputElement).value.trim();
  const amountAda = Number(($("amountAda") as HTMLInputElement).value);
  const startTime = new Date(($("startTime") as HTMLInputElement).value).getTime();
  const endTime = new Date(($("endTime") as HTMLInputElement).value).getTime();
  const recoveryTime = new Date(($("recoveryTime") as HTMLInputElement).value).getTime();
  const lockBtn = $("lockBtn") as HTMLButtonElement;

  if (!beneficiary || !Number.isFinite(amountAda) || amountAda < 2) {
    statusEl.textContent = "Enter a beneficiary address and at least 2 ADA.";
    return;
  }
  if (![startTime, endTime, recoveryTime].every(Number.isFinite)) {
    statusEl.textContent = "All three dates must be set.";
    return;
  }

  lockBtn.disabled = true;
  statusEl.textContent = "Building lock transaction — approve it in your wallet…";
  try {
    const total = BigInt(Math.round(amountAda * 1_000_000));
    const built = await contract.lock({
      beneficiary,
      locker: walletAddress,
      vesting: [{ policyId: "", assetName: "", total }],
      startTime,
      endTime,
      recoveryTime,
    });
    await built.sign();
    await built.submit();
    showTxStatus(statusEl, built.txHash, "Lock");
    await refreshPositions();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    statusEl.textContent = `Lock failed: ${msg}`;
    log(`Lock failed: ${msg}`, "error");
  } finally {
    lockBtn.disabled = false;
  }
}

// --- Positions --------------------------------------------------------------

type Position = { utxo: UTxO; datum: VestingDatum };

async function loadPositions(): Promise<Position[]> {
  const utxos = await provider.fetchAddressUTxOs(scriptAddress);
  const positions: Position[] = [];
  let skipped = 0;
  for (const utxo of utxos) {
    if (typeof utxo.output.plutusData !== "string") {
      skipped += 1;
      continue;
    }
    try {
      positions.push({ utxo, datum: parseVestingDatumFromUtxo(utxo) });
    } catch {
      skipped += 1;
    }
  }
  if (skipped > 0) {
    $("positionsStatus").textContent =
      `${utxos.length} UTxO(s) at the script; ${skipped} without a parseable vesting datum skipped.`;
  } else {
    $("positionsStatus").textContent = `${utxos.length} UTxO(s) at the script.`;
  }
  return positions;
}

function positionCard(pos: Position, now: number): HTMLElement {
  const { utxo, datum } = pos;
  const card = document.createElement("div");
  card.className = "position";

  const ada = datum.vesting.find((a) => a.policyId === "" && a.assetName === "");
  const total = ada?.total ?? 0n;
  const vested = ada ? vestedQuantity(ada.total, datum.startTime, datum.endTime, now) : 0n;
  const pct = total > 0n ? Number((vested * 10000n) / total) / 100 : 0;

  const isBeneficiary = datum.beneficiary.kind === "key" && datum.beneficiary.hash === walletPkh;
  const isLocker = datum.locker.kind === "key" && datum.locker.hash === walletPkh;
  const canClaim = isBeneficiary && vested > 0n;
  const canCancel = isLocker && now > datum.recoveryTime;

  const otherAssets = datum.vesting.filter((a) => !(a.policyId === "" && a.assetName === ""));
  const assetLines = otherAssets
    .map((a) => {
      const v = vestedQuantity(a.total, datum.startTime, datum.endTime, now);
      return `<dt>${esc(a.policyId)}.${esc(a.assetName || "(empty name)")}</dt><dd>${v} / ${a.total} vested</dd>`;
    })
    .join("");

  card.innerHTML = `
    <dl>
      <dt>UTxO</dt><dd><code>${esc(utxo.input.txHash)}#${utxo.input.outputIndex}</code></dd>
      <dt>Beneficiary</dt><dd><code>${esc(datum.beneficiary.kind)}:${esc(shortHash(datum.beneficiary.hash))}</code>${isBeneficiary ? " (you)" : ""}</dd>
      <dt>Locker</dt><dd><code>${esc(datum.locker.kind)}:${esc(shortHash(datum.locker.hash))}</code>${isLocker ? " (you)" : ""}</dd>
      <dt>Schedule</dt><dd>start ${esc(fmtTime(datum.startTime))}<br/>end ${esc(fmtTime(datum.endTime))}<br/>recovery ${esc(fmtTime(datum.recoveryTime))}</dd>
      <dt>ADA vested now</dt><dd>${esc(fmtAda(vested))} / ${esc(fmtAda(total))} ADA (${pct.toFixed(1)}%)</dd>
      ${assetLines}
    </dl>
    <div class="progress"><div style="width: ${Math.min(100, pct)}%"></div></div>
    <div class="actions"></div>
    <p class="muted action-status"></p>`;

  const actions = card.querySelector<HTMLElement>(".actions");
  const actionStatus = card.querySelector<HTMLElement>(".action-status");
  if (!actions || !actionStatus) return card;

  const claimBtn = document.createElement("button");
  claimBtn.type = "button";
  claimBtn.textContent = now >= datum.endTime ? "Claim all" : "Claim vested";
  claimBtn.disabled = !wallet || !canClaim;
  claimBtn.title = !wallet
    ? "Connect a wallet first"
    : !isBeneficiary
      ? "Only the beneficiary can claim"
      : vested === 0n
        ? "Nothing vested yet"
        : "Claim the vested amount";
  claimBtn.addEventListener("click", () => void onClaim(pos, actionStatus, claimBtn));
  actions.append(claimBtn);

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "cancel";
  cancelBtn.textContent = "Cancel (recover remainder)";
  cancelBtn.disabled = !wallet || !canCancel;
  cancelBtn.title = !wallet
    ? "Connect a wallet first"
    : !isLocker
      ? "Only the locker can cancel"
      : now <= datum.recoveryTime
        ? `Locker may cancel only after ${fmtTime(datum.recoveryTime)}`
        : "Recover the unvested remainder to the locker";
  cancelBtn.addEventListener("click", () => void onCancel(pos, actionStatus, cancelBtn));
  actions.append(cancelBtn);

  return card;
}

async function onClaim(pos: Position, statusEl: HTMLElement, btn: HTMLButtonElement): Promise<void> {
  if (!contract) return;
  btn.disabled = true;
  statusEl.textContent = "Building claim transaction — approve it in your wallet…";
  try {
    const built = await contract.claim(pos.utxo);
    await built.sign();
    await built.submit();
    showTxStatus(statusEl, built.txHash, "Claim");
    window.setTimeout(() => void refreshPositions(), 5000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    statusEl.textContent = `Claim failed: ${msg}`;
    log(`Claim failed: ${msg}`, "error");
  } finally {
    btn.disabled = false;
  }
}

async function onCancel(pos: Position, statusEl: HTMLElement, btn: HTMLButtonElement): Promise<void> {
  if (!contract) return;
  btn.disabled = true;
  statusEl.textContent = "Building cancel transaction — approve it in your wallet…";
  try {
    const built = await contract.cancel(pos.utxo);
    await built.sign();
    await built.submit();
    showTxStatus(statusEl, built.txHash, "Cancel");
    window.setTimeout(() => void refreshPositions(), 5000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    statusEl.textContent = `Cancel failed: ${msg}`;
    log(`Cancel failed: ${msg}`, "error");
  } finally {
    btn.disabled = false;
  }
}

async function refreshPositions(): Promise<void> {
  const container = $("positions");
  try {
    const positions = await loadPositions();
    container.innerHTML = "";
    if (positions.length === 0) {
      container.innerHTML = "<p class=\"muted\">No vesting positions at the script yet — lock one above.</p>";
      return;
    }
    const now = Date.now();
    for (const pos of positions) container.append(positionCard(pos, now));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    container.innerHTML = `<p class="muted">Could not load positions: ${esc(msg)}</p>`;
    log(`Loading positions failed: ${msg}`, "error");
  }
}

// --- Init -------------------------------------------------------------------

function init(): void {
  $("providerBadge").textContent = `provider: ${providerLabel}`;
  $("scriptAddress").textContent = scriptAddress;
  $("scriptHash").textContent = scriptHash;
  defaultSchedule();
  $("lockForm").addEventListener("submit", (e) => void onLock(e));
  $("refreshBtn").addEventListener("click", () => void refreshPositions());
  $("disconnectBtn").addEventListener("click", disconnectWallet);
  void detectWallets();
  void refreshPositions();
  // Re-render the live vested amounts every minute.
  window.setInterval(() => void refreshPositions(), 60_000);
}

init();
