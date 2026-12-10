# cardano-vesting frontend

Minimal Vite + TypeScript dApp for the linear vesting protocol, on **Cardano
preprod**. No framework — vanilla TypeScript + MeshJS.

## Run

```bash
just frontend          # from the repo root — starts the dev server
# or, from this directory:
npm install
npm run dev            # http://localhost:5173
npm run build          # typecheck + production build (dist/)
```

## What it does

- Connects a CIP-30 browser wallet (Eternl / Lace / Nami, …) via MeshJS
  `BrowserWallet`; shows a message with install links when none is detected.
- Shows the vesting script address + script hash.
- **Lock**: beneficiary address, ADA amount, start / end / recovery times →
  builds, signs and submits the lock transaction with `VestingContract`
  (imported from `cardano-vesting-off-chain`, never copied), shows the tx hash.
- **Positions**: lists every vesting UTxO at the script address with
  beneficiary, schedule, total and live vested amount; **Claim** (beneficiary
  only) and **Cancel** (locker only, after recovery time) buttons, each
  reporting its tx hash.

## Provider / environment

- Default provider is **Koios preprod** — no API key needed.
- To use Blockfrost instead, copy `.env.example` to `.env` and set
  `VITE_BLOCKFROST_API_KEY` to a preprod project id.
- Network is preprod. Testnet only — the app never asks for a seed phrase
  or private key.

## Notes

- The production bundle is large (~9 MB JS, MeshJS + serialization libs);
  `npm run build` raises Node's heap (`NODE_OPTIONS=--max-old-space-size=4096`).
- The `vite-plugin-node-polyfills` setup needs a small `pre` resolve plugin
  in `vite.config.ts`: the off-chain package lives in `../off-chain`, so the
  plugin's injected shim imports would otherwise fail to resolve from there.
- Not yet tested end-to-end with a real wallet in a browser (dev server and
  production build verified; Koios preprod query verified — the script
  address currently holds 0 UTxOs).
