import { useEffect, useState } from "react";
import { getQorexNative, hasCapability, qorexSignAndBroadcast } from "@qorechain/qorex-types";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { bindSender, createPaymentIntent, type PaymentIntent, verifyTransaction } from "./api";

type VerificationState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "verified"; txHash: string }
  | { status: "pending"; txHash: string }
  | { status: "unavailable"; txHash: string }
  | { status: "rejected"; txHash: string; reason: string };

const MICRO_QOR = 1_000_000n;

function formatQor(amountBaseUnits: string): string {
  const amount = BigInt(amountBaseUnits);
  const whole = amount / MICRO_QOR;
  const fraction = (amount % MICRO_QOR).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction} QOR` : `${whole} QOR`;
}

function walletErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const value = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  const code = typeof value === "number" || typeof value === "string" ? String(value) : "";

  if (code === "4001" || /user.?reject|declined|cancelled|canceled/i.test(message)) {
    return "The QoreX request was rejected. No payment was submitted.";
  }
  if (/insufficient|not enough funds|insufficient balance/i.test(message)) {
    return "QoreX reported insufficient balance for the payment or network fee.";
  }
  if (code === "4902" || /unsupported chain|wrong network|unrecognized chain/i.test(message)) {
    return "QoreX could not use QoreChain Diana. Switch QoreX to Diana testnet and reconnect.";
  }
  return message;
}

export function App(): JSX.Element {
  const [intent, setIntent] = useState<PaymentIntent | null>(null);
  const [intentExpired, setIntentExpired] = useState(false);
  const [address, setAddress] = useState("");
  const [bound, setBound] = useState(false);
  const [txHash, setTxHash] = useState("");
  const [verification, setVerification] = useState<VerificationState>({ status: "idle" });
  const [loadingIntent, setLoadingIntent] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void createPaymentIntent()
      .then((paymentIntent) => {
        if (active) setIntent(paymentIntent);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setLoadingIntent(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!intent) return;
    setIntentExpired(false);
    const timeout = window.setTimeout(
      () => setIntentExpired(true),
      Math.max(0, intent.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [intent]);

  async function connect(): Promise<void> {
    if (!intent || intentExpired || Date.now() >= intent.expiresAt) {
      setIntentExpired(true);
      setError("This payment request has expired. Reload the page for a new request.");
      return;
    }
    setError("");
    setConnecting(true);

    try {
      const native = getQorexNative();
      if (!native) {
        throw new Error("QoreX was not found. Open this page in QoreX's dApp browser and try again.");
      }
      if (!hasCapability(native, "signAndBroadcast") || typeof native.signAndBroadcast !== "function") {
        throw new Error("This QoreX version does not advertise native signAndBroadcast support.");
      }

      await native.enable(intent.chainId);
      const key = await native.getKey(intent.chainId);
      await bindSender(intent.id, key.bech32Address);
      setAddress(key.bech32Address);
      setBound(true);
    } catch (cause) {
      setBound(false);
      setError(walletErrorMessage(cause));
    } finally {
      setConnecting(false);
    }
  }

  async function verify(hash: string): Promise<void> {
    if (!intent) return;
    setError("");
    setVerification({ status: "checking" });
    try {
      const result = await verifyTransaction(intent.id, hash);
      if (result.status === "verified") {
        setVerification({ status: "verified", txHash: result.txHash });
      } else if (result.status === "pending") {
        setVerification({ status: "pending", txHash: result.txHash });
      } else {
        setVerification({ status: "rejected", txHash: result.txHash, reason: result.reason });
      }
    } catch (cause) {
      setVerification({ status: "unavailable", txHash: hash });
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function sendPayment(): Promise<void> {
    if (!intent || !address || !bound) return;
    if (intentExpired || Date.now() >= intent.expiresAt) {
      setIntentExpired(true);
      setError("This payment request has expired. Reload the page for a new request.");
      return;
    }
    setError("");
    setSending(true);

    try {
      const message = MsgSend.fromPartial({
        fromAddress: address,
        toAddress: intent.recipient,
        amount: [{ denom: intent.denom, amount: intent.amountBaseUnits }],
      });
      const result = await qorexSignAndBroadcast({
        chainId: intent.chainId,
        messages: [{ typeUrl: MsgSend.typeUrl, value: MsgSend.encode(message).finish() }],
        memo: intent.memo,
      });
      const cleanHash = result.txHash.trim().replace(/^0x/i, "").toUpperCase();
      if (!/^[0-9A-F]{64}$/.test(cleanHash)) throw new Error("QoreX returned an invalid transaction hash.");
      setTxHash(cleanHash);
      setVerification({ status: "pending", txHash: cleanHash });
      await verify(cleanHash);
    } catch (cause) {
      setError(walletErrorMessage(cause));
    } finally {
      setSending(false);
    }
  }

  const canSend = Boolean(intent && !intentExpired && address && bound && !sending && !loadingIntent && !txHash);
  const verificationLabel =
    verification.status === "verified"
      ? "Verified by the backend"
      : verification.status === "pending"
        ? "Pending chain confirmation; verification was not accepted"
        : verification.status === "unavailable"
          ? "Backend verification is unavailable; payment is not accepted"
        : verification.status === "rejected"
          ? `Rejected: ${verification.reason}`
          : verification.status === "checking"
            ? "Checking with the backend..."
            : "Not submitted";

  return (
    <main className="shell">
      <header className="header">
        <div className="mark">Q</div>
        <div>
          <p className="eyebrow">QDefAI / NATIVE PAYMENT POC</p>
          <h1>QoreX checkout</h1>
        </div>
        <span className="network">DIANA TESTNET</span>
      </header>

      <section className="intro">
        <p className="eyebrow">NON-CUSTODIAL TEST</p>
        <h2>Review a fixed QOR payment</h2>
        <p>
          QoreX keeps your keys and presents the transaction for your approval. This page cannot change the payment
          terms returned by the backend.
        </p>
      </section>

      <section className="card payment-card" aria-labelledby="payment-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">PAYMENT REQUEST</p>
            <h2 id="payment-title">Test payment</h2>
          </div>
          <span className="test-badge">TEST ONLY</span>
        </div>

        {loadingIntent ? (
          <p role="status">Loading fixed payment details...</p>
        ) : intent ? (
          <>
            <div className="amount">{formatQor(intent.amountBaseUnits)}</div>
            <dl className="details">
              <div>
                <dt>Base-unit amount</dt>
                <dd>{intent.amountBaseUnits} {intent.denom}</dd>
              </div>
              <div>
                <dt>Recipient</dt>
                <dd className="mono wrap">{intent.recipient}</dd>
              </div>
              <div>
                <dt>Network</dt>
                <dd>{intent.chainId}</dd>
              </div>
              <div>
                <dt>Request memo</dt>
                <dd className="mono wrap">{intent.memo}</dd>
              </div>
            </dl>
            <p className="expiry">
              {intentExpired ? "Request expired. Reload for a new payment request." : `Temporary request; expires ${new Date(intent.expiresAt).toLocaleTimeString()}.`}
            </p>
          </>
        ) : (
          <p role="alert">Could not load a payment request.</p>
        )}
      </section>

      <section className="card" aria-labelledby="wallet-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">YOUR WALLET</p>
            <h2 id="wallet-title">Connect QoreX</h2>
          </div>
          <span className={`status-dot ${bound ? "ready" : ""}`} />
        </div>
        <button className="button secondary" onClick={() => void connect()} disabled={!intent || intentExpired || connecting || sending}>
          {connecting ? "Connecting..." : bound ? "Reconnect QoreX" : "Connect QoreX"}
        </button>
        {address && (
          <p className="address mono">
            Connected address: <span>{address}</span>
          </p>
        )}
      </section>

      <section className="card" aria-labelledby="approval-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">USER APPROVAL</p>
            <h2 id="approval-title">Send one native MsgSend</h2>
          </div>
        </div>
        <p className="muted">
          No payment is automatic. QoreX will show the transaction and ask you to approve or reject it.
        </p>
        <button className="button primary" onClick={() => void sendPayment()} disabled={!canSend}>
          {sending ? "Waiting for QoreX..." : "Review and approve in QoreX"}
        </button>
      </section>

      {txHash && (
        <section className="card result-card" aria-labelledby="result-title">
          <p className="eyebrow">BACKEND VERIFICATION</p>
          <h2 id="result-title">{verificationLabel}</h2>
          <p className="mono wrap tx-hash">Transaction: {txHash}</p>
          {(verification.status === "pending" || verification.status === "unavailable") && (
            <button
              className="button secondary"
              onClick={() => void verify(txHash)}
            >
              Check transaction once
            </button>
          )}
          {verification.status === "verified" && (
            <p className="muted">The backend independently checked the committed transaction and chain-reported hybrid evidence.</p>
          )}
        </section>
      )}

      {error && <p className="error" role="alert">{error}</p>}

      <footer>
        <p>Testnet only. Never enter a seed phrase or private key on this page.</p>
        <p>Hybrid evidence is reported by QoreChain; this backend does not perform its own signature cryptography.</p>
      </footer>
    </main>
  );
}
