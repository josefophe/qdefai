import type { Hex } from "viem";

const networkName = "qorechainTestnet" as const;
let stage = "checking PRIVATE_KEY environment override";

async function main(): Promise<void> {
  if (process.env.PRIVATE_KEY !== undefined) {
    throw new Error("PRIVATE_KEY environment override is defined; aborting.");
  }

  stage = "importing Hardhat";
  const { config } = await import("hardhat");
  stage = "resolving configured network";
  const networkConfig = config.networks[networkName];
  if (
    networkConfig.type !== "http" ||
    networkConfig.chainId !== 9800 ||
    !Array.isArray(networkConfig.accounts) ||
    networkConfig.accounts.length !== 1
  ) {
    throw new Error("qorechainTestnet configuration did not match expectations.");
  }

  stage = "reading configured account variable";
  const accountVariable = networkConfig.accounts[0];
  if (
    !accountVariable ||
    typeof accountVariable !== "object" ||
    typeof accountVariable.getHexString !== "function"
  ) {
    throw new Error("Configured signer is not a resolved Hardhat configuration variable.");
  }

  stage = "retrieving private key in memory";
  const privateKeyHex = await accountVariable.getHexString();
  stage = "importing viem";
  const { privateKeyToAccount } = await import("viem/accounts");
  stage = "deriving public address";
  const address = privateKeyToAccount(privateKeyHex as Hex).address;

  console.log(`Derived public EVM address: ${address}`);
  console.log(`Configured network name: ${networkName}`);
  console.log(`Configured chain ID: ${networkConfig.chainId}`);
  console.log("Diagnostic mode: local address derivation only");
}

void main().catch((error: unknown) => {
  const errorName =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9]*$/.test(error.name)
      ? error.name
      : "UnknownError";
  console.error(`Diagnostic failed at stage: ${stage}; error class: ${errorName}.`);
  process.exitCode = 1;
});
