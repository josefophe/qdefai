import { getQorexNative } from "@qorechain/qorex-types";
import { DIANA_CHAIN_ID } from "../../shared/dianaAssets";

type NativeMethod = (this: unknown, ...args: string[]) => Promise<unknown>;

export interface QorexSignedAddress {
  address: string;
  signMessage(message: string): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNativeMethod(value: unknown): value is NativeMethod {
  return typeof value === "function";
}

export async function connectDianaWallet(): Promise<QorexSignedAddress> {
  const native: unknown = getQorexNative();
  if (!isRecord(native)) {
    throw new Error("QoreX was not found. Open this page in QoreX's dApp browser and try again.");
  }

  const enable = native.enable;
  const getKey = native.getKey;
  if (!isNativeMethod(enable) || !isNativeMethod(getKey)) {
    throw new Error("QoreX does not provide native Diana account-access methods.");
  }
  await enable.call(native, DIANA_CHAIN_ID);
  const key = await getKey.call(native, DIANA_CHAIN_ID);
  if (!isRecord(key) || typeof key.bech32Address !== "string") {
    throw new Error("QoreX did not return a valid Diana wallet address.");
  }
  const address = key.bech32Address;
  return {
    address,
    async signMessage(message: string): Promise<unknown> {
      const signArbitrary = native.signArbitrary;
      if (!isNativeMethod(signArbitrary)) {
        throw new Error(
          "This QoreX version does not support native Diana message signing required to verify wallet ownership.",
        );
      }
      const signature = await signArbitrary.call(native, DIANA_CHAIN_ID, address, message);
      if (!isRecord(signature)) {
        throw new Error("QoreX returned an invalid wallet signature.");
      }
      return signature;
    },
  };
}
