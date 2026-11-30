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
    readonly reason: "intent-paid" | "transaction-used" | "intent-expired" | "sender-already-bound",
    message: string,
  ) {
    super(message);
    this.name = "StoreConflictError";
  }
}

export class ChainGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChainGatewayError";
  }
}
