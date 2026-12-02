import type { RpcNetworkStatus } from "./chain";
import { ChainGatewayError } from "./errors";

export interface NetworkStatusGateway {
  getRpcStatus(): Promise<RpcNetworkStatus>;
}

export interface NetworkStatus {
  configuredNetwork: string;
  configuredChainId: string;
  connectivity: "connected" | "unavailable";
  verifiedChainId: string | null;
  latestBlockHeight: string | null;
  latestBlockTime: string | null;
  lastSuccessfulCheckAt: number | null;
  message: string | null;
}

export class NetworkStatusService {
  private lastSuccessfulCheckAt: number | null = null;

  constructor(
    private readonly chainId: string,
    private readonly gateway: NetworkStatusGateway,
    private readonly now: () => number = Date.now,
  ) {}

  async getStatus(): Promise<NetworkStatus> {
    try {
      const status = await this.gateway.getRpcStatus();
      if (status.network !== this.chainId) {
        return this.unavailable("The configured network identity could not be verified.");
      }

      this.lastSuccessfulCheckAt = this.now();
      return {
        configuredNetwork: "Diana testnet",
        configuredChainId: this.chainId,
        connectivity: "connected",
        verifiedChainId: status.network,
        latestBlockHeight: status.latestBlockHeight,
        latestBlockTime: status.latestBlockTime,
        lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
        message: null,
      };
    } catch (cause) {
      if (!(cause instanceof ChainGatewayError)) throw cause;
      return this.unavailable("The configured Diana testnet RPC endpoint is unavailable.");
    }
  }

  private unavailable(message: string): NetworkStatus {
    return {
      configuredNetwork: "Diana testnet",
      configuredChainId: this.chainId,
      connectivity: "unavailable",
      verifiedChainId: null,
      latestBlockHeight: null,
      latestBlockTime: null,
      lastSuccessfulCheckAt: this.lastSuccessfulCheckAt,
      message,
    };
  }
}
