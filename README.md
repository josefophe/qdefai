# QDefAI Native Payment Foundation

An isolated React/Vite dashboard and Node/TypeScript API for service orders paid with one native QOR transaction on QoreChain Diana. Airtime and data fulfilment use Reloadly's sandbox API; this remains a fixed-offer MVP, not a production pricing or refund system.

## Requirements and configuration

Requires Node.js 22.12 or newer and npm.

1. Copy `.env.example` to `.env` and configure the required variable names below. Do not commit `.env` or share its contents.

   Required backend variables:
   - `QDEFAI_MERCHANT_ADDRESS` (Diana `qor` address)
   - `QDEFAI_PAYMENT_AMOUNT_UQOR` (positive integer in `uqor`)
   - `QORECHAIN_REST_URL` (HTTPS REST origin)
   - `QORECHAIN_RPC_URL` (HTTPS RPC origin)
   - `QORECHAIN_CHAIN_ID` (must be `qorechain-diana`)

   Optional web-origin variable:
   - `QDEFAI_WEB_ORIGIN` (HTTPS origin used for wallet-association challenges and Telegram pairing; required in production, defaults to `http://127.0.0.1:5173` outside production)

   Optional Telegram polling variable:
   - `QDEFAI_TELEGRAM_BOT_TOKEN` (keep private; do not commit)

   Optional local Reloadly catalogue inspection:
   - `QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION=true` (development/test only; additionally requires a loopback connection and an authenticated web session; production always returns 404)

   Optional Reloadly sandbox purchase variables (set both credentials and all required offer values to enable airtime/data purchases):
   - `RELOADLY_CLIENT_ID` (server-side only)
   - `RELOADLY_CLIENT_SECRET` (server-side only)
   - `RELOADLY_AIRTIME_AMOUNT_NGN` (fixed Nigerian airtime amount supported by the phone-detected operator)
   - `RELOADLY_DATA_OPERATOR_ID` (Reloadly's data-specific Nigerian operator ID)
   - `RELOADLY_DATA_AMOUNT_NGN` (one of that data operator's `localFixedAmounts`)

   Airtime routing always uses Reloadly's Nigerian phone Auto Detect endpoint; the detected active Airtime operator must offer the configured local fixed amount. MNP lookup is not used.

   `.env`, SQLite data, dependencies, and generated output are excluded by `.gitignore`; `.env.example` remains trackable.
2. Install dependencies from this directory:

   ```sh
   npm install
   ```

3. Start the backend in one terminal:

   ```sh
   npm run dev:backend
   ```

4. Start the frontend in another terminal:

   ```sh
   npm run dev:frontend
   ```

5. Open `http://127.0.0.1:5173`.

The backend binds to `127.0.0.1:8787`; Vite proxies `/api` requests to it. In production, set `NODE_ENV=production` and serve the frontend/API behind a same-origin HTTPS reverse proxy. The session cookie is marked `Secure` in production.

Payments use QoreX's **native QoreChain** interface and the `qorechain-diana` chain identifier. They are not EVM payments and do not depend on the separate Hardhat Counter or EVM authorization-window example. A user must have a QoreX-compatible Diana account that is eligible for the chain's required hybrid authorization and has test QOR. QDefAI never asks for a seed phrase or private key.

## Shared domain and persistence

SQLite is stored in `data/qdefai.sqlite`. Startup applies versioned migrations recorded in `schema_migrations`; the migration from the earlier POC retains the original table as `payment_intents_legacy_v1` and maps its records to legacy orders rather than resetting or discarding them.
Migration 10 preserves existing Telegram update rows while adding username tracking and separate transfer-intent/attempt tables.

The current schema includes:

- `users`: stable internal user IDs.
- `user_identities`: unique `(provider, provider_subject)` identities for `web` and `telegram` channels. The same user can explicitly link one identity per channel; Telegram usernames are not identifiers.
- `web_sessions`: expiring browser sessions; only a hash of the authentication cookie token is stored.
- `service_catalog`: seeded Airtime, Mobile data, and Electricity categories.
- `orders`: user-owned service requests with the server-calculated amount and order state.
- `payment_intents`: one-to-one order relationship, immutable backend payment terms, intended user, sender binding, expiry, and payment state.
- `payment_attempts`: owner-scoped, durable broadcast reservations, one unresolved attempt per intent, and an immutable optional transaction hash.
- `payment_transactions`: unique accepted transaction hashes with the verified payment/order fields and verification timestamp.
- `telegram_link_challenges`: short-lived account-link challenges stored only as SHA-256 hashes.
- `telegram_updates`: durable, deduplicated Telegram update inbox with processing and delivery state for crash recovery.
- `telegram_usernames`: current case-insensitive Telegram username mapping, updated from accepted Telegram updates; usernames are lookup handles, not identity proof.
- `transfer_intents` and `transfer_attempts`: recipient- and wallet-bound QOR transfers, short-lived checkout token hashes, explicit confirmation, durable broadcast attempts, and independently verified transaction hashes; separate from merchant payment intents.
- `wallet_associations`: one server-verified Diana wallet per QDefAI user, with chain and verification metadata; an address can belong to only one user.
- `wallet_association_challenges`: short-lived, single-use, server-issued messages bound to account, address, chain, domain, purpose, nonce, timestamps, and optional Telegram pairing session.
- `telegram_pairing_sessions`: hashed, expiring, single-use Telegram-first pairing tokens.
- `telegram_wallet_addresses`: the legacy, unverified Telegram address table is preserved for migration safety and is no longer used for balance lookup.

Web access currently creates an anonymous user tied to a 24-hour `HttpOnly`, `SameSite=Lax` session cookie. The cookie token is never returned in JSON. Mutating API requests also require a CSRF token returned by the session endpoint in an `x-csrf-token` header. The CSRF value is not an authentication credential. This is a browser-scoped MVP identity, not a recoverable login or cross-device account; losing the session loses access to that account and its association. The authenticated dashboard can issue a ten-minute Telegram linking challenge; only its SHA-256 hash is stored. Up to five active challenges per web user are allowed, and a sixth request is rate-limited with HTTP 429.

When `QDEFAI_TELEGRAM_BOT_TOKEN` is configured, the companion bot polls Telegram; otherwise it remains stopped. Supported private-chat commands are `/start`, `/help`, `/services`, `/link`, `/link <challenge>`, `/orders`, `/order_status <order-id>`, `/wallet`, and `/send_qor @username <amount-in-uqor>`. `/link` starts Telegram-first pairing with a short-lived URL and a **Connect QoreX Wallet** button; `/link <challenge>` preserves the web-first linking path. Telegram-first pairing requires an authenticated QDefAI browser session, explicit approval, and the same QoreX wallet proof as web-first authorization. `/wallet` and My Wallet resolve Telegram numeric ID → linked QDefAI user → verified wallet association, then call the shared read-only Diana `BalanceService`. Manual Telegram wallet addresses are rejected. `/send_qor` resolves a registered username to a linked account and verified wallet, checks the sender's current QOR balance before creating a five-minute, recipient-bound web checkout. The web page displays the exact recipient wallet and amount, requires sender approval, and uses QoreX for the native `MsgSend`; the backend reports success and notifies both Telegram users only after independent Diana transaction verification. Network fees are separate and shown by QoreX. Telegram itself cannot sign transactions or broadcast. Anyone can look up public balances, and wallet association proves control of the signing key at authorization time, not identity or exclusive access to public balances.

The web dashboard and the Telegram Settings screen use the shared read-only Diana network-status service. It checks the configured RPC chain identity and latest block; an unavailable or mismatched response is reported as unavailable and is never payment confirmation.

The web dashboard offers read-only Diana balances for QOR (`uqor`, 6 decimals), fUSD (`erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA`, 6), fETH (`erc20:0x02292293c13880a26242690eb70a0e42B8E91c28`, 18), and fBTC (`erc20:0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A`, 8). After connecting to QoreX, the user authorizes an account/address-bound message with native `signArbitrary(chainId, signer, data)`. The backend verifies the generic message using `@qorechain/qoresign`'s `verifyMessageWithChain({ rest, chainId, signer, data, signature })`; this is not SIWQ verification. The QoreX hybrid wallet must already have a registered ML-DSA-87 key on Diana. If not, authorization fails without QDefAI initiating a transaction. The shared `POST /api/wallet/balances` endpoint verifies Diana, reads all bank-balance pages, and returns integer base-unit strings; absent supported assets are shown as zero.

Telegram response delivery is **at-least-once**, not exactly-once. If Telegram accepts a reply but the backend stops before recording the inbox row as delivered, the cached reply may be sent again after recovery. Web-first linking is committed transactionally with the cached response, so retrying delivery does not repeat the account-link effect. Telegram-first pairing is completed atomically with the verified wallet association; the bot notification is sent after commit and can be recovered by returning to the bot and using `/start`.

## Order and payment flow

The service catalogue contains Airtime, Mobile data, and Electricity. When Reloadly credentials and offer values are configured, Airtime/Data orders require a Nigerian phone number and use backend-configured provider amounts; Airtime's operator is detected from the normalized number and the chosen amount is checked against that operator's local fixed denominations. The checkout review shows the recipient, network, NGN offer, and QOR payment amount. MNP lookup is not used, so ported-number routing is not independently verified. Electricity remains a test order. QOR payment remains the backend's fixed `QDEFAI_PAYMENT_AMOUNT_UQOR`; there is no live NGN/QOR quote or exchange-rate service, so operators must configure the fixed demo offers deliberately. Without Reloadly configuration, Airtime/Data order creation is disabled.

1. The dashboard loads its web session, the service catalogue, and the user's order/transaction history.
2. `POST /api/orders` accepts a service ID and, for Airtime/Data, a recipient phone number. The backend validates and normalizes the phone; for Airtime it Auto Detects the operator and validates the fixed denomination against that operator, while Data uses its separately configured data operator. It stores the recipient, network, and NGN amount for checkout review before creating the order and its linked fixed-QOR payment intent.
3. The user connects QoreX, which binds the native QoreChain account address to their own intent.
4. Before invoking QoreX, a client must reserve an attempt and transition it to `broadcasting`. The backend keeps attempts unresolved after ambiguous outcomes; it does not infer failure from a missing hash.
5. QoreX asks the user to approve a native QOR transaction. A returned transaction hash is associated with that attempt. The backend retrieves the transaction from Diana REST and uses the strict transaction/hybrid-evidence verifier.
6. Only successful backend verification records the transaction, reconciles the attempt, and changes the order to `paid`. Only then does the shared backend fulfilment service create/claim the durable outbox work and call Reloadly. The dashboard and linked Telegram account report provider status separately from QOR payment status. A hash cannot be accepted twice or reused for another order.
7. For an attempt left in `broadcasting` or `broadcast_unknown` without a hash, the backend can inspect Diana RPC recipient-event search pages and compare candidates with the backend memo. Overlapping pages, inconsistent metadata, capped scans, and even a single match without an index-completeness guarantee remain inconclusive; recovery does not associate a hash or settle the payment.

The frontend uses the backend recovery endpoint for ambiguous or lost-hash attempts. Recovery never connects to QoreX or initiates a transfer. CometBFT `tx_search` pagination metadata can detect some underreported or inconsistent page sets, but it cannot certify that the RPC indexed every matching on-chain transaction. Therefore no search result, including an empty result or one exact-memo match, is treated as complete; the attempt remains locked for manual reconciliation. Do not retry payment or release an unresolved attempt based only on a recovery search result.

The backend checks QoreChain's reported hybrid verification event and signature extension; it does **not** independently perform cryptographic signature verification. A pending transaction with a known hash can be checked again through the attempt verification endpoint. No service is requested before Diana verification.

## API endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Health check |
| `GET` | `/api/network/status` | Read-only status of the configured Diana testnet RPC; no session required and client network overrides are rejected |
| `GET` | `/api/session` | Reuse or create a browser session; sets the HttpOnly cookie and returns user ID/CSRF value |
| `GET` | `/api/services` | Return active service categories and backend-set test prices |
| `GET` | `/api/admin/reloadly/catalogue` | Read-only Nigerian Airtime/Data operator catalogues; explicit opt-in, authenticated session, loopback-only, and disabled outside development/test |
| `GET` | `/api/wallet/association` | Return this session user's verified wallet association |
| `POST` | `/api/wallet/association/challenges` | Issue an account-, address-, chain-, domain- and purpose-bound QoreX message challenge; session + CSRF required |
| `POST` | `/api/wallet/association/complete` | Verify a QoreX `signArbitrary` signature server-side and atomically save the wallet; session + CSRF required |
| `POST` | `/api/telegram/pairings/inspect` | Inspect an unexpired Telegram pairing for the authenticated account; session + CSRF required |
| `POST` | `/api/telegram/pairings/cancel` | Cancel a pending Telegram pairing; session + CSRF required |
| `POST` | `/api/wallet/balances` | Read the four supported Diana asset balances for a supplied `qor` address; session + CSRF required; this read endpoint itself does not change or verify the stored association |
| `POST` | `/api/telegram/link-challenges` | Issue a short-lived Telegram linking challenge; session + CSRF required; body and query parameters are rejected |
| `POST` | `/api/orders` | Create an order and payment intent; Airtime/Data require `recipientPhone`; session + CSRF required |
| `GET` | `/api/orders` | Return only the session user's order history |
| `GET` | `/api/orders/:id` | Return an order only to its owner |
| `GET` | `/api/transfers/checkout?token=...` | Load a short-lived checkout only for its sender account |
| `POST` | `/api/transfers/:id/confirm` | Confirm a sender-owned transfer after reviewing its bound recipient and amount; session + CSRF required |
| `GET` | `/api/transfers/:id` | Refresh a sender-owned transfer and its current attempt |
| `POST` | `/api/transfers/:id/attempts` | Reserve the transfer's single unresolved broadcast attempt; session + CSRF required |
| `GET` | `/api/transfers/:id/attempts/current` | Retrieve the sender's current transfer attempt |
| `POST` | `/api/transfers/:id/attempts/:attemptId/broadcasting` | Mark the attempt before invoking QoreX; session + CSRF required |
| `POST` | `/api/transfers/:id/attempts/:attemptId/unknown` | Record an ambiguous QoreX outcome without releasing the lock; session + CSRF required |
| `POST` | `/api/transfers/:id/attempts/:attemptId/release` | Release only a still-reserved, pre-broadcast attempt; session + CSRF required |
| `POST` | `/api/transfers/:id/attempts/:attemptId/hash` | Associate one immutable transaction hash; session + CSRF required |
| `POST` | `/api/transfers/:id/attempts/:attemptId/verify` | Independently verify the recorded hash and trigger post-verification Telegram notifications; session + CSRF required |
| `POST` | `/api/payment-intents/:id/bind` | Bind the connected public wallet address; owner + CSRF required |
| `POST` | `/api/payment-intents/:id/attempts` | Reserve an attempt; requires a bound sender, owner + CSRF |
| `GET` | `/api/payment-intents/:id/attempts/current` | Retrieve the owner's current attempt |
| `POST` | `/api/payment-intents/:id/attempts/:attemptId/broadcasting` | Atomically enter the pre-invocation broadcast state; owner + CSRF |
| `POST` | `/api/payment-intents/:id/attempts/:attemptId/unknown` | Record an ambiguous wallet outcome without releasing the lock; owner + CSRF |
| `POST` | `/api/payment-intents/:id/attempts/:attemptId/release` | Release only a still-reserved, pre-broadcast attempt; owner + CSRF |
| `POST` | `/api/payment-intents/:id/attempts/:attemptId/hash` | Associate one immutable transaction hash; owner + CSRF |
| `POST` | `/api/payment-intents/:id/attempts/:attemptId/verify` | Resume strict verification for the attempt's recorded hash; owner + CSRF |
| `POST` | `/api/payment-intents/:id/attempts/recover` | Inspect a lost-hash search; returns `incomplete` when RPC cannot certify index completeness; owner + CSRF; no request body |
| `POST` | `/api/payment-intents/:id/verify` | Strictly verify a hash already associated with the owner's current attempt; owner + CSRF |

Payment/order APIs do not accept recipient, denomination, amount, chain ID, memo, or payment status from the browser. Order ownership failures are reported as not found. The browser identity is anonymous and cookie-scoped; persistent attempt records do not provide cross-device account recovery until a shared authenticated identity is added.

## Tests and build

```sh
npm test
npm run typecheck
npm run build
```

The root typecheck covers backend and frontend TypeScript. Root tests use fixtures and in-memory or temporary SQLite databases; they do not connect to QoreX, contact Diana REST, request signatures, or broadcast transactions. The root build runs the no-emit TypeScript check and builds the frontend; there is no separate backend production-bundle script. The Vite configuration writes to `../dist` and empties the selected output directory. To validate without replacing that output, pass a fresh isolated output path, for example:

```powershell
$buildOutput = Join-Path $env:TEMP ("qdefai-build-" + [guid]::NewGuid().ToString())
$env:QDEFAI_BUILD_OUTPUT = $buildOutput
node --input-type=module -e "import { build } from 'vite'; await build({ configFile: 'vite.config.ts', envDir: false, envPrefix: [], build: { outDir: process.env.QDEFAI_BUILD_OUTPUT, emptyOutDir: true } });"
```

This local Vite API invocation disables `.env` loading and public environment-variable injection for the build. Inspect the bundle, then remove only the generated temporary directory. This does not deploy or contact Diana.

## Deferred work and limitations

- Airtime and Mobile data use the existing provider-independent fulfilment outbox with fenced claims, attempt history, and unknown-outcome reconciliation. The worker records operation start before calling Reloadly. A definitive provider failure is stored as failed; timeouts, 5xx responses, pending results, or malformed responses are stored as unknown and are never automatically retried because the provider may already have delivered. Unknown outcomes require manual provider reconciliation; this MVP does not issue refunds.
- Swap, Quests & Games, AI Agents, wallet unlinking, and production account settings are not implemented. Send QOR is a Diana testnet demonstration flow, not a production remittance service. The current anonymous web session is not a recoverable account credential; persistent login/recovery is required before using this association model for production accounts.
- The web activity view displays orders and backend-returned transaction hashes. It does not provide an explorer link because no official Diana explorer URL is configured or documented in this project.
- Hardhat Counter deployment and EVM authorization-window workflows are separate examples and are not prerequisites for QDefAI's native QOR payment flow.
- Telegram currently has no web login/recovery, AI, or EVM support. Linked Telegram users can view service fulfilment status; QoreX signing and purchase creation remain in the web dashboard. Wallet authorization depends on an active authenticated browser session and an already-registered QoreX ML-DSA-87 key.
- The Reloadly integration is sandbox-only and uses a fixed backend-configured airtime amount and one data operator/denomination. Reloadly data operators have separate IDs from airtime operators. Provider credentials and live network connectivity are not verified by automated tests; this flow does not use a production Reloadly account.
- Only one backend instance may poll a given Telegram bot token. Multiple instances can terminate one another's `getUpdates` long polls and may send duplicate cached replies; separate SQLite files can also diverge in users and link state. There is no distributed poller lock. Multi-instance deployment is unsupported.
- No production database, general API rate limiting, deployment configuration, or operational monitoring.
- The web identity is anonymous and remains associated with the browser session only; wallet proof does not provide account recovery.
- QoreChain's reported hybrid-verification evidence is trusted; the backend does not verify signature cryptography itself.
- A positive committed transaction height and successful execution are checked, but there is no separate confirmation-depth or independent-node policy.
