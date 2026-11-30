import { describe, expect, it, vi } from "vitest";
import { RestChainGateway } from "../src/chain";

describe("Diana REST gateway fixtures", () => {
  it("reads network identity from default_node_info.network", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ default_node_info: { network: "qorechain-diana" } }), { status: 200 }),
    );
    const gateway = new RestChainGateway("https://api-testnet.qore.host", fetcher);

    await expect(gateway.getNetwork()).resolves.toBe("qorechain-diana");
    expect(fetcher).toHaveBeenCalledWith(
      "https://api-testnet.qore.host/cosmos/base/tendermint/v1beta1/node_info",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("returns pending only for an HTTP 404 transaction lookup", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    const gateway = new RestChainGateway("https://api-testnet.qore.host", fetcher);

    await expect(gateway.getTransaction("A".repeat(64))).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledWith(
      `https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/${"A".repeat(64)}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("fails closed when the node-info identity field is absent", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ node_info: { network: "qorechain-diana" } }), { status: 200 }),
    );
    const gateway = new RestChainGateway("https://api-testnet.qore.host", fetcher);

    await expect(gateway.getNetwork()).rejects.toThrow(
      "QoreChain node-info response did not contain default_node_info.network.",
    );
  });
});
