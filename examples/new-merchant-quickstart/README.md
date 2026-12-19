Run `npm ci` then `npm run guard:check` at the repository root on Node 24.10+.
The loopback forecast endpoint issues a real HTTP 402 challenge for the approved Testnet payee.
The guard simulates it twice on Soroban. The second check crosses the local daily budget.
No private key, credential, transfer or policy change is involved.

For your own endpoint, replace the loopback URL and payee and supply today's confirmed spending from your ledger.
An address absent from the deployed allowlist will still be denied. Check the combined `allowed` flag.
Treat errors as unavailable and never pay on a missing verdict.
