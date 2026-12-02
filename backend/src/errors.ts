export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class StoreConflictError extends Error {
  constructor(
    readonly reason:
      | "intent-paid"
      | "transaction-used"
      | "intent-expired"
      | "sender-already-bound"
      | "identity-already-linked"
      | "service-unavailable"
      | "attempt-exists"
      | "attempt-not-found"
      | "attempt-hash-conflict"
      | "attempt-invalid-state",
    message: string,
  ) {
    super(message);
    this.name = "StoreConflictError";
  }
}

export type DianaSearchDiagnosticCategory =
  | "NETWORK_ERROR"
  | "REQUEST_TIMEOUT"
  | "HTTP_ERROR"
  | "INVALID_JSON"
  | "INVALID_RESPONSE_SHAPE"
  | "PAGINATION_INCONSISTENCY"
  | "DUPLICATE_TRANSACTION_HASH"
  | "INCOMPLETE_PAGE"
  | "SENTINEL_PAGE_FAILURE"
  | "SCAN_LIMIT_REACHED"
  | "UNKNOWN_ERROR";

export interface DianaSearchDiagnostic {
  category: DianaSearchDiagnosticCategory;
  pageNumber?: number;
  httpStatus?: number;
  phase?: "primary" | "sentinel";
  causeCategory?: DianaSearchDiagnosticCategory;
}

export class ChainGatewayError extends Error {
  constructor(
    message: string,
    readonly diagnostic?: DianaSearchDiagnostic,
  ) {
    super(message);
    this.name = "ChainGatewayError";
  }
}
