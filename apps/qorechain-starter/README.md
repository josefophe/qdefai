# QoreChain Hardhat starter

A [Hardhat 3](https://hardhat.org) project for the QoreChain EVM, using the
viem toolbox: a `Counter` contract, tests on Hardhat's simulated network, an
Ignition deploy module, and a small helper that opens the EVM authorisation
window your deployer needs.

| Network | EVM chain id | Hardhat network | RPC |
| --- | --- | --- | --- |
| Testnet (`qorechain-diana`) | 9800 | `qorechainTestnet` | `https://evm-testnet.qore.host` |
| Mainnet (`qorechain-vladi`) | 9801 | `qorechain` | `https://evm.qore.host` |

## Prerequisites

- Node.js 22 or later (Hardhat 3 requires it).
- A funded account on the network you deploy to.

## Setup

```sh
npm install
```

Hardhat does not automatically load `.env`. Store a deployment key in the
Hardhat keystore with `npx hardhat keystore set PRIVATE_KEY`, or provide
`PRIVATE_KEY` explicitly in the command's environment. Never commit `.env`.

## Web demo (Stage 2)

The React and Vite dashboard supports explicit, read-only QoreX EVM connection
and status refresh. On startup it makes no provider or chain requests. The
Connect button requests account access; refresh reads `eth_accounts` and
`eth_chainId` without prompting. Diana is verified only when a valid account
and the wallet's actual chain ID `9800` (`0x2648`) are both returned.

The app does not sign, send, switch networks, or deploy. All six workflow-card
actions remain disabled. QoreX's browser extension emits account and
chain change events; the in-app browser may not, so use Refresh wallet status
to update the displayed account/network. Configured RPC URLs are displayed as
configuration only and are not evidence of a connected wallet.

```sh
npm run dev:web
npm run build:web
npm run preview:web
npm run typecheck
npm run test:network
npm run test:wallet
```

The network guard in `src/dianaNetwork.ts` accepts only Diana's EVM chain ID
(`9800` / `0x2648`). The dashboard does not load `.env`; Vite env-file loading
is disabled. The Hardhat config also does not load `.env`. The `window` helper
is separate and explicitly loads it only when that helper is invoked.

## Build and test

```sh
npm run build           # Hardhat contracts
npm run build:web       # Vite dashboard
npm run test            # Hardhat tests on the simulated network
npm run test:network    # Diana chain-ID guard tests
npm run test:wallet     # Mocked QoreX EIP-1193 connection tests
npm run typecheck
```

## Before you deploy: open an EVM window

QoreChain admits an EVM transaction only when the sender has:

1. a registered **ML-DSA-87** key, and
2. a live **EVM authorisation window**.

Both are set up on QoreChain's native lane with messages signed with the
post-quantum key, so the secp256k1 key in `PRIVATE_KEY` can never authorise
spending on its own. A deploy from an account without them is refused, so do
this first:

```sh
npm run window -- status     # account, PQC key, window
npm run window -- register   # once per account: registers its ML-DSA-87 key
npm run window -- open       # opens a window: 600 blocks, 5 transactions
```

With `QORE_MNEMONIC` set, the helper derives the account and its ML-DSA-87 key
from the mnemonic. Otherwise it uses `PRIVATE_KEY` for the account and a PQC
recovery code, `QORE_PQC_RECOVERY_CODE`, for the ML-DSA-87 key; it stops with a
message if the code is missing. Create a code once and put it in `.env`:

```sh
npm run window -- recovery-code   # prints a new QRC1 code (generatePqcRecoveryCode)
```

Keep a copy of the code apart from the private key and keep using the same
one: a different code gives the account a different ML-DSA-87 key. If the
account already has a key registered by another wallet, open the window from
that wallet instead. An account registered with this helper before SDK 0.13.0
has a different key registered; `npm run window -- status` then shows
"registered, but NOT this key". Rotate it to the recovery-code key with
`rotatePqcKeyMsg` (MsgRotatePQCKey), loading the old key with
`unifiedAccountFromSeed(seed, { legacySeedDerivation: true })` (see the
`@qorechain/sdk` README).

- The window bounds blocks, EVM transactions, and the total they may spend:
  value **plus** the maximum fee (gas limit x fee cap) of each transaction.
  `npm run window -- open` sizes it for transactions of up to 3,000,000 gas at a
  250 gwei fee cap; set `QORE_WINDOW_MAX_UQOR` to choose the total yourself.
- `blocks` is a block count, not a duration.
- Opening a window **advances the account's nonce**. Open it first, then
  deploy. Hardhat Ignition waits for 5 confirmations of the account's last
  transaction, so give the window about 10 seconds to settle before
  `npm run deploy:testnet`; otherwise it stops with HHE10402 and you run it again.
- Opening replaces any earlier window.

## Deploy

```sh
npm run window -- open
npm run deploy:testnet
# = hardhat ignition deploy ignition/modules/Counter.ts --network qorechainTestnet
```

Pass `--parameters` to Ignition to change the initial count.

Contract verification: Sourcify does not list chain ids 9800 and 9801 yet.

## Project layout

```
contracts/Counter.sol          the contract
test/Counter.ts                tests (node:test + viem)
ignition/modules/Counter.ts    the deploy module
scripts/window.ts              the EVM window helper (npm run window)
hardhat.config.ts              compiler settings and the QoreChain networks
index.html                     Vite dashboard entry point
src/App.tsx                    Stage 2 workflow and read-only wallet dashboard
src/dianaNetwork.ts            fixed Diana configuration and chain-ID guard
src/dianaNetwork.test.ts       Diana chain-ID guard tests
src/qorexConnection.ts         read-only QoreX discovery and wallet status
src/qorexConnection.test.ts    mocked QoreX provider tests
vite.config.ts                 React/Vite configuration
```
