import {
  createReloadlySandboxAdapter,
  normalizeNigerianPhoneNumber,
  ReloadlyProviderError,
  validateReloadlyAmount,
  type ReloadlyOperator,
  type ReloadlyOperatorCatalogueEntry,
  type ReloadlySandboxAdapter,
} from "./reloadly";
import {
  FulfilmentStoreError,
  PaymentStore,
  type FulfilmentCategory,
  type ServiceOrderDetails,
} from "./store";

const WORKER_ID = "qdefai-reloadly";
const CLAIM_LEASE_MS = 30_000;

export class AirtimeFulfilmentError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "AirtimeFulfilmentError";
  }
}

function requiredAmount(env: NodeJS.ProcessEnv, name: string): number {
  const value = env[name]?.trim();
  if (!value || !/^\d+(?:\.\d{1,2})?$/.test(value)) {
    throw new AirtimeFulfilmentError(503, `${name} must be configured as a positive NGN amount.`);
  }
  try {
    return validateReloadlyAmount(Number(value));
  } catch {
    throw new AirtimeFulfilmentError(503, `${name} must be configured as a positive NGN amount.`);
  }
}

function requiredOperatorId(env: NodeJS.ProcessEnv, name: string): number {
  const value = env[name]?.trim();
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new AirtimeFulfilmentError(503, `${name} must be configured as a positive operator ID.`);
  }
  return Number(value);
}

function mapProviderError(cause: unknown): AirtimeFulfilmentError {
  if (!(cause instanceof ReloadlyProviderError)) {
    return new AirtimeFulfilmentError(502, "Reloadly could not complete the top-up request.");
  }
  if (cause.code === "invalid_input") {
    return new AirtimeFulfilmentError(400, cause.message);
  }
  if (cause.code === "not_found") {
    return new AirtimeFulfilmentError(422, cause.message);
  }
  if (cause.code === "configuration") {
    return new AirtimeFulfilmentError(503, cause.message);
  }
  return new AirtimeFulfilmentError(502, cause.message);
}

export class AirtimeFulfilmentService {
  private readonly adapter: ReloadlySandboxAdapter;
  private readonly airtimeAmount: number;
  private readonly dataAmount: number;
  private readonly dataOperatorId: number;

  constructor(
    private readonly store: PaymentStore,
    env: NodeJS.ProcessEnv = process.env,
    adapter?: ReloadlySandboxAdapter,
    private readonly now: () => number = Date.now,
  ) {
    this.adapter = adapter ?? createReloadlySandboxAdapter(env);
    this.airtimeAmount = requiredAmount(env, "RELOADLY_AIRTIME_AMOUNT_NGN");
    this.dataAmount = requiredAmount(env, "RELOADLY_DATA_AMOUNT_NGN");
    this.dataOperatorId = requiredOperatorId(env, "RELOADLY_DATA_OPERATOR_ID");
  }

  async prepareOrder(
    category: FulfilmentCategory,
    phoneNumber: string,
  ): Promise<ServiceOrderDetails> {
    let normalizedPhone: string;
    try {
      normalizedPhone = normalizeNigerianPhoneNumber(phoneNumber);
    } catch (cause) {
      throw mapProviderError(cause);
    }

    try {
      let operatorId: number;
      let operatorName: string;
      let amountNgn: number;

      if (category === "airtime") {
        const operator = await this.adapter.lookupOperator(normalizedPhone);
        operatorId = operator.operatorId;
        operatorName = operator.name;
        if (!operator.active || operator.isDataOperator) {
          throw new AirtimeFulfilmentError(422, "The detected operator does not support Nigerian Airtime.");
        }
        amountNgn = this.airtimeAmount;
        if (!operator.localFixedAmounts.includes(amountNgn)) {
          throw new AirtimeFulfilmentError(422, "The configured airtime amount is not offered by this operator.");
        }
      } else {
        const operators = await this.adapter.listOperators("NG", true);
        operatorId = this.dataOperatorId;
        amountNgn = this.dataAmount;
        const operator = operators.find(
          (item) =>
            item.operatorId === operatorId &&
            item.active &&
            item.isDataOperator &&
            item.localFixedAmounts.includes(amountNgn),
        );
        if (!operator) {
          throw new AirtimeFulfilmentError(
            422,
            "The configured Reloadly data operator or bundle is not available.",
          );
        }
        operatorName = operator.name;
      }

      return {
        recipientPhone: normalizedPhone,
        operatorId,
        operatorName,
        amountNgn: amountNgn.toFixed(2),
      };
    } catch (cause) {
      if (cause instanceof AirtimeFulfilmentError) throw cause;
      throw mapProviderError(cause);
    }
  }

  async listOperatorCatalogues(): Promise<{
    airtime: ReloadlyOperatorCatalogueEntry[];
    data: ReloadlyOperatorCatalogueEntry[];
  }> {
    try {
      const [airtimeOperators, dataOperators] = await Promise.all([
        this.adapter.listOperators("NG", false),
        this.adapter.listOperators("NG", true),
      ]);
      const toCatalogueEntry = (
        operator: ReloadlyOperator,
      ): ReloadlyOperatorCatalogueEntry => ({
        operatorId: operator.operatorId,
        name: operator.name,
        countryCode: operator.countryCode,
        active: operator.active,
        supportsData: operator.supportsData,
        isDataOperator: operator.isDataOperator,
        localFixedAmounts: [...operator.localFixedAmounts],
      });

      return {
        airtime: airtimeOperators
          .filter((operator) => !operator.isDataOperator)
          .map(toCatalogueEntry),
        data: dataOperators
          .filter((operator) => operator.supportsData || operator.isDataOperator)
          .map(toCatalogueEntry),
      };
    } catch (cause) {
      if (cause instanceof ReloadlyProviderError) throw mapProviderError(cause);
      throw cause;
    }
  }

  async fulfilVerifiedOrder(orderId: string): Promise<void> {
    const details = this.store.getFulfilmentOrderDetails(orderId);
    if (!details) return;

    let fulfilment = this.store.getFulfilmentForOrder(orderId);
    if (!fulfilment) {
      try {
        fulfilment = this.store.createFulfilment(orderId, details.category, this.now());
      } catch (cause) {
        if (
          !(cause instanceof FulfilmentStoreError) ||
          cause.reason !== "invalid-state"
        ) {
          throw cause;
        }
        fulfilment = this.store.getFulfilmentForOrder(orderId);
        if (!fulfilment) throw cause;
      }
    }
    if (fulfilment.status !== "pending") return;

    let claim: ReturnType<PaymentStore["claimFulfilment"]>;
    try {
      claim = this.store.claimFulfilment(
        fulfilment.id,
        WORKER_ID,
        this.now(),
        CLAIM_LEASE_MS,
      );
    } catch (cause) {
      if (cause instanceof FulfilmentStoreError && cause.reason === "claim-conflict") return;
      throw cause;
    }

    const claimToken = claim.attempt.claimToken;
    this.store.markFulfilmentOperationStarted(
      fulfilment.id,
      claim.attempt.id,
      WORKER_ID,
      claimToken,
      this.now(),
    );

    let result: Awaited<ReturnType<ReloadlySandboxAdapter["createTopup"]>>;
    try {
      result = await this.adapter.createTopup({
        operatorId: details.operatorId,
        amount: Number(details.amountNgn),
        phoneNumber: details.recipientPhone,
        customIdentifier: `qdefai-${fulfilment.id}`,
      });
    } catch (cause) {
      const knownRejected =
        cause instanceof ReloadlyProviderError &&
        (cause.code === "authentication" ||
          cause.code === "invalid_input" ||
          cause.code === "not_found" ||
          (cause.code === "http" &&
            cause.statusCode !== undefined &&
            cause.statusCode >= 400 &&
            cause.statusCode < 500));
      if (knownRejected) {
        this.store.failFulfilment(
          fulfilment.id,
          claim.attempt.id,
          WORKER_ID,
          claimToken,
          this.now(),
          false,
          null,
          {
            errorClass: "provider",
            errorCode:
              cause instanceof ReloadlyProviderError
                ? cause.code.replace(/[^A-Za-z0-9._:-]/g, "_")
                : "provider_rejected",
          },
        );
        return;
      }
      this.store.markFulfilmentUnknown(
        fulfilment.id,
        claim.attempt.id,
        WORKER_ID,
        claimToken,
        this.now(),
        "Reloadly outcome could not be confirmed; reconcile before retrying.",
      );
      return;
    }

    if (result.status === "SUCCESSFUL") {
      this.store.completeFulfilment(
        fulfilment.id,
        claim.attempt.id,
        WORKER_ID,
        claimToken,
        this.now(),
        {
          providerName: "reloadly",
          providerReference: result.transactionId,
          metadata: { status: result.status, operatorId: result.operatorId },
        },
      );
    } else if (result.status === "FAILED" || result.status === "REFUNDED") {
      this.store.failFulfilment(
        fulfilment.id,
        claim.attempt.id,
        WORKER_ID,
        claimToken,
        this.now(),
        false,
        null,
        { errorClass: "provider", errorCode: result.status.toLowerCase() },
      );
    } else {
      this.store.markFulfilmentUnknown(
        fulfilment.id,
        claim.attempt.id,
        WORKER_ID,
        claimToken,
        this.now(),
        `Reloadly returned ${result.status}; reconcile before retrying.`,
      );
    }
  }
}
