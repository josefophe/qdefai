import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { StoreConflictError } from "./errors";

export interface PaymentIntentRecord {
  id: string;
  recipient: string;
  denom: string;
  amountBaseUnits: string;
  chainId: string;
  memo: string;
  createdAt: number;
  expiresAt: number;
  senderAddress: string | null;
  status: "open" | "paid";
  txHash: string | null;
}

interface PaymentIntentRow {
  id: string;
  recipient: string;
  denom: string;
  amount_base_units: string;
  chain_id: string;
  memo: string;
  created_at: number;
  expires_at: number;
  sender_address: string | null;
  status: "open" | "paid";
  tx_hash: string | null;
}

function recordFromRow(row: PaymentIntentRow | undefined): PaymentIntentRecord | undefined {
  if (!row) return undefined;
  return {
    id: row.id,
    recipient: row.recipient,
    denom: row.denom,
    amountBaseUnits: row.amount_base_units,
    chainId: row.chain_id,
    memo: row.memo,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    senderAddress: row.sender_address,
    status: row.status,
    txHash: row.tx_hash,
  };
}

export class PaymentStore {
  private readonly db: InstanceType<typeof Database>;

  constructor(filename = ":memory:") {
    if (filename !== ":memory:") {
      const absolutePath = resolve(filename);
      mkdirSync(dirname(absolutePath), { recursive: true });
      filename = absolutePath;
    }

    this.db = new Database(filename);
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS payment_intents (
        id TEXT PRIMARY KEY,
        recipient TEXT NOT NULL,
        denom TEXT NOT NULL,
        amount_base_units TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        memo TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        sender_address TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'paid')),
        tx_hash TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS payment_intents_expires_at ON payment_intents(expires_at);
    `);
  }

  createIntent(intent: Omit<PaymentIntentRecord, "senderAddress" | "status" | "txHash">): PaymentIntentRecord {
    this.db
      .prepare(
        `INSERT INTO payment_intents
          (id, recipient, denom, amount_base_units, chain_id, memo, created_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      )
      .run(
        intent.id,
        intent.recipient,
        intent.denom,
        intent.amountBaseUnits,
        intent.chainId,
        intent.memo,
        intent.createdAt,
        intent.expiresAt,
      );
    const stored = this.getIntent(intent.id);
    if (!stored) throw new Error("Payment intent was not persisted.");
    return stored;
  }

  getIntent(id: string): PaymentIntentRecord | undefined {
    const row = this.db.prepare("SELECT * FROM payment_intents WHERE id = ?").get(id) as
      | PaymentIntentRow
      | undefined;
    return recordFromRow(row);
  }

  bindSender(id: string, senderAddress: string, now: number): PaymentIntentRecord {
    const operation = this.db.transaction(() => {
      const current = this.getIntent(id);
      if (!current) throw new StoreConflictError("intent-expired", "Payment intent was not found.");
      if (current.expiresAt <= now) throw new StoreConflictError("intent-expired", "Payment intent has expired.");
      if (current.status === "paid") throw new StoreConflictError("intent-paid", "Payment intent is already paid.");
      if (current.senderAddress) {
        if (current.senderAddress !== senderAddress) {
          throw new StoreConflictError("sender-already-bound", "A different sender is already bound to this intent.");
        }
        return current;
      }

      this.db
        .prepare("UPDATE payment_intents SET sender_address = ? WHERE id = ? AND sender_address IS NULL AND status = 'open'")
        .run(senderAddress, id);
      const updated = this.getIntent(id);
      if (!updated?.senderAddress) throw new Error("Could not bind sender to payment intent.");
      return updated;
    });
    return operation();
  }

  hasAcceptedHash(txHash: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM payment_intents WHERE tx_hash = ?").get(txHash));
  }

  acceptPayment(id: string, txHash: string, senderAddress: string): void {
    const operation = this.db.transaction(() => {
      const current = this.getIntent(id);
      if (!current) throw new StoreConflictError("intent-expired", "Payment intent was not found.");
      if (current.status === "paid") throw new StoreConflictError("intent-paid", "Payment intent is already paid.");
      if (current.senderAddress !== senderAddress) {
        throw new StoreConflictError("sender-already-bound", "Payment sender does not match the bound address.");
      }
      if (this.hasAcceptedHash(txHash)) {
        throw new StoreConflictError("transaction-used", "Transaction hash has already been accepted.");
      }

      const result = this.db
        .prepare("UPDATE payment_intents SET status = 'paid', tx_hash = ? WHERE id = ? AND status = 'open'")
        .run(txHash, id);
      if (result.changes !== 1) throw new StoreConflictError("intent-paid", "Payment intent is already paid.");
    });
    operation();
  }

  close(): void {
    this.db.close();
  }
}
