import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("PqcKeyStatusModule", (m) => {
  const checker = m.contract("PqcKeyStatus");
  return { checker };
});
