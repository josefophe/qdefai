import "dotenv/config";
import { resolve } from "node:path";
import { RestChainGateway } from "./chain";
import { loadConfig } from "./config";
import { createApiServer } from "./http";
import { PaymentService } from "./service";
import { PaymentStore } from "./store";

try {
  const config = loadConfig();
  const store = new PaymentStore(resolve(process.cwd(), "data", "qdefai.sqlite"));
  const service = new PaymentService(config, store, new RestChainGateway(config.restUrl));
  const server = createApiServer(service);
  server.listen(8787, "127.0.0.1", () => {
    console.log("QDefAI backend listening on http://127.0.0.1:8787");
    console.log(`Configured network: ${config.chainId}; payment: ${config.paymentAmountUqor} ${config.denom} (test only).`);
  });

  const close = () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
} catch (cause) {
  console.error("Could not start QDefAI backend:", cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
}
