const RELOADLY_AUTH_URL = "https://auth.reloadly.com/oauth/token";
const RELOADLY_SANDBOX_URL = "https://topups-sandbox.reloadly.com";
const RELOADLY_AUDIENCE = RELOADLY_SANDBOX_URL;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_TOKEN_REFRESH_SKEW_MS = 30_000;
const NIGERIA_COUNTRY_CODE = "NG";

const TOPUP_STATUSES = new Set(["PENDING", "PROCESSING", "SUCCESSFUL", "FAILED", "REFUNDED"]);
const OPERATOR_STATUSES = new Set(["ACTIVE", "INACTIVE", "DISABLED"]);

export type ReloadlyErrorCode =
  | "configuration"
  | "invalid_input"
  | "authentication"
  | "timeout"
  | "network"
  | "http"
  | "invalid_response"
  | "not_found";

export class ReloadlyProviderError extends Error {
  constructor(
    readonly code: ReloadlyErrorCode,
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "ReloadlyProviderError";
  }
}

export type ReloadlyProductType = "airtime" | "data";

export interface ReloadlyOperator {
  operatorId: number;
  name: string;
  countryCode: "NG";
  active: boolean;
  supportsData: boolean;
  isDataOperator: boolean;
  fixedAmounts: number[];
  localFixedAmounts: number[];
  suggestedAmounts: number[];
  localSuggestedAmounts: number[];
}

export type ReloadlyOperatorCatalogueEntry = Pick<
  ReloadlyOperator,
  | "operatorId"
  | "name"
  | "countryCode"
  | "active"
  | "supportsData"
  | "isDataOperator"
  | "localFixedAmounts"
>;

export interface ReloadlyProduct {
  operatorId: number;
  operatorName: string;
  countryCode: "NG";
  type: ReloadlyProductType;
}

export type ReloadlyDetectedOperator = ReloadlyOperator;

export interface ReloadlyTopupStatus {
  transactionId: string;
  status: "PENDING" | "PROCESSING" | "SUCCESSFUL" | "FAILED" | "REFUNDED";
}

export interface ReloadlyTopupResult extends ReloadlyTopupStatus {
  operatorId: number;
  recipientPhone: string;
}

export interface ReloadlySandboxAdapter {
  listOperators(countryCode?: string, includeData?: boolean): Promise<ReloadlyOperator[]>;
  discoverProducts(
    type?: ReloadlyProductType,
    countryCode?: string,
  ): Promise<ReloadlyProduct[]>;
  getOperatorProducts(
    operatorId: number,
    type?: ReloadlyProductType,
    countryCode?: string,
  ): Promise<ReloadlyProduct[]>;
  lookupOperator(phoneNumber: string): Promise<ReloadlyDetectedOperator>;
  createTopup(input: {
    operatorId: number;
    amount: number;
    phoneNumber: string;
    customIdentifier: string;
  }): Promise<ReloadlyTopupResult>;
  getTopupStatus(transactionId: string): Promise<ReloadlyTopupStatus>;
}

export interface ReloadlyAdapterOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  requestTimeoutMs?: number;
  tokenRefreshSkewMs?: number;
}

interface CachedToken {
  value: string;
  refreshAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidResponse(): never {
  throw new ReloadlyProviderError(
    "invalid_response",
    "Reloadly sandbox returned an invalid response.",
  );
}

function invalidInput(message: string): never {
  throw new ReloadlyProviderError("invalid_input", message);
}

function requireNigeria(countryCode: string): "NG" {
  if (typeof countryCode !== "string" || countryCode.trim().toUpperCase() !== NIGERIA_COUNTRY_CODE) {
    return invalidInput("Only Nigerian Reloadly products are supported.");
  }
  return NIGERIA_COUNTRY_CODE;
}

export function normalizeNigerianPhoneNumber(phoneNumber: string): string {
  if (typeof phoneNumber !== "string") {
    return invalidInput("Phone number format is unsupported.");
  }

  const compact = phoneNumber.trim().replace(/[()\s-]/g, "");
  if (!/^\+?\d+$/.test(compact)) {
    return invalidInput("Phone number format is unsupported.");
  }

  let nationalNumber: string;
  if (compact.startsWith("+234")) {
    nationalNumber = compact.slice(4);
  } else if (compact.startsWith("234")) {
    nationalNumber = compact.slice(3);
  } else if (compact.startsWith("0")) {
    nationalNumber = compact.slice(1);
  } else {
    nationalNumber = compact;
  }

  if (!/^(?:70|80|81|90|91)\d{8}$/.test(nationalNumber)) {
    return invalidInput("Phone number format is unsupported.");
  }
  return `234${nationalNumber}`;
}

export function validateReloadlyAmount(amount: number): number {
  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > Number.MAX_SAFE_INTEGER
  ) {
    return invalidInput("Amount must be a positive finite number within the safe numeric range.");
  }
  return amount;
}

function readPositiveInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return invalidResponse();
  }
  return value;
}

function readNonEmptyString(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalidResponse();
  }
  return value.trim();
}

function readAmountArray(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return invalidResponse();
  return value.map((amount) => {
    if (typeof amount !== "number") return invalidResponse();
    try {
      return validateReloadlyAmount(amount);
    } catch {
      return invalidResponse();
    }
  });
}

function parseOperator(value: unknown): ReloadlyOperator {
  if (!isRecord(value)) return invalidResponse();
  const operatorId = readPositiveInteger(value.operatorId);
  const name = readNonEmptyString(value.name);
  const status = readNonEmptyString(value.status).toUpperCase();
  const providerCountry = value.countryIsoCode ?? value.countryIso ?? value.countryCode;
  const isDataOperator = value.data === true;
  const supportsData = typeof value.supportsData === "boolean" ? value.supportsData : isDataOperator;
  if (!OPERATOR_STATUSES.has(status) || typeof supportsData !== "boolean") {
    return invalidResponse();
  }
  if (
    providerCountry !== undefined &&
    (typeof providerCountry !== "string" ||
      providerCountry.trim().toUpperCase() !== NIGERIA_COUNTRY_CODE)
  ) {
    return invalidResponse();
  }

  return {
    operatorId,
    name,
    countryCode: NIGERIA_COUNTRY_CODE,
    active: status === "ACTIVE",
    supportsData,
    isDataOperator,
    fixedAmounts: readAmountArray(value.fixedAmounts),
    localFixedAmounts: readAmountArray(value.localFixedAmounts),
    suggestedAmounts: readAmountArray(value.suggestedAmounts),
    localSuggestedAmounts: readAmountArray(value.localSuggestedAmounts),
  };
}

function parseOperatorList(value: unknown): ReloadlyOperator[] {
  if (!Array.isArray(value)) return invalidResponse();
  return value.map(parseOperator);
}

function timeoutOrNetworkError(cause: unknown): ReloadlyProviderError {
  if (
    cause instanceof Error &&
    (cause.name === "TimeoutError" || cause.name === "AbortError")
  ) {
    return new ReloadlyProviderError("timeout", "Reloadly sandbox request timed out.");
  }
  return new ReloadlyProviderError("network", "Could not reach the Reloadly sandbox.");
}

class ReloadlySandboxAdapterImpl implements ReloadlySandboxAdapter {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly tokenRefreshSkewMs: number;
  private token: CachedToken | undefined;
  private tokenRequest: Promise<string> | undefined;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    options: ReloadlyAdapterOptions,
  ) {
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.tokenRefreshSkewMs = options.tokenRefreshSkewMs ?? DEFAULT_TOKEN_REFRESH_SKEW_MS;

    if (
      !Number.isSafeInteger(this.requestTimeoutMs) ||
      this.requestTimeoutMs <= 0 ||
      this.requestTimeoutMs > 2_147_483_647
    ) {
      throw new ReloadlyProviderError("configuration", "Reloadly request timeout must be a positive integer.");
    }
    if (!Number.isSafeInteger(this.tokenRefreshSkewMs) || this.tokenRefreshSkewMs < 0) {
      throw new ReloadlyProviderError("configuration", "Reloadly token refresh skew must be a non-negative integer.");
    }
  }

  async listOperators(
    countryCode = NIGERIA_COUNTRY_CODE,
    includeData = false,
  ): Promise<ReloadlyOperator[]> {
    const country = requireNigeria(countryCode);
    const response = await this.requestJson(
      `${RELOADLY_SANDBOX_URL}/operators/countries/${country}${includeData ? "?includeData=true" : ""}`,
      "operator discovery",
    );
    return parseOperatorList(response);
  }

  async discoverProducts(
    type?: ReloadlyProductType,
    countryCode = NIGERIA_COUNTRY_CODE,
  ): Promise<ReloadlyProduct[]> {
    if (type !== undefined && type !== "airtime" && type !== "data") {
      return invalidInput("Unsupported Reloadly product type.");
    }
    const operators = (await this.listOperators(countryCode, type === "data"))
      .filter((operator) => operator.active);
    const products = operators.flatMap((operator): ReloadlyProduct[] => {
      const baseProduct = {
        operatorId: operator.operatorId,
        operatorName: operator.name,
        countryCode: operator.countryCode,
      };
      const operatorProducts: ReloadlyProduct[] = operator.isDataOperator
        ? [{ ...baseProduct, type: "data" }]
        : [
            { ...baseProduct, type: "airtime" },
            ...(operator.supportsData ? [{ ...baseProduct, type: "data" as const }] : []),
          ];
      return operatorProducts.filter((product) => type === undefined || product.type === type);
    });

    if (type !== undefined && products.length === 0) {
      throw new ReloadlyProviderError("not_found", `No supported Nigerian ${type} products were found.`);
    }
    return products;
  }

  async getOperatorProducts(
    operatorId: number,
    type?: ReloadlyProductType,
    countryCode = NIGERIA_COUNTRY_CODE,
  ): Promise<ReloadlyProduct[]> {
    if (!Number.isSafeInteger(operatorId) || operatorId <= 0) {
      return invalidInput("Operator ID must be a positive safe integer.");
    }
    const products = await this.discoverProducts(type, countryCode);
    const matchingProducts = products.filter((product) => product.operatorId === operatorId);
    if (matchingProducts.length === 0) {
      throw new ReloadlyProviderError("not_found", "The requested operator or product is not supported.");
    }
    return matchingProducts;
  }

  async lookupOperator(phoneNumber: string): Promise<ReloadlyDetectedOperator> {
    const normalizedPhone = normalizeNigerianPhoneNumber(phoneNumber);
    const response = await this.requestJson(
      `${RELOADLY_SANDBOX_URL}/operators/auto-detect/phone/${encodeURIComponent(normalizedPhone)}/countries/${NIGERIA_COUNTRY_CODE}`,
      "operator lookup",
    );
    if (!isRecord(response)) return invalidResponse();

    const detected = {
      operatorId: readPositiveInteger(response.operatorId),
      name: readNonEmptyString(response.name),
    };

    const operator = (await this.listOperators(NIGERIA_COUNTRY_CODE, false)).find(
      (candidate) => candidate.operatorId === detected.operatorId,
    );
    if (
      !operator ||
      !operator.active ||
      operator.isDataOperator ||
      operator.name !== detected.name
    ) {
      throw new ReloadlyProviderError("not_found", "The detected operator is not in the supported catalog.");
    }
    return operator;
  }

  async createTopup(input: {
    operatorId: number;
    amount: number;
    phoneNumber: string;
    customIdentifier: string;
  }): Promise<ReloadlyTopupResult> {
    if (!Number.isSafeInteger(input.operatorId) || input.operatorId <= 0) {
      return invalidInput("Operator ID must be a positive safe integer.");
    }
    const amount = validateReloadlyAmount(input.amount);
    const phoneNumber = normalizeNigerianPhoneNumber(input.phoneNumber);
    if (
      typeof input.customIdentifier !== "string" ||
      !/^[A-Za-z0-9._:-]{1,64}$/.test(input.customIdentifier)
    ) {
      return invalidInput("Top-up identifier is invalid.");
    }

    const accessToken = await this.getAccessToken();
    const response = await this.fetchResponse(
      `${RELOADLY_SANDBOX_URL}/topups`,
      "POST",
      {
        accept: "application/com.reloadly.topups-v1+json",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      JSON.stringify({
        operatorId: input.operatorId,
        amount,
        useLocalAmount: true,
        customIdentifier: input.customIdentifier,
        recipientPhone: {
          countryCode: NIGERIA_COUNTRY_CODE,
          number: phoneNumber,
        },
      }),
      false,
    );
    const body = await this.readJson(response);
    if (!isRecord(body)) return invalidResponse();

    const transactionId =
      typeof body.transactionId === "number" && Number.isSafeInteger(body.transactionId)
        ? String(body.transactionId)
        : typeof body.transactionId === "string"
          ? body.transactionId
          : "";
    const status = readNonEmptyString(body.status).toUpperCase();
    const returnedOperatorId = readPositiveInteger(body.operatorId);
    const returnedPhone = readNonEmptyString(body.recipientPhone).replace(/[()\s+-]/g, "");
    if (
      !/^[1-9]\d{0,19}$/.test(transactionId) ||
      !TOPUP_STATUSES.has(status) ||
      returnedOperatorId !== input.operatorId ||
      returnedPhone !== phoneNumber
    ) {
      return invalidResponse();
    }
    return {
      transactionId,
      status: status as ReloadlyTopupStatus["status"],
      operatorId: returnedOperatorId,
      recipientPhone: phoneNumber,
    };
  }

  async getTopupStatus(transactionId: string): Promise<ReloadlyTopupStatus> {
    if (typeof transactionId !== "string" || !/^[1-9]\d{0,19}$/.test(transactionId)) {
      return invalidInput("Top-up transaction ID is invalid.");
    }
    const response = await this.requestJson(
      `${RELOADLY_SANDBOX_URL}/topups/${encodeURIComponent(transactionId)}/status`,
      "top-up status lookup",
    );
    if (!isRecord(response)) return invalidResponse();

    const returnedId =
      typeof response.transactionId === "number" && Number.isSafeInteger(response.transactionId)
        ? String(response.transactionId)
        : typeof response.transactionId === "string"
          ? response.transactionId
          : "";
    const status = readNonEmptyString(response.status).toUpperCase();
    if (returnedId !== transactionId || !TOPUP_STATUSES.has(status)) {
      return invalidResponse();
    }
    return {
      transactionId: returnedId,
      status: status as ReloadlyTopupStatus["status"],
    };
  }

  private async getAccessToken(): Promise<string> {
    if (this.token && this.now() < this.token.refreshAt) return this.token.value;
    if (this.tokenRequest) return this.tokenRequest;

    const request = this.fetchAccessToken();
    this.tokenRequest = request;
    try {
      return await request;
    } finally {
      if (this.tokenRequest === request) this.tokenRequest = undefined;
    }
  }

  private async fetchAccessToken(): Promise<string> {
    const response = await this.fetchResponse(
      RELOADLY_AUTH_URL,
      "POST",
      {
        accept: "application/json",
        "content-type": "application/json",
      },
      JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: "client_credentials",
        audience: RELOADLY_AUDIENCE,
      }),
      true,
    );
    const body = await this.readJson(response);
    if (!isRecord(body)) return invalidResponse();

    const accessToken = readNonEmptyString(body.access_token);
    if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
      return invalidResponse();
    }
    if (
      typeof body.expires_in !== "number" ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0 ||
      body.expires_in > Number.MAX_SAFE_INTEGER / 1000
    ) {
      return invalidResponse();
    }

    const lifetimeMs = body.expires_in * 1000;
    const refreshSkewMs = Math.min(this.tokenRefreshSkewMs, lifetimeMs / 2);
    this.token = {
      value: accessToken,
      refreshAt: this.now() + lifetimeMs - refreshSkewMs,
    };
    return accessToken;
  }

  private async requestJson(url: string, operation: string): Promise<unknown> {
    const accessToken = await this.getAccessToken();
    const response = await this.fetchResponse(
      url,
      "GET",
      {
        accept: "application/com.reloadly.topups-v1+json",
        authorization: `Bearer ${accessToken}`,
      },
      undefined,
      false,
    );
    try {
      return await this.readJson(response);
    } catch (cause) {
      if (cause instanceof ReloadlyProviderError) throw cause;
      throw new ReloadlyProviderError(
        "invalid_response",
        `Reloadly sandbox ${operation} returned invalid JSON.`,
      );
    }
  }

  private async fetchResponse(
    url: string,
    method: "GET" | "POST",
    headers: Record<string, string>,
    body: string | undefined,
    authenticationRequest: boolean,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (cause) {
      throw timeoutOrNetworkError(cause);
    }

    if (!response.ok) {
      if (authenticationRequest || response.status === 401 || response.status === 403) {
        throw new ReloadlyProviderError(
          "authentication",
          "Reloadly sandbox authentication failed.",
          response.status,
        );
      }
      if (response.status === 404) {
        throw new ReloadlyProviderError("not_found", "Reloadly sandbox resource was not found.", 404);
      }
      throw new ReloadlyProviderError(
        "http",
        "Reloadly sandbox request failed.",
        response.status,
      );
    }
    return response;
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return invalidResponse();
    }
  }
}

export function createReloadlySandboxAdapter(
  env: NodeJS.ProcessEnv = process.env,
  options: ReloadlyAdapterOptions = {},
): ReloadlySandboxAdapter {
  const clientId = env.RELOADLY_CLIENT_ID?.trim();
  const clientSecret = env.RELOADLY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new ReloadlyProviderError(
      "configuration",
      "Reloadly sandbox credentials are not configured.",
    );
  }
  return new ReloadlySandboxAdapterImpl(clientId, clientSecret, options);
}
