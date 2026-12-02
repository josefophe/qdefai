import {
  createHardhatRuntimeEnvironment,
  importUserConfig,
  resolveHardhatConfigPath
} from "hardhat/hre";

import { privateKeyToAccount } from "viem/accounts";

let stage = "Initialisation";

try {
  if (process.env.PRIVATE_KEY !== undefined) {
    throw new Error("Environment override detected");
  }

  stage = "Loading Hardhat configuration";
  const configPath = await resolveHardhatConfigPath();
  const userConfig = await importUserConfig(configPath);

  stage = "Creating Hardhat environment";
  const hre = await createHardhatRuntimeEnvironment(
    userConfig,
    { config: configPath }
  );

  stage = "Resolving encrypted keystore";
  const privateKey = await hre.config.networks
    .qorechainTestnet.accounts[0].getHexString();

  stage = "Deriving public address";
  const { address } = privateKeyToAccount(privateKey);

  console.log("Public wallet address:", address);

} catch (error) {
  console.error("Failed stage:", stage);
  console.error("Error type:", error?.name ?? "Unknown"); console.error("Error code:", error?.code ?? "Unavailable");
  console.error("Error message:", String(error?.message ?? "Unavailable").replace(/0x[a-fA-F0-9]{64}/g, "[REDACTED]").replace(/PRIVATE_KEY/gi, "[KEY_NAME]")); console.error("No secret was displayed.");
  process.exitCode = 1;
}
