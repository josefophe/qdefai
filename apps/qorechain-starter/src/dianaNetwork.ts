export const DIANA_NETWORK = {
  name: "QoreChain Diana Testnet",
  chainId: 9800,
  chainIdHex: "0x2648",
  chainName: "qorechain-diana",
  evmRpc: "https://evm-testnet.qore.host",
  nativeRest: "https://api-testnet.qore.host",
  cometBftRpc: "https://rpc-testnet.qore.host",
} as const;

function normalizeChainId(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : undefined;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const chainId = value.trim();
  if (/^0x[0-9a-f]+$/i.test(chainId)) {
    const parsed = Number.parseInt(chainId.slice(2), 16);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  if (/^[0-9]+$/.test(chainId)) {
    const parsed = Number(chainId);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  return undefined;
}

export function isDianaChainId(value: unknown): boolean {
  return normalizeChainId(value) === DIANA_NETWORK.chainId;
}

export function assertDianaChainId(value: unknown): void {
  if (!isDianaChainId(value)) {
    throw new Error(
      `Unexpected EVM chain ID. Expected Diana testnet (${DIANA_NETWORK.chainId} / ${DIANA_NETWORK.chainIdHex}).`,
    );
  }
}
