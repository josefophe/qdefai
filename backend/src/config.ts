import { fromBech32 } from "@cosmjs/encoding";

export interface RuntimeConfig {
  merchantAddress: string;
  merchantAddressBytes: number;
  paymentAmountUqor: string;
  restUrl: string;
  rpcUrl: string;
  chainId: string;
  denom: "uqor";
  webOrigin?: string | null;
}

function webOrigin(env: NodeJS.ProcessEnv): string | null {
  const configured = env.QDEFAI_WEB_ORIGIN?.trim();
  if (!configured) {
    return env.NODE_ENV === "production" ? null : "http://127.0.0.1:5173";
  }

  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error("QDEFAI_WEB_ORIGIN must be a valid web origin.");
  }
  const localHttp =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("QDEFAI_WEB_ORIGIN must be an HTTPS origin (HTTP is allowed only for localhost).");
  }
  return url.origin;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

export function decodeQoreAddress(address: string): Uint8Array {
  const decoded = fromBech32(address);
  if (decoded.prefix !== "qor") throw new Error("Address must use the Diana QoreChain qor prefix.");
  return decoded.data;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const merchantAddress = required(env, "QDEFAI_MERCHANT_ADDRESS");
  let merchantAddressBytes: Uint8Array;
  try {
    merchantAddressBytes = decodeQoreAddress(merchantAddress);
  } catch (cause) {
    throw new Error(
      `QDEFAI_MERCHANT_ADDRESS is not a valid qor bech32 address: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (merchantAddressBytes.length === 0) throw new Error("QDEFAI_MERCHANT_ADDRESS has an empty data payload.");

  const paymentAmountUqor = required(env, "QDEFAI_PAYMENT_AMOUNT_UQOR");
  if (!/^[1-9]\d*$/.test(paymentAmountUqor)) {
    throw new Error("QDEFAI_PAYMENT_AMOUNT_UQOR must be a positive base-10 integer in uqor.");
  }

  const rest = new URL(required(env, "QORECHAIN_REST_URL"));
  if (
    rest.protocol !== "https:" ||
    rest.username ||
    rest.password ||
    rest.pathname !== "/" ||
    rest.search ||
    rest.hash
  ) {
    throw new Error("QORECHAIN_REST_URL must be an HTTPS origin without credentials, path, query, or fragment.");
  }

  const rpc = new URL(required(env, "QORECHAIN_RPC_URL"));
  if (
    rpc.protocol !== "https:" ||
    rpc.username ||
    rpc.password ||
    rpc.pathname !== "/" ||
    rpc.search ||
    rpc.hash
  ) {
    throw new Error("QORECHAIN_RPC_URL must be an HTTPS origin without credentials, path, query, or fragment.");
  }

  const chainId = required(env, "QORECHAIN_CHAIN_ID");
  if (chainId !== "qorechain-diana") {
    throw new Error("This proof of concept only supports qorechain-diana.");
  }

  return {
    merchantAddress,
    merchantAddressBytes: merchantAddressBytes.length,
    paymentAmountUqor,
    restUrl: rest.origin,
    rpcUrl: rpc.origin,
    chainId,
    denom: "uqor",
    webOrigin: webOrigin(env),
  };
}
