import { describe, expect, it, vi } from "vitest";
import { ChainGatewayError } from "../src/errors";
import { NetworkStatusService } from "../src/networkStatus";

const RPC_STATUS = {
  network: "qorechain-diana",
  latestBlockHeight: "12345",
  latestBlockTime: "2026-12-01T10:20:30Z",
};

describe("Diana network status", () => {
  it("reports connectivity and verified chain identity for a successful status check", async () => {
    const gateway = { getRpcStatus: vi.fn().mockResolvedValue(RPC_STATUS) };
    const status = await new NetworkStatusService(
      "qorechain-diana",
      gateway,
      () => 1_800_000_000_000,
    ).getStatus();

    expect(status).toEqual({
      configuredNetwork: "Diana testnet",
      configuredChainId: "qorechain-diana",
      connectivity: "connected",
      verifiedChainId: "qorechain-diana",
      latestBlockHeight: "12345",
      latestBlockTime: "2026-12-01T10:20:30Z",
      lastSuccessfulCheckAt: 1_800_000_000_000,
      message: null,
    });
  });

  it("fails closed when the RPC reports a different chain ID", async () => {
    const gateway = {
      getRpcStatus: vi.fn().mockResolvedValue({ ...RPC_STATUS, network: "qorechain-vladi" }),
    };
    const status = await new NetworkStatusService("qorechain-diana", gateway).getStatus();

    expect(status.connectivity).toBe("unavailable");
    expect(status.verifiedChainId).toBeNull();
    expect(status.latestBlockHeight).toBeNull();
    expect(status.message).toMatch(/identity could not be verified/i);
  });

  it("returns an explicit unavailable status when the configured endpoint cannot be reached", async () => {
    const gateway = {
      getRpcStatus: vi.fn().mockRejectedValue(new ChainGatewayError("RPC unavailable.")),
    };
    const status = await new NetworkStatusService("qorechain-diana", gateway).getStatus();

    expect(status.connectivity).toBe("unavailable");
    expect(status.verifiedChainId).toBeNull();
    expect(status.latestBlockHeight).toBeNull();
    expect(status.message).toMatch(/endpoint is unavailable/i);
  });

  it("retains the last successful check timestamp without reporting stale status as connected", async () => {
    const gateway = { getRpcStatus: vi.fn().mockResolvedValueOnce(RPC_STATUS).mockRejectedValueOnce(new ChainGatewayError("offline")) };
    const now = vi.fn().mockReturnValueOnce(1_800_000_000_000);
    const service = new NetworkStatusService("qorechain-diana", gateway, now);

    await service.getStatus();
    const unavailable = await service.getStatus();

    expect(unavailable.connectivity).toBe("unavailable");
    expect(unavailable.lastSuccessfulCheckAt).toBe(1_800_000_000_000);
    expect(now).toHaveBeenCalledOnce();
  });
});
