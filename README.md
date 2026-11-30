# QDefAI Native Payment POC

An isolated React/Vite checkout and Node/TypeScript verifier for one fixed native QOR payment on QoreChain Diana testnet. This is a technical POC, not a production payment service.

## Payment terms

- Network: `qorechain-diana`
- Denomination: `uqor` (6 decimal places)
- Test amount: `10000 uqor` (`0.01 QOR`)
- REST endpoint: `https://api-testnet.qore.host`

The merchant address is configured only in the backend `.env`. The amount is stored and sent as an integer base-unit string. The backend creates an expiring payment intent with a random, non-PII memo and persists intent/payment state in SQLite. Expired intents cannot be newly bound or used to start a payment, but an already-broadcast matching transaction can still be verified after expiry. The frontend receives the fixed terms from the backend; it has no recipient, amount, denom, or memo inputs.

## Configure and run

Requires Node.js 20 or newer and npm.

1. Copy `.env.example` to `.env` and set the merchant address and Diana REST configuration. The workspace-local `.env` is ignored by Git.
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

The backend binds to `127.0.0.1:8787`; Vite proxies `/api` requests to it. Vite development mode is for local work. For a mobile QoreX test, serve the frontend and API on a same-origin HTTPS deployment/reverse proxy before connecting a wallet.

## Payment flow

1. The frontend requests a payment intent.
2. The user connects QoreX on `qorechain-diana`; the backend binds the returned public address to that intent.
3. The frontend uses generated `cosmjs-types` `MsgSend.encode` bytes and calls `qorexSignAndBroadcast` once after the user presses the approval button.
4. The frontend submits the returned hash as a lookup hint. The backend independently checks the Diana node identity and retrieves the transaction from REST.
5. Only an exact, committed, successful single `MsgSend` with the bound sender, merchant recipient, `uqor` amount, expected memo, and chain-reported hybrid evidence can mark an intent paid.

The backend checks QoreChain's reported `pqc_hybrid_verify` event and hybrid signature extension. It does **not** independently perform cryptographic signature verification. Missing or unfamiliar transaction response fields fail closed. There is no automatic broadcast or verification polling; a pending transaction can be checked manually.

## Tests and build

```sh
npm test
npm run typecheck
npm run build
```

Tests use fixtures and an in-memory SQLite database. They do not connect to QoreX, contact Diana REST, request signatures, or broadcast transactions.

## Known response-format assumption

The configured Diana node-info endpoint was queried read-only and returned `default_node_info.network: "qorechain-diana"`. The workshop inspector demonstrates `tx_response.txhash`, `height`, `code`, `events`, `tx.body.memo`, expanded message `@type`/`from_address`, and hybrid extension/event parsing. This POC also accepts an encoded Cosmos `Any.value` for `MsgSend` and decodes it using generated protobuf code. A real Diana transaction is still needed to confirm the transaction response's exact expanded message form, event attribute representation, and hybrid extension JSON fields. Until confirmed, any other shape is rejected.
