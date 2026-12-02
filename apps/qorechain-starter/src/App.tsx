import { useEffect, useState } from "react";
import type { QorexEip1193Provider } from "@qorechain/qorex-types";

import { DIANA_NETWORK } from "./dianaNetwork.js";
import {
  connectQorexWallet,
  refreshQorexWallet,
  watchQorexWallet,
  type QorexWalletStatus,
} from "./qorexConnection.js";

const workflow = [
  {
    number: "01",
    title: "Connect QoreX",
    description: "Read-only connection is available above; this workflow action remains locked.",
  },
  {
    number: "02",
    title: "Deploy Counter",
    description: "Deploy the existing Counter contract after explicit QoreX approval.",
  },
  {
    number: "03",
    title: "Read contract state",
    description: "Read the deployment receipt, on-chain bytecode, and current count.",
  },
  {
    number: "04",
    title: "Increment Counter",
    description: "Submit one user-approved increment and read the committed state back.",
  },
  {
    number: "05",
    title: "Verify hybrid evidence",
    description: "Inspect a committed native transaction independently for verified ML-DSA-87 evidence.",
  },
  {
    number: "06",
    title: "Review AI transaction plan",
    description: "Review a proposed action against deterministic policy checks; AI cannot sign or send.",
  },
];

function StatusItem({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="status-item">
      <span className="status-label">{label}</span>
      <strong>{value}</strong>
      <span className="status-detail">{detail}</span>
    </div>
  );
}

function connectionLabel(status: QorexWalletStatus): string {
  switch (status.kind) {
    case "idle":
      return "Not checked";
    case "wallet-unavailable":
      return "QoreX unavailable";
    case "not-connected":
      return "Not connected";
    case "connected":
      return "Connected";
    case "wrong-network":
      return "Wrong network";
    case "connection-rejected":
      return "Connection rejected";
    case "account-unavailable":
      return "Account unavailable";
    case "network-unavailable":
      return "Network unavailable";
  }
}

function walletAvailability(status: QorexWalletStatus): string {
  if (status.kind === "idle") {
    return "Not checked";
  }
  return status.kind === "wallet-unavailable" ? "Unavailable" : "Available";
}

function walletAccount(status: QorexWalletStatus): string {
  if (
    status.kind !== "connected" &&
    status.kind !== "wrong-network" &&
    status.kind !== "network-unavailable"
  ) {
    return "Not available";
  }
  if (!status.account) {
    return "Not available";
  }
  return `${status.account.slice(0, 8)}...${status.account.slice(-6)}`;
}

function walletChainId(status: QorexWalletStatus): string {
  if (!("chainIdHex" in status) || !status.chainIdHex) {
    return "Not read";
  }
  return `${status.chainIdHex} (${status.chainId})`;
}

function dianaVerification(status: QorexWalletStatus): string {
  if (status.kind === "connected") {
    return "Verified · Diana";
  }
  if (
    status.kind === "wrong-network" ||
    (status.kind === "account-unavailable" &&
      status.chainId !== undefined &&
      status.chainId !== DIANA_NETWORK.chainId)
  ) {
    return "Rejected · wrong chain";
  }
  if (
    (status.kind === "not-connected" ||
      status.kind === "account-unavailable") &&
    status.chainId === DIANA_NETWORK.chainId
  ) {
    return "Diana observed · no account";
  }
  return "Not verified";
}

function statusMessage(status: QorexWalletStatus): string | undefined {
  switch (status.kind) {
    case "wrong-network":
      return `QoreX is on EVM chain ${status.chainIdHex} (${status.chainId}); Diana testnet requires ${DIANA_NETWORK.chainIdHex}. Switch networks in QoreX, then refresh. This app will not switch networks.`;
    case "account-unavailable":
      if (
        status.chainId !== undefined &&
        status.chainId !== DIANA_NETWORK.chainId
      ) {
        return `QoreX is on EVM chain ${status.chainIdHex} (${status.chainId}); Diana testnet requires ${DIANA_NETWORK.chainIdHex}. Switch networks in QoreX, then refresh. This app will not switch networks. ${status.message}`;
      }
      return status.message;
    case "connection-rejected":
      return "The connection request was rejected. No signature or transaction was requested.";
    case "wallet-unavailable":
    case "network-unavailable":
      return status.message;
    default:
      return undefined;
  }
}

export default function App() {
  const [walletStatus, setWalletStatus] = useState<QorexWalletStatus>({
    kind: "idle",
  });
  const [provider, setProvider] = useState<QorexEip1193Provider>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!provider) {
      return undefined;
    }
    return watchQorexWallet(provider, setWalletStatus);
  }, [provider]);

  async function connectWallet() {
    setBusy(true);
    try {
      const result = await connectQorexWallet();
      setWalletStatus(result.status);
      if (result.provider) {
        setProvider(result.provider);
      }
    } finally {
      setBusy(false);
    }
  }

  async function refreshWallet() {
    setBusy(true);
    try {
      const result = await refreshQorexWallet(provider);
      setWalletStatus(result.status);
      if (result.provider) {
        setProvider(result.provider);
      }
    } finally {
      setBusy(false);
    }
  }

  const message = statusMessage(walletStatus);

  return (
    <main className="page-shell">
      <header className="topbar">
        <div className="brand" aria-label="QoreChain Diana Demo">
          <span className="brand-mark" aria-hidden="true">Q</span>
          <span>QORECHAIN <span className="brand-muted">/ BUILD BEFORE Q-DAY</span></span>
        </div>
        <span className="stage-pill"><span className="pulse-dot" /> STAGE 2 · READ-ONLY WALLET</span>
      </header>

      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">NON-CUSTODIAL TESTNET DEMONSTRATION</p>
          <h1>One clear view<br />of the <span>Diana</span> workflow.</h1>
          <p className="hero-description">
            A QoreX-authorized Counter demo with independent transaction
            readback and hybrid-signature verification.
          </p>
        </div>
        <aside className="readiness-card" aria-label="Stage 2 readiness">
          <div className="readiness-icon" aria-hidden="true">01</div>
          <div>
            <p className="card-kicker">APPLICATION READINESS</p>
            <h2>Read-only wallet access</h2>
            <p>Wallet access is user-triggered. No signing, sending, or deployment is enabled.</p>
          </div>
          <span className="ready-indicator">READY</span>
        </aside>
      </section>

      <section className="status-panel" aria-labelledby="status-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">CURRENT SESSION</p>
            <h2 id="status-heading">Demo status</h2>
          </div>
          <span className="config-badge">RPC ENDPOINTS · CONFIGURED ONLY</span>
        </div>
        <div className="status-grid">
          <StatusItem
            label="CONFIGURED NETWORK"
            value="Diana testnet"
            detail={`Expected chain ${DIANA_NETWORK.chainId} · ${DIANA_NETWORK.chainIdHex}`}
          />
          <StatusItem
            label="WALLET"
            value={connectionLabel(walletStatus)}
            detail="Status is based on explicit QoreX responses"
          />
          <StatusItem
            label="COUNTER CONTRACT"
            value="Not deployed"
            detail="No contract address recorded"
          />
          <StatusItem
            label="HYBRID VERIFICATION"
            value="Not performed"
            detail="No transaction evidence inspected"
          />
        </div>
        <div className="wallet-console" aria-live="polite">
          <div className="wallet-state-grid">
            <StatusItem
              label="QOREX AVAILABILITY"
              value={walletAvailability(walletStatus)}
              detail="Detected only after a user action"
            />
            <StatusItem
              label="EVM ACCOUNT"
              value={walletAccount(walletStatus)}
              detail="Selected QoreX EVM address"
            />
            <StatusItem
              label="ACTIVE WALLET CHAIN"
              value={walletChainId(walletStatus)}
              detail="Read from QoreX eth_chainId"
            />
            <StatusItem
              label="DIANA VERIFICATION"
              value={dianaVerification(walletStatus)}
              detail="Requires an actual wallet chain response"
            />
          </div>
          <div className="wallet-actions">
            <button
              className="wallet-action wallet-action-primary"
              type="button"
              onClick={() => void connectWallet()}
              disabled={busy}
            >
              {busy ? "Checking QoreX..." : "Connect QoreX"}
            </button>
            <button
              className="wallet-action"
              type="button"
              onClick={() => void refreshWallet()}
              disabled={busy}
            >
              Refresh wallet status
            </button>
          </div>
          {message && (
            <p className="wallet-message" role="status">
              {message}
            </p>
          )}
        </div>
        <div className="network-note">
          <span className="note-mark" aria-hidden="true">i</span>
          <p>
            Diana endpoints below are <strong>configured values only</strong>.
            Wallet status above comes from explicit QoreX responses, not these URLs.
          </p>
        </div>
        <div className="endpoint-list" aria-label="Configured Diana endpoints">
          <div><span>EVM RPC</span><code>{DIANA_NETWORK.evmRpc}</code></div>
          <div><span>Native REST</span><code>{DIANA_NETWORK.nativeRest}</code></div>
          <div><span>CometBFT RPC</span><code>{DIANA_NETWORK.cometBftRpc}</code></div>
        </div>
      </section>

      <section className="workflow-section" aria-labelledby="workflow-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">DEMO WORKFLOW</p>
            <h2 id="workflow-heading">What comes next</h2>
          </div>
          <p className="section-aside">Each action stays locked until its implementation and safety checks are in place.</p>
        </div>
        <div className="workflow-grid">
          {workflow.map((step) => (
            <article className="workflow-card" key={step.number}>
              <div className="workflow-card-top">
                <span className="step-number">{step.number}</span>
                <span className="coming-label">LOCKED</span>
              </div>
              <h3>{step.title}</h3>
              <p>{step.description}</p>
              <button type="button" disabled aria-disabled="true">
                Not executable in Stage 2 <span aria-hidden="true">↗</span>
              </button>
            </article>
          ))}
        </div>
      </section>

      <footer className="footer">
        <span>QoreChain Diana · Stage 2</span>
        <span>Wallet approval remains the only transaction authorization path.</span>
      </footer>
    </main>
  );
}
