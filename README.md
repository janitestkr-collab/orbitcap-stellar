# OrbitCap

**A valid signature. A blocked payment.**

An AI agent requests the same `0.10 XLM` payment to the same approved merchant twice on Stellar Testnet. The first payment settles; the CFO activates a 1-tx freeze; the second request carries a valid delegated Ed25519 signature and an identical invocation root, yet Soroban `__check_auth` rejects it with `#4101 AgentFrozen` (`0.00 XLM` transferred from the corporate vault; network fees are paid separately by the fee-paying source account).

**Live Stellar Testnet Console:** [https://orbitcap.quiet-ledger-27a12e8884b5.workers.dev](https://orbitcap.quiet-ledger-27a12e8884b5.workers.dev)

**Demo Video (1:18, 1080p60):** [https://youtu.be/KXXFC9diG5Y](https://youtu.be/KXXFC9diG5Y)

![Same signed payment intent before and after a one-transaction freeze on Stellar Testnet.](docs/screenshots/same-call-1440.png)

### Check both layers before you pay

![The local guard allows a second merchant, but the deployed contract rejects it with #4102 MerchantNotAllowed.](docs/screenshots/policy-builder-1440.png)

| Console view | What to look for |
| --- | --- |
| [Policy Rules](docs/screenshots/policy-builder-1440.png) | Select **Check live contract**. A local rule can allow a merchant while Soroban still blocks the payment. |
| [Live Arena](docs/screenshots/live-arena-1440.png) · [Local freeze](docs/screenshots/live-frozen-1440.png) | Compare the recorded Testnet outcomes with the local kill switch simulation. |
| [Same payment](docs/screenshots/same-call-1440.png) | The invocation roots match. The transaction hashes differ. |
| [MPP wire](docs/screenshots/mpp-wire-1440.png) · [Proof guard](docs/screenshots/proof-guard-1440.png) | Inspect the fresh challenge, recorded payment, and verification source. |

## Guard a merchant in one minute

With Node 24.10+ and the repository checked out, run `npm ci` and `npm run guard:check`.
The [30-line example](examples/new-merchant-quickstart/check.ts) serves a loopback HTTP 402 endpoint
and checks its challenge twice against live Soroban and a local daily cap. It never sends a payment.
Import the [TypeScript SDK](packages/mcp-guard/index.ts) directly or launch the read-only
[stdio server](packages/mcp-guard/server.ts) from an MCP client with the absolute checkout path.

```json
{
  "mcpServers": {
    "orbitcap": {
      "command": "node",
      "args": ["/absolute/path/to/orbitcap-stellar/packages/mcp-guard/server.ts"]
    }
  }
}
```

| Tool | Inputs and decision |
| --- | --- |
| `orbitcap_check_policy` | No arguments. Current Testnet freeze, merchants, caps, spend, remaining and ledger. |
| `orbitcap_preview_payment` | `merchant`, `amount` and optional `method` (default `transfer`). Simulates `preview` or `enforce`. |
| `orbitcap_verify_freeze_proof` | No arguments. Rechecks six Horizon results and current Soroban state. |
| `orbitcap_create_merchant_config` | `merchants` array as below. Returns a simulation-only CLI command and MCP client JSON. |
| `orbitcap_inspect_mpp_challenge` | `status: 402` and raw `wwwAuthenticate`. Checks unexpired Stellar Testnet XLM charges with signedHash and a 16-hex externalId, then previews the transfer. Issuer authentication stays with the merchant. |

```json
{"merchants":[{"address":"GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H","perTx":"1000000","daily":"3000000","actions":["mpp","transfer"]}]}
```

**Policy Rules → Multi-Merchant Policy Builder** takes XLM, simulates edits locally, and exports 1–32 unique G or C addresses.
MCP amounts are integer stroop strings (10,000,000 per XLM). For a web export, replace the relative server path when launching outside the repository.
Restart the client with the exported `ORBITCAP_MERCHANTS` environment. With rules active, both preview and inspection require
`spentToday`, the merchant's confirmed UTC-day spend from your own accounting system. Use trusted totals and serialize reservations in the payment host.
The guard is stateless. Direct transfers and MPP charges are separate local permissions. Check `allowed === true` for the combined verdict.
A missing result or tool error must stop the payment. Soroban codes cover freeze (#4101), payee (#4102), amount (#4103), rolling spend (#4104) and method (#4105).

The exported `stellar contract invoke --send=no` simulates a policy change with one shared per-transfer ceiling (the largest specified cap)
and one 120-ledger budget (the larger of 5 XLM and that ceiling). Individual caps and UTC days exist only in the local guard.
A new payee still needs authorization on the deployed contract. Neither export changes it.
Select **Check live contract** to compare the draft with the deployed caps and preview the selected
transfer on Testnet. MPP uses the same transfer on-chain. Edits clear the result. Treat **Unverified** as a stop.

### Reserve daily spend in the host

Run `npm run guard:host` for a [single-process, in-memory host](examples/mcp-host-ledger/run.ts).
It starts the real stdio guard and uses read-only Testnet RPC. No keys or transactions are involved.
The sample starts with 0.20 XLM confirmed and a 0.30 daily cap. It serializes two 0.10 requests for
the same UTC day and merchant. Only `structuredContent.allowed === true` reserves the first payment.
The second sees 0.30 including the hold and hits the daily cap. A simulated failure releases the hold,
leaving 0.20 confirmed. A production host needs durable, atomic accounting across processes.

To try a builder export, save **Copy MCP JSON** as a file and run `npm run guard:host -- path/to/export.json`.
Include the deployed merchant with direct transfers enabled. The example reads only the rules and seeds
confirmed spend to leave room for one payment of up to 0.10 XLM. The deployed contract must also allow it.

### Check the archive path today

Run `npm run verify:proofs -- --horizon --receipt` or append `?source=horizon` to the local
`/api/verify-proofs` and `/api/judge-receipt` routes. The default switches to Horizon during the final day of RPC retention.
One RPC clock probe remains after rollover. Each Horizon transaction and ledger header must match the pinned hash, ledger,
envelope, result, fee and result set. **Live Contract State + Horizon (6 ledger results, 3 saved failure reasons)**
distinguishes online results from saved diagnostics. The receipt's details link retains an explicit `?source=horizon`.
Testnet can reset and providers can prune data. A saved witness alone cannot earn a live verdict.
On Testnet, failure codes may come from saved diagnostics (`savedReasons`) while results are checked online.

For UI verification run `npm --prefix apps/web ci`, `npm run web:build`, then `node scripts/check-builder.mjs`
with `CHROME` set to your Chrome executable. This exercises the mobile and desktop console and captures both clipboard API payloads.

## One-Line Public Check & Independent CLI Verification

Check the public Worker's live verification receipt (HTTP `200` only for `LIVE`; `409` for `AT_RISK`, `ARCHIVE`, or `CONFLICT`; `503` for `OFFLINE` or `INCOMPLETE`; `--max-time 10` is a client timeout target, not a latency guarantee):

```sh
curl --fail-with-body --silent --show-error --max-time 10 'https://orbitcap.quiet-ledger-27a12e8884b5.workers.dev/api/judge-receipt'
```

`curl` reports what the public Worker observed. To independently verify all 4 deployed contracts, 12 storage dependency keys, live policy state, CFO & V2 agent Ed25519 signatures, CAP-0046-08/CAP-0067 success preimages, and all 6 ledger `TransactionResultSet` hashes from a fresh checkout (zero keys, zero Rust build, Node `>=24.10`):

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run --silent verify:proofs -- --json
npm run --silent verify:proofs -- --receipt
npm run --silent verify:proofs -- --rpc-only
npm run --silent verify:proofs -- --offline deployments/witness/testnet-6248300.json --json
npm run demo:judge
```

### Verifier Exit Codes & Provenance Levels

| Level | Meaning | CLI Exit | `/api/judge-receipt` HTTP |
| --- | --- | ---: | ---: |
| `LIVE` | All 12 dependency keys, 4 contracts, live policy, 6 RPC or Horizon results, and applicable retention and contract lifetime checks verified | `0` | `200` |
| `AT_RISK` | All 6 results and live state match, but contract TTL or RPC retention margin is due for refresh | `2` | `409` |
| `ARCHIVE` | Mixed RPC and Horizon coverage during transition | `2` | `409` |
| `OFFLINE` | Offline mode or both providers unreachable; pinned witness bundle passed all local XDR, signature, and result-set checks | `3` | `503` |
| `INCOMPLETE` | Missing data, stale clock, `RPC_GAP`, ledger drift, restore needed, or deadline exceeded | `1` | `503` |
| `CONFLICT` | Contradiction, wrong network, pin mismatch, invalid signature, or tampered XDR | `1` | `409` |
| *(usage)* | Mutually exclusive or invalid CLI flags | `64` | — |

## HTTP 402 MPP Wire Inspection

![A new HTTP 402 challenge beside the recorded payment and its merchant receipt.](docs/screenshots/mpp-wire-1440.png)

`GET /api/mpp/oracle-quote` issues a fresh, read-only HTTP `402` `WWW-Authenticate` Stellar charge challenge (`0.10 XLM`, `signedHash`). `GET /api/mpp/wire` decodes the historical `allowed` payment's public Soroban V2 authorization entry and re-serializes the saved off-chain `Payment-Receipt` (`reference` matches the recorded transaction hash). The original challenge ID and expiry were never persisted; the console keeps today's fresh challenge visibly separate from the historical purchase and never exposes raw Authorization credentials, HMAC secrets, or private keys.

## Proof Liveness & Expiry Guard

![Contract expiry and RPC history shown separately with the source of each transaction check.](docs/screenshots/proof-guard-1440.png)

Stellar Testnet enforces two independent clocks:
1. **Contract storage lifetime (TTL):** 12 persistent/code dependency keys (`policy.code`, `policy.instance`, `account.instance`, `policy.state`, `token.balance`, `account.rule`, `account.policy`, `account.signer`, `account.code`, `verifier.instance`, `verifier.code`, `token.instance`) expire independently and can be extended without redeploying contracts.
2. **Public RPC transaction retention:** Stellar Testnet RPC retains a sliding ~120,960-ledger (~7-day) history window. When recorded proofs pass `oldestLedger`, OrbitCap verifies ledger headers and transaction results via Horizon against the pinned public witness bundle ([`deployments/witness/testnet-6248300.json`](deployments/witness/testnet-6248300.json) and [`deployments/proof-pins.json`](deployments/proof-pins.json)) and labels failure diagnostics transparently as saved RPC traces.

## Deployed Stellar Testnet Contracts (`testnet-6248300`)

| Component | Testnet Address / Hash | Explorer |
| --- | --- | --- |
| Corporate Smart Account (`C…`) | `CA6L7PE4C2CFD2P77MKSGUQPHQQFRJ3ATABTM34L6JHRMUPLOERS4EYG` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CA6L7PE4C2CFD2P77MKSGUQPHQQFRJ3ATABTM34L6JHRMUPLOERS4EYG) |
| `OrbitCapPolicy` Contract (`C…`) | `CDQ2NHBZ64T6RNNTQHAKUMNMJR2XMUFM2QX7C6TVG4S44344BPFHE5G5` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CDQ2NHBZ64T6RNNTQHAKUMNMJR2XMUFM2QX7C6TVG4S44344BPFHE5G5) |
| Ed25519 External Verifier (`C…`) | `CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4) |
| Native XLM SAC (`C…`) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| Approved Merchant (`G…`) | `GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H` | [Stellar Expert](https://stellar.expert/explorer/testnet/account/GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H) |

## Recorded Testnet Proof Transactions

All six recorded Testnet transactions are anchored in [`deployments/testnet.json`](deployments/testnet.json), [`deployments/proof-pins.json`](deployments/proof-pins.json), and [`deployments/witness/testnet-6248300.json`](deployments/witness/testnet-6248300.json). Failed transactions move `0.00 XLM` from the corporate Smart Account; network fees are deducted separately from the fee-paying source account (`d.cfo`).

| Flow | Verdict | Ledger | Vault Delta | Transaction Proof |
| --- | --- | ---: | ---: | --- |
| 1. Allowed MPP Charge (`0.10 XLM`) | `SUCCESS` (`signedHash` receipt) | `6248300` | `-0.10 XLM` | [`0b407d…088a`](https://stellar.expert/explorer/testnet/tx/0b407d84509701311b2f47c8356695f3c54b27480ef07182d15b9e92ff44088a) |
| 2. Unlisted Recipient (`d.rogue === d.cfo`) | `FAILED` `#4102 MerchantNotAllowed` | `6248301` | `0.00 XLM` | [`aadc05…52a7`](https://stellar.expert/explorer/testnet/tx/aadc05738c88028fe80ee24f1342b93679dc89cfae84ff3d975e99f061df52a7) |
| 3. Over Per-Tx Cap (`0.5000001 XLM`) | `FAILED` `#4103 PerTxLimitExceeded` | `6248302` | `0.00 XLM` | [`48816d…b5e`](https://stellar.expert/explorer/testnet/tx/48816d0b3edefde135de4f92100886b54f0e8f67929a82c9223e9c7763d94b5e) |
| 4. CFO 1-Tx Kill Switch (`freeze_agent`) | `SUCCESS` | `6248303` | `0.00 XLM` | [`6797e2…2f73`](https://stellar.expert/explorer/testnet/tx/6797e21094ac29243cc73457c6caf7e92b1200015697dccac9962420bfc12f73) |
| 5. Same Payment After Freeze (`0.10 XLM`) | `FAILED` `#4101 AgentFrozen` | `6248305` | `0.00 XLM` | [`568c07…e32f`](https://stellar.expert/explorer/testnet/tx/568c07ebfba8fd9dbce2925c780fda068100917d95c0439679ebe6dfe255e32f) |
| 6. CFO Restore (`unfreeze_agent`) | `SUCCESS` | `6248306` | `0.00 XLM` | [`4876a1…fc8`](https://stellar.expert/explorer/testnet/tx/4876a1f9f264037d73ebf2627c79194895aad15a9aa42a69db9c72e35ef8afc8) |

Both `allowed` (`6248300`) and `postFreeze` (`6248305`) share the exact invocation root SHA-256 `44833b256eb110013a44d2cc61366981de05ba05a58c3f5ee2f03199c9b33a3d` with distinct transaction hashes, nonces, expiration ledgers, and valid Ed25519 agent signatures.

## Architecture

- **`contracts/orbitcap-policy/`**: Deployed Soroban `__check_auth` policy contract (`#4101`–`#4105`) and 26 deterministic Rust tests.
- **`packages/testnet-rpc/`**: Shared zero-`node:*` verifier (`report.ts`, `witness.ts`, `liveness.ts`, `history.ts`, `proofs.ts`, `wire.ts`, `public.ts`, `client.ts`) running identically in Node, Cloudflare Edge Workers, and the browser parser.
- **`packages/mpp-adapter/`**: Stellar MPP HTTP 402 merchant verifier and smart-account adapter binding `C…` payer auth entries to `signedHash` receipts.
- **`apps/api/server.ts` & `apps/edge-worker/worker.mjs`**: Parity read-only API (`/api/health`, `/api/state`, `/api/events`, `/api/preview`, `/api/verify-proofs`, `/api/judge-receipt`, `/api/mpp/oracle-quote`, `/api/mpp/wire`); local server optionally enables signing only when `scripts/.keys/testnet.json` is configured.
- **`apps/web/`**: React + Vite console (`Live Arena`, `Policy Rules`, `Audit Feed`) with the side-by-side payment comparison stage and Proof Liveness & Expiry Guard.

## Run Locally & Test

```sh
npm ci
npm --prefix apps/web ci
npm run web:build
npm run api
```

Open `http://127.0.0.1:8787`. Run all automated tests and checks:

```sh
npm test
npm run typecheck
npm run web:build
cargo test --locked
```

### Operator-Only Testnet TTL Maintenance (Dry-Run by Default)

Preview which of the 12 dependency keys are below a TTL threshold and simulate an unsigned `ExtendFootprintTTL` transaction (zero keys, zero signing):

```sh
node scripts/refresh-testnet-proofs.mjs --extend-to 777600 --below 518400 --max-fee-stroops 350000000
```

Passing `--apply` requires an interactive TTY and manual confirmation of the transaction hash fingerprint; automated/CI signing is forbidden.

## Scope

OrbitCap targets Stellar Testnet (Protocol 30) using an OpenZeppelin-compatible Smart Account with CAP-0071-02 address-bound V2 Ed25519 credentials and native XLM SAC transfers; SEP-0053, ZK proofs, x402, live LLM prompt detection, and mainnet operations are outside this scope. The public Worker holds zero private keys and runs read-only RPC/Horizon verification plus `preview()` / `enforce()` simulations.

## License

[MIT](LICENSE) — Quiet Ledger.
