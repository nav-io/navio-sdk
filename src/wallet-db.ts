/**
 * WalletDB - Database persistence layer for KeyManager
 * 
 * Provides cross-platform SQLite database support with efficient page-level persistence:
 * - Browser: wa-sqlite with OPFS (best performance, requires Web Worker)
 * - Browser fallback: wa-sqlite with IndexedDB (for Safari incognito, etc.)
 * - Node.js: better-sqlite3 (native bindings, best performance)
 * - In-memory: better-sqlite3 with ':memory:' path (for testing)
 *
 * All adapters use page-level persistence - only changed blocks are written,
 * making them efficient for databases of any size.
 *
 * Database schema replicates navio-core wallet database structure.
 * 
 * @example
 * ```typescript
 * // Auto-detect best adapter for environment
 * const db = new WalletDB();
 * await db.open('wallet.db');
 * 
 * // In-memory database
 * const db = new WalletDB({ type: 'memory' });
 * await db.open(':memory:');
 * 
 * // Force specific adapter
 * const db = new WalletDB({ type: 'better-sqlite3' });
 * await db.open('./wallet.db');
 * ```
 */

import { KeyManager } from './key-manager';
import type {
  HDChain,
  SubAddressIdentifier,
  MnemonicDerivation,
  MnemonicOptions,
  RestoreMnemonicOptions,
} from './key-manager.types';
import { keyManagerForMnemonicRestore, type StoredWalletIdentity } from './mnemonic-restore';
import * as blsctModule from '@nav-io/navio-blsct';
import type { IDatabaseAdapter, DatabaseAdapterOptions } from './database-adapter';
import { createDatabaseAdapter } from './database-adapter';
import { SEALED_BLINDING_KEY_PREFIX } from './output-blinding-key-store';
import type { SyncState, StoreOutputParams, TxType, CreatedCollectionRecord, SubAddressEntry, StandingOrderRow, PendingSpend, SwapIntentRow } from './wallet-db.interface';
export type { SyncState, WalletOutput, WalletMetadata, StoreOutputParams, IWalletDB, TxType, CreatedCollectionRecord, SubAddressEntry, PendingSpend } from './wallet-db.interface';

// WalletOutput is re-exported from wallet-db.interface.ts
import type { WalletOutput } from './wallet-db.interface';
import { isStakedCommitmentOutputHex } from './staking';

/**
 * Options for WalletDB
 */
export interface WalletDBOptions extends DatabaseAdapterOptions {
  /** Custom database adapter (overrides type) */
  adapter?: IDatabaseAdapter;
}

/**
 * WalletDB - Manages wallet database persistence.
 * 
 * Provides cross-platform SQLite database support with efficient page-level persistence.
 * The adapter is auto-detected based on the runtime environment:
 * - Browser: wa-sqlite with OPFS (best) or IndexedDB (fallback)
 * - Node.js: better-sqlite3 (native bindings)
 * - Testing: better-sqlite3 with ':memory:' path
 * 
 * All database operations are async to support Web Worker-based adapters.
 * 
 * @example
 * ```typescript
 * // Auto-detect best adapter
 * const db = new WalletDB();
 * await db.open('wallet.db');
 * const km = await db.loadWallet();
 * 
 * // Force Node.js adapter
 * const db = new WalletDB({ type: 'better-sqlite3' });
 * await db.open('./wallet.db');
 * 
 * // Use custom adapter
 * const adapter = new MyCustomAdapter();
 * const db = new WalletDB({ adapter });
 * await db.open('wallet.db');
 * ```
 * 
 * @category Wallet
 */
export class WalletDB {
  private adapter: IDatabaseAdapter | null = null;
  private adapterOptions: WalletDBOptions;
  private dbPath: string = '';
  private keyManager: KeyManager | null = null;
  private opened = false;

  /**
   * Create a new WalletDB instance
   * @param options - Database adapter options
   */
  constructor(options: WalletDBOptions = {}) {
    this.adapterOptions = options;

    // Use provided adapter if given
    if (options.adapter) {
      this.adapter = options.adapter;
    }
  }

  /**
   * Open the database
   * @param path - Database path/name
   * @param data - Optional initial data to import
   */
  async open(path: string, data?: Uint8Array): Promise<void> {
    if (this.opened) {
      throw new Error('Database already open');
    }

    this.dbPath = path;

    // Create adapter if not provided
    if (!this.adapter) {
      this.adapter = await createDatabaseAdapter(this.adapterOptions);
    }

    // Open the database
    await this.adapter.open(path, data);

    // Zero deleted content from now on. Content freed before this (a
    // plaintext seed saved by an earlier version) is removed by the VACUUM
    // saveWallet() runs when it replaces that seed with the encrypted one.
    try {
      await this.adapter.run('PRAGMA secure_delete = ON');
    } catch {
      // Not supported by this backend – ignore
    }

    // Create schema
    await this.createSchema();
    this.opened = true;
  }

  /**
   * Check if the database is open
   */
  isOpen(): boolean {
    return this.opened && this.adapter !== null && this.adapter.isOpen();
  }

  /**
   * Get the adapter type being used
   */
  getAdapterType(): string {
    return this.adapter?.constructor.name ?? 'none';
  }

  /**
   * Create database schema
   * Replicates navio-core wallet database structure
   */
  private async createSchema(): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');

    // Keys table - stores key pairs
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS keys (
        key_id TEXT PRIMARY KEY,
        secret_key TEXT NOT NULL,
        public_key TEXT NOT NULL,
        create_time INTEGER NOT NULL
      )
    `);

    // Output keys table - stores output-specific keys
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS out_keys (
        out_id TEXT PRIMARY KEY,
        secret_key TEXT NOT NULL
      )
    `);

    // Encrypted keys table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS crypted_keys (
        key_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        encrypted_secret TEXT NOT NULL
      )
    `);

    // Encrypted output keys table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS crypted_out_keys (
        out_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        encrypted_secret TEXT NOT NULL
      )
    `);

    // View key table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS view_key (
        public_key TEXT PRIMARY KEY,
        secret_key TEXT NOT NULL
      )
    `);

    // Spend key table (public key only)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS spend_key (
        public_key TEXT PRIMARY KEY
      )
    `);

    // HD chain table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS hd_chain (
        id INTEGER PRIMARY KEY,
        version INTEGER NOT NULL,
        seed_id TEXT NOT NULL,
        spend_id TEXT NOT NULL,
        view_id TEXT NOT NULL,
        token_id TEXT NOT NULL,
        blinding_id TEXT NOT NULL
      )
    `);

    // Master seed table (stores the mnemonic for recovery)
    // We store the mnemonic directly because Scalar.deserialize/serialize may not roundtrip correctly.
    // An encrypted wallet stores only encrypted_seed (KeyManager.getEncryptedSeed).
    // mnemonic_derivation is NULL for rows written before derivations were
    // versioned, which load as 'legacy'.
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS master_seed (
        id INTEGER PRIMARY KEY,
        seed_hex TEXT,
        mnemonic TEXT,
        encrypted_seed TEXT,
        mnemonic_derivation TEXT,
        mnemonic_passphrase TEXT
      )
    `);

    // Sub-addresses table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS sub_addresses (
        hash_id TEXT PRIMARY KEY,
        account INTEGER NOT NULL,
        address INTEGER NOT NULL
      )
    `);

    // Sub-address strings table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS sub_addresses_str (
        sub_address TEXT PRIMARY KEY,
        hash_id TEXT NOT NULL
      )
    `);

    // Sub-address pool table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS sub_address_pool (
        account INTEGER NOT NULL,
        address INTEGER NOT NULL,
        create_time INTEGER NOT NULL,
        PRIMARY KEY (account, address)
      )
    `);

    // Sub-address counter table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS sub_address_counter (
        account INTEGER PRIMARY KEY,
        counter INTEGER NOT NULL
      )
    `);

    // Key metadata table
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS key_metadata (
        key_id TEXT PRIMARY KEY,
        create_time INTEGER NOT NULL
      )
    `);

    // Transaction keys table (for sync)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS tx_keys (
        tx_hash TEXT PRIMARY KEY,
        block_height INTEGER NOT NULL,
        keys_data TEXT NOT NULL
      )
    `);

    // Create index for block_height
    await this.adapter.run(`
      CREATE INDEX IF NOT EXISTS idx_tx_keys_block_height ON tx_keys(block_height)
    `);

    // Block hashes table (for reorganization detection)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS block_hashes (
        height INTEGER PRIMARY KEY,
        hash TEXT NOT NULL
      )
    `);

    // Sync state table (single row, always id = 0)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY,
        last_synced_height INTEGER NOT NULL,
        last_synced_hash TEXT NOT NULL,
        total_tx_keys_synced INTEGER NOT NULL,
        last_sync_time INTEGER NOT NULL,
        chain_tip_at_last_sync INTEGER NOT NULL
      )
    `);

    // Wallet metadata table (single row, always id = 0)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS wallet_metadata (
        id INTEGER PRIMARY KEY,
        creation_height INTEGER NOT NULL DEFAULT 0,
        creation_time INTEGER NOT NULL,
        restored_from_seed INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1
      )
    `);

    // Encryption metadata table (for wallet password protection)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS encryption_metadata (
        id INTEGER PRIMARY KEY,
        is_encrypted INTEGER NOT NULL DEFAULT 0,
        salt TEXT,
        verification_hash TEXT,
        encryption_version INTEGER NOT NULL DEFAULT 1
      )
    `);

    // Collections created by this wallet (recorded at creation time)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS created_collections (
        collection_token_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        token_public_key TEXT NOT NULL,
        metadata TEXT NOT NULL,
        total_supply INTEGER NOT NULL,
        tx_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    // Standing swap orders published by this wallet (maker side)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS standing_orders (
        local_id TEXT PRIMARY KEY,
        quote_id TEXT,
        status TEXT NOT NULL,
        offer_token_id TEXT,
        offer_amount TEXT NOT NULL,
        want_token_id TEXT,
        want_amount TEXT NOT NULL,
        expiry INTEGER NOT NULL,
        inputs TEXT NOT NULL,
        half_tx_hex TEXT NOT NULL,
        fee TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    // Swap intents this wallet configured (maker side); replyQuote answers
    // only requests that fall within one of them
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS swap_intents (
        local_id TEXT PRIMARY KEY,
        intent_id INTEGER NOT NULL,
        token_in_id TEXT,
        token_out_id TEXT,
        min_size TEXT NOT NULL,
        max_size TEXT NOT NULL,
        price_min TEXT NOT NULL,
        expiry INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    // Wallet outputs table (UTXOs)
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS wallet_outputs (
        output_hash TEXT PRIMARY KEY,
        tx_hash TEXT NOT NULL,
        output_index INTEGER NOT NULL,
        block_height INTEGER NOT NULL,
        output_data TEXT NOT NULL,
        amount INTEGER NOT NULL DEFAULT 0,
        gamma TEXT NOT NULL DEFAULT '0',
        memo TEXT,
        token_id TEXT,
        blinding_key TEXT,
        ephemeral_key TEXT,
        spending_key TEXT,
        is_spent INTEGER NOT NULL DEFAULT 0,
        spent_tx_hash TEXT,
        spent_block_height INTEGER,
        created_at INTEGER NOT NULL,
        tx_type TEXT NOT NULL DEFAULT 'received',
        timestamp INTEGER NOT NULL DEFAULT 0,
        is_staked_commitment INTEGER NOT NULL DEFAULT 0,
        spent_at INTEGER
      )
    `);

    // Private blinding scalars for outputs this wallet created. Kept in its
    // own table rather than as a column on wallet_outputs because that table's
    // row mappers feed WalletOutput, which the public getters hand to callers
    // — a secret must not ride along by accident.
    //
    // Safe on existing databases: CREATE TABLE IF NOT EXISTS just adds it, and
    // a wallet with no rows here falls back to the seed derivation.
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS output_blinding_keys (
        output_hash TEXT PRIMARY KEY,
        blinding_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    // The next build generation per blinding-key anchor (see
    // reserveBlindingGeneration). Not secret, and never cleared: a forgotten
    // generation is one that gets handed out again.
    await this.adapter.run(`
      CREATE TABLE IF NOT EXISTS blinding_generations (
        anchor_outid TEXT PRIMARY KEY,
        next_generation INTEGER NOT NULL
      )
    `);

    try {
      await this.adapter.run(`ALTER TABLE master_seed ADD COLUMN encrypted_seed TEXT`);
    } catch {
      // Column already exists – ignore
    }
    try {
      await this.adapter.run(`ALTER TABLE master_seed ADD COLUMN mnemonic_derivation TEXT`);
    } catch {
      // Column already exists – ignore
    }
    try {
      await this.adapter.run(`ALTER TABLE master_seed ADD COLUMN mnemonic_passphrase TEXT`);
    } catch {
      // Column already exists – ignore
    }

    // Migrate existing databases: add tx_type and timestamp columns if missing
    try {
      await this.adapter.run(`ALTER TABLE wallet_outputs ADD COLUMN tx_type TEXT NOT NULL DEFAULT 'received'`);
    } catch {
      // Column already exists – ignore
    }
    try {
      await this.adapter.run(`ALTER TABLE wallet_outputs ADD COLUMN timestamp INTEGER NOT NULL DEFAULT 0`);
    } catch {
      // Column already exists – ignore
    }
    try {
      // The output's ephemeral key (k*G). Nullable, so existing rows simply
      // carry NULL until they are re-synced.
      await this.adapter.run(`ALTER TABLE wallet_outputs ADD COLUMN ephemeral_key TEXT`);
    } catch {
      // Column already exists – ignore
    }
    try {
      // When an output was marked spent by a not-yet-confirmed transaction
      // (ms since epoch). NULL for confirmed spends, and for pending spends
      // recorded before this column existed.
      await this.adapter.run(`ALTER TABLE wallet_outputs ADD COLUMN spent_at INTEGER`);
    } catch {
      // Column already exists – ignore
    }
    // The column and its backfill commit together. Otherwise a crash between
    // them leaves the column in place, so the backfill never runs again and
    // old staked outputs stay spendable.
    await this.adapter.run('BEGIN TRANSACTION');
    try {
      let addedStakedCommitmentColumn = false;
      try {
        await this.adapter.run(
          `ALTER TABLE wallet_outputs ADD COLUMN is_staked_commitment INTEGER NOT NULL DEFAULT 0`
        );
        addedStakedCommitmentColumn = true;
      } catch {
        // Column already exists – ignore
      }
      if (addedStakedCommitmentColumn) {
        await this.backfillStakedCommitments();
      }
      await this.adapter.run('COMMIT');
    } catch (error) {
      await this.adapter.run('ROLLBACK');
      throw error;
    }

    // Create indexes for wallet_outputs
    await this.adapter.run(`
      CREATE INDEX IF NOT EXISTS idx_wallet_outputs_tx_hash ON wallet_outputs(tx_hash)
    `);
    await this.adapter.run(`
      CREATE INDEX IF NOT EXISTS idx_wallet_outputs_block_height ON wallet_outputs(block_height)
    `);
    await this.adapter.run(`
      CREATE INDEX IF NOT EXISTS idx_wallet_outputs_is_spent ON wallet_outputs(is_spent)
    `);
  }

  /**
   * Flag the staked commitments among outputs stored before the
   * is_staked_commitment column existed, from their serialized output.
   */
  private async backfillStakedCommitments(): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const select = await this.adapter.prepare(
      `SELECT output_hash, output_data FROM wallet_outputs WHERE output_data != ''`
    );
    const staked: string[] = [];
    while (await select.step()) {
      const row = await select.getAsObject();
      if (isStakedCommitmentOutputHex(row.output_data as string)) {
        staked.push(row.output_hash as string);
      }
    }
    await select.free();
    for (const outputHash of staked) {
      await this.adapter.run(
        'UPDATE wallet_outputs SET is_staked_commitment = 1 WHERE output_hash = ?',
        [outputHash]
      );
    }
  }

  /**
   * Load wallet from database
   * @returns The loaded KeyManager instance
   * @throws Error if no wallet exists in the database
   */
  async loadWallet(): Promise<KeyManager> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open. Call open() first.');
    }

    const keyManager = new KeyManager();
    let walletFound = false;

    // Load HD chain when available. Watch-only audit-key wallets do not have one.
    const hdChainResult = await this.adapter.exec('SELECT * FROM hd_chain LIMIT 1');
    if (hdChainResult.length > 0 && hdChainResult[0].values.length > 0) {
      const row = hdChainResult[0].values[0];
      const hdChain: HDChain = {
        version: row[1] as number,
        seedId: this.hexToBytes(row[2] as string),
        spendId: this.hexToBytes(row[3] as string),
        viewId: this.hexToBytes(row[4] as string),
        tokenId: this.hexToBytes(row[5] as string),
        blindingId: this.hexToBytes(row[6] as string),
      };
      keyManager.loadHDChain(hdChain);
      walletFound = true;
    }

    // Load mnemonic for recovery
    // First try to load mnemonic (new format), then fall back to seed_hex (old format)
    const masterSeedResult = await this.adapter.exec(
      'SELECT mnemonic, seed_hex, encrypted_seed, mnemonic_derivation, mnemonic_passphrase FROM master_seed WHERE id = 0'
    );
    if (masterSeedResult.length > 0 && masterSeedResult[0].values.length > 0) {
      const mnemonic = masterSeedResult[0].values[0][0] as string | null;
      const seedHex = masterSeedResult[0].values[0][1] as string | null;
      const encryptedSeed = masterSeedResult[0].values[0][2] as string | null;
      const derivation = masterSeedResult[0].values[0][3] as MnemonicDerivation | null;
      const passphrase = masterSeedResult[0].values[0][4] as string | null;

      if (encryptedSeed) {
        // Decrypted on unlock()
        keyManager.loadEncryptedSeed(encryptedSeed);
        walletFound = true;
      } else if (mnemonic) {
        // No derivation: written by navio-sdk 0.4.0 or earlier
        keyManager.setHDSeedFromMnemonic(mnemonic, {
          derivation: derivation ?? 'legacy',
          passphrase: passphrase ?? undefined,
        });
        walletFound = true;
      } else if (seedHex) {
        // Legacy: load from seed hex (may not roundtrip correctly)
        keyManager.loadMasterSeed(seedHex);
        walletFound = true;
      }
    }

    // Load view key
    const viewKeyResult = await this.adapter.exec('SELECT * FROM view_key LIMIT 1');
    if (viewKeyResult.length > 0 && viewKeyResult[0].values.length > 0) {
      const row = viewKeyResult[0].values[0];
      const viewKey = this.deserializeViewKey(row[1] as string);
      keyManager.loadViewKey(viewKey);
      walletFound = true;
    }

    // Load spend key
    const spendKeyResult = await this.adapter.exec('SELECT * FROM spend_key LIMIT 1');
    if (spendKeyResult.length > 0 && spendKeyResult[0].values.length > 0) {
      const row = spendKeyResult[0].values[0];
      const publicKey = this.deserializePublicKey(row[0] as string);
      keyManager.loadSpendKey(publicKey);
      walletFound = true;
    }

    if (!walletFound) {
      throw new Error('No wallet found in database');
    }

    // Load keys
    const keysResult = await this.adapter.exec('SELECT * FROM keys');
    if (keysResult.length > 0) {
      for (const row of keysResult[0].values) {
        const secretKey = this.deserializeScalar(row[1] as string);
        const publicKey = this.deserializePublicKey(row[2] as string);
        keyManager.loadKey(secretKey, publicKey);

        // Load metadata
        const stmt = await this.adapter.prepare('SELECT create_time FROM key_metadata WHERE key_id = ?');
        stmt.bind([row[0]]);
        if (await stmt.step()) {
          const metadataRow = await stmt.getAsObject();
          keyManager.loadKeyMetadata(this.hexToBytes(row[0] as string), {
            nCreateTime: metadataRow.create_time as number,
          });
        }
        await stmt.free();
      }
    }

    // Load output keys
    const outKeysResult = await this.adapter.exec('SELECT * FROM out_keys');
    if (outKeysResult.length > 0) {
      for (const row of outKeysResult[0].values) {
        const secretKey = this.deserializeScalar(row[1] as string);
        const outId = this.hexToBytes(row[0] as string);
        keyManager.loadOutKey(secretKey, outId);
      }
    }

    // Load encrypted keys
    const cryptedKeysResult = await this.adapter.exec('SELECT * FROM crypted_keys');
    if (cryptedKeysResult.length > 0) {
      for (const row of cryptedKeysResult[0].values) {
        const publicKey = this.deserializePublicKey(row[1] as string);
        const encryptedSecret = this.hexToBytes(row[2] as string);
        keyManager.loadCryptedKey(publicKey, encryptedSecret, true);
      }
    }

    // Load encrypted output keys
    const cryptedOutKeysResult = await this.adapter.exec('SELECT * FROM crypted_out_keys');
    if (cryptedOutKeysResult.length > 0) {
      for (const row of cryptedOutKeysResult[0].values) {
        const outId = this.hexToBytes(row[0] as string);
        const publicKey = this.deserializePublicKey(row[1] as string);
        const encryptedSecret = this.hexToBytes(row[2] as string);
        keyManager.loadCryptedOutKey(outId, publicKey, encryptedSecret, true);
      }
    }

    // Regenerate the default sub-address pools (like navio-core does during
    // startup). The pools are deterministic from the keys, so this always
    // yields the same first entries regardless of what was persisted.
    keyManager.newSubAddressPool(0);
    keyManager.newSubAddressPool(-1);
    keyManager.newSubAddressPool(-2);

    // Then load persisted sub-addresses on top: entries past the default pools
    // (fresh receive addresses handed out in earlier sessions, recovered
    // mappings) are only known through these rows. Loading also advances the
    // per-account counters past them so generation never reuses an index.
    const subAddressesResult = await this.adapter.exec('SELECT hash_id, account, address FROM sub_addresses');
    if (subAddressesResult.length > 0) {
      for (const row of subAddressesResult[0].values) {
        const hashId = this.hexToBytes(row[0] as string);
        const id: SubAddressIdentifier = {
          account: Number(row[1]),
          address: Number(row[2]),
        };
        keyManager.loadSubAddress(hashId, id);
      }
    }

    // An encrypted wallet loads locked
    const encryptionMetadata = await this.getEncryptionMetadata();
    if (encryptionMetadata) {
      keyManager.setEncryptionParams(encryptionMetadata.salt, encryptionMetadata.verificationHash);
    }

    this.keyManager = keyManager;
    return keyManager;
  }

  /**
   * Create a new wallet from a fresh 24-word mnemonic, with navio-core's
   * derivation
   * @param creationHeight - Optional block height when wallet was created (for sync optimization)
   * @param options - Optional BIP39 passphrase (ASCII)
   * @returns The new KeyManager instance
   */
  async createWallet(
    creationHeight?: number,
    options: Pick<MnemonicOptions, 'passphrase'> = {}
  ): Promise<KeyManager> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open. Call open() first.');
    }

    const keyManager = new KeyManager();

    // Generate new mnemonic and set as HD seed
    // This ensures we have a mnemonic to store for recovery
    keyManager.generateNewMnemonic(256, { passphrase: options.passphrase });

    // Initialize sub-address pools
    keyManager.newSubAddressPool(0);
    keyManager.newSubAddressPool(-1);
    keyManager.newSubAddressPool(-2);

    // Drop outputs/sync data left by a different wallet, then save
    await this.discardForeignWalletData(keyManager);
    await this.saveWallet(keyManager);

    // Save wallet metadata
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: false,
    });

    this.keyManager = keyManager;
    return keyManager;
  }

  /**
   * Restore wallet from seed
   * @param seedHex - The seed as hex string
   * @param creationHeight - Optional block height to start scanning from (for faster restore)
   * @returns The restored KeyManager instance
   */
  async restoreWallet(seedHex: string, creationHeight?: number): Promise<KeyManager> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open. Call open() first.');
    }

    const keyManager = new KeyManager();

    // Deserialize seed
    const seed = this.deserializeScalar(seedHex);
    keyManager.setHDSeed(seed);

    // Initialize sub-address pools
    keyManager.newSubAddressPool(0);
    keyManager.newSubAddressPool(-1);
    keyManager.newSubAddressPool(-2);

    // Drop outputs/sync data left by a different wallet, then save
    await this.discardForeignWalletData(keyManager);
    await this.saveWallet(keyManager);

    // Save wallet metadata with restore height
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: true,
    });

    this.keyManager = keyManager;
    return keyManager;
  }

  /**
   * Restore a watch-only wallet from a BLSCT audit key.
   * Format matches navio-core getblsctauditkey / IMPORT_VIEW_KEY:
   * 32-byte private view key || 48-byte public spending key.
   */
  async restoreWalletFromAuditKey(auditKeyHex: string, creationHeight?: number): Promise<KeyManager> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open. Call open() first.');
    }
    if (!/^[0-9a-fA-F]{160}$/.test(auditKeyHex)) {
      throw new Error('Audit key must be 160 hex characters long');
    }

    const keyManager = new KeyManager();
    const imported = keyManager.setupGeneration(this.hexToBytes(auditKeyHex), 'IMPORT_VIEW_KEY');
    if (!imported) {
      throw new Error('Failed to import audit key');
    }

    await this.discardForeignWalletData(keyManager);
    await this.saveWallet(keyManager);
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: true,
    });

    this.keyManager = keyManager;
    return keyManager;
  }

  /**
   * Restore wallet from mnemonic phrase
   * @param mnemonic - The BIP39 mnemonic phrase: 24 words (or 26 with the
   *   Navio birthday words); 12-24 words with `derivation: 'legacy'`
   * @param creationHeight - Optional block height to start scanning from (for faster restore)
   * @param options - Derivation (default `'core'`, as navio-core and
   *   navio-electrum; `'legacy'` for a wallet created by navio-sdk 0.4.0 or
   *   earlier), BIP39 passphrase, and whether to replace a stored wallet the
   *   phrase does not restore. A wallet already stored keeps its derivation
   *   and data; see {@link RestoreMnemonicOptions}.
   * @returns The restored KeyManager instance. When the phrase restores a
   *   stored encrypted wallet, that wallet as stored: still encrypted, and
   *   locked until `unlock()` with its password.
   * @throws When the database holds a wallet this phrase does not restore and
   *   that may be this phrase's with another derivation or passphrase,
   *   unless `options.replaceExisting` is set
   */
  async restoreWalletFromMnemonic(
    mnemonic: string,
    creationHeight?: number,
    options: RestoreMnemonicOptions = {}
  ): Promise<KeyManager> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open. Call open() first.');
    }

    // Set seed from mnemonic, with the stored wallet's derivation when this
    // phrase restores it
    const { keyManager, matchesStored } = keyManagerForMnemonicRestore(
      mnemonic,
      options,
      await this.storedWalletIdentity(),
      km => this.serializePublicKey(km.getPublicSpendingKey())
    );
    if (matchesStored) {
      // The phrase restores the stored wallet. An encrypted one is kept as
      // stored (locked, seed encrypted): saving the plaintext KeyManager
      // would drop its encryption.
      const storedWallet = await this.loadWallet();
      if (storedWallet.isEncrypted()) {
        return storedWallet;
      }
    }

    // Initialize sub-address pools
    keyManager.newSubAddressPool(0);
    keyManager.newSubAddressPool(-1);
    keyManager.newSubAddressPool(-2);

    // Drop outputs/sync data left by a different wallet, then save
    await this.discardForeignWalletData(keyManager);
    await this.saveWallet(keyManager);

    // Save wallet metadata with restore height
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: true,
    });

    this.keyManager = keyManager;
    return keyManager;
  }

  /**
   * Save wallet metadata to database
   */
  private async saveWalletMetadata(metadata: {
    creationHeight: number;
    creationTime: number;
    restoredFromSeed: boolean;
  }): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open');
    }

    const stmt = await this.adapter.prepare(`
      INSERT OR REPLACE INTO wallet_metadata (id, creation_height, creation_time, restored_from_seed, version)
      VALUES (0, ?, ?, ?, 1)
    `);
    await stmt.run([metadata.creationHeight, metadata.creationTime, metadata.restoredFromSeed ? 1 : 0]);
    await stmt.free();

    // Persist to disk
    await this.persistToDisk();
  }

  /**
   * Persist database to disk (if not in-memory)
   */
  private async persistToDisk(): Promise<void> {
    if (this.dbPath === ':memory:' || !this.adapter) {
      return;
    }

    // Call save if adapter supports it
    if (this.adapter.save) {
      try {
        await this.adapter.save();
      } catch (err) {
        console.warn('[WalletDB] Save failed:', err);
      }
    }
  }

  /**
   * Explicitly save the database to persistent storage.
   * 
   * This forces a checkpoint/flush to ensure data is persisted.
   * For file-based databases (Node.js), this is typically a no-op.
   * For browser databases, this forces a WAL checkpoint.
   * 
   * @example
   * ```typescript
   * // Make important changes
   * await db.createWallet();
   * 
   * // Force immediate save
   * await db.save();
   * ```
   */
  async save(): Promise<void> {
    await this.persistToDisk();
  }

  /**
   * Migrate to a different adapter type.
   * 
   * Exports the current database and imports into a new adapter.
   * 
   * @param newPath - Path for the new database
   * @param options - Options for the new adapter
   * @returns A new WalletDB instance
   * 
   * @example
   * ```typescript
   * // Migrate from memory to persistent storage
   * const memDb = new WalletDB({ type: 'memory' });
   * await memDb.open(':memory:');
   * await memDb.createWallet();
   * 
   * // Browser: use wa-sqlite-opfs or wa-sqlite-idb
   * const persistentDb = await memDb.migrate('wallet.db');
   * ```
   */
  async migrate(newPath: string, options: WalletDBOptions = {}): Promise<WalletDB> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database must be open before migration');
    }

    // Export current database
    const data = await this.adapter.export();

    // Create new WalletDB with specified adapter
    const newDb = new WalletDB(options);
    await newDb.open(newPath, data);

    // Transfer keyManager reference
    newDb.keyManager = this.keyManager;

    return newDb;
  }

  /**
   * Get wallet metadata from database
   * @returns Wallet metadata or null if not found
   */
  async getWalletMetadata(): Promise<{
    creationHeight: number;
    creationTime: number;
    restoredFromSeed: boolean;
    version: number;
  } | null> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open');
    }

    const result = await this.adapter.exec('SELECT creation_height, creation_time, restored_from_seed, version FROM wallet_metadata WHERE id = 0');
    if (result.length === 0 || result[0].values.length === 0) {
      return null;
    }

    const [creationHeight, creationTime, restoredFromSeed, version] = result[0].values[0];
    return {
      creationHeight: creationHeight as number,
      creationTime: creationTime as number,
      restoredFromSeed: (restoredFromSeed as number) === 1,
      version: version as number,
    };
  }

  /**
   * Get the wallet creation height (block height to start scanning from)
   * @returns Creation height or 0 if not set
   */
  async getCreationHeight(): Promise<number> {
    const metadata = await this.getWalletMetadata();
    return metadata?.creationHeight ?? 0;
  }

  /**
   * Set the wallet creation height
   * @param height - Block height
   */
  async setCreationHeight(height: number): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open');
    }

    // Check if metadata exists
    const existing = await this.getWalletMetadata();
    if (existing) {
      const stmt = await this.adapter.prepare('UPDATE wallet_metadata SET creation_height = ? WHERE id = 0');
      await stmt.run([height]);
      await stmt.free();
      await this.persistToDisk();
    } else {
      await this.saveWalletMetadata({
        creationHeight: height,
        creationTime: Date.now(),
        restoredFromSeed: false,
      });
    }
  }

  /**
   * Save wallet to database
   * @param keyManager - The KeyManager instance to save (optional, uses stored instance if not provided)
   */
  async saveWallet(keyManager?: KeyManager): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open');
    }

    const km = keyManager || this.keyManager;
    if (!km) {
      throw new Error('No KeyManager instance to save');
    }

    // A save that replaces a plaintext seed (stored by an earlier version)
    // with the encrypted one vacuums afterwards, see below.
    const seed = km.getSeedForStorage();
    const replacesPlaintextSeed =
      seed !== null && 'encryptedSeed' in seed && (await this.hasPlaintextSeed());

    // Start transaction
    await this.adapter.run('BEGIN TRANSACTION');

    try {
      // Clear existing data (for simplicity, we'll replace everything)
      // In production, you might want to do incremental updates
      await this.adapter.run('DELETE FROM keys');
      await this.adapter.run('DELETE FROM out_keys');
      await this.adapter.run('DELETE FROM crypted_keys');
      await this.adapter.run('DELETE FROM crypted_out_keys');
      await this.adapter.run('DELETE FROM view_key');
      await this.adapter.run('DELETE FROM spend_key');
      await this.adapter.run('DELETE FROM hd_chain');
      await this.adapter.run('DELETE FROM master_seed');
      await this.adapter.run('DELETE FROM sub_addresses');
      await this.adapter.run('DELETE FROM sub_addresses_str');
      await this.adapter.run('DELETE FROM sub_address_pool');
      await this.adapter.run('DELETE FROM sub_address_counter');
      await this.adapter.run('DELETE FROM key_metadata');
      await this.adapter.run('DELETE FROM encryption_metadata');

      // Save HD chain
      const hdChain = km.getHDChain();
      if (hdChain) {
        const stmt = await this.adapter.prepare(
          `INSERT INTO hd_chain (version, seed_id, spend_id, view_id, token_id, blinding_id)
           VALUES (?, ?, ?, ?, ?, ?)`
        );
        await stmt.run([
          hdChain.version,
          this.bytesToHex(hdChain.seedId),
          this.bytesToHex(hdChain.spendId),
          this.bytesToHex(hdChain.viewId),
          this.bytesToHex(hdChain.tokenId),
          this.bytesToHex(hdChain.blindingId),
        ]);
        await stmt.free();
      }

      // Save the seed for recovery when reopening wallet: encrypted for an
      // encrypted wallet, otherwise the mnemonic (stored directly because
      // Scalar.deserialize/serialize may not roundtrip correctly).
      // None for a view-only wallet.
      if (seed) {
        const seedStmt = await this.adapter.prepare(
          `INSERT INTO master_seed (id, mnemonic, seed_hex, encrypted_seed, mnemonic_derivation, mnemonic_passphrase)
           VALUES (0, ?, ?, ?, ?, ?)`
        );
        await seedStmt.run([
          'mnemonic' in seed ? seed.mnemonic : null,
          'seedHex' in seed ? seed.seedHex : null,
          'encryptedSeed' in seed ? seed.encryptedSeed : null,
          'mnemonic' in seed ? seed.derivation : null,
          'mnemonic' in seed ? seed.passphrase ?? null : null,
        ]);
        await seedStmt.free();
      }

      const encryptionParams = km.getEncryptionParams();
      if (encryptionParams) {
        await this.adapter.run(
          `INSERT INTO encryption_metadata (id, is_encrypted, salt, verification_hash, encryption_version)
           VALUES (0, 1, ?, ?, 1)`,
          [encryptionParams.salt, encryptionParams.verificationHash]
        );
      }

      // Save view key
      try {
        const viewKey = km.getPrivateViewKey();
        const viewPublicKey = this.getPublicKeyFromViewKey(viewKey);
        const stmt = await this.adapter.prepare('INSERT INTO view_key (public_key, secret_key) VALUES (?, ?)');
        await stmt.run([this.serializePublicKey(viewPublicKey), this.serializeViewKey(viewKey)]);
        await stmt.free();
      } catch {
        // View key not available
      }

      // Save spend key
      try {
        const spendPublicKey = km.getPublicSpendingKey();
        const stmt = await this.adapter.prepare('INSERT INTO spend_key (public_key) VALUES (?)');
        await stmt.run([this.serializePublicKey(spendPublicKey)]);
        await stmt.free();
      } catch {
        // Spend key not available
      }

      // Save sub-address mappings (hashId -> account/address) so sub-addresses
      // past the default pools survive a reload.
      await this.insertSubAddressRows(km.getSubAddressEntries());

      // Note: Keys, output keys and encrypted keys are reconstructed from the
      // seed / view key on load.

      // Commit transaction
      await this.adapter.run('COMMIT');
    } catch (error) {
      await this.adapter.run('ROLLBACK');
      throw error;
    }

    if (replacesPlaintextSeed) {
      await this.vacuum();
    }

    // Persist to disk
    await this.persistToDisk();
  }

  /**
   * Whether the stored seed is a plaintext mnemonic or seed hex.
   */
  private async hasPlaintextSeed(): Promise<boolean> {
    const result = await this.adapter!.exec(
      'SELECT 1 FROM master_seed WHERE mnemonic IS NOT NULL OR seed_hex IS NOT NULL LIMIT 1'
    );
    return result.length > 0 && result[0].values.length > 0;
  }

  /**
   * Rewrite the database file without free pages, and empty the WAL, so a
   * plaintext seed an earlier version stored (before `secure_delete` was on)
   * does not stay readable in the file. Best effort: a failure leaves the
   * saved wallet intact and is only logged.
   */
  private async vacuum(): Promise<void> {
    try {
      await this.adapter!.run('VACUUM');
      await this.adapter!.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (err) {
      console.warn('[WalletDB] VACUUM after encrypting the seed failed:', err);
    }
  }

  async saveSubAddresses(entries: SubAddressEntry[]): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not open');
    }
    if (entries.length === 0) {
      return;
    }
    await this.insertSubAddressRows(entries);
    await this.persistToDisk();
  }

  private async insertSubAddressRows(entries: SubAddressEntry[]): Promise<void> {
    if (!this.adapter || entries.length === 0) {
      return;
    }
    const stmt = await this.adapter.prepare(
      'INSERT OR REPLACE INTO sub_addresses (hash_id, account, address) VALUES (?, ?, ?)'
    );
    for (const entry of entries) {
      await stmt.run([entry.hashId, entry.account, entry.address]);
    }
    await stmt.free();
  }

  /**
   * Drop data that belongs to a previously stored wallet when a different
   * wallet (different spending key) is written into this database.
   *
   * Outputs, created collections and sync progress are tied to the keys that
   * detected them: kept across a restore with a different seed they show up
   * in the new wallet's balance and get selected as inputs, and the spend
   * then fails with "does not map to a known sub-address in this wallet".
   * Restoring the same seed again keeps everything (no re-sync needed).
   */
  private async discardForeignWalletData(incoming: KeyManager): Promise<void> {
    if (!this.adapter) {
      return;
    }
    if (!(await this.holdsDifferentWallet(incoming))) {
      return;
    }
    await this.adapter.run('DELETE FROM wallet_outputs');
    await this.adapter.run('DELETE FROM created_collections');
    await this.adapter.run('DELETE FROM standing_orders');
    await this.adapter.run('DELETE FROM swap_intents');
    // Another seed's blinding scalars are not ours and can never verify.
    await this.adapter.run('DELETE FROM output_blinding_keys');
    await this.clearSyncData();
  }

  /**
   * The stored wallet's spending key and plaintext mnemonic, for matching a
   * mnemonic restore against it.
   */
  private async storedWalletIdentity(): Promise<StoredWalletIdentity> {
    const spend = await this.adapter!.exec('SELECT public_key FROM spend_key LIMIT 1');
    const seed = await this.adapter!.exec(
      'SELECT mnemonic, mnemonic_derivation, mnemonic_passphrase FROM master_seed WHERE id = 0'
    );
    const seedRow = seed.length > 0 && seed[0].values.length > 0 ? seed[0].values[0] : null;
    return {
      spendPublicKey:
        spend.length > 0 && spend[0].values.length > 0 ? String(spend[0].values[0][0]) : null,
      mnemonic:
        seedRow && seedRow[0]
          ? {
              mnemonic: String(seedRow[0]),
              // No derivation: written by navio-sdk 0.4.0 or earlier
              derivation: (seedRow[1] as MnemonicDerivation | null) ?? 'legacy',
              passphrase: (seedRow[2] as string | null) ?? undefined,
            }
          : null,
    };
  }

  private async holdsDifferentWallet(incoming: KeyManager): Promise<boolean> {
    if (!this.adapter) {
      return false;
    }
    const outputs = await this.adapter.exec('SELECT COUNT(*) FROM wallet_outputs');
    const syncState = await this.adapter.exec('SELECT COUNT(*) FROM sync_state');
    const count = (rows: typeof outputs) => (rows.length > 0 ? Number(rows[0].values[0][0]) : 0);
    if (count(outputs) === 0 && count(syncState) === 0) {
      return false;
    }

    const stored = await this.adapter.exec('SELECT public_key FROM spend_key LIMIT 1');
    if (stored.length === 0 || stored[0].values.length === 0) {
      // Wallet data without a wallet: nothing it can belong to.
      return true;
    }
    let incomingSpendKey: string;
    try {
      incomingSpendKey = this.serializePublicKey(incoming.getPublicSpendingKey());
    } catch {
      return true;
    }
    return String(stored[0].values[0][0]) !== incomingSpendKey;
  }

  /**
   * Get the current KeyManager instance
   */
  getKeyManager(): KeyManager | null {
    return this.keyManager;
  }

  /**
   * Get the database adapter (for use by sync modules)
   * @internal
   */
  getAdapter(): IDatabaseAdapter {
    if (!this.opened || !this.adapter) {
      throw new Error(
        'Database not initialized. Call open() first.'
      );
    }
    return this.adapter;
  }

  /**
   * Get the database path
   * @internal
   */
  getDatabasePath(): string {
    return this.dbPath;
  }

  /**
   * Save database to disk (if not in-memory)
   */
  async saveDatabase(): Promise<void> {
    await this.persistToDisk();
  }

  // ============================================================================
  // Sync data methods (used by TransactionKeysSync via IWalletDB interface)
  // ============================================================================

  async saveCreatedCollection(record: CreatedCollectionRecord): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(`
      INSERT OR REPLACE INTO created_collections
      (collection_token_id, kind, token_public_key, metadata, total_supply, tx_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    await stmt.run([
      record.collectionTokenId,
      record.kind,
      record.tokenPublicKey,
      JSON.stringify(record.metadata),
      record.totalSupply,
      record.txId,
      record.createdAt,
    ]);
    await stmt.free();
    await this.persistToDisk();
  }

  async saveStandingOrder(row: StandingOrderRow): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(`
      INSERT OR REPLACE INTO standing_orders
      (local_id, quote_id, status, offer_token_id, offer_amount, want_token_id, want_amount, expiry, inputs, half_tx_hex, fee, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    await stmt.run([
      row.localId, row.quoteId, row.status, row.offerTokenId, row.offerAmount, row.wantTokenId, row.wantAmount,
      row.expiry, JSON.stringify(row.inputs), row.halfTxHex, row.fee, row.createdAt,
    ]);
    await stmt.free();
    await this.persistToDisk();
  }

  async getStandingOrders(): Promise<StandingOrderRow[]> {
    if (!this.adapter) throw new Error('Database not open');
    const result = await this.adapter.exec(
      'SELECT local_id, quote_id, status, offer_token_id, offer_amount, want_token_id, want_amount, expiry, inputs, half_tx_hex, fee, created_at FROM standing_orders ORDER BY created_at'
    );
    if (result.length === 0) return [];
    return result[0].values.map((row) => ({
      localId: String(row[0]),
      quoteId: row[1] === null || row[1] === undefined ? null : String(row[1]),
      status: String(row[2]) as StandingOrderRow['status'],
      offerTokenId: row[3] === null || row[3] === undefined ? null : String(row[3]),
      offerAmount: String(row[4]),
      wantTokenId: row[5] === null || row[5] === undefined ? null : String(row[5]),
      wantAmount: String(row[6]),
      expiry: Number(row[7]),
      inputs: JSON.parse(String(row[8])) as string[],
      halfTxHex: String(row[9]),
      fee: String(row[10]),
      createdAt: Number(row[11]),
    }));
  }

  async deleteStandingOrder(localId: string): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('DELETE FROM standing_orders WHERE local_id = ?');
    await stmt.run([localId]);
    await stmt.free();
    await this.persistToDisk();
  }

  async saveSwapIntent(row: SwapIntentRow): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(`
      INSERT OR REPLACE INTO swap_intents
      (local_id, intent_id, token_in_id, token_out_id, min_size, max_size, price_min, expiry, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    await stmt.run([
      row.localId, row.intentId, row.tokenInId, row.tokenOutId, row.minSize, row.maxSize, row.priceMin,
      row.expiry, row.createdAt,
    ]);
    await stmt.free();
    await this.persistToDisk();
  }

  async getSwapIntents(): Promise<SwapIntentRow[]> {
    if (!this.adapter) throw new Error('Database not open');
    const result = await this.adapter.exec(
      'SELECT local_id, intent_id, token_in_id, token_out_id, min_size, max_size, price_min, expiry, created_at FROM swap_intents ORDER BY created_at'
    );
    if (result.length === 0) return [];
    return result[0].values.map((row) => ({
      localId: String(row[0]),
      intentId: Number(row[1]),
      tokenInId: row[2] === null || row[2] === undefined ? null : String(row[2]),
      tokenOutId: row[3] === null || row[3] === undefined ? null : String(row[3]),
      minSize: String(row[4]),
      maxSize: String(row[5]),
      priceMin: String(row[6]),
      expiry: Number(row[7]),
      createdAt: Number(row[8]),
    }));
  }

  async deleteSwapIntent(localId: string): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('DELETE FROM swap_intents WHERE local_id = ?');
    await stmt.run([localId]);
    await stmt.free();
    await this.persistToDisk();
  }

  async getCreatedCollections(): Promise<CreatedCollectionRecord[]> {
    if (!this.adapter) throw new Error('Database not open');
    const result = await this.adapter.exec(
      'SELECT collection_token_id, kind, token_public_key, metadata, total_supply, tx_id, created_at FROM created_collections ORDER BY created_at'
    );
    if (result.length === 0) {
      return [];
    }
    return result[0].values.map((row) => {
      let metadata: Record<string, string> = {};
      try {
        metadata = JSON.parse(row[3] as string);
      } catch {
        // Corrupt metadata JSON is non-fatal; return the record without it.
      }
      return {
        collectionTokenId: row[0] as string,
        kind: row[1] as 'token' | 'nft',
        tokenPublicKey: row[2] as string,
        metadata,
        totalSupply: row[4] as number,
        txId: row[5] as string,
        createdAt: row[6] as number,
      };
    });
  }

  async loadSyncState(): Promise<SyncState | null> {
    if (!this.adapter) return null;
    try {
      const result = await this.adapter.exec('SELECT * FROM sync_state LIMIT 1');
      if (result.length > 0 && result[0].values.length > 0) {
        const row = result[0].values[0];
        return {
          lastSyncedHeight: row[1] as number,
          lastSyncedHash: row[2] as string,
          totalTxKeysSynced: row[3] as number,
          lastSyncTime: row[4] as number,
          chainTipAtLastSync: row[5] as number,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  async saveSyncState(state: SyncState): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      `INSERT OR REPLACE INTO sync_state
       (id, last_synced_height, last_synced_hash, total_tx_keys_synced, last_sync_time, chain_tip_at_last_sync)
       VALUES (0, ?, ?, ?, ?, ?)`
    );
    await stmt.run([
      state.lastSyncedHeight,
      state.lastSyncedHash,
      state.totalTxKeysSynced,
      state.lastSyncTime,
      state.chainTipAtLastSync,
    ]);
    await stmt.free();
  }

  async clearSyncData(): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    await this.adapter.run('DELETE FROM sync_state');
    await this.adapter.run('DELETE FROM tx_keys');
    await this.adapter.run('DELETE FROM block_hashes');
  }

  async getBlockHash(height: number): Promise<string | null> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('SELECT hash FROM block_hashes WHERE height = ?');
    stmt.bind([height]);
    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      return row.hash as string;
    }
    await stmt.free();
    return null;
  }

  async saveBlockHash(height: number, hash: string): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('INSERT OR REPLACE INTO block_hashes (height, hash) VALUES (?, ?)');
    await stmt.run([height, hash]);
    await stmt.free();
  }

  async deleteBlockHash(height: number): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('DELETE FROM block_hashes WHERE height = ?');
    await stmt.run([height]);
    await stmt.free();
  }

  async deleteBlockHashesBefore(height: number): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('DELETE FROM block_hashes WHERE height < ?');
    await stmt.run([height]);
    await stmt.free();
  }

  async saveTxKeys(txHash: string, height: number, keysData: string): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      'INSERT OR REPLACE INTO tx_keys (tx_hash, block_height, keys_data) VALUES (?, ?, ?)'
    );
    await stmt.run([txHash, height, keysData]);
    await stmt.free();
  }

  async getTxKeys(txHash: string): Promise<any | null> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('SELECT keys_data FROM tx_keys WHERE tx_hash = ?');
    stmt.bind([txHash]);
    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      return JSON.parse(row.keys_data as string);
    }
    await stmt.free();
    return null;
  }

  async getTxKeysByHeight(height: number): Promise<{ txHash: string; keys: any }[]> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('SELECT tx_hash, keys_data FROM tx_keys WHERE block_height = ?');
    stmt.bind([height]);
    const results: { txHash: string; keys: any }[] = [];
    while (await stmt.step()) {
      const row = await stmt.getAsObject();
      results.push({ txHash: row.tx_hash as string, keys: JSON.parse(row.keys_data as string) });
    }
    await stmt.free();
    return results;
  }

  async deleteTxKeysByHeight(height: number): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('DELETE FROM tx_keys WHERE block_height = ?');
    await stmt.run([height]);
    await stmt.free();
  }

  async saveOutputBlindingKey(outputHash: string, blindingKeyPrivate: string): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      `INSERT OR REPLACE INTO output_blinding_keys (output_hash, blinding_key, created_at)
       VALUES (?, ?, ?)`
    );
    await stmt.run([outputHash, blindingKeyPrivate, Date.now()]);
    await stmt.free();
  }

  async getOutputBlindingKey(outputHash: string): Promise<string | null> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      'SELECT blinding_key FROM output_blinding_keys WHERE output_hash = ?'
    );
    stmt.bind([outputHash]);
    let value: string | null = null;
    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      value = (row.blinding_key as string) ?? null;
    }
    await stmt.free();
    return value;
  }

  async getUnsealedOutputBlindingKeys(): Promise<Array<{ outputHash: string; blindingKey: string }>> {
    if (!this.adapter) throw new Error('Database not open');
    // substr rather than LIKE: LIKE treats '_' as a wildcard and is
    // case-insensitive.
    const stmt = await this.adapter.prepare(
      'SELECT output_hash, blinding_key FROM output_blinding_keys WHERE substr(blinding_key, 1, ?) <> ?'
    );
    stmt.bind([SEALED_BLINDING_KEY_PREFIX.length, SEALED_BLINDING_KEY_PREFIX]);
    const rows: Array<{ outputHash: string; blindingKey: string }> = [];
    while (await stmt.step()) {
      const row = await stmt.getAsObject();
      rows.push({ outputHash: row.output_hash as string, blindingKey: row.blinding_key as string });
    }
    await stmt.free();
    return rows;
  }

  async replaceOutputBlindingKey(
    outputHash: string,
    expected: string,
    replacement: string
  ): Promise<boolean> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      `UPDATE output_blinding_keys SET blinding_key = ?
       WHERE output_hash = ? AND blinding_key = ?
       RETURNING output_hash`
    );
    stmt.bind([replacement, outputHash, expected]);
    const replaced = await stmt.step();
    await stmt.free();
    return replaced;
  }

  async getBlindingGeneration(anchorOutid: string): Promise<number | null> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      'SELECT next_generation FROM blinding_generations WHERE anchor_outid = ?'
    );
    stmt.bind([anchorOutid.toLowerCase()]);
    let next: number | null = null;
    if (await stmt.step()) {
      next = Number((await stmt.getAsObject()).next_generation);
    }
    await stmt.free();
    return next !== null && Number.isInteger(next) && next >= 0 ? next : null;
  }

  async reserveBlindingGeneration(anchorOutid: string): Promise<number> {
    if (!this.adapter) throw new Error('Database not open');
    // One statement reads, bumps and returns the counter, so two claims that
    // interleave between awaits can never see the same value.
    const stmt = await this.adapter.prepare(
      `INSERT INTO blinding_generations (anchor_outid, next_generation) VALUES (?, 1)
       ON CONFLICT(anchor_outid) DO UPDATE SET next_generation = next_generation + 1
       RETURNING next_generation`
    );
    stmt.bind([anchorOutid.toLowerCase()]);
    let next: number | null = null;
    if (await stmt.step()) {
      next = Number((await stmt.getAsObject()).next_generation);
    }
    await stmt.free();
    if (next === null || !Number.isInteger(next) || next < 1) {
      throw new Error('Could not reserve a blinding-key generation');
    }
    return next - 1;
  }

  async getOutputData(outputHash: string): Promise<string | null> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      'SELECT output_data FROM wallet_outputs WHERE output_hash = ?'
    );
    stmt.bind([outputHash]);
    let value: string | null = null;
    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      value = (row.output_data as string) || null;
    }
    await stmt.free();
    return value;
  }

  async storeWalletOutput(p: StoreOutputParams): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      `INSERT OR REPLACE INTO wallet_outputs
       (output_hash, tx_hash, output_index, block_height, output_data, amount, gamma, memo, token_id,
        blinding_key, ephemeral_key, spending_key, is_spent, spent_tx_hash, spent_block_height, created_at,
        tx_type, timestamp, is_staked_commitment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    await stmt.run([
      p.outputHash, p.txHash, p.outputIndex, p.blockHeight, p.outputData,
      p.amount, p.gamma, p.memo, p.tokenId, p.blindingKey, p.ephemeralKey ?? null, p.spendingKey,
      p.isSpent ? 1 : 0, p.spentTxHash, p.spentBlockHeight, Date.now(),
      p.txType, p.timestamp, p.isStakedCommitment ? 1 : 0,
    ]);
    await stmt.free();
  }

  async isOutputUnspent(outputHash: string): Promise<boolean> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      'SELECT output_hash FROM wallet_outputs WHERE output_hash = ? AND is_spent = 0'
    );
    stmt.bind([outputHash]);
    const found = await stmt.step();
    await stmt.free();
    return found;
  }

  async isOutputSpentInMempool(outputHash: string): Promise<boolean> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      'SELECT output_hash FROM wallet_outputs WHERE output_hash = ? AND is_spent = 1 AND spent_block_height = 0'
    );
    stmt.bind([outputHash]);
    const found = await stmt.step();
    await stmt.free();
    return found;
  }

  async getMempoolSpentTxHash(outputHash: string): Promise<string | null> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      'SELECT spent_tx_hash FROM wallet_outputs WHERE output_hash = ? AND is_spent = 1 AND spent_block_height = 0'
    );
    stmt.bind([outputHash]);
    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      return (row.spent_tx_hash as string) || null;
    }
    await stmt.free();
    return null;
  }

  async markOutputSpent(outputHash: string, spentTxHash: string, spentBlockHeight: number): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    await this.adapter.run(
      `UPDATE wallet_outputs SET is_spent = 1, spent_tx_hash = ?, spent_block_height = ?, spent_at = ?
       WHERE output_hash = ?`,
      [spentTxHash, spentBlockHeight, spentBlockHeight === 0 ? Date.now() : null, outputHash]
    );
  }

  async getPendingSpends(): Promise<PendingSpend[]> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare(
      `SELECT output_hash, spent_tx_hash, spent_at FROM wallet_outputs
       WHERE is_spent = 1 AND spent_block_height = 0 AND spent_tx_hash IS NOT NULL`
    );
    const spends: PendingSpend[] = [];
    while (await stmt.step()) {
      const row = await stmt.getAsObject();
      spends.push({
        outputHash: row.output_hash as string,
        spentTxHash: row.spent_tx_hash as string,
        pendingSince: row.spent_at === null || row.spent_at === undefined ? null : Number(row.spent_at),
      });
    }
    await stmt.free();
    return spends;
  }

  async releasePendingSpend(spentTxHash: string): Promise<string[]> {
    if (!this.adapter) throw new Error('Database not open');
    const released = (await this.getPendingSpends())
      .filter((spend) => spend.spentTxHash === spentTxHash)
      .map((spend) => spend.outputHash);

    await this.adapter.run('BEGIN TRANSACTION');
    try {
      await this.adapter.run(
        `UPDATE wallet_outputs SET is_spent = 0, spent_tx_hash = NULL, spent_block_height = NULL, spent_at = NULL
         WHERE is_spent = 1 AND spent_block_height = 0 AND spent_tx_hash = ?`,
        [spentTxHash]
      );
      await this.adapter.run(
        'DELETE FROM wallet_outputs WHERE block_height = 0 AND tx_hash = ?',
        [spentTxHash]
      );
      await this.adapter.run('COMMIT');
    } catch (error) {
      await this.adapter.run('ROLLBACK');
      throw error;
    }
    return released;
  }

  async deleteOutputsByHeight(height: number): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    const stmt = await this.adapter.prepare('DELETE FROM wallet_outputs WHERE block_height = ?');
    await stmt.run([height]);
    await stmt.free();
  }

  async unspendOutputsBySpentHeight(height: number): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    await this.adapter.run(
      `UPDATE wallet_outputs SET is_spent = 0, spent_tx_hash = NULL, spent_block_height = NULL WHERE spent_block_height = ?`,
      [height]
    );
  }

  async revertBlocksFrom(fromHeight: number, state: SyncState): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    // Height 0 marks mempool rows; a revert must never reach them.
    if (!Number.isInteger(fromHeight) || fromHeight < 1) {
      throw new Error(`Invalid revert height: ${fromHeight}`);
    }

    await this.adapter.run('BEGIN TRANSACTION');
    try {
      await this.saveSyncState(state);
      await this.adapter.run('DELETE FROM tx_keys WHERE block_height >= ?', [fromHeight]);
      await this.adapter.run('DELETE FROM wallet_outputs WHERE block_height >= ?', [fromHeight]);
      await this.adapter.run(
        `UPDATE wallet_outputs SET is_spent = 0, spent_tx_hash = NULL, spent_block_height = NULL
         WHERE spent_block_height >= ?`,
        [fromHeight]
      );
      await this.adapter.run('DELETE FROM block_hashes WHERE height >= ?', [fromHeight]);
      await this.adapter.run('COMMIT');
    } catch (error) {
      await this.adapter.run('ROLLBACK');
      throw error;
    }
  }

  async getPendingSpentAmount(tokenId: string | null = null): Promise<bigint> {
    if (!this.adapter) throw new Error('Database not open');

    let query = `SELECT SUM(amount) as total FROM wallet_outputs WHERE is_spent = 1 AND spent_block_height = 0`;
    if (tokenId === null) {
      query += " AND (token_id IS NULL OR token_id = '0000000000000000000000000000000000000000000000000000000000000000')";
    } else {
      query += ' AND token_id = ?';
    }

    const stmt = await this.adapter.prepare(query);
    if (tokenId !== null) stmt.bind([tokenId]);
    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      return BigInt(row.total as number || 0);
    }
    await stmt.free();
    return 0n;
  }

  async deleteUnconfirmedOutputsByTxHash(txHash: string): Promise<void> {
    if (!this.adapter) throw new Error('Database not open');
    await this.adapter.run(
      'DELETE FROM wallet_outputs WHERE block_height = 0 AND tx_hash = ?',
      [txHash]
    );
  }

  /**
   * Close the database connection
   */
  async close(): Promise<void> {
    if (this.adapter) {
      await this.adapter.close();
      this.adapter = null;
      this.opened = false;
    }
  }

  // ============================================================================
  // Serialization helpers
  // ============================================================================

  private deserializeScalar(hex: string): any {
    const Scalar = blsctModule.Scalar;
    return Scalar.deserialize(hex);
  }

  private serializeViewKey(viewKey: any): string {
    return viewKey.serialize();
  }

  private deserializeViewKey(hex: string): any {
    const Scalar = blsctModule.Scalar;
    
    return Scalar.deserialize(hex);
  }

  private serializePublicKey(publicKey: any): string {
    return publicKey.serialize();
  }

  private deserializePublicKey(hex: string): any {
    const PublicKey = blsctModule.PublicKey;
    return PublicKey.deserialize(hex);
  }

  private getPublicKeyFromViewKey(viewKey: any): any {
    const Scalar = blsctModule.Scalar;
    const PublicKey = blsctModule.PublicKey;
    const scalar = Scalar.deserialize(viewKey.serialize());
    return PublicKey.fromScalar(scalar);
  }

  private bytesToHex(bytes: Uint8Array): string {
    return Array.from(bytes)
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }

  private hexToBytes(hex: string): Uint8Array {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
    }
    return bytes;
  }

  /**
   * Get wallet balance (sum of unspent output amounts)
   * @param tokenId - Optional token ID to filter by (null for NAV)
   * @returns Balance in satoshis
   */
  async getBalance(tokenId: string | null = null): Promise<bigint> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    // Spendable balance: staked commitments are locked for staking.
    let query =
      'SELECT SUM(amount) as total FROM wallet_outputs WHERE is_spent = 0 AND is_staked_commitment = 0';

    if (tokenId === null) {
      // NAV balance - outputs with no token_id or the default token id in
      // either spelling (bare zero hash, or TokenId.serialize()'s zero hash
      // + ffff… no-subid marker, written by older mempool processing)
      query += " AND (token_id IS NULL OR token_id = '0000000000000000000000000000000000000000000000000000000000000000'"
        + " OR token_id = '0000000000000000000000000000000000000000000000000000000000000000ffffffffffffffff')";
    } else {
      query += ' AND token_id = ?';
    }

    const stmt = await this.adapter.prepare(query);
    if (tokenId !== null) stmt.bind([tokenId]);
    const found = await stmt.step();
    const total = found ? (await stmt.getAsObject()).total : null;
    await stmt.free();
    if (total === null || total === undefined) {
      return 0n;
    }

    return BigInt(total as number);
  }

  /**
   * Get unspent outputs (UTXOs)
   * @param tokenId - Optional token ID to filter by (null for NAV)
   * @returns Array of unspent outputs
   */
  async getUnspentOutputs(tokenId: string | null = null): Promise<WalletOutput[]> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    let query = `
      SELECT output_hash, tx_hash, output_index, block_height, amount, gamma, memo, token_id, 
             blinding_key, ephemeral_key, spending_key, is_spent, spent_tx_hash, spent_block_height,
             tx_type, timestamp, is_staked_commitment
      FROM wallet_outputs 
      WHERE is_spent = 0 AND is_staked_commitment = 0
    `;

    if (tokenId === null) {
      // NAV - outputs with no token_id or default token_id
      query += " AND (token_id IS NULL OR token_id = '0000000000000000000000000000000000000000000000000000000000000000')";
    } else {
      query += ' AND token_id = ?';
    }

    query += ' ORDER BY block_height ASC';

    const stmt = await this.adapter.prepare(query);
    if (tokenId !== null) stmt.bind([tokenId]);

    const outputs: WalletOutput[] = [];
    while (await stmt.step()) {
      const row = await stmt.getAsObject();
      outputs.push({
        outputHash: row.output_hash as string,
        txHash: row.tx_hash as string,
        outputIndex: row.output_index as number,
        blockHeight: row.block_height as number,
        amount: BigInt(row.amount as number),
        gamma: (row.gamma as string) || '0',
        memo: row.memo as string | null,
        tokenId: row.token_id as string | null,
        blindingKey: row.blinding_key as string,
        ephemeralKey: (row.ephemeral_key as string | null) ?? null,
        spendingKey: row.spending_key as string,
        isSpent: (row.is_spent as number) === 1,
        spentTxHash: row.spent_tx_hash as string | null,
        spentBlockHeight: row.spent_block_height as number | null,
        txType: ((row.tx_type as string) || 'received') as TxType,
        timestamp: (row.timestamp as number) || 0,
        isStakedCommitment: (row.is_staked_commitment as number) === 1,
      });
    }
    await stmt.free();

    return outputs;
  }

  /**
   * Get all outputs (spent and unspent)
   * @returns Array of all wallet outputs
   */
  async getAllOutputs(): Promise<WalletOutput[]> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    const stmt = await this.adapter.prepare(`
      SELECT output_hash, tx_hash, output_index, block_height, amount, gamma, memo, token_id, 
             blinding_key, ephemeral_key, spending_key, is_spent, spent_tx_hash, spent_block_height,
             tx_type, timestamp, is_staked_commitment
      FROM wallet_outputs 
      ORDER BY block_height ASC
    `);

    const outputs: WalletOutput[] = [];
    while (await stmt.step()) {
      const row = await stmt.getAsObject();
      outputs.push({
        outputHash: row.output_hash as string,
        txHash: row.tx_hash as string,
        outputIndex: row.output_index as number,
        blockHeight: row.block_height as number,
        amount: BigInt(row.amount as number),
        gamma: (row.gamma as string) || '0',
        memo: row.memo as string | null,
        tokenId: row.token_id as string | null,
        blindingKey: row.blinding_key as string,
        ephemeralKey: (row.ephemeral_key as string | null) ?? null,
        spendingKey: row.spending_key as string,
        isSpent: (row.is_spent as number) === 1,
        spentTxHash: row.spent_tx_hash as string | null,
        spentBlockHeight: row.spent_block_height as number | null,
        txType: ((row.tx_type as string) || 'received') as TxType,
        timestamp: (row.timestamp as number) || 0,
        isStakedCommitment: (row.is_staked_commitment as number) === 1,
      });
    }
    await stmt.free();

    return outputs;
  }

  // ============================================================================
  // Encryption Methods
  // ============================================================================

  /**
   * Check if the database has encryption enabled
   * @returns True if encryption is enabled
   */
  async isEncrypted(): Promise<boolean> {
    if (!this.opened || !this.adapter) {
      return false;
    }

    const stmt = await this.adapter.prepare('SELECT is_encrypted FROM encryption_metadata WHERE id = 0');
    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      return (row.is_encrypted as number) === 1;
    }
    await stmt.free();
    return false;
  }

  /**
   * Save encryption metadata to the database
   * @param salt - Hex-encoded salt
   * @param verificationHash - Hex-encoded password verification hash
   */
  async saveEncryptionMetadata(salt: string, verificationHash: string): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    // Insert or update encryption metadata
    await this.adapter.run(`
      INSERT OR REPLACE INTO encryption_metadata (id, is_encrypted, salt, verification_hash, encryption_version)
      VALUES (0, 1, ?, ?, 1)
    `, [salt, verificationHash]);
  }

  /**
   * Load encryption metadata from the database
   * @returns Encryption metadata or null if not encrypted
   */
  async getEncryptionMetadata(): Promise<{ salt: string; verificationHash: string } | null> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    const stmt = await this.adapter.prepare(`
      SELECT salt, verification_hash FROM encryption_metadata WHERE id = 0 AND is_encrypted = 1
    `);

    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      if (row.salt && row.verification_hash) {
        return {
          salt: row.salt as string,
          verificationHash: row.verification_hash as string,
        };
      }
    }
    await stmt.free();
    return null;
  }

  /**
   * Save an encrypted key to the database
   * @param keyId - Key identifier (hex)
   * @param publicKey - Public key (hex)
   * @param encryptedSecret - Encrypted secret (JSON string)
   */
  async saveEncryptedKey(keyId: string, publicKey: string, encryptedSecret: string): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    await this.adapter.run(`
      INSERT OR REPLACE INTO crypted_keys (key_id, public_key, encrypted_secret)
      VALUES (?, ?, ?)
    `, [keyId, publicKey, encryptedSecret]);
  }

  /**
   * Load an encrypted key from the database
   * @param keyId - Key identifier (hex)
   * @returns Encrypted key data or null if not found
   */
  async getEncryptedKey(keyId: string): Promise<{ publicKey: string; encryptedSecret: string } | null> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    const stmt = await this.adapter.prepare(`
      SELECT public_key, encrypted_secret FROM crypted_keys WHERE key_id = ?
    `);
    stmt.bind([keyId]);

    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      return {
        publicKey: row.public_key as string,
        encryptedSecret: row.encrypted_secret as string,
      };
    }
    await stmt.free();
    return null;
  }

  /**
   * Get all encrypted keys from the database
   * @returns Array of encrypted key data
   */
  async getAllEncryptedKeys(): Promise<Array<{ keyId: string; publicKey: string; encryptedSecret: string }>> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    const stmt = await this.adapter.prepare('SELECT key_id, public_key, encrypted_secret FROM crypted_keys');
    const keys: Array<{ keyId: string; publicKey: string; encryptedSecret: string }> = [];

    while (await stmt.step()) {
      const row = await stmt.getAsObject();
      keys.push({
        keyId: row.key_id as string,
        publicKey: row.public_key as string,
        encryptedSecret: row.encrypted_secret as string,
      });
    }
    await stmt.free();

    return keys;
  }

  /**
   * Save an encrypted output key to the database
   * @param outId - Output identifier (hex)
   * @param publicKey - Public key (hex)
   * @param encryptedSecret - Encrypted secret (JSON string)
   */
  async saveEncryptedOutKey(outId: string, publicKey: string, encryptedSecret: string): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    await this.adapter.run(`
      INSERT OR REPLACE INTO crypted_out_keys (out_id, public_key, encrypted_secret)
      VALUES (?, ?, ?)
    `, [outId, publicKey, encryptedSecret]);
  }

  /**
   * Load an encrypted output key from the database
   * @param outId - Output identifier (hex)
   * @returns Encrypted output key data or null if not found
   */
  async getEncryptedOutKey(outId: string): Promise<{ publicKey: string; encryptedSecret: string } | null> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    const stmt = await this.adapter.prepare(`
      SELECT public_key, encrypted_secret FROM crypted_out_keys WHERE out_id = ?
    `);
    stmt.bind([outId]);

    if (await stmt.step()) {
      const row = await stmt.getAsObject();
      await stmt.free();
      return {
        publicKey: row.public_key as string,
        encryptedSecret: row.encrypted_secret as string,
      };
    }
    await stmt.free();
    return null;
  }

  /**
   * Get all encrypted output keys from the database
   * @returns Array of encrypted output key data
   */
  async getAllEncryptedOutKeys(): Promise<Array<{ outId: string; publicKey: string; encryptedSecret: string }>> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    const stmt = await this.adapter.prepare('SELECT out_id, public_key, encrypted_secret FROM crypted_out_keys');
    const keys: Array<{ outId: string; publicKey: string; encryptedSecret: string }> = [];

    while (await stmt.step()) {
      const row = await stmt.getAsObject();
      keys.push({
        outId: row.out_id as string,
        publicKey: row.public_key as string,
        encryptedSecret: row.encrypted_secret as string,
      });
    }
    await stmt.free();

    return keys;
  }

  /**
   * Delete plaintext keys (after encryption)
   * This removes the unencrypted keys from the database
   */
  async deletePlaintextKeys(): Promise<void> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    await this.adapter.run('DELETE FROM keys');
    await this.adapter.run('DELETE FROM out_keys');
  }

  /**
   * Export the database as an encrypted binary blob
   * Uses the encryption module to encrypt the entire SQLite database
   * 
   * @param password - Password to encrypt the export
   * @returns Encrypted database bytes
   */
  async exportEncrypted(password: string): Promise<Uint8Array> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    // Import encryption functions
    const { encryptDatabase } = await import('./crypto');

    // Export the raw database
    const dbBuffer = await this.adapter.export();

    // Encrypt the database
    const encrypted = await encryptDatabase(dbBuffer, password);

    return encrypted;
  }

  /**
   * Load a database from an encrypted binary blob
   * 
   * @param encryptedData - Encrypted database bytes
   * @param password - Password to decrypt
   * @param options - Database options
   * @returns New WalletDB instance with decrypted data
   */
  static async loadEncrypted(
    encryptedData: Uint8Array,
    password: string,
    options: WalletDBOptions = {}
  ): Promise<WalletDB> {
    // Import decryption function
    const { decryptDatabase, isEncryptedDatabase } = await import('./crypto');

    // Check if it's actually encrypted
    if (!isEncryptedDatabase(encryptedData)) {
      throw new Error('Data does not appear to be an encrypted database');
    }

    // Decrypt the database
    const decryptedBuffer = await decryptDatabase(encryptedData, password);

    // Create new WalletDB instance
    const walletDb = new WalletDB(options);
    await walletDb.open(':memory:', decryptedBuffer);

    return walletDb;
  }

  /**
   * Get the raw database bytes (unencrypted)
   * @returns Database bytes
   */
  async export(): Promise<Uint8Array> {
    if (!this.opened || !this.adapter) {
      throw new Error('Database not initialized');
    }

    return await this.adapter.export();
  }

  /**
   * Load a database from raw bytes
   * 
   * @param data - Raw database bytes
   * @param options - Database options
   * @returns New WalletDB instance
   */
  static async loadFromBytes(data: Uint8Array, options: WalletDBOptions = {}): Promise<WalletDB> {
    const walletDb = new WalletDB(options);
    await walletDb.open(':memory:', data);
    return walletDb;
  }
}
