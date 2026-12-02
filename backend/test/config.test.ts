import { toBech32 } from "@cosmjs/encoding";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

const BASE_ENV: NodeJS.ProcessEnv = {
  QDEFAI_MERCHANT_ADDRESS: toBech32("qor", new Uint8Array(20).fill(0x11)),
  QDEFAI_PAYMENT_AMOUNT_UQOR: "10000",
  QORECHAIN_REST_URL: "https://api-testnet.qore.host",
  QORECHAIN_RPC_URL: "https://rpc-testnet.qore.host",
  QORECHAIN_CHAIN_ID: "qorechain-diana",
};

describe("wallet association web-origin configuration", () => {
  it("defaults to the local frontend origin outside production", () => {
    expect(loadConfig({ ...BASE_ENV, NODE_ENV: "test" }).webOrigin).toBe(
      "http://127.0.0.1:5173",
    );
  });

  it("requires an explicit origin in production", () => {
    expect(loadConfig({ ...BASE_ENV, NODE_ENV: "production" }).webOrigin).toBeNull();
    expect(
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: "production",
        QDEFAI_WEB_ORIGIN: "https://app.qdefai.example",
      }).webOrigin,
    ).toBe("https://app.qdefai.example");
  });

  it("rejects origins with an insecure remote protocol or extra URL components", () => {
    for (const origin of [
      "http://qdefai.example",
      "https://qdefai.example/path",
      "https://user:pass@qdefai.example",
      "https://qdefai.example/?token=unexpected",
    ]) {
      expect(() =>
        loadConfig({ ...BASE_ENV, QDEFAI_WEB_ORIGIN: origin }),
      ).toThrow("QDEFAI_WEB_ORIGIN must be an HTTPS origin");
    }
  });
});
