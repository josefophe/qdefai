import { beforeEach, describe, expect, it, vi } from "vitest";

const provider = vi.hoisted(() => ({ native: undefined as unknown }));

vi.mock("@qorechain/qorex-types", () => ({
  getQorexNative: () => provider.native,
}));

import { DIANA_CHAIN_ID } from "../../shared/dianaAssets";
import { connectDianaWallet } from "../src/qorexMessageSigning";

const ADDRESS = "qor1xvenxvenxvenxvenxvenxvenxvenxveng4j66g";

beforeEach(() => {
  provider.native = undefined;
});

describe("QoreX message-signing compatibility", () => {
  it("uses the native Diana account and signArbitrary method", async () => {
    const signature = { signatureType: "ml-dsa-87-hybrid" };
    const native = {
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: ADDRESS })),
      signArbitrary: vi.fn(async () => signature),
    };
    provider.native = native;

    const wallet = await connectDianaWallet();
    await expect(wallet.signMessage("QDefAI wallet association")).resolves.toBe(signature);

    expect(native.enable).toHaveBeenCalledWith(DIANA_CHAIN_ID);
    expect(native.getKey).toHaveBeenCalledWith(DIANA_CHAIN_ID);
    expect(native.signArbitrary).toHaveBeenCalledWith(
      DIANA_CHAIN_ID,
      ADDRESS,
      "QDefAI wallet association",
    );
  });

  it("reports providers that cannot sign without treating connection as ownership proof", async () => {
    provider.native = {
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: ADDRESS })),
    };

    const wallet = await connectDianaWallet();
    await expect(wallet.signMessage("challenge")).rejects.toThrow(
      "does not support native Diana message signing",
    );
  });

  it("requires the QoreX dApp provider and valid account-access methods", async () => {
    await expect(connectDianaWallet()).rejects.toThrow("QoreX was not found");
    provider.native = { enable: true, getKey: "not-a-method" };
    await expect(connectDianaWallet()).rejects.toThrow(
      "does not provide native Diana account-access methods",
    );
  });
});
