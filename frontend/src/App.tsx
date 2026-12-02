import { useEffect, useRef, useState } from "react";
import { getQorexNative, hasCapability, qorexSignAndBroadcast } from "@qorechain/qorex-types";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { DIANA_CHAIN_ID } from "../../shared/dianaAssets";
import {
  QOR_DEMO_RATE_LABEL,
  formatQorDemoQuote,
} from "../../shared/qorPricing";
import {
  ApiResponseError,
  bindSender,
  associatePaymentAttemptHash,
  createOrder,
  createTelegramLinkChallenge,
  cancelTelegramPairing,
  completeWalletAssociation,
  createWalletAssociationChallenge,
  getWalletAssociation,
  getNetworkStatus,
  getOrder,
  getCurrentPaymentAttempt,
  getWebSession,
  getWalletBalances,
  inspectTelegramPairing,
  hasCurrentPaymentTerms,
  listOrders,
  listServices,
  markPaymentAttemptUnknown,
  recoverPaymentAttempt,
  releasePaymentAttempt,
  reservePaymentAttempt,
  startPaymentAttempt,
  associateTransferAttemptHash,
  confirmTransferById,
  getCurrentTransferAttempt,
  getTransfer,
  getTransferCheckout,
  markTransferAttemptUnknown,
  releaseTransferAttempt,
  reserveTransferAttempt,
  startTransferAttempt,
  verifyRecordedTransferAttempt,
  type Order,
  type NetworkStatus,
  type PaymentAttempt,
  type Service,
  type VerificationResult,
  type WalletBalanceResponse,
  type WalletAssociation,
  type TelegramPairing,
  type TransferAttempt,
  type TransferIntent,
  type WebSession,
  verifyRecordedPaymentAttempt,
} from "./api";
import {
  broadcastWithBackendAttempt,
  canInitiatePayment,
  clearPaymentAttempt,
  inspectGlobalPaymentAttempts,
  normalizeTransactionHash,
  PaymentInvocationGate,
  readPaymentAttempt,
  reconcilePaymentAttemptRecovery,
  reconcileOrderRead,
  retrieveOrderAndReconcileIfSelected,
  restorePaymentState,
  storeBackendAttempt,
  verifyPaymentAttempt,
  writePaymentAttempt,
  type OrderRefreshState,
  type PaymentState,
  type PersistentBroadcastOutcome,
  type GlobalPaymentGuardResult,
  type ExpectedBroadcastAttempt,
  type StoredAttemptStatus,
  type StoredPaymentAttempt,
} from "./paymentRecovery";
import { orderStatusLabel } from "./orderStatus";
import { formatAssetAmount } from "../../shared/formatAssetAmount";
import { connectDianaWallet } from "./qorexMessageSigning";

const MICRO_QOR = 1_000_000n;
const TRANSFER_SESSION_STORAGE_KEY = "qdefai.transfer-checkout.v1";
const UNSUPPORTED_PAYMENT_TERMS_MESSAGE =
  "This order's stored payment terms are unsupported by the current Diana configuration. It can be viewed but not paid here.";

function formatQor(amountBaseUnits: string): string {
  const amount = BigInt(amountBaseUnits);
  const whole = amount / MICRO_QOR;
  const fraction = (amount % MICRO_QOR).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction} QOR` : `${whole} QOR`;
}

function formatOrderAmount(amountBaseUnits: string, denom: string): string {
  return denom === "uqor" ? formatQor(amountBaseUnits) : `${amountBaseUnits} ${denom}`;
}

function categoryLabel(category: Order["category"]): string {
  if (category === "airtime") return "Airtime";
  if (category === "mobile_data") return "Mobile data";
  if (category === "electricity") return "Electricity";
  return "Legacy";
}

const PRODUCT_ROADMAP = [
  {
    name: "My Wallet",
    status: "Limited",
    description: "Verified QoreX wallet association and read-only Diana balances.",
  },
  {
    name: "Airtime & Data",
    status: "Reloadly sandbox",
    description: "Fixed offers are fulfilled only after Diana verifies the QOR payment.",
  },
  {
    name: "Electricity",
    status: "Test orders",
    description: "Order and payment flow only; no electricity token is delivered.",
  },
  { name: "Send QOR", status: "Available", description: "Recipient-bound Telegram transfers, signed in QoreX and verified by the backend." },
  { name: "Swap", status: "Coming soon", description: "Token swaps are not available." },
  { name: "Quests & Games", status: "Coming soon", description: "Rewards and games are not available." },
  { name: "AI Agents", status: "Coming soon", description: "Agent features are not available." },
  {
    name: "Transactions",
    status: "Available",
    description: "Order activity and backend verification status are shown below.",
  },
  {
    name: "Settings",
    status: "Limited",
    description: "Diana network status is read-only; account settings are not available.",
  },
  {
    name: "Help",
    status: "Telegram",
    description: "The companion bot supports /help and account/order commands.",
  },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function initialTelegramPairingToken(): string {
  if (typeof window === "undefined") return "";
  const value = new URLSearchParams(window.location.search).get("telegramPair") ?? "";
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : "";
}

function initialTransferToken(): string {
  if (typeof window === "undefined") return "";
  const value = new URLSearchParams(window.location.search).get("transfer") ?? "";
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : "";
}

async function getActiveQorexAddress(chainId: string): Promise<string> {
  const native = getQorexNative();
  if (!native) {
    throw new Error("QoreX was not found. Open this page in QoreX's dApp browser and try again.");
  }
  if (!hasCapability(native, "signAndBroadcast") || typeof native.signAndBroadcast !== "function") {
    throw new Error("This QoreX version does not advertise native signAndBroadcast support.");
  }
  await native.enable(chainId);
  const key = await native.getKey(chainId);
  if (typeof key.bech32Address !== "string") {
    throw new Error("QoreX did not return a valid Diana wallet address.");
  }
  return key.bech32Address;
}

type GlobalPaymentGuardState = GlobalPaymentGuardResult | { status: "checking" };

class GlobalPaymentGuardError extends Error {
  constructor(readonly result: Exclude<GlobalPaymentGuardResult, { status: "clear" }>) {
    super(
      result.status === "blocked"
        ? `Payment is blocked by unresolved order ${result.order.id}.`
        : result.reason,
    );
    this.name = "GlobalPaymentGuardError";
  }
}

export function App(): JSX.Element {
  const [session, setSession] = useState<WebSession | null>(null);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus | null>(null);
  const [networkStatusUnavailable, setNetworkStatusUnavailable] = useState(false);
  const [services, setServices] = useState<Service[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [selectedServiceId, setSelectedServiceId] = useState("");
  const [recipientPhone, setRecipientPhone] = useState("");
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [address, setAddress] = useState("");
  const [bound, setBound] = useState(false);
  const [balanceAddress, setBalanceAddress] = useState("");
  const [balanceResponse, setBalanceResponse] = useState<WalletBalanceResponse | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [balanceError, setBalanceError] = useState("");
  const [balanceStale, setBalanceStale] = useState(false);
  const [walletAssociation, setWalletAssociation] = useState<WalletAssociation | null>(null);
  const [walletAssociationError, setWalletAssociationError] = useState("");
  const [telegramPairingToken, setTelegramPairingToken] = useState(initialTelegramPairingToken);
  const [telegramPairing, setTelegramPairing] = useState<TelegramPairing | null>(null);
  const [telegramPairingError, setTelegramPairingError] = useState("");
  const [telegramPairingNotice, setTelegramPairingNotice] = useState("");
  const [telegramPairingLoading, setTelegramPairingLoading] = useState(false);
  const [transferCheckoutToken] = useState(initialTransferToken);
  const [transferIntent, setTransferIntent] = useState<TransferIntent | null>(null);
  const [transferLoading, setTransferLoading] = useState(false);
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferError, setTransferError] = useState("");
  const [transferNotice, setTransferNotice] = useState("");
  const [transferWalletAddress, setTransferWalletAddress] = useState("");
  const [paymentState, setPaymentState] = useState<PaymentState>({ status: "idle" });
  const [orderRefreshState, setOrderRefreshState] = useState<OrderRefreshState>("idle");
  const [orderRefreshError, setOrderRefreshError] = useState("");
  const [recoveryWarning, setRecoveryWarning] = useState("");
  const [loading, setLoading] = useState(true);
  const [creatingOrder, setCreatingOrder] = useState(false);
  const [telegramChallenge, setTelegramChallenge] = useState<{
    challenge: string;
    expiresAt: number;
  } | null>(null);
  const [creatingTelegramChallenge, setCreatingTelegramChallenge] = useState(false);
  const [telegramChallengeExpired, setTelegramChallengeExpired] = useState(false);
  const [telegramChallengeError, setTelegramChallengeError] = useState("");
  const [verificationInProgressOrderId, setVerificationInProgressOrderId] = useState<
    string | null
  >(null);
  const [recoveryLoadingOrderId, setRecoveryLoadingOrderId] = useState<string | null>(null);
  const [paymentOperationActive, setPaymentOperationActive] = useState(false);
  const [globalPaymentGuard, setGlobalPaymentGuard] =
    useState<GlobalPaymentGuardState>({ status: "checking" });
  const [error, setError] = useState("");
  const [copiedTxHash, setCopiedTxHash] = useState<string | null>(null);
  const [clipboardError, setClipboardError] = useState("");
  const [copiedWalletAddress, setCopiedWalletAddress] = useState<string | null>(null);
  const [walletClipboardError, setWalletClipboardError] = useState("");
  const [currentTime, setCurrentTime] = useState(Date.now());
  const selectedOrderRef = useRef<string | null>(null);
  const recoveryLoadingOrderRef = useRef<string | null>(null);
  const paymentInvocationGateRef = useRef<PaymentInvocationGate | null>(null);
  const balanceRequestRef = useRef(0);
  const globalGuardCheckRef = useRef<Promise<GlobalPaymentGuardResult> | null>(null);
  if (!paymentInvocationGateRef.current) {
    paymentInvocationGateRef.current = new PaymentInvocationGate();
  }
  const csrfToken = session?.csrfToken ?? "";
  const selectedService = services.find((item) => item.id === selectedServiceId);
  const needsRecipientPhone =
    selectedService?.category === "airtime" || selectedService?.category === "mobile_data";
  const selectedIntent = selectedOrder?.paymentIntent ?? null;
  const verificationInProgress = selectedOrder?.id === verificationInProgressOrderId;
  const intentExpired = Boolean(selectedIntent && currentTime >= selectedIntent.expiresAt);

  useEffect(() => {
    const nextExpiry = orders
      .filter((order) => order.status === "pending_payment")
      .reduce(
        (earliest, order) =>
          order.paymentIntent.expiresAt > currentTime
            ? Math.min(earliest, order.paymentIntent.expiresAt)
            : earliest,
        Number.POSITIVE_INFINITY,
      );
    if (!Number.isFinite(nextExpiry)) return;
    const expiresIn = Math.max(0, nextExpiry - Date.now());
    const timeout = window.setTimeout(() => setCurrentTime(Date.now()), expiresIn);
    return () => window.clearTimeout(timeout);
  }, [orders, currentTime]);

  useEffect(() => {
    if (!telegramChallenge) return;
    const timeout = window.setTimeout(
      () => setTelegramChallengeExpired(true),
      Math.max(0, telegramChallenge.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [telegramChallenge]);

  useEffect(() => {
    if (!transferIntent || transferIntent.expiresAt <= currentTime) return;
    const timeout = window.setTimeout(
      () => setCurrentTime(Date.now()),
      Math.max(0, transferIntent.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [transferIntent, currentTime]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("telegramPair") && !url.searchParams.has("transfer")) return;
    url.searchParams.delete("telegramPair");
    url.searchParams.delete("transfer");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([getWebSession(), listServices()])
      .then(async ([webSession, catalogue]) => {
        const history = await listOrders();
        const association = await getWalletAssociation().catch((cause: unknown) => {
          if (active) setWalletAssociationError(errorMessage(cause));
          return null;
        });
        if (!active) return;
        setSession(webSession);
        setServices(catalogue);
        setOrders(history);
        setWalletAssociation(association);
        setSelectedServiceId(catalogue[0]?.id ?? "");
        let savedTransferId = "";
        try {
          savedTransferId = window.sessionStorage.getItem(TRANSFER_SESSION_STORAGE_KEY) ?? "";
        } catch (cause) {
          setTransferError(`Could not access saved transfer recovery data: ${errorMessage(cause)}`);
        }
        if (transferCheckoutToken || /^[0-9a-f-]{36}$/i.test(savedTransferId)) {
          setTransferLoading(true);
          try {
            const transfer = transferCheckoutToken
              ? await getTransferCheckout(transferCheckoutToken)
              : await getTransfer(savedTransferId);
            setTransferIntent(transfer);
            try {
              window.sessionStorage.setItem(TRANSFER_SESSION_STORAGE_KEY, transfer.id);
            } catch (cause) {
              setTransferError(`Transfer loaded, but recovery data could not be saved for a page reload: ${errorMessage(cause)}`);
            }
          } catch (cause) {
            setTransferError(errorMessage(cause));
          } finally {
            setTransferLoading(false);
          }
        }
        if (telegramPairingToken) {
          try {
            setTelegramPairing(
              await inspectTelegramPairing(webSession.csrfToken, telegramPairingToken),
            );
          } catch (cause) {
            setTelegramPairingError(errorMessage(cause));
          }
        }
        await refreshGlobalPaymentGuard(history);
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(errorMessage(cause));
          setGlobalPaymentGuard({ status: "unavailable", reason: errorMessage(cause) });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void getNetworkStatus()
      .then((status) => {
        if (active) setNetworkStatus(status);
      })
      .catch(() => {
        if (active) setNetworkStatusUnavailable(true);
      });
    return () => {
      active = false;
    };
  }, []);

  async function refreshOrders(selectId?: string): Promise<void> {
    const history = await listOrders();
    setOrders(history);
    if (selectId) {
      const current = history.find((order) => order.id === selectId);
      if (current) setSelectedOrder(current);
    }
    await refreshGlobalPaymentGuard(history, undefined, true);
  }

  async function refreshGlobalPaymentGuard(
    knownOrders?: Order[],
    expectedBroadcast?: ExpectedBroadcastAttempt,
    forceFresh = false,
  ): Promise<GlobalPaymentGuardResult> {
    const currentCheck = globalGuardCheckRef.current;
    if (currentCheck && !forceFresh) return currentCheck;

    const check = (async (): Promise<GlobalPaymentGuardResult> => {
      if (currentCheck) await currentCheck;
      setGlobalPaymentGuard({ status: "checking" });
      try {
        const ordersToCheck = knownOrders ?? (await listOrders());
        setOrders(ordersToCheck);
        return await inspectGlobalPaymentAttempts(
          ordersToCheck,
          getCurrentPaymentAttempt,
          expectedBroadcast,
        );
      } catch (cause) {
        return {
          status: "unavailable",
          reason: errorMessage(cause),
        };
      }
    })();
    globalGuardCheckRef.current = check;
    try {
      const result = await check;
      setGlobalPaymentGuard(result);
      return result;
    } finally {
      if (globalGuardCheckRef.current === check) globalGuardCheckRef.current = null;
    }
  }

  async function retryGlobalPaymentGuard(): Promise<void> {
    await refreshGlobalPaymentGuard(undefined, undefined, true);
  }

  function applyOrder(order: Order): void {
    setOrders((current) => {
      const existing = current.some((item) => item.id === order.id);
      return existing
        ? current.map((item) => (item.id === order.id ? order : item))
        : [order, ...current];
    });
    setSelectedOrder((current) => (current?.id === order.id ? order : current));
  }

  function chooseOrder(order: Order): void {
    if (paymentInvocationGateRef.current?.isActive()) return;
    selectedOrderRef.current = order.id;
    setSelectedOrder(order);
    setAddress("");
    setBound(false);
    setOrderRefreshState("idle");
    setOrderRefreshError("");
    setRecoveryWarning("");
    setError("");
    try {
      const attempt = readPaymentAttempt(window.localStorage, order.paymentIntent.id);
      setPaymentState(restorePaymentState(order, attempt));
    } catch (cause) {
      setPaymentState({
        status: "recovery_required",
        reason: "Saved payment recovery data is unreadable. Do not submit payment again.",
      });
      setError(errorMessage(cause));
    }
    void recoverOrderAttempt(order);
  }

  async function copyTransactionHash(txHash: string): Promise<void> {
    setClipboardError("");
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard access is unavailable.");
      }
      await navigator.clipboard.writeText(txHash);
      setCopiedTxHash(txHash);
    } catch {
      setCopiedTxHash(null);
      setClipboardError("Could not access the clipboard. Select the transaction hash to copy it manually.");
    }
  }

  async function copyWalletAddress(address: string): Promise<void> {
    setWalletClipboardError("");
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard access is unavailable.");
      }
      await navigator.clipboard.writeText(address);
      setCopiedWalletAddress(address);
    } catch {
      setCopiedWalletAddress(null);
      setWalletClipboardError(
        "Could not access the clipboard. Select the full wallet address and copy it manually.",
      );
    }
  }

  async function connectTransferWallet(): Promise<void> {
    if (!transferIntent) return;
    setTransferError("");
    setTransferNotice("");
    try {
      const activeAddress = await getActiveQorexAddress(transferIntent.chainId);
      if (activeAddress !== transferIntent.senderAddress) {
        throw new Error("The active QoreX wallet does not match the sender wallet bound to this transfer.");
      }
      setTransferWalletAddress(activeAddress);
      setTransferNotice("Sender wallet matches this transfer. Review the recipient, amount and network fee before approving.");
    } catch (cause) {
      setTransferWalletAddress("");
      setTransferError(errorMessage(cause));
    }
  }

  async function refreshTransferStatus(): Promise<void> {
    if (!transferIntent) return;
    setTransferBusy(true);
    setTransferError("");
    try {
      const latest = await getTransfer(transferIntent.id);
      setTransferIntent(latest);
      setTransferNotice("Transfer status refreshed from QDefAI.");
    } catch (cause) {
      setTransferError(errorMessage(cause));
    } finally {
      setTransferBusy(false);
    }
  }

  async function verifyTransferAttempt(attempt: TransferAttempt): Promise<void> {
    if (!csrfToken || !transferIntent) return;
    setTransferBusy(true);
    setTransferError("");
    setTransferNotice("");
    try {
      const result = await verifyRecordedTransferAttempt(
        csrfToken,
        transferIntent.id,
        attempt.id,
      );
      setTransferIntent(result.transfer);
      if (result.verification.status === "verified") {
        setTransferNotice(`Transfer verified by QoreChain: ${result.verification.txHash}`);
      } else if (result.verification.status === "pending") {
        setTransferNotice("Transaction is not yet available for verification. No transfer success is claimed.");
      } else {
        setTransferError(`Transfer was rejected by backend verification: ${result.verification.reason}`);
      }
    } catch (cause) {
      setTransferError(`Independent verification could not be completed: ${errorMessage(cause)}`);
    } finally {
      setTransferBusy(false);
    }
  }

  async function cancelUnsentTransferAttempt(): Promise<void> {
    if (!csrfToken || !transferIntent?.currentAttempt) return;
    const attempt = transferIntent.currentAttempt;
    if (attempt.status !== "reserved") return;
    setTransferBusy(true);
    setTransferError("");
    setTransferNotice("");
    try {
      await releaseTransferAttempt(csrfToken, transferIntent.id, attempt.id);
      setTransferIntent(await getTransfer(transferIntent.id));
      setTransferNotice("The unsent reservation was released. No QoreX transaction was submitted.");
    } catch (cause) {
      setTransferError(`The reservation could not be released; refresh its status before continuing. ${errorMessage(cause)}`);
      try {
        setTransferIntent(await getTransfer(transferIntent.id));
      } catch {
        // Keep the previously loaded state; the backend still enforces the attempt lock.
      }
    } finally {
      setTransferBusy(false);
    }
  }

  async function approveAndSendTransfer(): Promise<void> {
    if (
      !csrfToken ||
      !transferIntent ||
      transferBusy ||
      transferWalletAddress !== transferIntent.senderAddress
    ) {
      return;
    }
    setTransferBusy(true);
    setTransferError("");
    setTransferNotice("");
    try {
      const confirmed = await confirmTransferById(csrfToken, transferIntent.id);
      setTransferIntent(confirmed);
      if (confirmed.status !== "confirmed") {
        throw new Error(
          confirmed.status === "failed"
            ? "This transfer is expired or its verified wallet association changed. Request a new transfer."
            : "The transfer is not eligible for signing.",
        );
      }
      const preflightAddress = await getActiveQorexAddress(confirmed.chainId);
      if (preflightAddress !== confirmed.senderAddress) {
        setTransferWalletAddress("");
        throw new Error("The active QoreX wallet changed and no transfer was submitted.");
      }

      let existingAttempt =
        confirmed.currentAttempt ??
        (await getCurrentTransferAttempt(confirmed.id));
      if (
        existingAttempt &&
        existingAttempt.status !== "released" &&
        existingAttempt.status !== "reserved"
      ) {
        setTransferIntent(await getTransfer(confirmed.id));
        if (existingAttempt.txHash) {
          await verifyTransferAttempt(existingAttempt);
        } else {
          setTransferNotice("A previous broadcast attempt is unresolved. Refresh its status; do not submit another transaction.");
        }
        return;
      }

      let attemptId: string;
      if (existingAttempt?.status === "reserved") {
        attemptId = existingAttempt.id;
      } else {
        attemptId = crypto.randomUUID();
        const reservation = await reserveTransferAttempt(csrfToken, confirmed.id, attemptId);
        existingAttempt = reservation.attempt;
        setTransferIntent({ ...confirmed, currentAttempt: reservation.attempt });
        if (!reservation.created || reservation.attempt.status !== "reserved") {
          throw new Error("An existing transfer attempt is locked. Refresh status before continuing.");
        }
      }

      const started = await startTransferAttempt(csrfToken, confirmed.id, attemptId);
      setTransferIntent({ ...confirmed, currentAttempt: started.attempt });
      if (!started.started || started.attempt.status !== "broadcasting") {
        throw new Error("The backend did not confirm that this transfer may be broadcast.");
      }

      let broadcast: { txHash?: unknown };
      try {
        const signingAddress = await getActiveQorexAddress(confirmed.chainId);
        if (signingAddress !== confirmed.senderAddress) {
          setTransferWalletAddress("");
          throw new Error("The active QoreX wallet changed; the transaction was not signed.");
        }
        const message = MsgSend.fromPartial({
          fromAddress: confirmed.senderAddress,
          toAddress: confirmed.recipientAddress,
          amount: [{ denom: confirmed.denom, amount: confirmed.amountBaseUnits }],
        });
        broadcast = await qorexSignAndBroadcast({
          chainId: confirmed.chainId,
          messages: [{ typeUrl: MsgSend.typeUrl, value: MsgSend.encode(message).finish() }],
          memo: confirmed.memo,
        });
      } catch (cause) {
        try {
          await markTransferAttemptUnknown(csrfToken, confirmed.id, attemptId);
        } catch {
          // The attempt remains locked even if the status update is unavailable.
        }
        setTransferError(
          `QoreX did not return a confirmed result. The broadcast outcome is unknown; do not send again. ${errorMessage(cause)}`,
        );
        setTransferIntent(await getTransfer(confirmed.id).catch(() => confirmed));
        return;
      }

      const txHash = normalizeTransactionHash(broadcast?.txHash);
      if (!txHash) {
        try {
          await markTransferAttemptUnknown(csrfToken, confirmed.id, attemptId);
        } catch {
          // Preserve the server-side lock when QoreX returns no usable hash.
        }
        setTransferError("QoreX returned no usable transaction hash. The broadcast outcome is unknown; do not send again.");
        setTransferIntent(await getTransfer(confirmed.id).catch(() => confirmed));
        return;
      }

      try {
        const associated = await associateTransferAttemptHash(
          csrfToken,
          confirmed.id,
          attemptId,
          txHash,
        );
        if (associated.id !== attemptId || normalizeTransactionHash(associated.txHash) !== txHash) {
          throw new Error("The backend associated a different transaction hash.");
        }
      } catch (cause) {
        const current = await getCurrentTransferAttempt(confirmed.id).catch(() => null);
        if (
          !current ||
          current.id !== attemptId ||
          normalizeTransactionHash(current.txHash) !== txHash
        ) {
          setTransferError(
            `QoreX returned ${txHash}, but QDefAI has not confirmed its association. Do not retry. ${errorMessage(cause)}`,
          );
          setTransferIntent(await getTransfer(confirmed.id).catch(() => confirmed));
          return;
        }
      }

      await verifyTransferAttempt({
        id: attemptId,
        transferId: confirmed.id,
        status: "hash_recorded",
        txHash,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    } catch (cause) {
      setTransferError(errorMessage(cause));
      if (transferIntent) {
        setTransferIntent(await getTransfer(transferIntent.id).catch(() => transferIntent));
      }
    } finally {
      setTransferBusy(false);
    }
  }

  async function startOrder(): Promise<void> {
    if (
      !csrfToken ||
      !selectedServiceId ||
      (needsRecipientPhone && !recipientPhone.trim()) ||
      paymentInvocationGateRef.current?.isActive()
    ) return;
    setError("");
    setCreatingOrder(true);
    try {
      const order = await createOrder(
        csrfToken,
        selectedServiceId,
        needsRecipientPhone ? recipientPhone.trim() : undefined,
      );
      selectedOrderRef.current = order.id;
      setSelectedOrder(order);
      setAddress("");
      setRecipientPhone("");
      setBound(false);
      setPaymentState({ status: "idle" });
      setOrderRefreshState("idle");
      setOrderRefreshError("");
      setRecoveryWarning("");
      await refreshOrders(order.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreatingOrder(false);
    }
  }

  async function requestTelegramLinkChallenge(): Promise<void> {
    if (!csrfToken || creatingTelegramChallenge) return;
    setCreatingTelegramChallenge(true);
    setTelegramChallengeError("");
    setTelegramChallenge(null);
    setTelegramChallengeExpired(false);
    try {
      setTelegramChallenge(await createTelegramLinkChallenge(csrfToken));
    } catch (cause) {
      setTelegramChallengeError(errorMessage(cause));
    } finally {
      setCreatingTelegramChallenge(false);
    }
  }

  async function loadWalletBalances(): Promise<void> {
    if (!csrfToken || balanceLoading || paymentOperationActive) return;
    const requestId = ++balanceRequestRef.current;
    let requestedAddress: string | null = null;
    let canKeepSnapshot = Boolean(balanceResponse);
    setBalanceLoading(true);
    setBalanceError("");
    setBalanceStale(Boolean(balanceResponse));

    try {
      const wallet = await connectDianaWallet();
      requestedAddress = wallet.address;
      canKeepSnapshot = balanceResponse?.address === requestedAddress;
      setBalanceAddress(requestedAddress);
      if (!canKeepSnapshot) {
        setBalanceResponse(null);
        setBalanceStale(false);
      }

      const needsProof =
        Boolean(telegramPairingToken) ||
        !walletAssociation ||
        walletAssociation.address !== requestedAddress ||
        walletAssociation.chainId !== DIANA_CHAIN_ID;
      if (needsProof) {
        const challenge = await createWalletAssociationChallenge(
          csrfToken,
          requestedAddress,
          telegramPairingToken || undefined,
        );
        const signature = await wallet.signMessage(challenge.message);
        const completion = await completeWalletAssociation(
          csrfToken,
          challenge.challengeId,
          signature,
        );
        setWalletAssociation(completion.association);
        setWalletAssociationError("");
        if (telegramPairingToken) {
          setTelegramPairingToken("");
          setTelegramPairing(null);
          setTelegramPairingNotice(
            completion.telegramNotified
              ? "Telegram is now linked to this QDefAI account and verified wallet."
              : "Telegram linking completed. The bot could not be notified; return to Telegram and use /start.",
          );
        }
      }

      const result = await getWalletBalances(csrfToken, requestedAddress);
      if (requestId !== balanceRequestRef.current) return;
      setBalanceAddress(result.address);
      setBalanceResponse(result);
      setBalanceStale(false);
    } catch (cause) {
      if (requestId !== balanceRequestRef.current) return;
      setBalanceError(errorMessage(cause));
      setBalanceStale(canKeepSnapshot && Boolean(balanceResponse));
      if (requestedAddress && !canKeepSnapshot) setBalanceResponse(null);
    } finally {
      if (requestId === balanceRequestRef.current) setBalanceLoading(false);
    }
  }

  async function cancelTelegramWalletPairing(): Promise<void> {
    if (!csrfToken || !telegramPairingToken || telegramPairingLoading) return;
    setTelegramPairingLoading(true);
    setTelegramPairingError("");
    try {
      await cancelTelegramPairing(csrfToken, telegramPairingToken);
      setTelegramPairingToken("");
      setTelegramPairing(null);
      setTelegramPairingNotice("Telegram pairing was cancelled. No account or wallet association was changed.");
    } catch (cause) {
      setTelegramPairingError(errorMessage(cause));
    } finally {
      setTelegramPairingLoading(false);
    }
  }

  async function connect(): Promise<void> {
    if (!selectedIntent || !session) return;
    if (paymentState.status !== "idle" && paymentState.status !== "ready") return;
    if (selectedOrder?.status !== "pending_payment") {
      setError("This order is not awaiting payment.");
      return;
    }
    if (
      !hasCurrentPaymentTerms(selectedOrder) ||
      selectedOrder.paymentIntent.id !== selectedIntent.id
    ) {
      setError(UNSUPPORTED_PAYMENT_TERMS_MESSAGE);
      return;
    }
    if (Date.now() >= selectedIntent.expiresAt) {
      setError("This payment request has expired. Create a new order to continue.");
      return;
    }
    setError("");
    setPaymentState({ status: "connecting" });

    try {
      const native = getQorexNative();
      if (!native) {
        throw new Error("QoreX was not found. Open this page in QoreX's dApp browser and try again.");
      }
      if (!hasCapability(native, "signAndBroadcast") || typeof native.signAndBroadcast !== "function") {
        throw new Error("This QoreX version does not advertise native signAndBroadcast support.");
      }

      await native.enable(selectedIntent.chainId);
      const key = await native.getKey(selectedIntent.chainId);
      setPaymentState({ status: "binding" });
      await bindSender(csrfToken, selectedIntent.id, key.bech32Address);
      setAddress(key.bech32Address);
      setBound(true);
      setPaymentState({ status: "ready" });
    } catch (cause) {
      setBound(false);
      setPaymentState({ status: "idle" });
      setError(errorMessage(cause));
    }
  }

  async function verifyRecordedAttempt(
    order: Order,
    attemptId: string,
    hash: string,
    recoveredVerification?: VerificationResult,
    refreshGlobalGuardAfter = true,
  ): Promise<void> {
    if (!csrfToken) return;
    const cleanHash = normalizeTransactionHash(hash);
    if (!cleanHash) {
      setPaymentState({
        status: "recovery_required",
        attemptId,
        reason: "The saved transaction hash is invalid. This intent will remain locked.",
      });
      setError("The saved transaction hash is invalid. This intent will remain locked.");
      return;
    }
    setError("");
    setOrderRefreshState("idle");
    setOrderRefreshError("");
    setPaymentState({ status: "verifying", txHash: cleanHash });
    setVerificationInProgressOrderId(order.id);
    try {
      writePaymentAttempt(window.localStorage, {
        intentId: order.paymentIntent.id,
        attemptId,
        status: "verifying",
        txHash: cleanHash,
      });
    } catch (cause) {
      setRecoveryWarning(`Could not update saved recovery data: ${errorMessage(cause)} The existing safety lock remains in place.`);
    }

    try {
      const outcome = await verifyPaymentAttempt(order, cleanHash, {
        attemptId,
        verify: async (intentId, _txHash, recordedAttemptId) => {
          if (recoveredVerification) return recoveredVerification;
          if (!recordedAttemptId) throw new Error("Missing backend payment-attempt ID.");
          return (
            await verifyRecordedPaymentAttempt(csrfToken, intentId, recordedAttemptId)
          ).verification;
        },
        getOrder,
        onOrderRefreshStart: () => {
          if (selectedOrderRef.current === order.id) setOrderRefreshState("refreshing");
        },
      });
      if (selectedOrderRef.current !== order.id) return;
      setPaymentState(outcome.payment);
      if (outcome.order) applyOrder(outcome.order);
      setOrderRefreshState(outcome.orderRefresh);
      if (outcome.orderRefresh === "order_refresh_failed") {
        setOrderRefreshError(
          outcome.payment.status === "verified"
            ? "Payment verification succeeded, but the latest order could not be retrieved. Retry order retrieval; do not send payment again."
            : "Could not retrieve the authoritative order status. Retry order retrieval before taking further action.",
        );
      }

      if (
        outcome.payment.status === "pending" ||
        outcome.payment.status === "unavailable" ||
        outcome.payment.status === "rejected" ||
        outcome.payment.status === "reconciliation_pending"
      ) {
        const status: StoredAttemptStatus =
          outcome.payment.status === "unavailable" ? "unavailable" : outcome.payment.status;
        try {
          writePaymentAttempt(window.localStorage, {
            intentId: order.paymentIntent.id,
            attemptId,
            status,
            txHash: cleanHash,
          });
        } catch (cause) {
          setRecoveryWarning(`Could not update saved recovery data: ${errorMessage(cause)} This intent remains locked.`);
        }
      }
      if (outcome.payment.status === "unavailable") {
        setError(errorMessage(outcome.error));
      } else if (outcome.orderRefresh === "order_refresh_failed") {
        setOrderRefreshError((current) =>
          current ? `${current} ${errorMessage(outcome.error)}` : errorMessage(outcome.error),
        );
      }
      if (outcome.payment.status === "verified") {
        try {
          writePaymentAttempt(window.localStorage, {
            intentId: order.paymentIntent.id,
            attemptId,
            status: "verified",
            txHash: cleanHash,
          });
        } catch (cause) {
          setRecoveryWarning(`Could not update saved recovery data: ${errorMessage(cause)} The backend payment remains authoritative.`);
        }
      }
    } finally {
      setVerificationInProgressOrderId((current) => (current === order.id ? null : current));
      if (refreshGlobalGuardAfter) {
        void refreshGlobalPaymentGuard(undefined, undefined, true);
      }
    }
  }

  async function recoverOrderAttempt(
    order: Order,
    searchLostHash = false,
    refreshGuardAfter = true,
  ): Promise<void> {
    if (!csrfToken) return;
    const intentId = order.paymentIntent.id;
    let local: StoredPaymentAttempt | null = null;
    let localReadError: unknown;
    try {
      local = readPaymentAttempt(window.localStorage, intentId);
    } catch (cause) {
      localReadError = cause;
    }

    let remote: PaymentAttempt | null;
    try {
      remote = await getCurrentPaymentAttempt(intentId);
    } catch (cause) {
      if (selectedOrderRef.current !== order.id) return;
      if (searchLostHash) {
        setError(errorMessage(cause));
        return;
      }
      if (order.status === "paid" && normalizeTransactionHash(order.paymentIntent.txHash)) {
        const attemptedHash = local?.txHash;
        setPaymentState(
          attemptedHash
            ? reconcileOrderRead(
                {
                  status: "rejected",
                  txHash: attemptedHash,
                  reason: "The backend attempt could not be retrieved.",
                },
                order,
              )
            : restorePaymentState(order, null),
        );
      } else {
        setPaymentState({
          status: "recovery_required",
          attemptId: local?.attemptId,
          txHash: local?.txHash ?? undefined,
          reason: "Could not retrieve the backend payment-attempt status. Do not submit payment.",
        });
      }
      setError(errorMessage(cause));
      return;
    }

    let currentOrder = order;
    let orderReadSucceeded = false;
    try {
      currentOrder = await getOrder(order.id);
      orderReadSucceeded = true;
      if (selectedOrderRef.current === order.id) {
        applyOrder(currentOrder);
        setOrderRefreshState("refreshed");
        setOrderRefreshError("");
      }
    } catch (cause) {
      if (selectedOrderRef.current === order.id) {
        setOrderRefreshState("order_refresh_failed");
        setOrderRefreshError(errorMessage(cause));
      }
    }
    if (selectedOrderRef.current !== order.id) return;

    let remoteHash = normalizeTransactionHash(remote?.txHash);
    const localHash = local?.txHash ?? null;
    if (currentOrder.status === "paid") {
      const attemptedHash = localHash ?? remoteHash;
      const verifiedBackendAttempt =
        remote?.status === "verified" ||
        local?.status === "verified" ||
        local?.status === "reconciliation_pending";
      setPaymentState(
        attemptedHash
          ? reconcileOrderRead(
              verifiedBackendAttempt
                ? {
                    status: "reconciliation_pending",
                    txHash: attemptedHash,
                    reason: "Backend verification succeeded, but the order records a different accepted transaction.",
                  }
                : {
                    status: "rejected",
                    txHash: attemptedHash,
                    reason: "The attempted transaction is not the order's accepted payment.",
                  },
              currentOrder,
            )
          : restorePaymentState(currentOrder, null),
      );
      setError(localReadError ? errorMessage(localReadError) : "");
      return;
    }

    if (!remote) {
      if (local?.status === "reserving" && local.attemptId) {
        const attemptId = local.attemptId;
        try {
          clearPaymentAttempt(window.localStorage, intentId);
          local = null;
        } catch (cause) {
          setPaymentState({
            status: "recovery_required",
            attemptId,
            reason: "No backend attempt was found, but the local reservation marker could not be cleared.",
          });
          setError(errorMessage(cause));
          return;
        }
      }
      if (local) {
        setPaymentState({
          status: "recovery_required",
          attemptId: local.attemptId,
          txHash: local.txHash ?? undefined,
          reason: "A local payment-attempt record exists but the backend has no matching attempt. Do not pay again.",
        });
      } else if (orderReadSucceeded) {
        setPaymentState(restorePaymentState(currentOrder, null));
      } else {
        setPaymentState({
          status: "recovery_required",
          reason: "The backend has no current attempt, but the order status could not be refreshed. Do not submit payment.",
        });
      }
      if (localReadError) setError(errorMessage(localReadError));
      return;
    }

    const canRecoverLostHash =
      searchLostHash &&
      !remoteHash &&
      (remote.status === "broadcasting" || remote.status === "broadcast_unknown");
    if (localReadError && !canRecoverLostHash) {
      setPaymentState({
        status: "recovery_required",
        attemptId: remote.id,
        txHash: remoteHash ?? undefined,
        reason: "Saved local payment data is unreadable. The backend attempt remains locked.",
      });
      setError(errorMessage(localReadError));
      return;
    }

    if (localHash && remoteHash && localHash !== remoteHash) {
      setPaymentState({
        status: "recovery_required",
        attemptId: remote.id,
        txHash: localHash,
        reason: "Local and backend records contain conflicting transaction hashes. Do not submit payment.",
      });
      setError("Payment recovery records conflict. Contact support before taking further action.");
      return;
    }

    if (remote.status === "released") {
      if (localHash) {
        setPaymentState({
          status: "recovery_required",
          attemptId: remote.id,
          txHash: localHash,
          reason: "The backend attempt was released but a local transaction hash exists. Do not submit payment.",
        });
        return;
      }
      if (!orderReadSucceeded) {
        setPaymentState({
          status: "recovery_required",
          attemptId: remote.id,
          reason: "The attempt is released, but the order status could not be refreshed. Do not submit payment.",
        });
        return;
      }
      try {
        clearPaymentAttempt(window.localStorage, intentId);
      } catch (cause) {
        setError(errorMessage(cause));
      }
      setPaymentState(restorePaymentState(currentOrder, null));
      return;
    }

    if (localHash && !remoteHash) {
      if (local?.attemptId !== remote.id) {
        setPaymentState({
          status: "recovery_required",
          attemptId: remote.id,
          txHash: localHash,
          reason: "A local transaction hash cannot be matched to this backend attempt. Do not submit payment.",
        });
        return;
      }
      try {
        const associated = await associatePaymentAttemptHash(
          csrfToken,
          intentId,
          remote.id,
          localHash,
        );
        if (
          associated.attempt.id !== remote.id ||
          normalizeTransactionHash(associated.attempt.txHash) !== localHash
        ) {
          throw new Error("Backend did not confirm the saved transaction hash.");
        }
        remote = associated.attempt;
        remoteHash = localHash;
      } catch (cause) {
        setPaymentState({ status: "unavailable", txHash: localHash });
        setError(
          `The saved transaction hash could not be associated with its backend attempt. Do not pay again. ${errorMessage(cause)}`,
        );
        return;
      }
    }

    try {
      storeBackendAttempt(window.localStorage, intentId, remote);
    } catch (cause) {
      setRecoveryWarning(`Could not persist backend recovery data in this browser: ${errorMessage(cause)}`);
    }

    if (remoteHash) {
      if (localHash && localHash !== remoteHash) {
        setPaymentState({
          status: "recovery_required",
          attemptId: remote.id,
          txHash: remoteHash,
          reason: "Local and backend transaction hashes do not match. Do not submit payment.",
        });
        return;
      }
      await verifyRecordedAttempt(currentOrder, remote.id, remoteHash, undefined, refreshGuardAfter);
      return;
    }

    if (remote.status === "reserved") {
      setPaymentState({ status: "reserved", attemptId: remote.id });
      setError(localReadError ? errorMessage(localReadError) : "");
      return;
    }
    if (remote.status === "broadcasting" || remote.status === "broadcast_unknown") {
      if (!searchLostHash) {
        setPaymentState({ status: "broadcast_unknown" });
        setError(localReadError ? errorMessage(localReadError) : "");
        return;
      }

      if (localReadError) {
        setRecoveryWarning(
          `Browser recovery data is unreadable: ${errorMessage(localReadError)} Backend recovery will continue; do not submit payment.`,
        );
      }
      setVerificationInProgressOrderId(order.id);
      try {
        const recovery = await recoverPaymentAttempt(csrfToken, intentId);
        if (selectedOrderRef.current !== order.id) return;
        if (
          recovery.attempt.id !== remote.id ||
          recovery.attempt.paymentIntentId !== intentId
        ) {
          throw new Error("Backend recovery returned a different payment attempt.");
        }
        try {
          storeBackendAttempt(window.localStorage, intentId, recovery.attempt);
        } catch (cause) {
          setRecoveryWarning(
            `Backend recovery returned an attempt, but browser recovery data could not be saved: ${errorMessage(cause)} The backend attempt remains authoritative.`,
          );
        }

        if (recovery.outcome === "already_associated") {
          const recoveredHash = normalizeTransactionHash(recovery.attempt.txHash);
          if (
            !recoveredHash ||
            normalizeTransactionHash(recovery.verification.txHash) !== recoveredHash
          ) {
            const result = await reconcilePaymentAttemptRecovery(order, recovery, { getOrder });
            if (selectedOrderRef.current !== order.id) return;
            setPaymentState(result.payment);
            setError("");
            return;
          }
          await verifyRecordedAttempt(
            order,
            recovery.attempt.id,
            recoveredHash,
            recovery.verification,
            false,
          );
          return;
        }

        const result = await reconcilePaymentAttemptRecovery(order, recovery, { getOrder });
        if (selectedOrderRef.current !== order.id) return;
        setPaymentState((current) => {
          if (result.payment.status !== "recovery_required") return result.payment;
          const currentAttemptId = "attemptId" in current ? current.attemptId : undefined;
          const currentTxHash = "txHash" in current ? current.txHash : undefined;
          return {
            ...result.payment,
            attemptId: result.payment.attemptId ?? currentAttemptId,
            txHash: result.payment.txHash ?? currentTxHash,
          };
        });
        setError("");
      } catch (cause) {
        if (selectedOrderRef.current === order.id) {
          setError(
            cause instanceof ApiResponseError && cause.statusCode === 409
              ? `Recovery conflict: ${errorMessage(cause)}`
              : errorMessage(cause),
          );
        }
      } finally {
        setVerificationInProgressOrderId((current) => (current === order.id ? null : current));
        if (refreshGuardAfter) {
          void refreshGlobalPaymentGuard(undefined, undefined, true);
        }
      }
      return;
    }
    setPaymentState({
      status: "recovery_required",
      attemptId: remote.id,
      reason: `Backend attempt status "${remote.status}" has no transaction hash. Do not submit payment.`,
    });
  }

  async function retryPaymentRecovery(): Promise<void> {
    const order = selectedOrder;
    if (!order || recoveryLoadingOrderRef.current !== null) return;
    recoveryLoadingOrderRef.current = order.id;
    setError("");
    setRecoveryLoadingOrderId(order.id);
    try {
      await recoverOrderAttempt(order, true);
    } finally {
      if (recoveryLoadingOrderRef.current === order.id) {
        recoveryLoadingOrderRef.current = null;
      }
      setRecoveryLoadingOrderId((current) => (current === order.id ? null : current));
    }
  }

  async function releaseUnusedAttempt(): Promise<void> {
    if (!selectedOrder || !csrfToken || paymentState.status !== "reserved") return;
    let attempt: StoredPaymentAttempt | null;
    try {
      attempt = readPaymentAttempt(window.localStorage, selectedOrder.paymentIntent.id);
    } catch (cause) {
      setError(errorMessage(cause));
      return;
    }
    if (
      attempt &&
      attempt.attemptId &&
      attempt.attemptId !== paymentState.attemptId
    ) {
      setError("The local reservation does not match the backend attempt. Reconcile before releasing.");
      return;
    }

    try {
      const result = await releasePaymentAttempt(
        csrfToken,
        selectedOrder.paymentIntent.id,
        paymentState.attemptId,
      );
      if (result.attempt.status !== "released" || result.attempt.txHash) {
        setPaymentState({
          status: "recovery_required",
          attemptId: result.attempt.id,
          reason: "The backend did not confirm a safe release. Do not submit payment.",
        });
        return;
      }
      try {
        clearPaymentAttempt(window.localStorage, selectedOrder.paymentIntent.id);
      } catch (cause) {
        setRecoveryWarning(`The backend released this reservation, but browser recovery data could not be cleared: ${errorMessage(cause)}`);
      }
      setPaymentState(bound ? { status: "ready" } : { status: "idle" });
      setError("");
      await refreshGlobalPaymentGuard(undefined, undefined, true);
    } catch (cause) {
      setError(errorMessage(cause));
      await recoverOrderAttempt(selectedOrder);
    }
  }

  async function sendPayment(): Promise<void> {
    const order = selectedOrder;
    const intent = selectedIntent;
    const invocationGate = paymentInvocationGateRef.current;
    if (order?.status === "pending_payment" && !hasCurrentPaymentTerms(order)) {
      setError(UNSUPPORTED_PAYMENT_TERMS_MESSAGE);
      return;
    }
    if (
      !intent ||
      !address ||
      !bound ||
      !order ||
      !session ||
      order.status !== "pending_payment" ||
      !canInitiatePayment(paymentState, hasSavedAttempt) ||
      globalPaymentGuard.status !== "clear" ||
      !invocationGate ||
      !invocationGate.tryAcquire()
    ) return;
    if (Date.now() >= intent.expiresAt) {
      invocationGate.release();
      setError("This payment request has expired. Create a new order to continue.");
      return;
    }
    const orderId = order.id;
    const intentId = intent.id;
    setError("");
    setPaymentOperationActive(true);
    let attemptId: string | undefined;
    try {
      let latestOrders: Order[];
      try {
        latestOrders = await listOrders();
        setOrders(latestOrders);
      } catch (cause) {
        const result: GlobalPaymentGuardResult = {
          status: "unavailable",
          reason: errorMessage(cause),
        };
        setGlobalPaymentGuard(result);
        setError("Could not confirm payment-attempt status for every order. Payment is disabled.");
        return;
      }
      const preflight = await refreshGlobalPaymentGuard(latestOrders, undefined, true);
      if (preflight.status !== "clear") {
        setError(
          preflight.status === "blocked"
            ? `Payment is blocked by unresolved order ${preflight.order.serviceName}. Open that order and reconcile it first.`
            : "Could not confirm payment-attempt status for every order. Payment is disabled.",
        );
        return;
      }
      const currentOrder = latestOrders.find((item) => item.id === orderId);
      if (!currentOrder || currentOrder.status !== "pending_payment") {
        setError("This order is no longer awaiting payment. Refresh the order history before continuing.");
        return;
      }
      if (
        !hasCurrentPaymentTerms(currentOrder) ||
        currentOrder.paymentIntent.id !== intentId
      ) {
        setError(UNSUPPORTED_PAYMENT_TERMS_MESSAGE);
        return;
      }
      if (Date.now() >= intent.expiresAt) {
        setError("This payment request has expired. Create a new order to continue.");
        return;
      }

      const paymentAttemptId = crypto.randomUUID();
      attemptId = paymentAttemptId;
      const message = MsgSend.fromPartial({
        fromAddress: address,
        toAddress: intent.recipient,
        amount: [{ denom: intent.denom, amount: intent.amountBaseUnits }],
      });
      let outcome: PersistentBroadcastOutcome;
      try {
        outcome = await broadcastWithBackendAttempt(
          window.localStorage,
          intentId,
          attemptId,
          {
            reserve: (paymentIntentId, id) =>
              reservePaymentAttempt(csrfToken, paymentIntentId, id),
            start: (paymentIntentId, id) =>
              startPaymentAttempt(csrfToken, paymentIntentId, id),
            markUnknown: (paymentIntentId, id) =>
              markPaymentAttemptUnknown(csrfToken, paymentIntentId, id),
            associateHash: (paymentIntentId, id, hash) =>
              associatePaymentAttemptHash(csrfToken, paymentIntentId, id, hash),
            getCurrent: getCurrentPaymentAttempt,
          },
          async () => {
            let currentOrders: Order[];
            try {
              currentOrders = await listOrders();
              setOrders(currentOrders);
            } catch (cause) {
              const result: GlobalPaymentGuardResult = {
                status: "unavailable",
                reason: errorMessage(cause),
              };
              setGlobalPaymentGuard(result);
              throw new GlobalPaymentGuardError(result);
            }
            const guard = await refreshGlobalPaymentGuard(
              currentOrders,
              { intentId, attemptId: paymentAttemptId },
              true,
            );
            if (guard.status !== "clear") throw new GlobalPaymentGuardError(guard);
            const latestSelectedOrder = currentOrders.find((item) => item.id === orderId);
            if (
              !latestSelectedOrder ||
              latestSelectedOrder.status !== "pending_payment" ||
              !hasCurrentPaymentTerms(latestSelectedOrder) ||
              latestSelectedOrder.paymentIntent.id !== intentId ||
              Date.now() >= intent.expiresAt
            ) {
              const result: GlobalPaymentGuardResult = {
                status: "unavailable",
                order: latestSelectedOrder,
                reason: "The selected order is no longer eligible for payment.",
              };
              setGlobalPaymentGuard(result);
              throw new GlobalPaymentGuardError(result);
            }
            return qorexSignAndBroadcast({
              chainId: intent.chainId,
              messages: [{ typeUrl: MsgSend.typeUrl, value: MsgSend.encode(message).finish() }],
              memo: intent.memo,
            });
          },
          (state) => {
            if (selectedOrderRef.current === orderId) setPaymentState(state);
          },
          () => selectedOrderRef.current === orderId,
        );
      } catch (cause) {
        if (selectedOrderRef.current === orderId) {
          setPaymentState({
            status: "recovery_required",
            attemptId,
            reason: "Payment could not complete safely. Reconcile status; do not submit again.",
          });
          setError(errorMessage(cause));
        }
        return;
      }

      if (selectedOrderRef.current !== orderId) return;

      if (outcome.status === "locked") {
        setPaymentState(restorePaymentState(order, outcome.attempt));
        setError("A payment attempt is already recorded for this intent. Reconcile it before sending again.");
        await recoverOrderAttempt(order, false, false);
        return;
      }
      if (outcome.status === "preflight_failed") {
        setPaymentState({
          status: "recovery_required",
          attemptId,
          reason: "The backend did not confirm that payment broadcasting may begin. Do not retry until status is reconciled.",
        });
        setError(errorMessage(outcome.error));
        await recoverOrderAttempt(order, false, false);
        return;
      }
      if (outcome.status === "broadcast_unknown") {
        if (outcome.error instanceof GlobalPaymentGuardError) {
          setPaymentState({
            status: "recovery_required",
            attemptId,
            reason: "The final global payment check stopped before QoreX was invoked. The backend attempt remains locked for reconciliation.",
          });
          setError(`No wallet request was made. ${outcome.error.message}`);
          return;
        }
        setPaymentState({ status: "broadcast_unknown" });
        if (outcome.persistenceError) {
          setRecoveryWarning(
            `Could not update the saved recovery status: ${errorMessage(outcome.persistenceError)} The pre-broadcast marker remains locked.`,
          );
        }
        if (outcome.backendError) {
          setRecoveryWarning(
            `The backend could not update the attempt status: ${errorMessage(outcome.backendError)} The reservation remains locked.`,
          );
        }
        setError(
          `QoreX did not return a usable result. The broadcast outcome is unknown; do not retry this intent. ${
            outcome.error ? errorMessage(outcome.error) : ""
          }`.trim(),
        );
        return;
      }

      if (outcome.persistenceError) {
        setRecoveryWarning(
          `QoreX returned a transaction hash, but it could not be saved for reload recovery: ${errorMessage(outcome.persistenceError)} The safety lock remains in place.`,
        );
      }
      if (!outcome.hashAssociated) {
        setPaymentState({ status: "unavailable", txHash: outcome.txHash });
        setError(
          `QoreX returned transaction ${outcome.txHash}, but the backend did not confirm its association. Do not send again; retry recovery.`,
        );
        setRecoveryWarning(
          outcome.associationError
            ? errorMessage(outcome.associationError)
            : "The backend has not confirmed the transaction hash association.",
        );
        return;
      }
      setPaymentState({ status: "verifying", txHash: outcome.txHash });
      await verifyRecordedAttempt(order, attemptId, outcome.txHash, undefined, false);
    } catch (cause) {
      if (selectedOrderRef.current === orderId) {
        setPaymentState({
          status: "recovery_required",
          ...(attemptId ? { attemptId } : {}),
          reason: "Payment operation could not complete safely. Reconcile status; do not submit again.",
        });
        setError(errorMessage(cause));
      }
    } finally {
      invocationGate.release();
      setPaymentOperationActive(false);
      void refreshGlobalPaymentGuard(undefined, undefined, true);
    }
  }

  async function retryOrderRetrieval(): Promise<void> {
    if (!selectedOrder) return;
    const orderId = selectedOrder.id;
    setOrderRefreshState("refreshing");
    setOrderRefreshError("");
    try {
      const result = await retrieveOrderAndReconcileIfSelected(
        orderId,
        () => selectedOrderRef.current,
        paymentState,
        getOrder,
      );
      if (!result) return;
      applyOrder(result.order);
      setOrderRefreshState("refreshed");
      setPaymentState(result.payment);
    } catch (cause) {
      if (selectedOrderRef.current !== orderId) return;
      setOrderRefreshState("order_refresh_failed");
      setOrderRefreshError(errorMessage(cause));
    }
  }

  const hasSavedAttempt = (() => {
    if (!selectedIntent) return false;
    try {
      return readPaymentAttempt(window.localStorage, selectedIntent.id) !== null;
    } catch {
      return true;
    }
  })();
  const searchingSelectedOrder = Boolean(
    selectedOrder && recoveryLoadingOrderId === selectedOrder.id,
  );
  const canSend = Boolean(
    selectedIntent &&
      selectedOrder?.status === "pending_payment" &&
      hasCurrentPaymentTerms(selectedOrder) &&
      !intentExpired &&
      address &&
      bound &&
      globalPaymentGuard.status === "clear" &&
      !paymentInvocationGateRef.current?.isActive() &&
      canInitiatePayment(paymentState, hasSavedAttempt),
  );
  const walletAuthorizedForPayment = Boolean(
    address &&
      walletAssociation?.address === address &&
      walletAssociation.chainId === DIANA_CHAIN_ID,
  );
  const checkoutCanConnectWallet = Boolean(
    selectedOrder?.status === "pending_payment" &&
      !address &&
      (paymentState.status === "idle" ||
        paymentState.status === "connecting" ||
        paymentState.status === "binding"),
  );
  const checkoutCanAuthorizeWallet = Boolean(
    selectedOrder?.status === "pending_payment" &&
      address &&
      !walletAuthorizedForPayment &&
      paymentState.status === "ready",
  );
  const activeCheckoutNeedsWalletAction =
    checkoutCanConnectWallet || checkoutCanAuthorizeWallet;
  const paymentLabel =
    paymentState.status === "verified"
      ? "Verified by the backend"
      : paymentState.status === "pending"
        ? "Pending chain confirmation; verification was not accepted"
        : paymentState.status === "unavailable"
          ? "Backend verification is unavailable; payment is not accepted"
          : paymentState.status === "rejected"
            ? `Rejected: ${paymentState.reason}`
            : paymentState.status === "reserved"
              ? "Awaiting payment"
              : paymentState.status === "reconciliation_pending"
                ? "Backend verification succeeded; order reconciliation pending"
                : paymentState.status === "recovery_required"
                  ? "Recovery required"
                  : paymentState.status === "broadcast_unknown"
                    ? "Broadcast outcome unknown"
                    : paymentState.status === "broadcasting"
                      ? "Waiting for QoreX..."
                      : paymentState.status === "verifying"
                        ? "Checking with the backend..."
                        : paymentState.status === "reserving"
                          ? "Reserving a payment attempt..."
                          : "Not submitted";
  const currentTxHash =
    "txHash" in paymentState ? paymentState.txHash : "";
  const orderAcceptedHash =
    selectedOrder?.status === "paid" && selectedOrder.paymentIntent.status === "paid"
      ? normalizeTransactionHash(selectedOrder.paymentIntent.txHash)
      : null;
  const selectedOrderVerified = orderAcceptedHash !== null;
  const distinctAcceptedHash =
    paymentState.status === "rejected"
      ? paymentState.acceptedTxHash ?? orderAcceptedHash
      : null;
  const transferAttempt = transferIntent?.currentAttempt ?? null;
  const transferAttemptHasHash = Boolean(transferAttempt?.txHash);
  const transferCanStart = Boolean(
    transferIntent &&
      (transferIntent.status === "pending" || transferIntent.status === "confirmed") &&
      (!transferAttempt ||
        transferAttempt.status === "reserved" ||
        transferAttempt.status === "released"),
  );
  const transferStatusLabel = !transferIntent
    ? "Not loaded"
    : transferIntent.status === "verified"
      ? "Verified by QoreChain"
      : transferIntent.status === "failed"
        ? "Failed or expired"
        : transferAttempt?.status === "broadcasting" ||
            transferAttempt?.status === "broadcast_unknown"
          ? "Broadcast outcome unresolved"
          : transferAttempt?.status === "hash_recorded" ||
              transferAttempt?.status === "pending"
            ? "Awaiting independent verification"
            : transferAttempt?.status === "rejected"
              ? "Rejected by independent verification"
              : transferIntent.status === "confirmed"
                ? "Awaiting QoreX signing"
                : "Awaiting sender approval";

  return (
    <main className="shell">
      <header className="header">
        <div className="brand">
          <div className="mark">Q</div>
          <div>
            <p className="eyebrow">QDEFAI / QORECHAIN NATIVE PAYMENTS</p>
            <h1>QDefAI</h1>
          </div>
        </div>
        <span
          className="network"
          title={
            networkStatus?.lastSuccessfulCheckAt === null ||
            networkStatus?.lastSuccessfulCheckAt === undefined
              ? "No successful network-status check recorded in this process."
              : `Latest block time: ${networkStatus.latestBlockTime ?? "Unavailable"}; last successful check: ${new Date(networkStatus.lastSuccessfulCheckAt).toISOString()}`
          }
        >
          DIANA TESTNET ·{" "}
          {!networkStatus && !networkStatusUnavailable
            ? "CHECKING"
            : networkStatus?.connectivity === "connected"
              ? `CONNECTED · BLOCK ${networkStatus.latestBlockHeight}`
              : "UNAVAILABLE"}
        </span>
      </header>

      <nav className="primary-nav" aria-label="Dashboard sections">
        <a href="#wallet">Wallet</a>
        <a href="#services">Payments</a>
        <a href="#history">Activity</a>
        <a href="#telegram">Telegram</a>
        <a href="#roadmap">Roadmap</a>
      </nav>

      <section className="intro" id="overview">
        <p className="eyebrow">NON-CUSTODIAL TEST</p>
        <h2>Native QOR payments, verified by the backend</h2>
        <p>
          Review the fixed QOR payment details and approve a native transaction in QoreX.
          Airtime and data are sent to Reloadly only after Diana verifies payment; no payment is automatic.
        </p>
      </section>

      {(transferCheckoutToken || transferIntent) && (
        <section className="card" aria-labelledby="transfer-checkout-title">
          <div className="card-heading">
            <div>
              <p className="eyebrow">RECIPIENT-BOUND QOR TRANSFER</p>
              <h2 id="transfer-checkout-title">Review and approve transfer</h2>
            </div>
            <span className={`status-dot ${transferIntent?.status === "verified" ? "ready" : ""}`} />
          </div>
          {transferLoading && <p role="status" className="muted">Loading transfer details...</p>}
          {!transferLoading && !transferIntent && transferError && (
            <p className="error" role="alert">{transferError}</p>
          )}
          {transferIntent && (
            <>
              <dl className="order-details">
                <div>
                  <dt>Transfer intent</dt>
                  <dd className="mono wrap">{transferIntent.id}</dd>
                </div>
                <div>
                  <dt>Sender wallet</dt>
                  <dd className="mono wrap">{transferIntent.senderAddress}</dd>
                </div>
                <div>
                  <dt>Recipient</dt>
                  <dd>@{transferIntent.recipientUsername} (Telegram ID {transferIntent.recipientTelegramId})</dd>
                </div>
                <div>
                  <dt>Recipient wallet</dt>
                  <dd className="mono wrap">{transferIntent.recipientAddress}</dd>
                </div>
                <div>
                  <dt>Amount</dt>
                  <dd>
                    {formatQor(transferIntent.amountBaseUnits)} ({transferIntent.amountBaseUnits} uqor)
                    <small className="muted">
                      {QOR_DEMO_RATE_LABEL}: {formatQorDemoQuote(transferIntent.amountBaseUnits)}. No swap is executed.
                    </small>
                  </dd>
                </div>
                <div>
                  <dt>Network / memo</dt>
                  <dd>{transferIntent.chainId} · <span className="mono wrap">{transferIntent.memo}</span></dd>
                </div>
                <div>
                  <dt>Network fee</dt>
                  <dd>Shown by QoreX before signing; separate from the transfer amount.</dd>
                </div>
                <div>
                  <dt>Status</dt>
                  <dd>{transferStatusLabel}</dd>
                </div>
                {transferIntent.txHash && (
                  <div>
                    <dt>Transaction hash</dt>
                    <dd className="mono wrap">{transferIntent.txHash}</dd>
                  </div>
                )}
              </dl>
              {transferIntent.status === "failed" && (
                <p className="error" role="alert">
                  This transfer cannot be signed. Its checkout expired or a bound wallet association changed.
                </p>
              )}
              {transferAttempt && ["broadcasting", "broadcast_unknown"].includes(transferAttempt.status) && (
                <p className="muted" role="alert">
                  A transaction may have been submitted. Do not retry; refresh this transfer and reconcile its recorded status.
                </p>
              )}
              {transferNotice && <p className="muted" role="status">{transferNotice}</p>}
              {transferError && <p className="error" role="alert">{transferError}</p>}
              {transferIntent.expiresAt <= currentTime && transferIntent.status !== "verified" && (
                <p className="error" role="alert">
                  This transfer checkout has expired. No new transaction may be started.
                </p>
              )}
              {(transferIntent.status === "pending" || transferIntent.status === "confirmed") &&
                transferIntent.expiresAt > currentTime && (
                <>
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => void connectTransferWallet()}
                    disabled={transferBusy || transferLoading}
                  >
                    {transferWalletAddress === transferIntent.senderAddress
                      ? "Reconnect sender wallet"
                      : "Connect matching QoreX wallet"}
                  </button>
                  {transferWalletAddress && (
                    <p className="muted mono wrap">Connected sender: {transferWalletAddress}</p>
                  )}
                  {transferCanStart && (
                    <button
                      className="button primary"
                      type="button"
                      onClick={() => void approveAndSendTransfer()}
                      disabled={
                        transferBusy ||
                        !csrfToken ||
                        transferWalletAddress !== transferIntent.senderAddress
                      }
                    >
                      {transferBusy ? "Processing transfer..." : "Approve and review in QoreX"}
                    </button>
                  )}
                </>
              )}
              {transferAttempt?.status === "reserved" && (
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => void cancelUnsentTransferAttempt()}
                  disabled={transferBusy || !csrfToken}
                >
                  Release unsent reservation
                </button>
              )}
              {transferAttempt && transferAttemptHasHash && transferAttempt.status !== "verified" && (
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => void verifyTransferAttempt(transferAttempt)}
                  disabled={transferBusy || !csrfToken}
                >
                  {transferBusy ? "Checking..." : "Check independent verification"}
                </button>
              )}
              <button
                className="button secondary"
                type="button"
                onClick={() => void refreshTransferStatus()}
                disabled={transferBusy}
              >
                Refresh transfer status
              </button>
              <p className="expiry">
                Expires {new Date(transferIntent.expiresAt).toLocaleString()}. QDefAI reports success only after independent Diana transaction verification.
              </p>
            </>
          )}
        </section>
      )}

      <section className="card" id="wallet" aria-labelledby="wallet-balances-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">DIANA TESTNET / READ ONLY</p>
            <h2 id="wallet-balances-title">Wallet balances</h2>
          </div>
        </div>
        <p className="muted">
          Connect QoreX to read QOR, fUSD, fETH and fBTC. A new or changed wallet requires an explicit,
          readable QoreX message signature so this QDefAI account and Telegram can share a verified association.
          QDefAI never requests a transaction, seed phrase or private key.
        </p>
        {telegramPairingToken && (
          <div className="telegram-challenge" aria-label="Telegram pairing approval">
            {telegramPairing && (
              <>
                <p>
                  Telegram user ID <strong>{telegramPairing.telegramUserId}</strong> requested to link with
                  this QDefAI account.
                </p>
                <p className="expiry">
                  Pairing expires {new Date(telegramPairing.expiresAt).toLocaleString()}.
                </p>
                <p>
                  Approving links this Telegram identity and the QoreX Diana wallet you connect below.
                  QoreX will show the exact message before signing.
                </p>
              </>
            )}
            {telegramPairingError && (
              <p className="error" role="alert">{telegramPairingError}</p>
            )}
            <button
              className="button secondary"
              type="button"
              onClick={() => void cancelTelegramWalletPairing()}
              disabled={telegramPairingLoading || balanceLoading || !csrfToken}
            >
              {telegramPairingLoading ? "Cancelling..." : "Cancel Telegram pairing"}
            </button>
          </div>
        )}
        {telegramPairingNotice && (
          <p className="muted" role="status">{telegramPairingNotice}</p>
        )}
        {walletAssociationError && (
          <p className="error" role="alert">
            The saved wallet association could not be loaded: {walletAssociationError}
          </p>
        )}
        {walletAssociation && (
          <p className="balance-address">
            Verified QoreX wallet:{" "}
            <code className="mono wrap wallet-address-code" title={walletAssociation.address}>
              {walletAssociation.address}
            </code>{" "}
            <button
              className="copy-button"
              type="button"
              aria-label="Copy verified QoreX wallet address"
              onClick={() => void copyWalletAddress(walletAssociation.address)}
            >
              {copiedWalletAddress === walletAssociation.address ? "Copied" : "Copy"}
            </button>{" "}
            <span className="muted">
              (verified {new Date(walletAssociation.verifiedAt).toLocaleString()})
            </span>
          </p>
        )}
        {balanceAddress && (
          <p className="balance-address">
            Current QoreX address:{" "}
            <code className="mono wrap wallet-address-code" title={balanceAddress}>{balanceAddress}</code>{" "}
            <button
              className="copy-button"
              type="button"
              aria-label="Copy current QoreX address"
              onClick={() => void copyWalletAddress(balanceAddress)}
            >
              {copiedWalletAddress === balanceAddress ? "Copied" : "Copy"}
            </button>
          </p>
        )}
        {walletClipboardError && <p className="error" role="alert">{walletClipboardError}</p>}
        {!activeCheckoutNeedsWalletAction && (
          <button
            className="button secondary"
            type="button"
            onClick={() => void loadWalletBalances()}
            disabled={
              !session ||
              balanceLoading ||
              paymentOperationActive ||
              (Boolean(telegramPairingToken) && !telegramPairing)
            }
          >
            {balanceLoading
              ? telegramPairingToken
                ? "Authorizing and linking..."
                : "Loading balances..."
              : telegramPairingToken
                ? "Approve and connect QoreX"
                : balanceAddress
                  ? "Refresh balances"
                  : walletAssociation?.address === address && address
                    ? "Load balances"
                    : "Connect QoreX and authorize"}
          </button>
        )}
        {!activeCheckoutNeedsWalletAction && !balanceAddress && !balanceLoading && !balanceError && (
          <p className="muted balance-empty">Connect QoreX to load your current Diana balances.</p>
        )}
        {balanceLoading && (
          <p className="muted balance-message" role="status">
            {telegramPairingToken
              ? "Verifying wallet ownership, linking Telegram, and loading balances..."
              : "Verifying the Diana network and loading balances..."}
          </p>
        )}
        {balanceError && (
          <p className="error balance-message" role="alert">
            {balanceError}
            {balanceStale
              ? " The balances below are from the last successful fetch and may be stale."
              : ""}
          </p>
        )}
        {balanceResponse && (
          <>
            <div className="asset-balance-list" aria-label="Supported Diana asset balances">
              {balanceResponse.balances.map((asset) => (
                <div className="asset-balance-row" key={asset.denom}>
                  <span>
                    <strong>{asset.symbol}</strong>
                    <small>{asset.denom}</small>
                  </span>
                  <strong className="asset-balance-amount">
                    {formatAssetAmount(asset.amountBaseUnits, asset.decimals, asset.symbol)}
                  </strong>
                </div>
              ))}
            </div>
            <p className={`balance-updated${balanceStale ? " stale" : ""}`}>
              {balanceStale ? "Last successful fetch" : "Last fetched"}:{" "}
              <time dateTime={balanceResponse.fetchedAt}>
                {new Date(balanceResponse.fetchedAt).toLocaleString()}
              </time>
            </p>
          </>
        )}
      </section>

      <section className="card" id="services" aria-labelledby="services-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">SERVICE CATALOGUE</p>
            <h2 id="services-title">What would you like to pay for?</h2>
          </div>
        </div>
        {loading ? (
          <p role="status">Loading your dashboard...</p>
        ) : (
          <>
            <div className="service-grid">
              {services.map((service) => (
                <button
                  className={`service-option ${selectedServiceId === service.id ? "selected" : ""}`}
                  key={service.id}
                  type="button"
                  aria-pressed={selectedServiceId === service.id}
                  onClick={() => setSelectedServiceId(service.id)}
                >
                  <span>{service.name}</span>
                  <strong>{formatQor(service.amountBaseUnits)}</strong>
                  <small>Fixed test amount</small>
                </button>
              ))}
            </div>
            {needsRecipientPhone && (
              <label className="service-recipient">
                Nigerian phone number
                <input
                  type="tel"
                  autoComplete="tel"
                  inputMode="tel"
                  placeholder="08012345678"
                  value={recipientPhone}
                  onChange={(event) => setRecipientPhone(event.target.value)}
                  maxLength={40}
                  required
                />
                <small>
                  Airtime value and data bundle are fixed by the backend demo configuration.
                </small>
              </label>
            )}
            <button
              className="button primary"
              onClick={() => void startOrder()}
              disabled={
                !session ||
                !selectedServiceId ||
                (needsRecipientPhone && !recipientPhone.trim()) ||
                creatingOrder ||
                paymentOperationActive
              }
            >
              {creatingOrder ? "Creating order..." : "Create service order"}
            </button>
          </>
        )}
      </section>

      {globalPaymentGuard.status === "checking" && (
        <p role="status" className="muted">
          Checking payment attempts across your orders...
        </p>
      )}
      {globalPaymentGuard.status === "blocked" && (
        <section className="card" role="alert" aria-label="Global payment protection">
          <p className="eyebrow">PAYMENT PAUSED</p>
          <p>
            An unresolved payment attempt exists for {globalPaymentGuard.order.serviceName}. Reconcile that order before paying for another.
          </p>
          <button
            className="button secondary"
            disabled={paymentOperationActive}
            onClick={() => {
              const order = orders.find(
                (item) => item.paymentIntent.id === globalPaymentGuard.order.paymentIntent.id,
              );
              if (order) chooseOrder(order);
              else void retryGlobalPaymentGuard();
            }}
          >
            Open order requiring reconciliation
          </button>
        </section>
      )}
      {globalPaymentGuard.status === "unavailable" && (
        <section className="card" role="alert" aria-label="Payment status unavailable">
          <p className="eyebrow">PAYMENT PAUSED</p>
          <p>
            Payment is disabled because every order&apos;s attempt status could not be confirmed.
            {globalPaymentGuard.order ? ` Check ${globalPaymentGuard.order.serviceName}.` : ""}
          </p>
          <p className="muted">{globalPaymentGuard.reason}</p>
          <button
            className="button secondary"
            disabled={paymentOperationActive}
            onClick={() => void retryGlobalPaymentGuard()}
          >
            Recheck all orders
          </button>
        </section>
      )}

      <div className={`active-order-layout${selectedOrder ? " has-active-checkout" : ""}`}>
      <section className="card orders-panel" id="history" aria-labelledby="history-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">YOUR ACCOUNT / ACTIVITY</p>
            <h2 id="history-title">Orders & transactions</h2>
          </div>
          <span className="order-count">{orders.length}</span>
        </div>
        {orders.length === 0 ? (
          <p className="muted">Your orders will appear here. Your web session is private to this browser.</p>
        ) : (
          <div className="order-list">
            {orders.map((order) => {
              const txHash = normalizeTransactionHash(order.paymentIntent.txHash);
              const verified =
                order.status === "paid" &&
                order.paymentIntent.status === "paid" &&
                txHash !== null;
              const orderLabel = verified
                ? "Verified"
                : order.status === "paid"
                  ? "Review required"
                  : orderStatusLabel(order, currentTime);
              const verificationLabel = verified
                ? "Verified by backend"
                : txHash
                  ? "Hash recorded; verification is not confirmed"
                  : order.status === "cancelled"
                    ? "No accepted payment"
                    : order.status === "paid"
                      ? "Verification details unavailable"
                      : "Not verified";
              const createdAt = new Date(order.createdAt);

              return (
                <article
                  className={`order-card ${selectedOrder?.id === order.id ? "selected" : ""}`}
                  key={order.id}
                >
                  <button
                    className={`order-row ${selectedOrder?.id === order.id ? "selected" : ""}`}
                    type="button"
                    disabled={paymentOperationActive}
                    onClick={() => chooseOrder(order)}
                  >
                    <span className="order-main">
                      <strong>{order.serviceName}</strong>
                      <span className="order-subtitle">
                        {categoryLabel(order.category)} <span aria-hidden="true">·</span>{" "}
                        {formatOrderAmount(order.amountBaseUnits, order.denom)}
                      </span>
                    </span>
                    <span className={`order-status ${verified ? "verified" : order.status}`}>
                      {orderLabel}
                    </span>
                  </button>
                  <div className="order-details">
                    <div className="order-detail">
                      <span>Order reference</span>
                      <code className="mono wrap">{order.id}</code>
                    </div>
                    <div className="order-detail">
                      <span>Created</span>
                      <time dateTime={Number.isNaN(createdAt.valueOf()) ? undefined : createdAt.toISOString()}>
                        {createdAt.toLocaleString()}
                      </time>
                    </div>
                    <div className="order-detail">
                      <span>Verification</span>
                      <span className={`verification-state ${verified ? "verified" : "unverified"}`}>
                        {verificationLabel}
                      </span>
                    </div>
                    {txHash && (
                      <div className="transaction-hash">
                        <span>Transaction hash</span>
                        <code className="mono wrap">{txHash}</code>
                        <button
                          className="copy-button"
                          type="button"
                          onClick={() => void copyTransactionHash(txHash)}
                          aria-label={
                            copiedTxHash === txHash
                              ? `Transaction hash copied for order ${order.id}`
                              : `Copy transaction hash for order ${order.id}`
                          }
                        >
                          {copiedTxHash === txHash ? "Copied" : "Copy hash"}
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {clipboardError && <p className="error" role="alert">{clipboardError}</p>}
      </section>

      {selectedOrder && selectedIntent && (
        <section className="active-checkout" aria-label={`Checkout for order ${selectedOrder.id}`}>
          <section className="card payment-card" aria-labelledby="payment-title">
            <div className="card-heading">
              <div>
                <p className="eyebrow">ORDER CHECKOUT</p>
                <h2 id="payment-title">{selectedOrder.serviceName} test order</h2>
              </div>
              <span className="test-badge">TEST ONLY</span>
            </div>
            <div className="amount">
              {selectedIntent.denom === "uqor"
                ? formatQor(selectedIntent.amountBaseUnits)
                : `${selectedIntent.amountBaseUnits} ${selectedIntent.denom}`}
            </div>
            <dl className="details">
              <div>
                <dt>Order</dt>
                <dd className="mono wrap">{selectedOrder.id}</dd>
              </div>
              <div>
                <dt>{selectedIntent.denom === "uqor" ? "QOR payment amount" : "Base-unit amount"}</dt>
                <dd>{formatOrderAmount(selectedIntent.amountBaseUnits, selectedIntent.denom)}</dd>
              </div>
              {selectedOrder.serviceDetails && (
                <>
                  <div>
                    <dt>Recipient phone</dt>
                    <dd className="mono wrap">+{selectedOrder.serviceDetails.recipientPhone}</dd>
                  </div>
                  {selectedOrder.serviceDetails.operatorName && (
                    <div>
                      <dt>{selectedOrder.category === "airtime" ? "Detected network" : "Data network"}</dt>
                      <dd>{selectedOrder.serviceDetails.operatorName}</dd>
                    </div>
                  )}
                  <div>
                    <dt>{selectedOrder.category === "airtime" ? "Airtime amount" : "Data bundle amount"}</dt>
                    <dd>NGN {selectedOrder.serviceDetails.amountNgn}</dd>
                  </div>
                </>
              )}
              <div>
                <dt>Recipient</dt>
                <dd className="mono wrap">{selectedIntent.recipient}</dd>
              </div>
              <div>
                <dt>Network</dt>
                <dd>{selectedIntent.chainId}</dd>
              </div>
              <div>
                <dt>Request memo</dt>
                <dd className="mono wrap">{selectedIntent.memo}</dd>
              </div>
              <div>
                <dt>Expires</dt>
                <dd>
                  <time dateTime={new Date(selectedIntent.expiresAt).toISOString()}>
                    {new Date(selectedIntent.expiresAt).toLocaleString()}
                  </time>
                </dd>
              </div>
              <div>
                <dt>Payment status</dt>
                <dd>
                  {selectedOrder.status === "paid"
                    ? selectedOrderVerified
                      ? "Verified by the backend"
                      : "Paid; verification details unavailable"
                    : paymentLabel}
                </dd>
              </div>
              {orderAcceptedHash && (
                <div>
                  <dt>Accepted transaction</dt>
                  <dd className="mono wrap">{orderAcceptedHash}</dd>
                </div>
              )}
            </dl>
            <p className="expiry">
              {selectedOrder.status === "paid" &&
              selectedOrderVerified &&
              (selectedOrder.category === "airtime" || selectedOrder.category === "mobile_data")
                ? selectedOrder.fulfilmentStatus === "succeeded"
                  ? "Diana verified the QOR payment and Reloadly confirmed delivery."
                  : selectedOrder.fulfilmentStatus === "failed"
                    ? "The QOR payment is verified, but Reloadly rejected the service. Contact support before retrying."
                    : selectedOrder.fulfilmentStatus === "unknown" ||
                        selectedOrder.fulfilmentStatus === "claimed"
                      ? "The QOR payment is verified; Reloadly's outcome is unresolved. Do not retry this purchase."
                      : "The QOR payment is verified; service fulfilment is pending."
                : selectedOrder.status === "paid"
                ? selectedOrderVerified
                  ? "Backend verification is recorded for this order."
                  : "The backend order is marked paid, but verification details are unavailable. Do not make another payment."
                : intentExpired
                  ? "Request expired. Create a new order to continue."
                  : !hasCurrentPaymentTerms(selectedOrder)
                    ? UNSUPPORTED_PAYMENT_TERMS_MESSAGE
                  : `Temporary request; expires ${new Date(selectedIntent.expiresAt).toLocaleTimeString()}.`}
            </p>
          </section>

          {selectedOrder.status === "pending_payment" && (
            <section className="card checkout-action-card" aria-labelledby="next-action-title">
              <p className="eyebrow">NEXT REQUIRED ACTION</p>
              <h2 id="next-action-title">
                {paymentState.status === "broadcasting"
                  ? "Transaction submitted"
                  : checkoutCanConnectWallet
                      ? "Connect your wallet"
                      : checkoutCanAuthorizeWallet
                        ? "Authorize your wallet"
                        : walletAuthorizedForPayment && paymentState.status === "ready"
                          ? "Approve QOR payment"
                          : paymentLabel}
              </h2>
              {checkoutCanConnectWallet && (
                <>
                  <p className="muted">Connect QoreX to continue with this order.</p>
                  <button
                    className="button primary"
                    onClick={() => void connect()}
                    disabled={
                      !session ||
                      intentExpired ||
                      !hasCurrentPaymentTerms(selectedOrder) ||
                      paymentState.status === "connecting" ||
                      paymentState.status === "binding"
                    }
                  >
                    {paymentState.status === "connecting"
                      ? "Connecting..."
                      : paymentState.status === "binding"
                        ? "Binding payer address..."
                        : "Connect QoreX"}
                  </button>
                </>
              )}
              {checkoutCanAuthorizeWallet && (
                <>
                  <p className="muted">
                    Confirm wallet ownership with the existing QoreX message-signature flow before payment.
                  </p>
                  <button
                    className="button primary"
                    type="button"
                    onClick={() => void loadWalletBalances()}
                    disabled={!session || balanceLoading || paymentOperationActive}
                  >
                    {balanceLoading ? "Authorizing wallet..." : "Authorize wallet"}
                  </button>
                </>
              )}
              {walletAuthorizedForPayment &&
                (paymentState.status === "ready" || paymentState.status === "broadcasting") && (
                <>
                  <p className="muted">
                    No payment is automatic. QoreX will show the transaction and ask you to approve or reject it.
                  </p>
                  <button className="button primary" onClick={() => void sendPayment()} disabled={!canSend}>
                    {paymentState.status === "broadcasting"
                      ? "Waiting for QoreX..."
                      : "Approve QOR payment"}
                  </button>
                </>
              )}
              {address && (
                <p className="address mono">
                  Connected address: <span>{address}</span>
                </p>
              )}
            </section>
          )}

          {(currentTxHash ||
            paymentState.status === "broadcast_unknown" ||
            paymentState.status === "reserved" ||
            paymentState.status === "recovery_required") && (
            <section className="card result-card" aria-labelledby="result-title">
              <p className="eyebrow">BACKEND VERIFICATION</p>
              <h2 id="result-title">{paymentLabel}</h2>
              {currentTxHash && (
                <p className="mono wrap tx-hash">Transaction: {currentTxHash}</p>
              )}
              {paymentState.status === "rejected" &&
                distinctAcceptedHash &&
                distinctAcceptedHash !== paymentState.txHash && (
                <p className="muted">
                  This order is paid with accepted transaction{" "}
                  <span className="mono wrap">{distinctAcceptedHash}</span>. The attempted transaction above was not accepted.
                </p>
              )}
              {(paymentState.status === "pending" ||
                paymentState.status === "unavailable" ||
                paymentState.status === "verifying") &&
                currentTxHash && (
                <button
                  className="button secondary"
                  onClick={() => void retryPaymentRecovery()}
                  disabled={verificationInProgress}
                >
                  {verificationInProgress
                    ? "Checking..."
                    : paymentState.status === "verifying"
                      ? "Resume verification"
                      : "Check transaction once"}
                </button>
              )}
              {paymentState.status === "broadcast_unknown" && (
                <>
                  <p className="muted">
                    Do not submit another payment for this intent. Check the backend attempt and order status; recovery will never initiate another transfer.
                  </p>
                  {recoveryLoadingOrderId !== null && (
                    <p className="muted" role="status" aria-live="polite">
                      {searchingSelectedOrder
                        ? "Searching Diana…"
                        : "A recovery check for another order is still in progress."}
                    </p>
                  )}
                  <button
                    className="button secondary"
                    onClick={() => void retryPaymentRecovery()}
                    disabled={
                      verificationInProgress ||
                      recoveryLoadingOrderId !== null ||
                      orderRefreshState === "refreshing"
                    }
                  >
                    {searchingSelectedOrder ? "Searching Diana…" : "Reconcile payment status"}
                  </button>
                </>
              )}
              {paymentState.status === "reserved" && (
                <>
                  <p className="muted">
                    This attempt is reserved but broadcasting has not been confirmed. You may safely release this unused reservation or reconcile it.
                  </p>
                  <button
                    className="button secondary"
                    onClick={() => void releaseUnusedAttempt()}
                    disabled={!session}
                  >
                    Cancel unused reservation
                  </button>
                </>
              )}
              {paymentState.status === "recovery_required" && (
                <>
                  <p className="muted" role="status" aria-live="polite" aria-atomic="true">
                    {paymentState.reason}
                  </p>
                  {searchingSelectedOrder && (
                    <p className="muted" role="status" aria-live="polite">
                      Searching Diana…
                    </p>
                  )}
                  {recoveryLoadingOrderId !== null && !searchingSelectedOrder && (
                    <p className="muted" role="status" aria-live="polite">
                      A recovery check for another order is still in progress.
                    </p>
                  )}
                  <button
                    className="button secondary"
                    onClick={() => void retryPaymentRecovery()}
                    disabled={
                      verificationInProgress ||
                      recoveryLoadingOrderId !== null ||
                      orderRefreshState === "refreshing"
                    }
                  >
                    {searchingSelectedOrder ? "Searching Diana…" : "Reconcile payment status"}
                  </button>
                  {paymentState.txHash && (
                    <p className="mono wrap tx-hash">Recorded transaction: {paymentState.txHash}</p>
                  )}
                </>
              )}
              {paymentState.status === "reconciliation_pending" && (
                <>
                  <p className="muted">
                    {paymentState.reason} Do not send payment again. Backend verification is recorded, but this transaction is not reconciled as this order's accepted payment.
                  </p>
                  {paymentState.acceptedTxHash && (
                    <p className="muted">
                      Order's accepted transaction:{" "}
                      <span className="mono wrap">{paymentState.acceptedTxHash}</span>
                    </p>
                  )}
                  <button
                    className="button secondary"
                    onClick={() => void retryOrderRetrieval()}
                    disabled={orderRefreshState === "refreshing"}
                  >
                    Retry order reconciliation
                  </button>
                </>
              )}
              {paymentState.status === "verified" && (
                <p className="muted">
                  The backend independently checked the committed transaction and chain-reported hybrid evidence.
                </p>
              )}
            </section>
          )}

          {recoveryWarning && <p className="error" role="alert">{recoveryWarning}</p>}

          {orderRefreshState === "order_refresh_failed" && (
            <section className="card" aria-labelledby="order-refresh-title">
              <h2 id="order-refresh-title">Order status could not be refreshed</h2>
              <p className="error" role="alert">
                {orderRefreshError || "The latest order status is unavailable. Do not send payment again."}
              </p>
              <button
                className="button secondary"
                onClick={() => void retryOrderRetrieval()}
              >
                Retry order retrieval
              </button>
            </section>
          )}

          {orderRefreshState === "refreshing" && (
            <p role="status">Refreshing authoritative order status...</p>
          )}
        </section>
      )}
      <section className="card telegram-panel" id="telegram" aria-labelledby="telegram-link-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">ACCOUNT LINKING</p>
            <h2 id="telegram-link-title">Link Telegram</h2>
          </div>
        </div>
        <p className="muted">
          Generate a one-time challenge for the web account signed in in this browser. Send the command below
          to the QDefAI Telegram bot in a private chat. A bot link is not configured on this page.
        </p>
        <button
          className="button secondary"
          type="button"
          onClick={() => void requestTelegramLinkChallenge()}
          disabled={!session || creatingTelegramChallenge}
        >
          {creatingTelegramChallenge
            ? "Generating challenge..."
            : telegramChallenge
              ? "Generate a new challenge"
              : "Generate Telegram link challenge"}
        </button>
        {telegramChallengeError && (
          <p className="error" role="alert">{telegramChallengeError}</p>
        )}
        {telegramChallenge && (
          <div className="telegram-challenge" aria-label="Telegram link challenge">
            <p>Send this command in a private chat:</p>
            <code className="telegram-challenge-command mono wrap">
              /link {telegramChallenge.challenge}
            </code>
            <p className="expiry">
              Expires {new Date(telegramChallenge.expiresAt).toLocaleString()}.
            </p>
            {telegramChallengeExpired && (
              <p className="error" role="alert">
                This challenge has expired. Generate a new one before sending a link command.
              </p>
            )}
          </div>
        )}
        <p className="telegram-link-note">
          This only creates a challenge; it does not mean your Telegram account is linked.
        </p>
      </section>
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      <section className="card roadmap-card" id="roadmap" aria-labelledby="roadmap-title">
        <div className="card-heading">
          <div>
            <p className="eyebrow">PRODUCT ROADMAP</p>
            <h2 id="roadmap-title">What works today</h2>
          </div>
        </div>
        <p className="muted roadmap-intro">
          Airtime and data use fixed Reloadly sandbox offers and are fulfilled after backend payment verification.
          Production pricing and delivery are not enabled.
        </p>
        <div className="roadmap-grid">
          {PRODUCT_ROADMAP.map((item) => (
            <article className="roadmap-item" key={item.name}>
              <div className="roadmap-heading">
                <h3>{item.name}</h3>
                <span className={`roadmap-status ${item.status === "Coming soon" ? "planned" : "available"}`}>
                  {item.status}
                </span>
              </div>
              <p>{item.description}</p>
            </article>
          ))}
        </div>
      </section>

      <footer>
        <p>Testnet only. Never enter a seed phrase or private key on this page.</p>
        <p>QoreChain reports hybrid-verification evidence; the backend does not independently verify signature cryptography.</p>
      </footer>
    </main>
  );
}
