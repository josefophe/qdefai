import "dotenv/config";
import { resolve } from "node:path";
import { RestChainGateway } from "./chain";
import { AirtimeFulfilmentService } from "./airtimeFulfilment";
import { BalanceService } from "./balanceService";
import { loadConfig } from "./config";
import { createApiServer } from "./http";
import { NetworkStatusService } from "./networkStatus";
import { PaymentService } from "./service";
import { PaymentStore } from "./store";
import { TelegramBot } from "./telegramBot";
import { TransferService } from "./transferService";
import { WalletAssociationService } from "./walletAssociation";

try {
  const config = loadConfig();
  const store = new PaymentStore(resolve(process.cwd(), "data", "qdefai.sqlite"));
  const chain = new RestChainGateway(config.restUrl, config.rpcUrl);
  const reloadlyCredentialsConfigured = Boolean(
    process.env.RELOADLY_CLIENT_ID?.trim() || process.env.RELOADLY_CLIENT_SECRET?.trim(),
  );
  const airtimeFulfilment = reloadlyCredentialsConfigured
    ? new AirtimeFulfilmentService(store)
    : undefined;
  const service = new PaymentService(
    config,
    store,
    chain,
    Date.now,
    airtimeFulfilment
      ? (orderId) => airtimeFulfilment.fulfilVerifiedOrder(orderId)
      : undefined,
  );
  const balanceService = new BalanceService(config, chain);
  const networkStatus = new NetworkStatusService(config.chainId, chain);
  const walletAssociationService = new WalletAssociationService(config, store, chain);
  const transferService = new TransferService(config, store, chain);
  const telegramToken = process.env.QDEFAI_TELEGRAM_BOT_TOKEN?.trim();
  const telegramBot = telegramToken
    ? new TelegramBot(telegramToken, store, service, {
        balanceService,
        walletAssociationService,
        transferService,
        getNetworkStatus: () => networkStatus.getStatus(),
      })
    : undefined;
  const server = createApiServer(
    service,
    networkStatus,
    balanceService,
    walletAssociationService,
    telegramBot ? (telegramUserId) => telegramBot.notifyPairingCompleted(telegramUserId) : undefined,
    transferService,
    telegramBot ? (transfer) => telegramBot.notifyTransferVerified(transfer) : undefined,
    airtimeFulfilment,
  );
  server.listen(8787, "127.0.0.1", () => {
    console.log("QDefAI backend listening on http://127.0.0.1:8787");
    console.log(`Configured network: ${config.chainId}; payment: ${config.paymentAmountUqor} ${config.denom} (test only).`);
    if (telegramBot) {
      void telegramBot.start();
      console.log("Telegram polling enabled.");
    }
  });

  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void (async () => {
      await telegramBot?.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((cause) => (cause ? reject(cause) : resolve()));
      });
      store.close();
      process.exit(0);
    })().catch((cause: unknown) => {
      console.error("Could not shut down QDefAI backend:", cause instanceof Error ? cause.message : "unknown error");
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
} catch (cause) {
  console.error("Could not start QDefAI backend:", cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
}
