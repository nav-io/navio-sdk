/**
 * IndexedDB Wallet Database
 *
 * Full IWalletDB implementation backed by native IndexedDB.
 * Every write is immediately persisted at the record level — no
 * full-database export/import cycle, no WASM, no external dependencies.
 *
 * Object stores mirror the SQL tables but use IndexedDB key paths
 * and indexes for efficient queries.
 *
 * @module adapters/indexeddb-wallet-db
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { KeyManager } from '../key-manager';
import type {
  HDChain,
  SubAddressIdentifier,
  MnemonicOptions,
  RestoreMnemonicOptions,
} from '../key-manager.types';
import { keyManagerForMnemonicRestore, type StoredWalletIdentity } from '../mnemonic-restore';
import * as blsctModule from '@nav-io/navio-blsct';
import { isStakedCommitmentOutputHex } from '../staking';
import { isSealedBlindingKey } from '../output-blinding-key-store';
import type {
  IWalletDB,
  SyncState,
  WalletOutput,
  WalletMetadata,
  StoreOutputParams,
  TxType,
  CreatedCollectionRecord, SubAddressEntry, StandingOrderRow, PendingSpend, SwapIntentRow } from '../wallet-db.interface';

// v2: adds the createdCollections store
// v3: adds the standingOrders store
// v4: adds the outputBlindingKeys store
// v5: walletOutputs records carry isStakedCommitment (backfilled on upgrade)
// v6: adds the blindingGenerations store
// v7: adds the swapIntents store
const IDB_VERSION = 7;
const DEFAULT_TOKEN_ID = '0000000000000000000000000000000000000000000000000000000000000000';

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}

/**
 * Browser wallet database using IndexedDB for per-record persistence.
 */
export class IndexedDBWalletDB implements IWalletDB {
  private db: IDBDatabase | null = null;
  private keyManager: KeyManager | null = null;
  private opened = false;

  // -- static helpers ---------------------------------------------------

  static getDatabaseName(path: string): string {
    return `navio-wallet-${path}`;
  }

  static async exists(path: string): Promise<boolean> {
    if (typeof indexedDB === 'undefined') return false;
    if (indexedDB.databases) {
      const dbs = await indexedDB.databases();
      return dbs.some((d) => d.name === IndexedDBWalletDB.getDatabaseName(path));
    }
    return false;
  }

  static deleteDatabase(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase(IndexedDBWalletDB.getDatabaseName(path));
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => resolve();
    });
  }

  // -- lifecycle --------------------------------------------------------

  async open(path: string, _data?: Uint8Array): Promise<void> {
    if (this.opened) throw new Error('Database already open');
    this.db = await this.openIDB(path);
    this.opened = true;
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.opened = false;
  }

  isOpen(): boolean {
    return this.opened && this.db !== null;
  }

  private openIDB(path: string): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IndexedDBWalletDB.getDatabaseName(path), IDB_VERSION);
      req.onerror = () => reject(new Error('Failed to open IndexedDB'));
      req.onupgradeneeded = (ev) => {
        const db = (ev.target as IDBOpenDBRequest).result;
        this.createStores(db);
        if (ev.oldVersion > 0 && ev.oldVersion < 5 && req.transaction) {
          this.backfillStakedCommitments(req.transaction);
        }
      };
      req.onsuccess = () => resolve(req.result);
    });
  }

  private createStores(db: IDBDatabase): void {
    const stores: [string, IDBObjectStoreParameters, string[]?][] = [
      ['config', { keyPath: 'key' }],
      ['keys', { keyPath: 'keyId' }],
      ['outKeys', { keyPath: 'outId' }],
      ['cryptedKeys', { keyPath: 'keyId' }],
      ['cryptedOutKeys', { keyPath: 'outId' }],
      ['subAddresses', { keyPath: 'hashId' }],
      ['keyMetadata', { keyPath: 'keyId' }],
      ['syncState', { keyPath: 'id' }],
      ['blockHashes', { keyPath: 'height' }],
      ['createdCollections', { keyPath: 'collectionTokenId' }],
      ['standingOrders', { keyPath: 'localId' }],
      ['outputBlindingKeys', { keyPath: 'outputHash' }],
      // Next build generation per blinding-key anchor. Never cleared: a
      // forgotten generation is one that gets handed out again.
      ['blindingGenerations', { keyPath: 'anchorOutid' }],
      ['swapIntents', { keyPath: 'localId' }],
    ];
    for (const [name, opts] of stores) {
      if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, opts);
    }
    if (!db.objectStoreNames.contains('txKeys')) {
      const s = db.createObjectStore('txKeys', { keyPath: 'txHash' });
      s.createIndex('blockHeight', 'blockHeight', { unique: false });
    }
    if (!db.objectStoreNames.contains('walletOutputs')) {
      const s = db.createObjectStore('walletOutputs', { keyPath: 'outputHash' });
      s.createIndex('blockHeight', 'blockHeight', { unique: false });
      s.createIndex('isSpent', 'isSpent', { unique: false });
      s.createIndex('spentBlockHeight', 'spentBlockHeight', { unique: false });
    }
  }

  /**
   * Flag the staked commitments among outputs stored before records carried
   * isStakedCommitment, from their serialized output. Runs inside the
   * versionchange transaction, so the database opens only once it is done.
   */
  private backfillStakedCommitments(tx: IDBTransaction): void {
    const cursorReq = tx.objectStore('walletOutputs').openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      const rec = cursor.value;
      if (rec.isStakedCommitment === undefined) {
        cursor.update({
          ...rec,
          isStakedCommitment: isStakedCommitmentOutputHex(rec.outputData ?? '') ? 1 : 0,
        });
      }
      cursor.continue();
    };
  }

  // -- low-level helpers ------------------------------------------------

  private ensureOpen(): IDBDatabase {
    if (!this.db) throw new Error('Database not open');
    return this.db;
  }

  private async get<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
    const db = this.ensureOpen();
    return idbReq(db.transaction(store, 'readonly').objectStore(store).get(key)) as Promise<T | undefined>;
  }

  private async put(store: string, value: any): Promise<void> {
    const db = this.ensureOpen();
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    await idbTx(tx);
  }

  private async del(store: string, key: IDBValidKey): Promise<void> {
    const db = this.ensureOpen();
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    await idbTx(tx);
  }

  private async getAll<T>(store: string): Promise<T[]> {
    const db = this.ensureOpen();
    return idbReq(db.transaction(store, 'readonly').objectStore(store).getAll()) as Promise<T[]>;
  }

  private async getAllByIndex<T>(store: string, idx: string, key: IDBValidKey): Promise<T[]> {
    const db = this.ensureOpen();
    return idbReq(
      db.transaction(store, 'readonly').objectStore(store).index(idx).getAll(key),
    ) as Promise<T[]>;
  }

  private async deleteByIndexRange(store: string, idx: string, range: IDBKeyRange): Promise<void> {
    const db = this.ensureOpen();
    const tx = db.transaction(store, 'readwrite');
    const index = tx.objectStore(store).index(idx);
    const cursorReq = index.openKeyCursor(range);
    await new Promise<void>((resolve, reject) => {
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          tx.objectStore(store).delete(cursor.primaryKey);
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // -- wallet core ------------------------------------------------------

  async loadWallet(): Promise<KeyManager> {
    const km = new KeyManager();
    let walletFound = false;

    const hdRec = await this.get<any>('config', 'hdChain');
    if (hdRec) {
      const hdChain: HDChain = {
        version: hdRec.version,
        seedId: this.hexToBytes(hdRec.seedId),
        spendId: this.hexToBytes(hdRec.spendId),
        viewId: this.hexToBytes(hdRec.viewId),
        tokenId: this.hexToBytes(hdRec.tokenId),
        blindingId: this.hexToBytes(hdRec.blindingId),
      };
      km.loadHDChain(hdChain);
      walletFound = true;
    }

    const seedRec = await this.get<any>('config', 'mnemonic');
    if (seedRec) {
      if (seedRec.encryptedSeed) {
        // Decrypted on unlock()
        km.loadEncryptedSeed(seedRec.encryptedSeed);
        walletFound = true;
      } else if (seedRec.mnemonic) {
        // No derivation: written by navio-sdk 0.4.0 or earlier
        km.setHDSeedFromMnemonic(seedRec.mnemonic, {
          derivation: seedRec.derivation ?? 'legacy',
          passphrase: seedRec.passphrase,
        });
        walletFound = true;
      } else if (seedRec.seedHex) {
        km.loadMasterSeed(seedRec.seedHex);
        walletFound = true;
      }
    }

    const viewRec = await this.get<any>('config', 'viewKey');
    if (viewRec) {
      const viewKey = this.deserializeViewKey(viewRec.secretKey);
      km.loadViewKey(viewKey);
      walletFound = true;
    }

    const spendRec = await this.get<any>('config', 'spendKey');
    if (spendRec) {
      const pk = this.deserializePublicKey(spendRec.publicKey);
      km.loadSpendKey(pk);
      walletFound = true;
    }

    if (!walletFound) {
      throw new Error('No wallet found in database');
    }

    const keys = await this.getAll<any>('keys');
    for (const k of keys) {
      const sk = this.deserializeScalar(k.secretKey);
      const pk = this.deserializePublicKey(k.publicKey);
      km.loadKey(sk, pk);
      const meta = await this.get<any>('keyMetadata', k.keyId);
      if (meta) {
        km.loadKeyMetadata(this.hexToBytes(k.keyId), { nCreateTime: meta.createTime });
      }
    }

    const outKeys = await this.getAll<any>('outKeys');
    for (const k of outKeys) {
      km.loadOutKey(this.deserializeScalar(k.secretKey), this.hexToBytes(k.outId));
    }

    const cryptedKeys = await this.getAll<any>('cryptedKeys');
    for (const k of cryptedKeys) {
      km.loadCryptedKey(
        this.deserializePublicKey(k.publicKey),
        this.hexToBytes(k.encryptedSecret),
        true,
      );
    }

    const cryptedOutKeys = await this.getAll<any>('cryptedOutKeys');
    for (const k of cryptedOutKeys) {
      km.loadCryptedOutKey(
        this.hexToBytes(k.outId),
        this.deserializePublicKey(k.publicKey),
        this.hexToBytes(k.encryptedSecret),
        true,
      );
    }

    // Regenerate the deterministic default pools first, then load persisted
    // mappings on top (entries past the pools are only known through them;
    // loading also advances the per-account counters past them).
    km.newSubAddressPool(0);
    km.newSubAddressPool(-1);
    km.newSubAddressPool(-2);

    const subAddrs = await this.getAll<any>('subAddresses');
    for (const sa of subAddrs) {
      const id: SubAddressIdentifier = { account: Number(sa.account), address: Number(sa.address) };
      km.loadSubAddress(this.hexToBytes(sa.hashId), id);
    }

    const encMeta = await this.getEncryptionMetadata();
    if (encMeta) {
      km.setEncryptionParams(encMeta.salt, encMeta.verificationHash);
    }

    this.keyManager = km;
    return km;
  }

  async createWallet(
    creationHeight?: number,
    options: Pick<MnemonicOptions, 'passphrase'> = {}
  ): Promise<KeyManager> {
    const km = new KeyManager();
    km.generateNewMnemonic(256, { passphrase: options.passphrase });
    km.newSubAddressPool(0);
    km.newSubAddressPool(-1);
    km.newSubAddressPool(-2);

    await this.discardForeignWalletData(km);
    await this.saveWallet(km);
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: false,
      version: 1,
    });

    this.keyManager = km;
    return km;
  }

  async restoreWallet(seedHex: string, creationHeight?: number): Promise<KeyManager> {
    const km = new KeyManager();
    const seed = this.deserializeScalar(seedHex);
    km.setHDSeed(seed);
    km.newSubAddressPool(0);
    km.newSubAddressPool(-1);
    km.newSubAddressPool(-2);

    await this.discardForeignWalletData(km);
    await this.saveWallet(km);
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: true,
      version: 1,
    });

    this.keyManager = km;
    return km;
  }

  async restoreWalletFromAuditKey(auditKeyHex: string, creationHeight?: number): Promise<KeyManager> {
    if (!/^[0-9a-fA-F]{160}$/.test(auditKeyHex)) {
      throw new Error('Audit key must be 160 hex characters long');
    }

    const km = new KeyManager();
    const imported = km.setupGeneration(this.hexToBytes(auditKeyHex), 'IMPORT_VIEW_KEY');
    if (!imported) {
      throw new Error('Failed to import audit key');
    }

    await this.discardForeignWalletData(km);
    await this.saveWallet(km);
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: true,
      version: 1,
    });

    this.keyManager = km;
    return km;
  }

  /**
   * Restore a wallet from a mnemonic phrase. A wallet already stored keeps
   * its derivation and data; see {@link RestoreMnemonicOptions}. When the
   * phrase restores a stored encrypted wallet, that wallet is returned as
   * stored: still encrypted, and locked until `unlock()` with its password.
   * @throws When the database holds a wallet this phrase does not restore and
   *   that may be this phrase's with another derivation or passphrase,
   *   unless `options.replaceExisting` is set
   */
  async restoreWalletFromMnemonic(
    mnemonic: string,
    creationHeight?: number,
    options: RestoreMnemonicOptions = {}
  ): Promise<KeyManager> {
    const { keyManager: km, matchesStored } = keyManagerForMnemonicRestore(
      mnemonic,
      options,
      await this.storedWalletIdentity(),
      k => this.serializePublicKey(k.getPublicSpendingKey())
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
    km.newSubAddressPool(0);
    km.newSubAddressPool(-1);
    km.newSubAddressPool(-2);

    await this.discardForeignWalletData(km);
    await this.saveWallet(km);
    await this.saveWalletMetadata({
      creationHeight: creationHeight ?? 0,
      creationTime: Date.now(),
      restoredFromSeed: true,
      version: 1,
    });

    this.keyManager = km;
    return km;
  }

  async saveWallet(keyManager?: KeyManager): Promise<void> {
    const km = keyManager || this.keyManager;
    if (!km) throw new Error('No KeyManager instance to save');

    const db = this.ensureOpen();
    const storeNames = [
      'config', 'keys', 'outKeys', 'cryptedKeys',
      'cryptedOutKeys', 'subAddresses', 'keyMetadata',
    ];
    const tx = db.transaction(storeNames, 'readwrite');

    // Clear key-related stores
    for (const name of storeNames.filter((n) => n !== 'config')) {
      tx.objectStore(name).clear();
    }

    // HD chain
    const hdChain = km.getHDChain();
    if (hdChain) {
      tx.objectStore('config').put({
        key: 'hdChain',
        version: hdChain.version,
        seedId: this.bytesToHex(hdChain.seedId),
        spendId: this.bytesToHex(hdChain.spendId),
        viewId: this.bytesToHex(hdChain.viewId),
        tokenId: this.bytesToHex(hdChain.tokenId),
        blindingId: this.bytesToHex(hdChain.blindingId),
      });
    }

    // Seed: encrypted for an encrypted wallet, otherwise the mnemonic with
    // its derivation and passphrase.
    // put() replaces the whole record, so no plaintext field survives.
    const seed = km.getSeedForStorage();
    if (seed) {
      tx.objectStore('config').put({ key: 'mnemonic', ...seed });
    } else {
      tx.objectStore('config').delete('mnemonic');
    }

    // Encryption metadata, in the same transaction as the seed it unlocks
    const encryptionParams = km.getEncryptionParams();
    if (encryptionParams) {
      tx.objectStore('config').put({
        key: 'encryptionMetadata',
        isEncrypted: true,
        salt: encryptionParams.salt,
        verificationHash: encryptionParams.verificationHash,
        version: 1,
      });
    } else {
      tx.objectStore('config').delete('encryptionMetadata');
    }

    // View key
    try {
      const viewKey = km.getPrivateViewKey();
      const viewPub = this.getPublicKeyFromViewKey(viewKey);
      tx.objectStore('config').put({
        key: 'viewKey',
        publicKey: this.serializePublicKey(viewPub),
        secretKey: this.serializeViewKey(viewKey),
      });
    } catch { /* not available */ }

    // Spend key
    try {
      const spendPub = km.getPublicSpendingKey();
      tx.objectStore('config').put({
        key: 'spendKey',
        publicKey: this.serializePublicKey(spendPub),
      });
    } catch { /* not available */ }

    // Sub-address mappings (hashId -> account/address)
    for (const entry of km.getSubAddressEntries()) {
      tx.objectStore('subAddresses').put({ hashId: entry.hashId, account: entry.account, address: entry.address });
    }

    await idbTx(tx);
  }

  async saveSubAddresses(entries: SubAddressEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const db = this.ensureOpen();
    const tx = db.transaction('subAddresses', 'readwrite');
    for (const entry of entries) {
      tx.objectStore('subAddresses').put({ hashId: entry.hashId, account: entry.account, address: entry.address });
    }
    await idbTx(tx);
  }

  /**
   * Drop data that belongs to a previously stored wallet when a different
   * wallet (different spending key) is written into this database. Outputs,
   * created collections and sync progress are tied to the keys that detected
   * them; kept across a restore with another seed they are selected as inputs
   * and the spend fails with "does not map to a known sub-address in this
   * wallet". Restoring the same seed keeps everything.
   */
  private async discardForeignWalletData(incoming: KeyManager): Promise<void> {
    if (!(await this.holdsDifferentWallet(incoming))) return;
    const db = this.ensureOpen();
    const tx = db.transaction(
      ['walletOutputs', 'createdCollections', 'standingOrders', 'swapIntents', 'outputBlindingKeys'],
      'readwrite',
    );
    tx.objectStore('walletOutputs').clear();
    tx.objectStore('createdCollections').clear();
    tx.objectStore('standingOrders').clear();
    tx.objectStore('swapIntents').clear();
    // Another seed's blinding scalars are not ours and can never verify.
    tx.objectStore('outputBlindingKeys').clear();
    await idbTx(tx);
    await this.clearSyncData();
  }

  /**
   * The stored wallet's spending key and plaintext mnemonic, for matching a
   * mnemonic restore against it.
   */
  private async storedWalletIdentity(): Promise<StoredWalletIdentity> {
    const spendRec = await this.get<any>('config', 'spendKey');
    const seedRec = await this.get<any>('config', 'mnemonic');
    return {
      spendPublicKey: spendRec?.publicKey ? String(spendRec.publicKey) : null,
      mnemonic: seedRec?.mnemonic
        ? {
            mnemonic: String(seedRec.mnemonic),
            // No derivation: written by navio-sdk 0.4.0 or earlier
            derivation: seedRec.derivation ?? 'legacy',
            passphrase: seedRec.passphrase || undefined,
          }
        : null,
    };
  }

  private async holdsDifferentWallet(incoming: KeyManager): Promise<boolean> {
    const outputs = await this.getAll<any>('walletOutputs');
    const syncState = await this.get<any>('syncState', 0);
    if (outputs.length === 0 && !syncState) return false;

    const spendRec = await this.get<any>('config', 'spendKey');
    if (!spendRec?.publicKey) return true;
    try {
      return String(spendRec.publicKey) !== this.serializePublicKey(incoming.getPublicSpendingKey());
    } catch {
      return true;
    }
  }

  getKeyManager(): KeyManager | null {
    return this.keyManager;
  }

  // -- metadata ---------------------------------------------------------

  private async saveWalletMetadata(meta: WalletMetadata): Promise<void> {
    await this.put('config', { key: 'walletMetadata', ...meta });
  }

  async getWalletMetadata(): Promise<WalletMetadata | null> {
    const rec = await this.get<any>('config', 'walletMetadata');
    if (!rec) return null;
    return {
      creationHeight: rec.creationHeight,
      creationTime: rec.creationTime,
      restoredFromSeed: rec.restoredFromSeed,
      version: rec.version,
    };
  }

  async getCreationHeight(): Promise<number> {
    const m = await this.getWalletMetadata();
    return m?.creationHeight ?? 0;
  }

  async setCreationHeight(height: number): Promise<void> {
    const existing = await this.getWalletMetadata();
    if (existing) {
      await this.put('config', { key: 'walletMetadata', ...existing, creationHeight: height });
    } else {
      await this.saveWalletMetadata({
        creationHeight: height,
        creationTime: Date.now(),
        restoredFromSeed: false,
        version: 1,
      });
    }
  }

  // -- balance & outputs ------------------------------------------------

  async getBalance(tokenId: string | null = null): Promise<bigint> {
    const db = this.ensureOpen();
    const tx = db.transaction('walletOutputs', 'readonly');
    const idx = tx.objectStore('walletOutputs').index('isSpent');
    const req = idx.openCursor(IDBKeyRange.only(0));
    let total = 0n;
    return new Promise((resolve, reject) => {
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          const rec = cursor.value;
          // Spendable balance: staked commitments are locked for staking.
          if (rec.isStakedCommitment !== 1 && this.matchesTokenFilter(rec.tokenId, tokenId)) {
            total += BigInt(rec.amount);
          }
          cursor.continue();
        } else {
          resolve(total);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  async getUnspentOutputs(tokenId: string | null = null): Promise<WalletOutput[]> {
    const recs = await this.getAllByIndex<any>('walletOutputs', 'isSpent', 0);
    return recs
      .filter((r) => r.isStakedCommitment !== 1 && this.matchesTokenFilter(r.tokenId, tokenId))
      .sort((a, b) => a.blockHeight - b.blockHeight)
      .map(this.recordToOutput);
  }

  async getAllOutputs(): Promise<WalletOutput[]> {
    const recs = await this.getAll<any>('walletOutputs');
    return recs.sort((a, b) => a.blockHeight - b.blockHeight).map(this.recordToOutput);
  }

  private matchesTokenFilter(recTokenId: string | null, filterTokenId: string | null): boolean {
    if (filterTokenId === null) {
      // NAV: no token id, or the default token id in either spelling (bare
      // zero hash, or TokenId.serialize()'s zero hash + ffff… no-subid
      // marker, written by older mempool processing)
      return !recTokenId
        || recTokenId === DEFAULT_TOKEN_ID
        || recTokenId === DEFAULT_TOKEN_ID + 'ffffffffffffffff';
    }
    return recTokenId === filterTokenId;
  }

  private recordToOutput = (r: any): WalletOutput => ({
    outputHash: r.outputHash,
    txHash: r.txHash,
    outputIndex: r.outputIndex,
    blockHeight: r.blockHeight,
    amount: BigInt(r.amount),
    gamma: r.gamma ?? '0',
    memo: r.memo ?? null,
    tokenId: r.tokenId ?? null,
    blindingKey: r.blindingKey,
    ephemeralKey: r.ephemeralKey ?? null,
    spendingKey: r.spendingKey,
    isSpent: r.isSpent === 1,
    spentTxHash: r.spentTxHash ?? null,
    spentBlockHeight: r.spentBlockHeight ?? null,
    txType: (r.txType ?? 'received') as TxType,
    timestamp: r.timestamp ?? 0,
    isStakedCommitment: r.isStakedCommitment === 1,
  });

  // -- sync state -------------------------------------------------------

  async loadSyncState(): Promise<SyncState | null> {
    const rec = await this.get<any>('syncState', 0);
    if (!rec) return null;
    return {
      lastSyncedHeight: rec.lastSyncedHeight,
      lastSyncedHash: rec.lastSyncedHash,
      totalTxKeysSynced: rec.totalTxKeysSynced,
      lastSyncTime: rec.lastSyncTime,
      chainTipAtLastSync: rec.chainTipAtLastSync,
    };
  }

  async saveSyncState(state: SyncState): Promise<void> {
    await this.put('syncState', { id: 0, ...state });
  }

  async clearSyncData(): Promise<void> {
    const db = this.ensureOpen();
    const tx = db.transaction(['syncState', 'txKeys', 'blockHashes'], 'readwrite');
    tx.objectStore('syncState').clear();
    tx.objectStore('txKeys').clear();
    tx.objectStore('blockHashes').clear();
    await idbTx(tx);
  }

  // -- block hashes -----------------------------------------------------

  async getBlockHash(height: number): Promise<string | null> {
    const rec = await this.get<any>('blockHashes', height);
    return rec?.hash ?? null;
  }

  async saveBlockHash(height: number, hash: string): Promise<void> {
    await this.put('blockHashes', { height, hash });
  }

  async deleteBlockHash(height: number): Promise<void> {
    await this.del('blockHashes', height);
  }

  async deleteBlockHashesBefore(height: number): Promise<void> {
    const db = this.ensureOpen();
    const tx = db.transaction('blockHashes', 'readwrite');
    const store = tx.objectStore('blockHashes');
    const req = store.openKeyCursor(IDBKeyRange.upperBound(height, true));
    await new Promise<void>((resolve, reject) => {
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          store.delete(cursor.key);
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // -- transaction keys -------------------------------------------------

  async saveTxKeys(txHash: string, height: number, keysData: string): Promise<void> {
    await this.put('txKeys', { txHash, blockHeight: height, keysData });
  }

  async getTxKeys(txHash: string): Promise<any | null> {
    const rec = await this.get<any>('txKeys', txHash);
    if (!rec) return null;
    try { return JSON.parse(rec.keysData); } catch { return null; }
  }

  async getTxKeysByHeight(height: number): Promise<{ txHash: string; keys: any }[]> {
    const recs = await this.getAllByIndex<any>('txKeys', 'blockHeight', height);
    return recs.map((r) => ({
      txHash: r.txHash,
      keys: JSON.parse(r.keysData),
    }));
  }

  async deleteTxKeysByHeight(height: number): Promise<void> {
    await this.deleteByIndexRange('txKeys', 'blockHeight', IDBKeyRange.only(height));
  }

  // -- wallet output mutations ------------------------------------------

  async storeWalletOutput(p: StoreOutputParams): Promise<void> {
    await this.put('walletOutputs', {
      outputHash: p.outputHash,
      txHash: p.txHash,
      outputIndex: p.outputIndex,
      blockHeight: p.blockHeight,
      outputData: p.outputData,
      amount: p.amount,
      gamma: p.gamma,
      memo: p.memo,
      tokenId: p.tokenId,
      blindingKey: p.blindingKey,
      ephemeralKey: p.ephemeralKey ?? null,
      spendingKey: p.spendingKey,
      isSpent: p.isSpent ? 1 : 0,
      spentTxHash: p.spentTxHash,
      spentBlockHeight: p.spentBlockHeight,
      txType: p.txType,
      timestamp: p.timestamp,
      isStakedCommitment: p.isStakedCommitment ? 1 : 0,
      createdAt: Date.now(),
    });
  }

  async isOutputUnspent(outputHash: string): Promise<boolean> {
    const rec = await this.get<any>('walletOutputs', outputHash);
    return rec != null && rec.isSpent === 0;
  }

  async getOutputData(outputHash: string): Promise<string | null> {
    const rec = await this.get<any>('walletOutputs', outputHash);
    return rec?.outputData || null;
  }

  async isOutputSpentInMempool(outputHash: string): Promise<boolean> {
    const rec = await this.get<any>('walletOutputs', outputHash);
    return rec != null && rec.isSpent === 1 && rec.spentBlockHeight === 0;
  }

  async getMempoolSpentTxHash(outputHash: string): Promise<string | null> {
    const rec = await this.get<any>('walletOutputs', outputHash);
    if (rec && rec.isSpent === 1 && rec.spentBlockHeight === 0) {
      return rec.spentTxHash ?? null;
    }
    return null;
  }

  async markOutputSpent(outputHash: string, spentTxHash: string, spentBlockHeight: number): Promise<void> {
    const rec = await this.get<any>('walletOutputs', outputHash);
    if (!rec) return;
    rec.isSpent = 1;
    rec.spentTxHash = spentTxHash;
    rec.spentBlockHeight = spentBlockHeight;
    // When an unconfirmed spend was made, so a stuck one can be released.
    rec.spentAt = spentBlockHeight === 0 ? Date.now() : null;
    await this.put('walletOutputs', rec);
  }

  async deleteOutputsByHeight(height: number): Promise<void> {
    await this.deleteByIndexRange('walletOutputs', 'blockHeight', IDBKeyRange.only(height));
  }

  async unspendOutputsBySpentHeight(height: number): Promise<void> {
    const recs = await this.getAllByIndex<any>('walletOutputs', 'spentBlockHeight', height);
    if (recs.length === 0) return;
    const db = this.ensureOpen();
    const tx = db.transaction('walletOutputs', 'readwrite');
    const store = tx.objectStore('walletOutputs');
    for (const rec of recs) {
      rec.isSpent = 0;
      rec.spentTxHash = null;
      rec.spentBlockHeight = null;
      store.put(rec);
    }
    await idbTx(tx);
  }

  async revertBlocksFrom(fromHeight: number, state: SyncState): Promise<void> {
    // Height 0 marks mempool rows; a revert must never reach them.
    if (!Number.isInteger(fromHeight) || fromHeight < 1) {
      throw new Error(`Invalid revert height: ${fromHeight}`);
    }
    const db = this.ensureOpen();
    const tx = db.transaction(['syncState', 'txKeys', 'walletOutputs', 'blockHashes'], 'readwrite');
    const done = idbTx(tx);
    const range = IDBKeyRange.lowerBound(fromHeight);

    tx.objectStore('syncState').put({ id: 0, ...state });

    const deleteInRange = (store: IDBObjectStore, source: IDBObjectStore | IDBIndex): void => {
      const req = source.openKeyCursor(range);
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          store.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    };
    const txKeys = tx.objectStore('txKeys');
    const outputs = tx.objectStore('walletOutputs');
    const blockHashes = tx.objectStore('blockHashes');
    deleteInRange(txKeys, txKeys.index('blockHeight'));
    deleteInRange(outputs, outputs.index('blockHeight'));
    deleteInRange(blockHashes, blockHashes);

    const unspendReq = outputs.index('spentBlockHeight').openCursor(range);
    unspendReq.onsuccess = () => {
      const cursor = unspendReq.result;
      if (!cursor) return;
      // Skip outputs the delete above is removing: updating one after its
      // delete has been queued would write it back.
      if (cursor.value.blockHeight < fromHeight) {
        cursor.update({ ...cursor.value, isSpent: 0, spentTxHash: null, spentBlockHeight: null });
      }
      cursor.continue();
    };

    await done;
  }

  async saveCreatedCollection(record: CreatedCollectionRecord): Promise<void> {
    await this.put('createdCollections', { ...record });
  }

  async saveOutputBlindingKey(outputHash: string, blindingKeyPrivate: string): Promise<void> {
    await this.put('outputBlindingKeys', { outputHash, blindingKey: blindingKeyPrivate, createdAt: Date.now() });
  }

  async getOutputBlindingKey(outputHash: string): Promise<string | null> {
    const rec = await this.get<{ outputHash: string; blindingKey: string }>('outputBlindingKeys', outputHash);
    return rec?.blindingKey ?? null;
  }

  async getUnsealedOutputBlindingKeys(): Promise<Array<{ outputHash: string; blindingKey: string }>> {
    // The store has no index on the record, so walk it with a cursor and keep
    // only the plaintext rows rather than materialising every record.
    const db = this.ensureOpen();
    const tx = db.transaction('outputBlindingKeys', 'readonly');
    const rows: Array<{ outputHash: string; blindingKey: string }> = [];
    const req = tx.objectStore('outputBlindingKeys').openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const { outputHash, blindingKey } = cursor.value as { outputHash: string; blindingKey: string };
      if (!isSealedBlindingKey(blindingKey)) rows.push({ outputHash, blindingKey });
      cursor.continue();
    };
    await idbTx(tx);
    return rows;
  }

  async replaceOutputBlindingKey(
    outputHash: string,
    expected: string,
    replacement: string,
  ): Promise<boolean> {
    // Compare and write in one readwrite transaction, keeping createdAt.
    const db = this.ensureOpen();
    const tx = db.transaction('outputBlindingKeys', 'readwrite');
    const store = tx.objectStore('outputBlindingKeys');
    let replaced = false;
    const getReq = store.get(outputHash);
    getReq.onsuccess = () => {
      const rec = getReq.result as { outputHash: string; blindingKey: string; createdAt?: number } | undefined;
      if (rec?.blindingKey !== expected) return;
      store.put({ ...rec, blindingKey: replacement });
      replaced = true;
    };
    await idbTx(tx);
    return replaced;
  }

  async getBlindingGeneration(anchorOutid: string): Promise<number | null> {
    const rec = await this.get<{ anchorOutid: string; nextGeneration: number }>(
      'blindingGenerations',
      anchorOutid.toLowerCase(),
    );
    const next = rec?.nextGeneration;
    return typeof next === 'number' && Number.isInteger(next) && next >= 0 ? next : null;
  }

  async reserveBlindingGeneration(anchorOutid: string): Promise<number> {
    // Read and bump inside one readwrite transaction. IndexedDB serializes
    // readwrite transactions over the same store, so two concurrent claims —
    // from this page or another tab — never see the same value, and the
    // generation is returned only once the bump has committed.
    const db = this.ensureOpen();
    const tx = db.transaction('blindingGenerations', 'readwrite');
    const store = tx.objectStore('blindingGenerations');
    const key = anchorOutid.toLowerCase();
    let generation = -1;
    const getReq = store.get(key);
    getReq.onsuccess = () => {
      const rec = getReq.result as { anchorOutid: string; nextGeneration: number } | undefined;
      generation = rec?.nextGeneration ?? 0;
      store.put({ anchorOutid: key, nextGeneration: generation + 1 });
    };
    await idbTx(tx);
    if (!Number.isInteger(generation) || generation < 0) {
      throw new Error('Could not reserve a blinding-key generation');
    }
    return generation;
  }

  async saveStandingOrder(row: StandingOrderRow): Promise<void> {
    await this.put('standingOrders', { ...row, inputs: [...row.inputs] });
  }

  async getStandingOrders(): Promise<StandingOrderRow[]> {
    const rows = await this.getAll<StandingOrderRow>('standingOrders');
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  async deleteStandingOrder(localId: string): Promise<void> {
    const db = this.ensureOpen();
    const tx = db.transaction('standingOrders', 'readwrite');
    tx.objectStore('standingOrders').delete(localId);
    await idbTx(tx);
  }

  async saveSwapIntent(row: SwapIntentRow): Promise<void> {
    await this.put('swapIntents', { ...row });
  }

  async getSwapIntents(): Promise<SwapIntentRow[]> {
    const rows = await this.getAll<SwapIntentRow>('swapIntents');
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  async deleteSwapIntent(localId: string): Promise<void> {
    const db = this.ensureOpen();
    const tx = db.transaction('swapIntents', 'readwrite');
    tx.objectStore('swapIntents').delete(localId);
    await idbTx(tx);
  }

  async getCreatedCollections(): Promise<CreatedCollectionRecord[]> {
    const recs = await this.getAll<CreatedCollectionRecord>('createdCollections');
    return recs.sort((a, b) => a.createdAt - b.createdAt);
  }

  async getPendingSpentAmount(tokenId: string | null = null): Promise<bigint> {
    const recs = await this.getAllByIndex<any>('walletOutputs', 'spentBlockHeight', 0);
    let total = 0n;
    for (const rec of recs) {
      if (rec.isSpent !== 1) continue;
      if (!this.matchesTokenFilter(rec.tokenId, tokenId)) continue;
      total += BigInt(rec.amount);
    }
    return total;
  }

  async getPendingSpends(): Promise<PendingSpend[]> {
    const recs = await this.getAllByIndex<any>('walletOutputs', 'spentBlockHeight', 0);
    return recs
      .filter((rec) => rec.isSpent === 1 && rec.spentTxHash)
      .map((rec) => ({
        outputHash: rec.outputHash,
        spentTxHash: rec.spentTxHash,
        pendingSince: typeof rec.spentAt === 'number' ? rec.spentAt : null,
      }));
  }

  async releasePendingSpend(spentTxHash: string): Promise<string[]> {
    const db = this.ensureOpen();
    const tx = db.transaction('walletOutputs', 'readwrite');
    const done = idbTx(tx);
    const store = tx.objectStore('walletOutputs');
    const released: string[] = [];

    const unspendReq = store.index('spentBlockHeight').openCursor(IDBKeyRange.only(0));
    unspendReq.onsuccess = () => {
      const cursor = unspendReq.result;
      if (!cursor) return;
      const rec = cursor.value;
      // Skip the transaction's own rows: the delete below removes them, and
      // updating one after its delete has been queued would write it back.
      const ownRow = rec.blockHeight === 0 && rec.txHash === spentTxHash;
      if (rec.isSpent === 1 && rec.spentTxHash === spentTxHash && !ownRow) {
        cursor.update({ ...rec, isSpent: 0, spentTxHash: null, spentBlockHeight: null, spentAt: null });
        released.push(rec.outputHash);
      }
      cursor.continue();
    };

    const deleteReq = store.index('blockHeight').openCursor(IDBKeyRange.only(0));
    deleteReq.onsuccess = () => {
      const cursor = deleteReq.result;
      if (!cursor) return;
      if (cursor.value.txHash === spentTxHash) {
        cursor.delete();
      }
      cursor.continue();
    };

    await done;
    return released;
  }

  async deleteUnconfirmedOutputsByTxHash(txHash: string): Promise<void> {
    const recs = await this.getAllByIndex<any>('walletOutputs', 'blockHeight', 0);
    if (recs.length === 0) return;
    const db = this.ensureOpen();
    const tx = db.transaction('walletOutputs', 'readwrite');
    const store = tx.objectStore('walletOutputs');
    for (const rec of recs) {
      if (rec.txHash === txHash) {
        store.delete(rec.outputHash);
      }
    }
    await idbTx(tx);
  }

  // -- encryption -------------------------------------------------------

  async isEncrypted(): Promise<boolean> {
    const rec = await this.get<any>('config', 'encryptionMetadata');
    return rec?.isEncrypted === true;
  }

  async saveEncryptionMetadata(salt: string, verificationHash: string): Promise<void> {
    await this.put('config', {
      key: 'encryptionMetadata',
      isEncrypted: true,
      salt,
      verificationHash,
      version: 1,
    });
  }

  async getEncryptionMetadata(): Promise<{ salt: string; verificationHash: string } | null> {
    const rec = await this.get<any>('config', 'encryptionMetadata');
    if (!rec || !rec.isEncrypted) return null;
    return { salt: rec.salt, verificationHash: rec.verificationHash };
  }

  // -- persistence (no-op: IndexedDB persists immediately) --------------

  async saveDatabase(): Promise<void> { /* no-op */ }
  async save(): Promise<void> { /* no-op */ }

  // -- serialization helpers (same as WalletDB) -------------------------

  private deserializeScalar(hex: string): any {
    return blsctModule.Scalar.deserialize(hex);
  }

  private serializeViewKey(viewKey: any): string {
    return viewKey.serialize();
  }

  private deserializeViewKey(hex: string): any {
    return blsctModule.Scalar.deserialize(hex);
  }

  private serializePublicKey(publicKey: any): string {
    return publicKey.serialize();
  }

  private deserializePublicKey(hex: string): any {
    return blsctModule.PublicKey.deserialize(hex);
  }

  private getPublicKeyFromViewKey(viewKey: any): any {
    const scalar = blsctModule.Scalar.deserialize(viewKey.serialize());
    return blsctModule.PublicKey.fromScalar(scalar);
  }

  private bytesToHex(bytes: Uint8Array): string {
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  private hexToBytes(hex: string): Uint8Array {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
    }
    return bytes;
  }
}
