import { ChainGatewayError } from "./errors";

export interface ChainGateway {
  getNetwork(): Promise<string>;
  getTransaction(txHash: string): Promise<unknown | null>;
}

async function readJson(response: Response, description: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (cause) {
    throw new ChainGatewayError(
      `${description} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

export class RestChainGateway implements ChainGateway {
  constructor(
    private readonly restUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async getNetwork(): Promise<string> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.restUrl}/cosmos/base/tendermint/v1beta1/node_info`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new ChainGatewayError(
        `Could not reach the configured QoreChain REST endpoint: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (!response.ok) throw new ChainGatewayError(`QoreChain node-info request failed (HTTP ${response.status}).`);

    const body = await readJson(response, "QoreChain node-info endpoint");
    if (
      body === null ||
      typeof body !== "object" ||
      !("default_node_info" in body) ||
      body.default_node_info === null ||
      typeof body.default_node_info !== "object" ||
      !("network" in body.default_node_info) ||
      typeof body.default_node_info.network !== "string"
    ) {
      throw new ChainGatewayError("QoreChain node-info response did not contain default_node_info.network.");
    }
    return body.default_node_info.network;
  }

  async getTransaction(txHash: string): Promise<unknown | null> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.restUrl}/cosmos/tx/v1beta1/txs/${txHash}`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new ChainGatewayError(
        `Could not retrieve the transaction from QoreChain: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    if (response.status === 404) return null;
    if (!response.ok) throw new ChainGatewayError(`QoreChain transaction request failed (HTTP ${response.status}).`);
    return readJson(response, "QoreChain transaction endpoint");
  }
}
