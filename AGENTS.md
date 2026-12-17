# OrbitCap contributor guide

OrbitCap checks a delegated agent's spending on Stellar Testnet. Start with the signed payment before and after the CFO freeze. The two transfers have identical invocation roots and different transactions.

Use Node 24.10 or newer. Install the locked dependencies with npm ci and npm --prefix apps/web ci. Run npm run verify:proofs for a keyless check. Run npm run demo:judge to include read-only policy simulations. The public Worker never holds keys.

Preserve the policy contract, Testnet passphrase, addresses, and reviewed proof pins. Keep deployed policy evaluation, recorded transactions, saved diagnostics, merchant receipts, and local examples visibly distinct. Treat amounts as integer stroops. Keep the set of six proof scenarios and their order. Never substitute a manifest assertion for a network observation.

Run npm test, npm run typecheck, npm run web:build and cargo test before release. Add fixtures for missing and contradictory evidence. Verify the same behavior in Node, the Worker and the browser. A live result exits 0. Risk or archive exits 2. A checked offline copy exits 3. Incomplete or conflicting evidence exits 1.

Do not sign, submit, deploy, rotate evidence, or publish from tests or an automated agent. An operator must approve each Testnet maintenance scope. Never commit secrets or log credentials. Public evidence files may contain only already published ledger records. Keep private signing material outside the web and Worker dependency trees.
