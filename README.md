# OrbitCap

On-chain Soroban `__check_auth` spend-policy guard and 1-tx kill switch for autonomous AI agents on Stellar.

**Live Stellar Testnet Console:** [https://orbitcap.quiet-ledger-27a12e8884b5.workers.dev](https://orbitcap.quiet-ledger-27a12e8884b5.workers.dev)
**Demo Video (1:41, 1080p):** [https://youtu.be/0fQmHeiJrXE](https://youtu.be/0fQmHeiJrXE)

OrbitCap bounds an AI agent's delegated Ed25519 key at the protocol layer: every Machine Payments Protocol (HTTP 402) transfer from a corporate Smart Account must clear the deployed `OrbitCapPolicy` contract before funds move. Prompt-injected rogue payouts (`#4102`), over-cap charges (`#4103`), rolling-window overruns (`#4104`), non-transfer token calls (`#4105`), and post-freeze attempts (`#4101`) abort inside Soroban authorization with `0.00 XLM` outflow.

![OrbitCap Live Arena on Stellar Testnet](docs/screenshots/live-arena-1440.png)

![OrbitCap Kill Switch Barrier](docs/screenshots/live-frozen-1440.png)

## Deployed Stellar Testnet Contracts

| Component | Testnet Address / Hash | Explorer |
| --- | --- | --- |
| Corporate Smart Account (`C…`) | `CA6L7PE4C2CFD2P77MKSGUQPHQQFRJ3ATABTM34L6JHRMUPLOERS4EYG` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CA6L7PE4C2CFD2P77MKSGUQPHQQFRJ3ATABTM34L6JHRMUPLOERS4EYG) |
| `OrbitCapPolicy` Contract (`C…`) | `CDQ2NHBZ64T6RNNTQHAKUMNMJR2XMUFM2QX7C6TVG4S44344BPFHE5G5` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CDQ2NHBZ64T6RNNTQHAKUMNMJR2XMUFM2QX7C6TVG4S44344BPFHE5G5) |
| Ed25519 External Verifier (`C…`) | `CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4) |
| Native XLM SAC (`C…`) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| Approved Merchant (`G…`) | `GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H` | [Stellar Expert](https://stellar.expert/explorer/testnet/account/GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H) |

## Verified Stellar Testnet Proofs

All six end-to-end flows are recorded in [`deployments/testnet.json`](deployments/testnet.json) and verifiable on Stellar Expert:

| Flow | Verdict | Ledger | Balance Delta | Transaction Proof |
| --- | --- | --- | --- | --- |
| 1. Allowed MPP Charge (`0.10 XLM`) | `SUCCESS` (`signedHash` receipt) | `6248300` | `-0.10 XLM` | [`0b407d…088a`](https://stellar.expert/explorer/testnet/tx/0b407d84509701311b2f47c8356695f3c54b27480ef07182d15b9e92ff44088a) |
| 2. Rogue Unlisted Merchant | `BLOCKED` `#4102 MerchantNotAllowed` | `6248301` | `0.00 XLM` | [`aadc05…52a7`](https://stellar.expert/explorer/testnet/tx/aadc05738c88028fe80ee24f1342b93679dc89cfae84ff3d975e99f061df52a7) |
| 3. Over Per-Tx Cap (`max_per_tx + 1 stroop`) | `BLOCKED` `#4103 PerTxLimitExceeded` | `6248302` | `0.00 XLM` | [`48816d…b5e`](https://stellar.expert/explorer/testnet/tx/48816d0b3edefde135de4f92100886b54f0e8f67929a82c9223e9c7763d94b5e) |
| 4. CFO 1-Tx Kill Switch (`freeze_agent`) | `SUCCESS` | `6248303` | `0.00 XLM` | [`6797e2…2f73`](https://stellar.expert/explorer/testnet/tx/6797e21094ac29243cc73457c6caf7e92b1200015697dccac9962420bfc12f73) |
| 5. Post-Freeze Allowed Call | `BLOCKED` `#4101 AgentFrozen` | `6248305` | `0.00 XLM` | [`568c07…e32f`](https://stellar.expert/explorer/testnet/tx/568c07ebfba8fd9dbce2925c780fda068100917d95c0439679ebe6dfe255e32f) |
| 6. CFO Restore (`unfreeze_agent`) | `SUCCESS` | `6248306` | `0.00 XLM` | [`4876a1…fc8`](https://stellar.expert/explorer/testnet/tx/4876a1f9f264037d73ebf2627c79194895aad15a9aa42a69db9c72e35ef8afc8) |

## Architecture

```
AI Agent (Ed25519 key) ──HTTP 402──▶ MPP Merchant (/api/mpp/oracle-quote)
        │                                          ▲
        ▼ signed Soroban auth entry                │ Payment-Receipt (signedHash)
Corporate Smart Account (__check_auth) ──▶ OrbitCapPolicy::enforce()
        │                                    ├─ #4101 AgentFrozen (CFO kill switch)
        │                                    ├─ #4102 MerchantNotAllowed (G/C/M/W allowlist)
        │                                    ├─ #4103 PerTxLimitExceeded (0.50 XLM default)
        │                                    ├─ #4104 RollingBudgetExceeded (5.00 XLM / 120 ledgers)
        │                                    └─ #4105 OnlyTransferAllowed (blocks approve/transfer_from)
        ▼
Native XLM SAC::transfer (only when all 5 checks pass)
```

- **`contracts/orbitcap-policy/`** contains the deployed policy source and 26 deterministic tests, including an independent rolling sum, signed 128-bit boundaries and authority checks.
- **`packages/testnet-rpc/`** shares the read-only Stellar client, policy simulations, proof verification and MPP trace between Node and the Edge Worker.
- **`packages/mpp-adapter/`**: Stellar MPP HTTP 402 merchant verifier and smart-account adapter binding `C…` payer auth entries to `signedHash` receipts.
- **`apps/api/server.ts`**: Loopback-only local Testnet API + static bundle server (`/api/health`, `/api/state`, `/api/events`, `/api/preview`, `/api/charge`, `/api/freeze`, `/api/unfreeze`, `PUT /api/policy`).
- **`apps/edge-worker/`** serves the console and the same read-only API without private signing keys.
- **`apps/web/`**: React + Vite firewall console (`Live Arena`, `Policy Rules`, `Audit Feed`) supporting both Live Signed Testnet mode and Live Testnet RPC mode.

## Quickstart (<60s Judge Verification — Zero Keys, Zero Rust Build)

Requires Node.js `>=24.10` (and Rust `cargo` only if running contract tests or deploying a new local instance).

```bash
npm install
npm run demo:judge
```

`npm run demo:judge` runs cleanly on any fresh clone with zero `.keys/` and zero Rust build:
1. Reads [`deployments/testnet.json`](deployments/testnet.json) and verifies the three WASM contract instance hashes and the built-in native XLM Stellar Asset Contract (SAC).
2. Verifies all 6 recorded Testnet transaction hashes (`allowed`, `#4102`, `#4103`, `freeze`, `#4101`, `unfreeze`) via `getTransaction` (status, ledger sequence, and Soroban diagnostic contract error codes).
3. Simulates three transfers via `preview()` (allowed, `#4102`, `#4103`) and two non-transfer contexts via `enforce()` (`#4105`).

### Inspect and reproduce the evidence

In **Live Arena**, choose **Test a rule**. The same probes are available in **Policy Rules**. With the public deployment and no sandbox overrides, `approve`, `transfer_from` and `burn` are descriptions passed to the deployed policy's `enforce()` via [simulateTransaction](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/simulateTransaction) in record mode. The simulation checks policy logic without validating a signer or submitting a token operation. The freeze scenario is local. The rolling scenario uses a hypothetical prior spend when the live balance cannot reach `#4104` before `#4103`. Each result labels its source.

Open **402 MPP Wire Inspector** for a fresh `WWW-Authenticate` challenge from `GET /api/mpp/oracle-quote`. The historical payment used an earlier challenge. `GET /api/mpp/wire` decodes its public Soroban authorization from the transaction envelope and shows the saved merchant receipt for the `signedHash` credential. The receipt is off-chain. Only its transaction reference and the underlying payment can be checked against the ledger.

Choose **Verify chain proofs** for a fresh check of the published deployment, independent of local sandbox changes. **Export JSON** saves the result, including incomplete checks. The same verifier backs `GET /api/verify-proofs` and both commands below.

```bash
npm run verify:proofs
npm run --silent verify:proofs -- --json
```

- [getLedgerEntries](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getLedgerEntries) returns the instances, three WASM code entries and stored policy. The verifier recomputes SHA-256 over each WASM, checks the native XLM contract by address and executable type, and compares the active ledger buckets with `state()`. The account and policy pins come from the deployment manifest. The [verifier pin](packages/testnet-rpc/proofs.ts) records the hash observed on Testnet at ledger 6,283,264. This detects subsequent changes without attesting the original build.
- [getTransaction](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getTransaction) must match all six Testnet envelope hashes, operations, ledger numbers and expected outcomes. Each expected failure needs the policy's diagnostic code. RPC history is finite. Missing or expired evidence remains unverified and the CLI exits nonzero.

### Run the Live Console Locally

```bash
npm --prefix apps/web install
npm run web:build
npm run api
```

Open `http://127.0.0.1:8787`. If `scripts/.keys/testnet.json` is absent, `npm run api` starts cleanly in `edge-rpc` (Read + Live RPC Preview, `signingEnabled: false`) mode without crashing; when signing keys are configured, it automatically enables `signed` mode (`signingEnabled: true`).

### Optional: Fresh Local Signed Deployment & 6-Tx Signed Demo

To deploy an isolated personal instance to gitignored `.local/testnet.json` (preserving tracked `deployments/testnet.json`) and submit 6 fresh signed Testnet transactions:

```bash
cargo build --release --target wasm32v1-none
npm run deploy:local
npm run demo:signed -- --local
```

(`npm run demo:signed` against `deployments/testnet.json` preserves the tracked manifest by default and writes run receipts to `.local/last-signed-run.json` unless `--update-manifest` is explicitly passed.)

### Run Tests & Typecheck

Install the root and web dependencies for the API and browser regression tests.

```bash
npm ci
npm --prefix apps/web ci
npm test
cargo test
npm run typecheck
```

## Scope

OrbitCap targets Stellar Testnet (Protocol 30) using an OpenZeppelin-compatible Smart Account with delegated Ed25519 signing and native XLM SAC transfers. The Cloudflare Edge Worker runs live RPC reads and read-only `preview()` and `enforce()` simulations. Only a separately configured local signer can submit transactions.

## License

[MIT](LICENSE) — Quiet Ledger.
