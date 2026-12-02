import type Database from "better-sqlite3";

type SqliteDatabase = InstanceType<typeof Database>;

function tableExists(db: SqliteDatabase, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function migrateSharedDomain(db: SqliteDatabase): void {
  const hasLegacyIntents = tableExists(db, "payment_intents");
  if (hasLegacyIntents) {
    db.exec("ALTER TABLE payment_intents RENAME TO payment_intents_legacy_v1");
    db.exec("DROP INDEX IF EXISTS payment_intents_expires_at");
  }

  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE user_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      provider TEXT NOT NULL CHECK (provider IN ('web', 'telegram')),
      provider_subject TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (provider, provider_subject),
      UNIQUE (user_id, provider)
    );
    CREATE INDEX user_identities_user_id ON user_identities(user_id);

    CREATE TABLE web_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      token_hash TEXT NOT NULL UNIQUE,
      csrf_token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE INDEX web_sessions_expiration ON web_sessions(expires_at);

    CREATE TABLE service_catalog (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL CHECK (category IN ('airtime', 'mobile_data', 'electricity', 'legacy')),
      name TEXT NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      created_at INTEGER NOT NULL
    );

    CREATE TABLE orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      service_id TEXT NOT NULL REFERENCES service_catalog(id),
      category TEXT NOT NULL CHECK (category IN ('airtime', 'mobile_data', 'electricity', 'legacy')),
      status TEXT NOT NULL CHECK (status IN ('pending_payment', 'paid', 'cancelled')),
      amount_base_units TEXT NOT NULL,
      denom TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX orders_user_created ON orders(user_id, created_at DESC);

    CREATE TABLE payment_intents (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
      user_id TEXT NOT NULL REFERENCES users(id),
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
    CREATE INDEX payment_intents_expires_at ON payment_intents(expires_at);
    CREATE INDEX payment_intents_user_id ON payment_intents(user_id);

    CREATE TABLE payment_transactions (
      tx_hash TEXT PRIMARY KEY,
      payment_intent_id TEXT NOT NULL UNIQUE REFERENCES payment_intents(id),
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      sender_address TEXT NOT NULL,
      recipient_address TEXT NOT NULL,
      denom TEXT NOT NULL,
      amount_base_units TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      verified_at INTEGER NOT NULL,
      verification_source TEXT NOT NULL CHECK (verification_source IN ('chain_verifier', 'legacy_migration'))
    );
  `);

  const now = Date.now();
  const insertService = db.prepare(
    `INSERT INTO service_catalog (id, code, category, name, active, created_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  insertService.run("airtime", "airtime", "airtime", "Airtime", now);
  insertService.run("mobile-data", "mobile-data", "mobile_data", "Mobile data", now);
  insertService.run("electricity", "electricity", "electricity", "Electricity", now);
  insertService.run("legacy-payment", "legacy-payment", "legacy", "Legacy payment", now);

  if (hasLegacyIntents) {
    db.prepare("INSERT INTO users (id, created_at) VALUES ('legacy-user-v1', ?)").run(now);
    db.exec(`
      INSERT INTO orders
        (id, user_id, service_id, category, status, amount_base_units, denom, created_at, updated_at)
      SELECT
        'legacy-order-' || id,
        'legacy-user-v1',
        'legacy-payment',
        'legacy',
        CASE status WHEN 'paid' THEN 'paid' ELSE 'pending_payment' END,
        amount_base_units,
        denom,
        created_at,
        created_at
      FROM payment_intents_legacy_v1;

      INSERT INTO payment_intents
        (id, order_id, user_id, recipient, denom, amount_base_units, chain_id, memo,
         created_at, expires_at, sender_address, status, tx_hash)
      SELECT
        id,
        'legacy-order-' || id,
        'legacy-user-v1',
        recipient,
        denom,
        amount_base_units,
        chain_id,
        memo,
        created_at,
        expires_at,
        sender_address,
        status,
        tx_hash
      FROM payment_intents_legacy_v1;

      INSERT INTO payment_transactions
        (tx_hash, payment_intent_id, order_id, user_id, sender_address, recipient_address,
         denom, amount_base_units, chain_id, verified_at, verification_source)
      SELECT
        tx_hash,
        id,
        'legacy-order-' || id,
        'legacy-user-v1',
        sender_address,
        recipient,
        denom,
        amount_base_units,
        chain_id,
        created_at,
        'legacy_migration'
      FROM payment_intents_legacy_v1
      WHERE status = 'paid' AND tx_hash IS NOT NULL AND sender_address IS NOT NULL;
    `);
  }
}

function migratePaymentAttempts(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE payment_attempts (
      id TEXT PRIMARY KEY,
      payment_intent_id TEXT NOT NULL REFERENCES payment_intents(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (
        status IN ('reserved', 'broadcasting', 'broadcast_unknown', 'hash_recorded',
                   'pending', 'rejected', 'verified', 'released')
      ),
      tx_hash TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK (
        (status IN ('reserved', 'broadcasting', 'broadcast_unknown', 'released') AND tx_hash IS NULL)
        OR (status IN ('hash_recorded', 'pending', 'rejected', 'verified') AND tx_hash IS NOT NULL)
      )
    );
    CREATE INDEX payment_attempts_user_intent
      ON payment_attempts(user_id, payment_intent_id, created_at DESC);
    CREATE UNIQUE INDEX payment_attempts_one_unresolved_per_intent
      ON payment_attempts(payment_intent_id)
      WHERE status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                       'hash_recorded', 'pending', 'rejected');
  `);
}

function migrateUserPaymentAttemptUniqueness(db: SqliteDatabase): void {
  const unresolvedAttempts = db
    .prepare(
      `SELECT user_id, id, payment_intent_id, status
       FROM payment_attempts
       WHERE status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                        'hash_recorded', 'pending', 'rejected')
       ORDER BY user_id, created_at, id`,
    )
    .all() as Array<{
    user_id: string;
    id: string;
    payment_intent_id: string;
    status: string;
  }>;
  const attemptsByUser = new Map<string, typeof unresolvedAttempts>();
  for (const attempt of unresolvedAttempts) {
    const attempts = attemptsByUser.get(attempt.user_id) ?? [];
    attempts.push(attempt);
    attemptsByUser.set(attempt.user_id, attempts);
  }
  const conflicts = [...attemptsByUser]
    .filter(([, attempts]) => attempts.length > 1)
    .map(
      ([userId, attempts]) =>
        `${userId}: ${attempts
          .map(({ id, payment_intent_id, status }) => `${id} (intent ${payment_intent_id}, ${status})`)
          .join(", ")}`,
    );
  if (conflicts.length > 0) {
    throw new Error(
      `Cannot apply migration 3: manually reconcile users with multiple unresolved payment attempts before retrying. Conflicting records: ${conflicts.join("; ")}`,
    );
  }

  db.exec(`
    CREATE UNIQUE INDEX payment_attempts_one_unresolved_per_user
      ON payment_attempts(user_id)
      WHERE status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                       'hash_recorded', 'pending', 'rejected');
  `);
}

function migrateTelegramFoundation(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE telegram_link_challenges (
      challenge_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      CHECK (expires_at > created_at),
      CHECK (consumed_at IS NULL OR consumed_at >= created_at)
    );
    CREATE INDEX telegram_link_challenges_user_expiry
      ON telegram_link_challenges(user_id, expires_at);
    CREATE INDEX telegram_link_challenges_expiry
      ON telegram_link_challenges(expires_at);

  `);
  createTelegramUpdatesTable(db, "telegram_updates");
}

function migrateVerifiedWalletAssociations(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE wallet_associations (
      user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
      chain_id TEXT NOT NULL CHECK (chain_id = 'qorechain-diana'),
      address TEXT NOT NULL CHECK (length(address) BETWEEN 1 AND 128),
      verified_at INTEGER NOT NULL CHECK (verified_at >= 0),
      verification_method TEXT NOT NULL CHECK (
        verification_method = 'qorex-sign-arbitrary-qoresign'
      ),
      UNIQUE (chain_id, address)
    );

    CREATE TABLE telegram_pairing_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      telegram_user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
      consumed_at INTEGER,
      cancelled_at INTEGER,
      user_id TEXT REFERENCES users(id),
      CHECK (consumed_at IS NULL OR consumed_at >= created_at),
      CHECK (cancelled_at IS NULL OR cancelled_at >= created_at),
      CHECK (consumed_at IS NULL OR cancelled_at IS NULL),
      CHECK ((consumed_at IS NULL AND user_id IS NULL) OR
             (consumed_at IS NOT NULL AND user_id IS NOT NULL))
    );
    CREATE INDEX telegram_pairing_sessions_user_expiry
      ON telegram_pairing_sessions(telegram_user_id, expires_at);

    CREATE TABLE wallet_association_challenges (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      address TEXT NOT NULL CHECK (length(address) BETWEEN 1 AND 128),
      chain_id TEXT NOT NULL CHECK (chain_id = 'qorechain-diana'),
      domain TEXT NOT NULL CHECK (length(domain) BETWEEN 1 AND 255),
      purpose TEXT NOT NULL CHECK (purpose = 'wallet_association'),
      nonce TEXT NOT NULL UNIQUE,
      message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 4096),
      pairing_session_id TEXT REFERENCES telegram_pairing_sessions(id),
      previous_address TEXT,
      issued_at INTEGER NOT NULL CHECK (issued_at >= 0),
      expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
      consumed_at INTEGER,
      CHECK (consumed_at IS NULL OR consumed_at >= issued_at)
    );
    CREATE INDEX wallet_association_challenges_user_expiry
      ON wallet_association_challenges(user_id, expires_at);
    CREATE INDEX wallet_association_challenges_pairing
      ON wallet_association_challenges(pairing_session_id);

    DROP INDEX telegram_updates_recovery;
    ALTER TABLE telegram_updates RENAME TO telegram_updates_v7;
  `);
  createTelegramUpdatesTable(db, "telegram_updates", true, true);
  db.exec(`
    INSERT INTO telegram_updates
      (update_id, telegram_user_id, command, argument, received_at,
       processing_state, processed_at, delivered_at, result_json)
    SELECT update_id, telegram_user_id, command, argument, received_at,
           processing_state, processed_at, delivered_at, result_json
    FROM telegram_updates_v7;
    DROP TABLE telegram_updates_v7;
  `);
}

function migrateTelegramPairingCancellation(db: SqliteDatabase): void {
  const columns = db.prepare("PRAGMA table_info(telegram_pairing_sessions)").all() as Array<{
    name: string;
  }>;
  if (columns.some(({ name }) => name === "cancelled_at")) return;

  db.exec(`
    ALTER TABLE telegram_pairing_sessions
    ADD COLUMN cancelled_at INTEGER
      CHECK (cancelled_at IS NULL OR cancelled_at >= created_at)
      CHECK (consumed_at IS NULL OR cancelled_at IS NULL);
  `);
}

function migrateTelegramTransfers(db: SqliteDatabase): void {
  const columns = db.prepare("PRAGMA table_info(telegram_updates)").all() as Array<{ name: string }>;
  const hasTelegramUsername = columns.some(({ name }) => name === "telegram_username");
  const usernameColumn = hasTelegramUsername ? "telegram_username" : "NULL";

  db.exec(`
    DROP INDEX telegram_updates_recovery;
    ALTER TABLE telegram_updates RENAME TO telegram_updates_v9;
  `);
  createTelegramUpdatesTable(db, "telegram_updates", true, true, true);
  db.exec(`
    INSERT INTO telegram_updates
      (update_id, telegram_user_id, command, argument, received_at,
       processing_state, processed_at, delivered_at, result_json, telegram_username)
    SELECT update_id, telegram_user_id, command, argument, received_at,
           processing_state, processed_at, delivered_at, result_json, ${usernameColumn}
    FROM telegram_updates_v9;
    DROP TABLE telegram_updates_v9;

    CREATE TABLE telegram_usernames (
      telegram_user_id TEXT PRIMARY KEY NOT NULL,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE
        CHECK (length(username) BETWEEN 5 AND 32),
      last_update_id INTEGER NOT NULL CHECK (last_update_id >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
    );

    CREATE TABLE transfer_intents (
      id TEXT PRIMARY KEY,
      sender_user_id TEXT NOT NULL REFERENCES users(id),
      sender_telegram_id TEXT NOT NULL,
      sender_address TEXT NOT NULL CHECK (length(sender_address) BETWEEN 1 AND 128),
      recipient_user_id TEXT NOT NULL REFERENCES users(id),
      recipient_telegram_id TEXT NOT NULL,
      recipient_username TEXT NOT NULL CHECK (length(recipient_username) BETWEEN 5 AND 32),
      recipient_address TEXT NOT NULL CHECK (length(recipient_address) BETWEEN 1 AND 128),
      amount_base_units TEXT NOT NULL CHECK (
        length(amount_base_units) BETWEEN 1 AND 78
        AND amount_base_units NOT GLOB '*[^0-9]*'
        AND substr(amount_base_units, 1, 1) BETWEEN '1' AND '9'
      ),
      denom TEXT NOT NULL CHECK (denom = 'uqor'),
      chain_id TEXT NOT NULL CHECK (chain_id = 'qorechain-diana'),
      memo TEXT NOT NULL UNIQUE,
      checkout_token_hash TEXT NOT NULL UNIQUE CHECK (length(checkout_token_hash) = 64),
      status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'verified', 'failed')),
      tx_hash TEXT UNIQUE,
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
      confirmed_at INTEGER CHECK (confirmed_at IS NULL OR confirmed_at >= created_at),
      verified_at INTEGER CHECK (verified_at IS NULL OR verified_at >= created_at),
      failed_at INTEGER CHECK (failed_at IS NULL OR failed_at >= created_at),
      CHECK (sender_user_id != recipient_user_id),
      CHECK (status != 'pending' OR confirmed_at IS NULL),
      CHECK (status NOT IN ('confirmed', 'verified') OR confirmed_at IS NOT NULL),
      CHECK (status != 'verified' OR (verified_at IS NOT NULL AND tx_hash IS NOT NULL)),
      CHECK (status != 'failed' OR failed_at IS NOT NULL)
    );
    CREATE INDEX transfer_intents_sender_history
      ON transfer_intents(sender_user_id, created_at DESC);
    CREATE UNIQUE INDEX transfer_intents_one_active_per_sender
      ON transfer_intents(sender_user_id)
      WHERE status IN ('pending', 'confirmed');

    CREATE TABLE transfer_attempts (
      id TEXT PRIMARY KEY,
      transfer_id TEXT NOT NULL REFERENCES transfer_intents(id) ON DELETE RESTRICT,
      user_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (
        status IN ('reserved', 'broadcasting', 'broadcast_unknown', 'hash_recorded',
                   'pending', 'rejected', 'verified', 'released')
      ),
      tx_hash TEXT UNIQUE,
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      CHECK (
        (status IN ('reserved', 'broadcasting', 'broadcast_unknown', 'released') AND tx_hash IS NULL)
        OR (status IN ('hash_recorded', 'pending', 'rejected', 'verified') AND tx_hash IS NOT NULL)
      )
    );
    CREATE INDEX transfer_attempts_user_transfer
      ON transfer_attempts(user_id, transfer_id, created_at DESC);
    CREATE UNIQUE INDEX transfer_attempts_one_unresolved_per_transfer
      ON transfer_attempts(transfer_id)
      WHERE status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                       'hash_recorded', 'pending', 'rejected');
    CREATE UNIQUE INDEX transfer_attempts_one_unresolved_per_user
      ON transfer_attempts(user_id)
      WHERE status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                       'hash_recorded', 'pending', 'rejected');
  `);
}

function createTelegramUpdatesTable(
  db: SqliteDatabase,
  tableName: string,
  includeWalletAddressCommand = false,
  includeWalletAssociationCommands = false,
  includeTransferCommand = false,
): void {
  const walletAddressCommand = includeWalletAddressCommand ? ", 'wallet_address'" : "";
  const walletAssociationCommands = includeWalletAssociationCommands ? ", 'wallet', 'link_pairing'" : "";
  const transferCommand = includeTransferCommand ? ", 'send_qor'" : "";
  const transferArgument = includeTransferCommand ? ", 'send_qor'" : "";
  db.exec(`
    CREATE TABLE ${tableName} (
      update_id INTEGER PRIMARY KEY CHECK (update_id >= 0),
      telegram_user_id TEXT NOT NULL,
      command TEXT NOT NULL CHECK (
        command IN ('start', 'services', 'orders', 'help', 'unknown',
                    'create_order', 'order_status', 'link', 'callback'${walletAddressCommand}${walletAssociationCommands}${transferCommand})
      ),
      argument TEXT,
      telegram_username TEXT,
      received_at INTEGER NOT NULL CHECK (received_at >= 0),
      processing_state TEXT NOT NULL CHECK (
        processing_state IN ('pending', 'processing', 'processed', 'delivered')
      ),
      processed_at INTEGER,
      delivered_at INTEGER,
      result_json TEXT,
      CHECK (
        (processing_state IN ('pending', 'processing')
          AND processed_at IS NULL AND delivered_at IS NULL AND result_json IS NULL)
        OR (processing_state = 'processed'
          AND processed_at IS NOT NULL AND delivered_at IS NULL AND result_json IS NOT NULL)
        OR (processing_state = 'delivered'
          AND processed_at IS NOT NULL AND delivered_at IS NOT NULL AND result_json IS NOT NULL)
      ),
      CHECK (processed_at IS NULL OR processed_at >= received_at),
      CHECK (delivered_at IS NULL OR delivered_at >= processed_at),
      CHECK (
        (command IN ('create_order', 'order_status', 'link', 'callback'${walletAddressCommand}${transferArgument}) AND argument IS NOT NULL)
        OR         (command IN ('start', 'services', 'orders', 'help', 'unknown'${includeWalletAssociationCommands ? ", 'wallet', 'link_pairing'" : ""}) AND argument IS NULL)
      )
    );
  `);
  db.exec(
    `CREATE INDEX telegram_updates_recovery ON ${tableName}(processing_state, update_id);`,
  );
}

function migrateTelegramCallbacks(db: SqliteDatabase): void {
  db.exec(`
    DROP INDEX telegram_updates_recovery;
    ALTER TABLE telegram_updates RENAME TO telegram_updates_v4;
  `);
  createTelegramUpdatesTable(db, "telegram_updates");
  db.exec(`
    INSERT INTO telegram_updates
      (update_id, telegram_user_id, command, argument, received_at,
       processing_state, processed_at, delivered_at, result_json)
    SELECT update_id, telegram_user_id, command, argument, received_at,
           processing_state, processed_at, delivered_at, result_json
    FROM telegram_updates_v4;
    DROP TABLE telegram_updates_v4;
  `);
}

function migrateFulfilmentFoundation(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE fulfilments (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
      category TEXT NOT NULL CHECK (category IN ('airtime', 'mobile_data')),
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'claimed', 'succeeded', 'failed', 'unknown')
      ),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      pending_at INTEGER CHECK (pending_at >= 0),
      next_attempt_at INTEGER CHECK (next_attempt_at >= 0),
      claim_token TEXT,
      claimed_by TEXT,
      claimed_at INTEGER CHECK (claimed_at >= 0),
      claim_expires_at INTEGER CHECK (claim_expires_at >= 0),
      active_attempt_id TEXT UNIQUE REFERENCES fulfilment_attempts(id) ON DELETE RESTRICT,
      succeeded_at INTEGER CHECK (succeeded_at >= 0),
      failed_at INTEGER CHECK (failed_at >= 0),
      unknown_at INTEGER CHECK (unknown_at >= 0),
      CHECK (
        (status = 'pending'
          AND pending_at IS NOT NULL AND pending_at <= updated_at
          AND next_attempt_at IS NOT NULL AND next_attempt_at >= pending_at
          AND claim_token IS NULL AND claimed_by IS NULL
          AND claimed_at IS NULL AND claim_expires_at IS NULL AND active_attempt_id IS NULL
          AND succeeded_at IS NULL AND failed_at IS NULL AND unknown_at IS NULL)
        OR
        (status = 'claimed'
          AND pending_at IS NULL AND next_attempt_at IS NULL
          AND claim_token IS NOT NULL AND length(claim_token) > 0
          AND claimed_by IS NOT NULL AND length(claimed_by) > 0
          AND claimed_at IS NOT NULL AND claimed_at >= created_at
          AND claim_expires_at IS NOT NULL AND claim_expires_at > claimed_at
          AND active_attempt_id IS NOT NULL
          AND succeeded_at IS NULL AND failed_at IS NULL AND unknown_at IS NULL)
        OR
        (status = 'succeeded'
          AND pending_at IS NULL AND next_attempt_at IS NULL
          AND claim_token IS NULL AND claimed_by IS NULL
          AND claimed_at IS NULL AND claim_expires_at IS NULL AND active_attempt_id IS NULL
          AND succeeded_at IS NOT NULL AND succeeded_at >= created_at
          AND failed_at IS NULL AND unknown_at IS NULL)
        OR
        (status = 'failed'
          AND pending_at IS NULL AND next_attempt_at IS NULL
          AND claim_token IS NULL AND claimed_by IS NULL
          AND claimed_at IS NULL AND claim_expires_at IS NULL AND active_attempt_id IS NULL
          AND succeeded_at IS NULL
          AND failed_at IS NOT NULL AND failed_at >= created_at
          AND unknown_at IS NULL)
        OR
        (status = 'unknown'
          AND pending_at IS NULL AND next_attempt_at IS NULL
          AND claim_token IS NULL AND claimed_by IS NULL
          AND claimed_at IS NULL AND claim_expires_at IS NULL AND active_attempt_id IS NULL
          AND succeeded_at IS NULL AND failed_at IS NULL
          AND unknown_at IS NOT NULL AND unknown_at >= created_at)
      )
    );
    CREATE INDEX fulfilments_pending_work
      ON fulfilments(status, next_attempt_at, created_at);
    CREATE INDEX fulfilments_claim_expiry
      ON fulfilments(claim_expires_at);

    CREATE TABLE fulfilment_attempts (
      id TEXT PRIMARY KEY,
      fulfilment_id TEXT NOT NULL REFERENCES fulfilments(id) ON DELETE RESTRICT,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      worker_id TEXT NOT NULL CHECK (length(worker_id) > 0),
      claim_token TEXT NOT NULL CHECK (length(claim_token) > 0),
      status TEXT NOT NULL CHECK (
        status IN (
          'running', 'succeeded', 'retryable_failed', 'permanently_failed',
          'unknown', 'expired', 'released'
        )
      ),
      started_at INTEGER NOT NULL CHECK (started_at >= 0),
      operation_started_at INTEGER CHECK (operation_started_at >= started_at),
      finished_at INTEGER CHECK (finished_at >= started_at),
      error_class TEXT,
      error_code TEXT,
      error_message TEXT,
      UNIQUE (fulfilment_id, attempt_number),
      CHECK (
        (status = 'running' AND finished_at IS NULL)
        OR (status != 'running' AND finished_at IS NOT NULL)
      ),
      CHECK (
        finished_at IS NULL OR operation_started_at IS NULL
        OR finished_at >= operation_started_at
      )
    );
    CREATE UNIQUE INDEX fulfilment_attempts_one_running
      ON fulfilment_attempts(fulfilment_id) WHERE status = 'running';
    CREATE INDEX fulfilment_attempts_history
      ON fulfilment_attempts(fulfilment_id, attempt_number);
    CREATE INDEX fulfilment_attempts_status
      ON fulfilment_attempts(status, started_at);

    CREATE TABLE fulfilment_events (
      id TEXT PRIMARY KEY,
      fulfilment_id TEXT NOT NULL REFERENCES fulfilments(id) ON DELETE RESTRICT,
      attempt_id TEXT REFERENCES fulfilment_attempts(id) ON DELETE RESTRICT,
      event_type TEXT NOT NULL CHECK (
        event_type IN (
          'created', 'claimed', 'released', 'lease_expired', 'succeeded',
          'operation_started',
          'retryable_failure', 'permanent_failure', 'unknown_outcome',
          'explicit_retry', 'reconciled_delivery', 'reconciled_failure',
          'reconciliation_insufficient', 'reconciliation_retry'
        )
      ),
      from_status TEXT CHECK (
        from_status IS NULL OR from_status IN (
          'pending', 'claimed', 'succeeded', 'failed', 'unknown'
        )
      ),
      to_status TEXT CHECK (
        to_status IS NULL OR to_status IN (
          'pending', 'claimed', 'succeeded', 'failed', 'unknown'
        )
      ),
      actor TEXT NOT NULL CHECK (length(actor) > 0),
      reason TEXT,
      evidence_reference TEXT CHECK (
        evidence_reference IS NULL OR length(evidence_reference) <= 512
      ),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      CHECK (reason IS NULL OR length(reason) <= 1000)
    );
    CREATE INDEX fulfilment_events_history
      ON fulfilment_events(fulfilment_id, created_at, id);
    CREATE INDEX fulfilment_events_attempt
      ON fulfilment_events(attempt_id);

    CREATE TABLE fulfilment_provider_references (
      id TEXT PRIMARY KEY,
      fulfilment_id TEXT NOT NULL REFERENCES fulfilments(id) ON DELETE RESTRICT,
      attempt_id TEXT REFERENCES fulfilment_attempts(id) ON DELETE RESTRICT,
      provider_name TEXT,
      provider_reference TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      CHECK (
        (provider_name IS NULL AND provider_reference IS NULL)
        OR (provider_name IS NOT NULL AND provider_reference IS NOT NULL)
      )
    );
    CREATE UNIQUE INDEX fulfilment_provider_reference_unique
      ON fulfilment_provider_references(provider_name, provider_reference)
      WHERE provider_name IS NOT NULL AND provider_reference IS NOT NULL;
    CREATE INDEX fulfilment_provider_references_fulfilment
      ON fulfilment_provider_references(fulfilment_id);
    CREATE INDEX fulfilment_provider_references_attempt
      ON fulfilment_provider_references(attempt_id);
  `);
}

function migrateTelegramWalletBalances(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE telegram_wallet_addresses (
      telegram_user_id TEXT PRIMARY KEY NOT NULL,
      address TEXT NOT NULL CHECK (length(address) BETWEEN 1 AND 128),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
    );
    DROP INDEX telegram_updates_recovery;
    ALTER TABLE telegram_updates RENAME TO telegram_updates_v6;
  `);
  createTelegramUpdatesTable(db, "telegram_updates", true);
  db.exec(`
    INSERT INTO telegram_updates
      (update_id, telegram_user_id, command, argument, received_at,
       processing_state, processed_at, delivered_at, result_json)
    SELECT update_id, telegram_user_id, command, argument, received_at,
           processing_state, processed_at, delivered_at, result_json
    FROM telegram_updates_v6;
    DROP TABLE telegram_updates_v6;
  `);
}

function migrateServiceOrderDetails(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE service_order_details (
      order_id TEXT PRIMARY KEY NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
      recipient_phone TEXT NOT NULL CHECK (length(recipient_phone) BETWEEN 10 AND 15),
      operator_id INTEGER NOT NULL CHECK (operator_id > 0),
      amount_ngn TEXT NOT NULL CHECK (length(amount_ngn) BETWEEN 1 AND 32)
    );
  `);
}

function migrateServiceOrderOperatorName(db: SqliteDatabase): void {
  db.exec(`
    ALTER TABLE service_order_details
      ADD COLUMN operator_name TEXT NOT NULL DEFAULT '' CHECK (length(operator_name) <= 128);
  `);
}

const migrations: Array<{ version: number; up: (db: SqliteDatabase) => void }> = [
  { version: 1, up: migrateSharedDomain },
  { version: 2, up: migratePaymentAttempts },
  { version: 3, up: migrateUserPaymentAttemptUniqueness },
  { version: 4, up: migrateTelegramFoundation },
  { version: 5, up: migrateTelegramCallbacks },
  { version: 6, up: migrateFulfilmentFoundation },
  { version: 7, up: migrateTelegramWalletBalances },
  { version: 8, up: migrateVerifiedWalletAssociations },
  { version: 9, up: migrateTelegramPairingCancellation },
  { version: 10, up: migrateTelegramTransfers },
  { version: 11, up: migrateServiceOrderDetails },
  { version: 12, up: migrateServiceOrderOperatorName },
];

export function applyMigrations(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);
  const appliedVersions = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map(
      (row) => row.version,
    ),
  );
  const latestSupported = Math.max(...migrations.map((migration) => migration.version));
  if ([...appliedVersions].some((version) => version > latestSupported)) {
    throw new Error("Database schema is newer than this QDefAI application.");
  }

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) continue;
    const operation = db.transaction(() => {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        Date.now(),
      );
    });
    operation.immediate();
  }
}
