# Changelog

All notable changes to navio-sdk are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow [SemVer](https://semver.org/).

## [0.6.0] - 2026-12-21

### Changed

- **Token and NFT collection names show as soon as the wallet opens.** The
  collection info `getAssetBalances()` (and `getTokenBalances()` /
  `getNftBalances()`) resolves from the server's token registry is now stored
  in the wallet database, so later opens read it without asking the server.
  Fungible collection info is kept for good; NFT collection info, which gains
  minted entries, is shown at once and refreshed in the background after five
  minutes. Collections are looked up in parallel, once each, and concurrent
  balance calls share a lookup in flight. SQLite gains a `token_registry`
  table and the IndexedDB database moves to version 9. Like the wallet's
  other data, the stored entries are cleared when a different wallet is
  written into the database, since they show which collections it held.

### Breaking

- `IWalletDB` gains `saveTokenRegistryEntry(entry)` and
  `getTokenRegistryEntry(publicTokenId)` (with the `TokenRegistryEntry`
  type), which implementations outside this repo must add.

### Fixed

- **A token-registry lookup that got no answer is retried on the next call.**
  Every failed lookup was remembered for five minutes, including a timeout or
  a dropped connection, so a collection whose first lookup failed for such a
  reason showed no name for that long. Only a lookup the server refused
  (unknown token, or no `get_token` bridge) or answered with a record that
  can't be read, such as a maximum supply outside 0 to 2^64 - 1, is
  remembered now.

## [0.5.0] - 2026-12-21

**Upgrading from 0.4.0:** a mnemonic now restores the same wallet as in
navio-core and navio-electrum. To restore a phrase created by navio-sdk 0.4.0
or earlier into an empty database, pass `mnemonicDerivation: 'legacy'` (client)
or `derivation: 'legacy'` (`KeyManager`, `WalletDB`); without it the restore
opens a different, empty wallet. Wallets already stored keep working unchanged.
navio-core cannot open such a phrase as a mnemonic, but it can open the wallet
from its master seed: `createwallet` with `blsct=true` and `seed` set to
`KeyManager.getMasterSeedHex()`.

### Breaking

- `KeyManager.getMnemonic()`, `getMasterSeedHex()` and `getMasterSeedKey()`
  throw `Wallet is locked` while an encrypted wallet is locked, as do
  `getSpendingKey()` and `getMasterTokenKey()` when they would re-derive from
  the seed. A wallet loaded from storage starts locked, so unlock it before
  showing a backup phrase or signing.
- `unlock()` and `changePassword()` throw when `lock()` runs before they
  complete (see Security).
- `setHDSeed()`, `setHDSeedFromMnemonic()` and `generateNewMnemonic()` throw
  on an encrypted wallet.
- A mnemonic now derives a different wallet than in 0.4.0 unless
  `derivation: 'legacy'` is passed. Stored wallets are unaffected, also when
  restored over: `restoreWalletFromMnemonic()` and `restoreFromMnemonic` keep
  a stored wallet the phrase restores with either derivation. An encrypted
  stored wallet is returned as stored, encrypted and locked, where a restore
  used to save it again without its password. Restoring a
  0.4.0 phrase into an empty database, or with `setHDSeedFromMnemonic()` and
  `mnemonicToScalar()`, needs `'legacy'`.
- `restoreWalletFromMnemonic()` (both backends) and `restoreFromMnemonic`
  throw instead of replacing a stored wallet the phrase does not restore,
  unless the stored plaintext phrase is a different one or
  `replaceExisting: true` (`replaceExistingWallet`) is passed. An encrypted
  stored wallet cannot be compared with the phrase, so replacing it with
  another wallet now takes the option.
- **Amounts are `bigint` throughout the storage API.**
  `StoreOutputParams.amount` and `CreatedCollectionRecord.totalSupply` were
  `number`, so amounts above 2^53 lost precision, and SQLite's `SUM` could
  overflow. They are `bigint` now, like `WalletOutput.amount` and the
  balances, and passing a `number` throws a `TypeError`. Both backends store
  amounts as decimal strings and sum them exactly. Existing databases are
  converted when opened: SQLite rebuilds `wallet_outputs` and
  `created_collections` with `TEXT` amount columns (one transaction per
  table); IndexedDB upgrades to version 8. Amounts that had already
  overflowed keep what was left of them. Custom `IWalletDB` implementations
  and callers of `storeWalletOutput()` / `saveCreatedCollection()` must pass
  `bigint`.
- Blinding-key API: `deriveBlindingKey()`, `deriveBlindingScalarHex()` and
  `buildBlindingMaterial()` take a required `generation`;
  `BLINDING_MATERIAL_SIZE` is 95; `new BlindingKeyAllocator()` throws without
  a reserved generation when it would derive keys. The old layout is available
  for recovery as `deriveLegacyBlindingKey()` / `deriveLegacyBlindingScalarHex()`
  / `buildLegacyBlindingMaterial()`. `searchBlindingKey()` and
  `recoverBlindingKey()` report the matching `generation` (`null` for the old
  layout). New export `MAX_GENERATION_SEARCH` (32).
- `IWalletDB` gains `reserveBlindingGeneration()`, `getBlindingGeneration()`,
  `getUnsealedOutputBlindingKeys()` and `replaceOutputBlindingKey()`, which
  other implementations of the interface must add; `saveOutputBlindingKey` / `getOutputBlindingKey` now carry an
  opaque record (see `sealOutputBlindingKey` / `openOutputBlindingKey`).
- `IWalletDB` gains `saveSwapIntent` / `getSwapIntents` / `deleteSwapIntent`;
  custom implementations must add them. New `listLocalSwapIntents()` lists
  the wallet's own intents; `listSwapIntents()` still lists the daemon's.
- `replyQuote` throws unless the request is within a swap intent set with
  this wallet's `setSwapIntent` (or within `bounds`). Intents set before this
  version, or directly on the daemon, are not stored locally: set them again,
  or pass `bounds`. `setSwapIntent` now needs an initialized client.
- `clearSwapIntent` also takes a stored intent's `localId` (from
  `listLocalSwapIntents`) and then drops exactly that intent. With a daemon
  id it now drops only the newest stored intent under that id, not every one.

### Security

- **Locking a wallet now drops its seed.** `KeyManager.lock()` left the
  master seed and mnemonic in memory, and `getMnemonic()`,
  `getMasterSeedHex()` and `getMasterSeedKey()` returned them without the
  password, as did the `getSpendingKey()` and `getMasterTokenKey()` fallbacks
  that re-derive from the seed. `lock()` now drops the seed, those methods
  throw `Wallet is locked` while locked, and `unlock()` decrypts the seed
  again. The view key stays in memory, so sync keeps working while locked.
- **An encrypted wallet's seed is stored encrypted.** `WalletDB` and
  `IndexedDBWalletDB` stored the mnemonic in plaintext even when the wallet
  had a password. They now store it encrypted with the wallet password
  (`KeyManager.getEncryptedSeed()` / `loadEncryptedSeed()` /
  `getSeedForStorage()`). A wallet saved by an earlier version is migrated on
  its first `unlock()` and the next `saveWallet()`; until then its plaintext
  is kept, so no save loses the seed. SQLite gains an `encrypted_seed` column
  and turns on `secure_delete`, which zeroes content deleted from then on;
  the save that replaces a plaintext seed also runs `VACUUM`, which removes
  the copies earlier versions left in freed space from the database file.
  `IndexedDBWalletDB` cannot vacuum: the browser compacts IndexedDB storage
  when it decides to, so plaintext an earlier version stored may remain on
  disk until then.
- **A `lock()` during `unlock()` or `changePassword()` wins.** An `unlock()`
  still awaiting key derivation when `lock()` ran used to finish and leave the
  wallet unlocked; a `lock()` during `changePassword()` left the seed
  encrypted under the old password while the salt moved to the new one, so
  the wallet could not be unlocked again. Both now throw
  (`Wallet was locked during unlock`, or `... during changePassword`),
  commit nothing and leave the wallet locked, under the old password for a
  password change. An `unlock()` that a completed `changePassword()` overtook throws
  `Wallet password was changed during unlock` instead of caching the old key.
- **An encrypted wallet's seed can no longer be replaced.** `setHDSeed()`,
  `setHDSeedFromMnemonic()` and `generateNewMnemonic()` on an encrypted
  wallet replaced the seed but kept the old encrypted copy, which the next
  save stored and the next `unlock()` refused. They now throw.
- **Rebuilding a transaction no longer reuses its blinding keys.** The
  deterministic blinding scalar was a pure function of (seed, anchor input,
  ordinal), so a second build over the same inputs — a resend after a failed
  or abandoned send — derived the same scalar for a different amount, and two
  range proofs sharing it leak both amounts. The derivation now matches
  navio-core's (PR #472): a 95-byte pre-image ending in a big-endian build
  _generation_, and the wallet database claims and persists a fresh
  generation per anchor before every build (`IWalletDB.reserveBlindingGeneration`;
  SQLite gains a `blinding_generations` table, IndexedDB a
  `blindingGenerations` store and version 6). Fee-estimation rounds of one
  build share its generation; token-send estimation now uses random keys and
  claims none. A build that fails before broadcast still uses up its
  generation. When a generation cannot be persisted, or an anchor has used
  all 32, the build uses random, unrecoverable keys rather than a derived key
  that could repeat, and logs a `console.warn` once per reason and anchor.
  Recovery searches generation 0, then the 91-byte layout of navio-sdk 0.4 and
  earlier, then generations 1–31, so outputs built by either SDK version or
  by navio-core remain recoverable, and a legacy output costs no more to find
  than a new one. Sync's backfill, which also runs on owned outputs this
  wallet did not build, bounds the anchor by the generations this database
  handed out for it (`IWalletDB.getBlindingGeneration`) and gives fallback
  inputs generation 0 and the legacy layout only; `recoverBlindingKey`
  still searches everything. `searchBlindingKey` takes an optional
  `generationLimit`.
- **An encrypted wallet's output blinding scalars are stored encrypted.**
  `saveOutputBlindingKey` rows held the private scalar in plaintext. An
  encrypted wallet now stores them encrypted with the wallet key (`enc1:` +
  hex; new `KeyManager.encryptSecret()` / `decryptSecret()`), and reading one
  needs the wallet unlocked. Plaintext rows written earlier are encrypted, in
  place, by the new `NavioClient.sealStoredBlindingKeys()`; call it after
  `unlock()` or `setPassword()`. Until then they stay on disk in plaintext:
  the client runs the same pass only when it next uses the table while
  unlocked (recovering a blinding key, building a transaction, or sync storing
  a backfilled key), once per database, logging a `console.warn` and retrying
  on the next use if it fails. Unencrypted wallets keep plaintext. Sync is
  unaffected while locked: the backfill already skips. New
  `IWalletDB.getUnsealedOutputBlindingKeys()` and
  `replaceOutputBlindingKey()` (compare-and-set, keeps the row's creation
  time).
- **`replyQuote` signs only within the maker's own terms.** It built and
  signed a maker half from whatever pending request the server returned. The
  daemon's swap intents are shared by every client of the ElectrumX server,
  which can add or clear them, so a request was no proof the maker agreed to
  its pair, size or price. `setSwapIntent` now also stores the intent in the
  wallet, `clearSwapIntent` drops it there first, and `replyQuote` refuses a
  request outside every unexpired local intent: the taker must buy
  `tokenInId` and sell `tokenOutId`, the fill must lie in
  `[minSize, maxSize]`, and `sellCost * 1e8 >= fill * priceMin`, checked
  exactly in bigint (the daemon quotes `ceil(fill * priceMin / 1e8)`). Pass
  `ReplyQuoteOptions.bounds` to answer under terms managed elsewhere. Pending
  requests are validated (64-hex uuid and token hashes, positive integer
  amounts, 96-hex reply key); `getPendingQuoteRequests` and the subscription
  drop malformed entries. SQLite gains a `swap_intents` table and the
  IndexedDB database moves to version 7 (`swapIntents` store).
- **Signed swap halves can be withdrawn.** A quote's `orderExpiry` and a
  standing order's `expiry` only tell daemons when to stop relaying the half;
  the half itself stays valid until one of its inputs is spent, and the docs
  wrongly said an unaccepted quote's coins were free once it expired. The new
  `cancelSwapHalf({ orderId } | { inputs })` spends the half's inputs back to
  the wallet (sweeping its NAV inputs, fee taken from them; otherwise sending
  its token inputs, fee from other NAV), which invalidates it, and drops the
  tracked standing order. The docs now say plainly that halves do not expire.
- **`acceptQuote` refuses an expired quote** (past `orderExpiry` by more than
  30 seconds of clock skew) before signing, and no longer marks its inputs
  spent under a transaction id the server returned that is not 64 hex chars.
- **Swap coins stay reserved.** `replyQuote` and `acceptQuote` now
  skip coins committed to the wallet's live standing orders when selecting
  inputs, and `broadcastOrder` reserves its coins atomically: concurrent calls
  no longer read the reservations before either has recorded its order and
  commit the same coins twice. `acceptQuote` holds the spend lock until its
  coins are marked spent, so a second accept or a send cannot sign over them
  while the first is with the server; if the request times out or the server
  returns no valid transaction id, they stay reserved for at least 30 minutes.
  `replyQuote` reserves its coins until the quote's `orderExpiry` plus the
  30-second skew allowance (kept on a timed-out send, released on any other
  failure), so a later `broadcastOrder`, `acceptQuote` or reply does not
  commit them again; these quote reservations are in memory only.
  `broadcastOrder({ reserveInputs: false })` still honours them.
- **`cancelSwapHalf` runs under the spend lock** and never picks a NAV fee
  coin that another standing order, sent quote or unresolved accept commits.
- **`setSwapIntent` checks the daemon's reply** and throws on anything but a
  non-negative integer id instead of storing `NaN`. If storing the intent
  locally fails, it clears the daemon's copy again before throwing.
- `getPendingQuoteRequests` and the pending-request subscription log a
  `console.warn` for each malformed entry they drop.
- **Imported databases no longer go through the temp directory, and land
  where they were asked to.** `NodeAdapter.open(path, data)` wrote the bytes
  to a file in `os.tmpdir()`, opened that and deleted it, ignoring `path`. So
  `WalletDB.migrate(path)` returned a database whose writes all went to an
  unlinked temp file and were lost, and `loadEncrypted()` / `loadFromBytes()`
  put the decrypted wallet in plaintext in the shared temp directory. In-memory
  imports are now deserialized in memory; a file import writes `path` with
  owner-only (0600) permissions, refusing to overwrite an existing file. New
  database files are created owner-only too.
  If the imported bytes do not open, the file (and any `-wal` / `-shm` it
  produced) is removed again, so a retry is not refused.
- **Sync checks what the server serves against its hashes.** The output
  bytes from `getTransactionOutput()` and the raw transaction from
  `getRawTransaction()` were used for amount recovery unchecked, so an
  Electrum server could make the wallet record any amount. Sync now requires
  the output to hash to its output hash and carry the keys the ownership
  check matched, and the raw transaction to hash to its id and contain the
  output. A mismatch throws the new `SyncVerificationError`, and nothing from
  the batch is stored: a batch's outputs are now fetched and checked before
  any of its rows are written. If writing a batch is cut short (a crash, a
  storage error), the next sync first removes what it left above the last
  synced height, which the reorg check does not cover. Recovery from a raw
  transaction also finds the output by hash instead of by its position in
  the server's key list, which skips outputs. Hash checks only; there are no
  merkle proofs.

### Fixed

- **Mnemonics derive the same wallet as navio-core and navio-electrum.**
  navio-sdk read the mnemonic entropy directly as the master key, while
  navio-core (`KeyMan::SetupMnemonicFromEntropy`) and navio-electrum derive it
  with EIP-2333 `derive_master_SK`, so the same phrase restored a different
  wallet in each. New wallets and restores now use navio-core's derivation
  (`derivation: 'core'`, the default), checked against keys from navio-core
  and navio-electrum. Wallets created by 0.4.0 or earlier keep their keys:
  storage without a recorded derivation loads as `'legacy'`, and restoring
  such a phrase takes `derivation: 'legacy'`.
- Setting a password failed to round-trip private keys whose hex starts with
  a zero nibble: `Scalar.serialize()` drops leading zeros, and the odd-length
  hex was mis-encoded before encryption, so the key decrypted to a different
  value. Keys are now encrypted as 32 bytes. The cache id of an output's
  spending key (`getSpendingKeyForOutputWithCacheBySubAddress`) used the same
  short encoding and now uses 32 bytes too.
- `unlock()` checks each decrypted private key against its public key. A key
  that 0.4.0 encrypted without its last hex digit (the zero-nibble bug
  above) is recovered and re-encrypted as 32 bytes; any other mismatching
  key is left out with a warning instead of being loaded wrong.
- `lock()` also forgets the mnemonic derivation, so `getMnemonicDerivation()`
  returns null for any locked wallet, as documented.
- `recoverBlindingKey()` reported a wallet locked while it ran as having no
  HD seed ("view-key-only wallets cannot recover blinding keys"). It now
  says the wallet is locked.
- **Spends are serialized.** Two overlapping sends (`sendTransaction`,
  `sendToMany`, token/NFT sends, collection creation, mints, `delegateStake`,
  `unstake`) could select the same outputs before either marked them spent,
  and the second was rejected as a double spend. Each now selects, signs,
  broadcasts and marks its inputs spent under a per-client lock. Swap halves
  take the same lock: `acceptQuote` through marking its inputs spent,
  `broadcastOrder` through recording the order (which reserves its inputs),
  and `replyQuote` for coin selection.
- A `subtractFeeFromAmount` NAV send larger than the selected inputs built a
  transaction with more output than input; it now fails with
  `Insufficient funds`.
- A manual `selectedUtxos` list naming an output twice is refused on every
  spend path (swap halves included), as `unstake` already refused repeated
  `stakedOutputs`.
- The change of the wallet's own broadcasts was recorded as `received`
  instead of `sent`, both in the mempool and once the transaction confirmed,
  because the inputs were already marked spent when the transaction was
  scanned. An input the wallet already marked spent in the mempool now
  counts as its own.
- Token sends and `sendToMany` skip outputs the wallet's keys cannot sign
  for, as `sendTransaction` already did, instead of failing with
  `Cannot derive spending key`.
- A fee loop that ran out of rounds could broadcast a fee sized for fewer
  inputs. The fee is now checked against the signed transaction before
  broadcast, and a short one is refused.
- The signet address check expected the mainnet prefix `nav`, while
  navio-blsct encodes and decodes signet addresses as `snv`, so every signet
  send was refused. It now expects `snv`, so mainnet and signet addresses are
  told apart. (navio-core's signet chainparams still use `nav`.)
- `sendTransaction`, `sendToken`, `delegateStake` and `unstake` refuse a
  number amount with a clear error instead of `Cannot mix BigInt and other
types`.
- `NavioNetwork` includes `'signet'`.
- **A dropped connection during sync no longer crashes Node.** The prefetch
  of the next batch of tx keys (and of the next header chunk) had no
  rejection handler until awaited, so a connection that dropped while the
  current batch failed left an unhandled rejection. Prefetches are now
  observed when created; awaiting them still throws.
- **P2P header sync follows deep reorgs.** `P2PSyncProvider` only replaced
  its headers when the first new header of a reply attached below its tip.
  After a reorg of 10 or more blocks the node answers from below the fork, so
  the reply opened with known headers and the new branch was written over the
  old one, leaving the old branch's headers above a shorter new tip and its
  hashes in the cache, which broke a later reorg back. Every new header is
  now checked, and orphaned headers are dropped with their hashes. When the
  fork is so deep that a full reply holds only known headers, the next
  request continues after the reply's last header instead of stopping.
- **A reorg between fetching a batch's keys and its headers is caught.**
  Sync could store one branch's block hashes with the other branch's
  outputs, and nothing later noticed. Each pass records the hash of the
  block at its end height first and checks it again after each batch's keys
  and headers arrived; P2P batches are also checked block by block against
  the hash of the block the keys came from (new `BlockTransactionKeys.hash`).
  On a mismatch the batch is fetched again from the new chain, up to three
  times.
- **`TransactionKeysSync.sync()` calls are serialized.** `client.sync()`
  during a background sync ran two syncs over the same database at once. A
  second call now waits for the first.
- **`ElectrumClient` socket lifecycle.** Concurrent `connect()` calls opened
  one socket each; they now share one attempt. A replaced socket's late
  `close` event cleared the live socket and failed its requests; events of a
  socket that is no longer live are ignored. `connect()` now fails after the
  `timeout` option instead of waiting forever for a socket that never opens,
  and a `disconnect()` right after `connect()` cancels it.
- **Restoring from a birthday mnemonic no longer starts past the birthday.**
  The start height assumed 120 s blocks, so on mainnet (about 130 s) it
  overshot the wallet's first outputs once the wallet was a couple of weeks
  younger than the chain. It is now found by binary search over the
  backend's block headers (median time past, so out-of-order timestamps do
  not mislead it), less a day's worth of 60 s blocks. Without headers the
  fallback estimate assumes 240 s blocks and so errs low.
- `ElectrumClient.fetchAllTransactionKeys()` looped forever when the server
  returned no blocks before the tip it reported.
- `P2PSyncProvider.disconnect()` left block requests waiting for a download
  slot pending forever, and requests in flight drove the slot count negative
  when they failed, lifting the concurrency limit. Waiting requests are now
  rejected and the count stays at zero.
- `P2PClient` drops a peer that announces a message over 32 MB
  (`MAX_P2P_MESSAGE_LENGTH`) instead of buffering it, and joins a large
  message's chunks once instead of on every chunk. During the handshake
  `connect()` fails with that reason instead of a connection timeout.
- SQLite `getUnspentOutputs()` and `getPendingSpentAmount()` did not count
  NAV outputs stored with the serialized NAV token id (zero hash + `ffff…`),
  which `getBalance()` did. All three now use one filter, and the upgrade
  stores those outputs with `token_id` NULL.
  Passing the NAV token id explicitly (either spelling) to `getBalance()`,
  `getUnspentOutputs()` or `getPendingSpentAmount()` selects NAV too, on
  both backends, so it keeps matching after the upgrade.
- `getTxKeys()` / `getTxKeysByHeight()` treat a corrupt stored entry as
  missing on both backends (SQLite threw, IndexedDB's `getTxKeys` did not).
  A SQLite read that threw mid-query no longer leaves its statement open,
  which made every later write fail with "connection is busy".
- `IndexedDBWalletDB.saveWallet()` deletes the HD chain, view key and spend
  key records the saved wallet does not have, as SQLite does, and aborts the
  save if building it throws instead of committing part of it. Range deletes
  (`deleteTxKeysByHeight()`, `deleteOutputsByHeight()`,
  `deleteBlockHashesBefore()`) reject when their transaction aborts; they
  hung.
- `sync()` stops at the chain tip it saw when it started, even when
  `endHeight` is higher; blocks found since are left for the next sync. With
  `verifyHashes` (the default) each pass reads one more header, the anchor
  block, at the start and after every batch (a wallet already at the tip
  reads it once, as the reorg check's block), and a batch's headers and
  wallet outputs are all fetched before any of it is written.
- A wallet restored from a birthday mnemonic connects to the backend before
  it is created, to read the headers.

- **P2P broadcasts are no longer reported as rejected when the node accepted
  them.** Since navio-core #482 a node serves a mempool transaction to a peer
  only after its next inventory pass to that peer (every ~5 s on average), so
  the output lookup `broadcastTransaction` uses to confirm acceptance answered
  `notfound` for a transaction the node had just accepted. The lookup is now
  retried for up to 30 s; a rejected transaction takes that long to report.
- SQLite statements read all their rows on the first step instead of holding a
  cursor open. A query overlapping a write on the same connection failed it
  with `This database connection is busy executing a query`.
- Restoring a mnemonic over the unencrypted wallet it already holds dropped the
  sub-addresses past the default pools; they are kept.
- `ElectrumClient.connect()` right after a `disconnect()` that cancelled a
  connection attempt starts a new one instead of failing with it.
- P2P header sync stops when a peer keeps repeating headers already known.

### Added

- `MnemonicDerivation` (`'core' | 'legacy'`) and `MnemonicOptions`
  (`{ derivation?, passphrase? }`), taken by
  `KeyManager.setHDSeedFromMnemonic()`, `mnemonicToScalar()`,
  `generateNewMnemonic()` and `restoreWalletFromMnemonic()` on both storage
  backends; `createWallet()` takes `{ passphrase? }`. `NavioClient` takes
  `mnemonicDerivation` and `mnemonicPassphrase`.
- Optional BIP39 passphrase (`'core'` only), as navio-core's
  `mnemonic_passphrase`: used as raw UTF-8 without NFKD, and ASCII-only for a
  new wallet.
- `KeyManager.getMnemonicDerivation()`.
- `RestoreMnemonicOptions` (`MnemonicOptions` plus `replaceExisting`), taken
  by `restoreWalletFromMnemonic()`; `NavioClient` takes
  `replaceExistingWallet`.
- SQLite `master_seed` gains `mnemonic_derivation` and `mnemonic_passphrase`
  columns; the IndexedDB `mnemonic` record gains `derivation` and
  `passphrase`. The encrypted seed carries both too.
- **Unconfirmed spends are released when the transaction is gone.** A
  broadcast transaction that never confirmed left its inputs spent forever
  and its unconfirmed change in the balance. Spends are now timestamped
  (SQLite `spent_at` column, IndexedDB `spentAt` field), and `sync()`, once
  at the tip, asks the backend about transactions unconfirmed for longer than
  `pendingSpendTimeoutMs` (default 30 minutes, 0 disables), provided the
  wallet is still at the tip when the sync ends. If the backend definitively
  no longer has one, its inputs are marked unspent and its unconfirmed outputs
  deleted; if the backend cannot answer, nothing changes. On the P2P backend
  the answer is never definitive, so nothing is released automatically there.
  `TransactionKeysSync.checkPendingSpends()` runs the check on its own.
- `NavioClient.getPendingSpends()` and `releasePendingSpend(txId)`, the
  manual override, which does not ask the backend.
- `IWalletDB.getPendingSpends()` and `releasePendingSpend(spentTxHash)`.
- `SyncProvider.hasTransaction(txHash)` (optional), implemented by the
  Electrum provider (`blockchain.transaction.get`, `ElectrumClient.hasTransaction`)
  and the P2P provider (getdata): `true` found, `false` definitively not
  found, `null` unknown. The P2P provider returns `null` instead of `false`:
  a node's `notfound` also covers a transaction it holds but withholds under
  its relay rules (stem phase, or not yet in an inventory pass to this
  connection), which includes this wallet's own just-sent transactions. `isTransactionNotFoundError()` tells the Electrum "not found" error
  apart from others.

### Changed

- Stored amounts are range-checked when read, like writes: a value that is
  not a decimal integer, or is outside [0, 2^64 - 1] (for example a legacy
  IndexedDB number that rounded to 2^64), leaves its output or collection
  out of balances and listings, with one `console.warn` per row, instead of
  making the whole balance query throw.
- `storeWalletOutput()` (both backends) updates an output that is already
  stored instead of replacing it: an output already marked spent stays spent,
  with its spending transaction and height, and the original creation time is
  kept. Re-processing a block reset spent outputs to unspent.
- Creating or restoring a wallet over a different one drops the old wallet's
  outputs, collections, orders, blinding keys and sync progress, and saves
  the new wallet and its metadata, in a single transaction (both backends). A
  failure halfway could leave the old data gone and the new wallet unsaved.
- SQLite transactions (`saveWallet()`, `revertBlocksFrom()`, wallet creation
  and restore, schema migrations) are serialized on the shared connection;
  overlapping calls failed with
  `cannot start a transaction within a transaction`.
- `IndexedDBWalletDB` closes its connection when another tab upgrades or
  deletes the database (later calls fail with a clear error), and `open()`
  rejects after `blockedTimeoutMs` (new constructor option, default 10 s)
  when an older connection blocks the upgrade, instead of hanging.
  `IndexedDBWalletDB.deleteDatabase()` rejects when another connection keeps
  the deletion blocked; it used to report success.
- `WalletDB.saveWallet()` / `loadWallet()` (SQLite) now save and restore the
  encryption metadata, as `IndexedDBWalletDB` already did, so an encrypted
  wallet reloads encrypted and locked. Both backends drop the metadata when
  an unencrypted wallet is saved over an encrypted one.
- `KeyManager.setEncryptionParams()` clears private keys a plaintext seed had
  derived into memory, since the wallet it describes starts locked.
- The `'core'` derivation accepts only 24-word phrases (or 26 with the
  birthday words), like navio-core: `generateNewMnemonic()` with a strength
  below 256, or a shorter phrase, throws unless `derivation: 'legacy'`.
- `getSeedForStorage()` returns `{ mnemonic, derivation, passphrase? }` for a
  mnemonic wallet. `KeyManager.setHDSeed()` clears any stored mnemonic.
- `seedToMnemonic()`, and `getMnemonic()` on a wallet imported from a raw
  seed, return a phrase that restores the seed only with `'legacy'`.
- After `changePassword()`, stored blinding scalars encrypted under the old
  password no longer decrypt; `recoverBlindingKey()` re-derives them from the
  seed and rewrites the row.

## [0.4.0] - 2026-10-17

### Added

- **Staked outputs are tracked.** `WalletOutput.isStakedCommitment` marks a
  staked commitment (NAV locked for staking), recognised from the output's
  `OP_STAKED_COMMITMENT` script during sync and on mempool transactions.
  `getStakedOutputs()` and `getStakedBalance()` report them. Outputs stored by
  an earlier version are flagged from their stored serialized output when the
  database is opened: SQLite gains an `is_staked_commitment` column, added
  and backfilled in one transaction so an interrupted upgrade is retried, and
  the IndexedDB database moves to version 5.
- **Stake delegations are listed.** `getStakeDelegations()` returns the
  wallet's unspent staked commitments delegated to a third-party staker (cold
  staking), each with the staker's delegation key and the reward address,
  decrypted from the output's delegation payload with the wallet's view key.
  Like navio-core's `listdelegations` it reads only the outputs sync stored,
  so it works after a restore from seed; a delegation shows once its output
  confirms. The reward address reads back in the wallet's own spelling,
  whichever valid encoding the payload used, and a payload the wallet cannot
  open is skipped with one warning per session. `IWalletDB` gains
  `getOutputData(outputHash)`, which other implementations of the interface
  must add.
- **Stake can be delegated (cold staking).** `delegateStake({ amount,
delegateKey, rewardAddress? })` stakes NAV to the wallet's staking address
  with a delegation payload for a third-party staker, as navio-core's
  `delegatestake` does: the staker can stake the output but never spend it.
  The reward address defaults to the wallet's primary address, when omitted
  or empty as in `delegatestake`. Each call adds a new staked commitment;
  existing ones are not consolidated.
  `getMinStakeAmount()` reports the chain's minimum stake, and the
  `minStakeAmount` config option sets it for a chain whose minimum differs
  from the network default (navio-core's blsctregtest).
- **Stake can be unstaked.** `unstake({ stakedOutputs?, amount? })` spends
  staked commitments back into spendable NAV, which also revokes their
  delegation, as navio-core's `stakeunlock` does. The unlocked NAV, less the
  fee, returns to the wallet's staking address. A partial unstake stakes the
  rest again and, unlike `stakeunlock`, keeps the delegation the spent
  commitments share; it refuses commitments delegated differently, or whose
  delegation the wallet cannot read.

### Changed

- **Breaking for custom integrations.** `WalletOutput.isStakedCommitment` is a
  new required field, so code that builds `WalletOutput` objects must set it.
  Custom `IWalletDB` implementations must add `getOutputData(outputHash)` and
  leave staked commitments out of `getBalance()` and `getUnspentOutputs()`.
  The built-in `WalletDB` and `IndexedDBWalletDB` do both and upgrade existing
  databases on open.
- **`getBalance()` and `getUnspentOutputs()` leave staked commitments out**
  (the client methods and the `IWalletDB` implementations alike), and coin
  selection no longer picks them, for sends, token fees, RFQ swaps and
  standing orders alike. They were counted as spendable NAV before.
  An input spending one is built with the staked-commitment flag set, as
  navio-core's wallet records it.

### Security

- **`WalletDB` balance and output queries bind the token id.**
  `getBalance`, `getUnspentOutputs` and `getPendingSpentAmount` spliced the
  `tokenId` argument into their SQL, so a token id containing a quote changed
  the query: `getBalance("x' OR '1'='1")` returned the sum of every output,
  spent or not. The token id is now a bound parameter. The IndexedDB adapter
  filters in JavaScript and was not affected.

### Fixed

- **`DeepReorgError.reason` is `too-deep` at the `blockHashRetention` limit.**
  The fork search went one height below the oldest retained block hash, so a
  reorg deeper than retention allows reported `missing-history` instead. The
  search now stops at `blockHashRetention - 1` blocks. Only `reason` and
  `searchedDownTo` change; it is still a `DeepReorgError`.
- **Outputs with long scripts or predicates are read correctly during sync.**
  Sync parsed each wallet output with its own hand-written reader, which took
  the scriptPubKey length as one byte. A staked commitment's script is
  hundreds of bytes long, behind a multi-byte CompactSize length, so every
  field after it was read from the wrong offset, including the ephemeral key
  stored for the output and the range proof handed to amount recovery. Sync
  now uses the P2P block parser's output reader, which `parseOutputHex`
  exposes for a single serialized output. `ParsedOutput` gains
  `transparentValue`, `scriptPubKeyHex`, `rangeProofHex`, `tokenIdHex` and
  `predicateHex`.
- **Creating a collection or minting no longer refuses a spend whose fee
  fits.** NAV funding was first checked against a rough per-component fee
  estimate, before the transaction was built. Where that estimate exceeded the
  fee the transaction actually needs, a wallet that could pay was told it had
  insufficient funds. Funding is now checked against the fee of the built
  transaction only.

## [0.3.0] - 2026-10-08

### Changed

- **`sync()` now recovers from chain reorganizations by default.**
  `SyncOptions.stopOnReorg` defaulted to `true`, so a plain `sync()` (and
  `client.sync()`) threw `Chain reorganization detected at height …` on every
  reorg, including the one-block reorgs that are routine on Navio's PoS chain.
  It now defaults to `false`: the orphaned blocks are reverted and re-synced.
  This is a behaviour change for callers that relied on the throw. Passing
  `stopOnReorg: true` keeps the strict behaviour, but the error is now the
  exported `ReorgError`, carrying the `ReorganizationInfo` as `info`, rather
  than a bare `Error`. `ReorganizationInfo.oldHash`/`newHash` now describe the
  fork block (at `height`) rather than the last synced block.

### Fixed

- **Blocks replaced by a reorg are now re-scanned.** `sync()` chose its start
  height before checking for a reorg, so after reverting to the fork it
  carried on from the old height: outputs and spends in the replacement blocks
  were never recorded. The reorg check now runs first, the start height comes
  from the reverted state (an explicit `startHeight` past the fork is pulled
  back to it), and the check also runs when the tip height has not moved, so a
  reorg that only replaces the tip block is caught. `isSyncNeeded()` reports
  such a replaced tip by comparing the provider's tip hash with the stored
  one. `onProgress` now receives `isReorg = true` once after a revert; it was
  always `false`.
- **The fork search is bounded.** Finding a reorg's fork point fetched one
  header per height with no limit, and a height whose hash had been pruned by
  `blockHashRetention` never matched, so it walked all the way to genesis. It
  now fetches the headers below the mismatch in one batch, goes back at most
  `MAX_REORG_DEPTH` (exported, 100) blocks or `blockHashRetention`, whichever
  is smaller, and throws the new exported `DeepReorgError` (with
  `lastSyncedHeight`, `searchedDownTo` and `reason`) when it runs out of depth
  or stored hashes, leaving the wallet untouched; recover with
  `resetSyncState()` and a fresh sync. A server whose tip is below the
  wallet's is compared at its tip instead of being asked for a block it does
  not have.
- **A reorg revert is now atomic.** Reverting orphaned blocks deleted their
  rows height by height and only then saved the new sync state, so a crash
  part-way could delete the stored hash of the last synced block and the reorg
  was never detected again. The new `IWalletDB.revertBlocksFrom(height, state)`
  saves the sync state and drops every tx-keys row, output, spend and block
  hash at or above the fork in one transaction, on both `WalletDB` and
  `IndexedDBWalletDB`. Mempool rows are left alone. Custom `IWalletDB`
  implementations must add the method.
- **Electrum sync no longer skips blocks after a size-limited page.**
  `get_range_txs_keys` blocks are positional, but the SDK resumed from the
  server's `next_height`, which electrumx could advance past blocks it dropped
  from a size-limited response, silently skipping up to ~100 blocks and any
  wallet outputs in them. Sync now resumes at `start + blocks.length` and
  ignores a `next_height` beyond what was returned.

## [0.2.0] - 2026-09-21

### Added

- **Recoverable output blinding keys.** A BLSCT output's blinding scalar used
  to be `Scalar.random()` and was thrown away, so a sender had no way to prove
  afterwards that they created a given output — the only thing that identifies
  the sender of a confidential payment. The scalar is now derived
  deterministically from the wallet seed and can be recomputed on demand.

  **Recovery only applies to outputs created by this version or later.**
  Outputs created by navio-sdk 0.1.36 or earlier, or by any other wallet, used
  a random scalar that no longer exists anywhere; they cannot be recovered, and
  no future version can change that.
  - `client.recoverBlindingKey({ txid, vout })` returns the private scalar,
    its public counterpart, and whether it came from the wallet database or
    was re-derived from the seed.
  - **`WalletOutput.ephemeralKey`** exposes the output's on-chain
    `blsctData.ephemeralKey`. This is `k * G`, the public counterpart of the
    sender's blinding scalar, and the key `signOutput`'s signatures verify
    against — so a verifier (the bridge watchtower, for one) can check a
    refund claim without any access to the sender's wallet. It is public data
    and is persisted during sync on both backends. Note it is _not_
    `WalletOutput.blindingKey`, which navio-core computes as
    `k * sk_destination`: that one is bound to the recipient's spend key and
    no signature made with `k` verifies against it.
  - `client.signOutput({ txid, vout, message })` returns `{ signature,
blindingKey }`, signing the message exactly as given so it verifies under
    `Signature.verify(publicKey, message)` in navio-blsct.
  - The derivation is
    `sha256("navio-blsct-blinding/v1" ‖ seed ‖ anchor.outid ‖ counter)` reduced
    mod the BLS12-381 group order, with the seed as 32 zero-padded big-endian
    bytes, the anchor outid in internal byte order, and `counter` a big-endian
    uint32. It is normative and shared with navio-core's `signblsctoutput`, so
    a seed can move between the two implementations without losing
    recoverability.
  - The **anchor** is the lexicographically smallest outid among the inputs
    the sender itself contributed, compared as 32 bytes in internal order —
    not `vin[0]`. navio-core shuffles `vin` before broadcast and block
    aggregation splices other senders' inputs into the transaction, so no
    position survives; a canonical choice over the sender's own input _set_
    does.
  - Recovery trusts neither the output's on-chain index nor any input
    position. Navio merges every non-coinbase transaction in a block into one,
    so an output's final position is not the one its sender assigned. Recovery
    tries the canonical anchor first — 16 scalar multiplications in the normal
    case — then falls back to every input against the first 16 ordinals, which
    covers the case where the wallet can no longer tell which inputs were its
    own. Each candidate is checked against the output's on-chain point, so a
    wrong anchor can only cost time and never yields a false key, and a match
    is proof rather than an assumption.
  - The scalar is also persisted when the output is created, as a fast path.
    It lives in its own `output_blinding_keys` table and is never part of
    `WalletOutput`, so it cannot leak through `getUnspentOutputs`,
    `getAllOutputs` or any other public getter. Existing databases gain the
    table on open; no data is rewritten.
  - Set `deterministicBlindingKeys: false` on the client, or
    `randomBlindingKeys: true` on an individual send, to keep the old
    random-and-discarded behaviour.

### Changed

- Blinding keys are assigned after coin selection rather than before, because
  the derivation binds to the first input. `createTokenCollection`,
  `createNftCollection`, `mintToken`, `mintNft` and `mintNfts` now build their
  outputs inside the funding path instead of handing ready-made outputs to it.
  Behaviour, output order and fees are unchanged.

### Notes

- Outputs synced before this version have `ephemeralKey === null` until they
  are re-synced; the column is added to existing databases on open and nothing
  is rewritten. `signOutput` reads the key from the chain and does not depend
  on the stored value.

- Swap halves (`buildSwapHalf`, used by `acceptQuote` / `broadcastOrder`) are
  aggregated with the counterparty's half, so the combined transaction carries
  their inputs too. Because the anchor is canonical over our own inputs rather
  than positional, and recovery falls back to scanning every input, swap
  outputs remain recoverable from the seed alone.

## [0.1.36] - 2026-09-17

### Fixed

- **`backend: 'p2p'` now syncs and transacts against a Navio full node** with
  no Electrum server. The P2P path was unusable end to end:
  - `NetworkMagic` / `DefaultPorts` were stale (navio-core
    `kernel/chainparams.cpp`: mainnet `bd5fc300` / 48470, testnet `2467d2c1` /
    33670, regtest `fdbf9ffb` / 18444); `P2PSyncProvider` also defaulted to
    port 33570. The P2P network now follows the client's `network` unless
    `p2p.network` is set, and the default network is mainnet.
  - `broadcastTransaction` never sent anything. It now pushes an unsolicited
    `tx` message and confirms the node holds the transaction in its mempool
    (via the output-hash lookup below); a rejected transaction throws.
  - `getRawTransaction` waited for _any_ `tx` message. Responses are now
    matched by txid/wtxid (and `notfound` is honoured); confirmed
    transactions the node no longer serves over `getdata` are re-read from the
    block they were scanned in (`txLocationCacheSize`, default 100000 txids).
  - `getTransactionKeys` threw; it now returns the parsed keys of a
    mempool / recent-block transaction.
  - `getTransactionOutput` fell back to navio-core's `getoutputdata` message,
    which cannot work on the wire: its name is 13 characters, one more than
    the 12-byte command field, so nodes receive `getoutputdat` and drop it as
    unknown. The node's output-hash lookup for `getdata(MSG_WITNESS_TX,
outputHash)` is used instead (mempool / most recent block); scanned
    outputs are served from the local cache as before.
  - Transaction ids were the hash of the full serialization; they are now the
    witness-stripped hash (`CTransaction::ComputeHash`).
  - BLSCT output keys were only read when the range proof had commitments;
    navio-core serializes the keys and view tag whenever the BLSCT flag is
    set, so such outputs desynchronized the parser.
  - Header sync mislabelled heights on later batches, could not detect
    reorgs, and `getChainTipHeight` served a cached tip for 5 s so a sync
    started right after a new block stopped one block short. Headers are now
    chained by previous-hash with fork-point truncation, every
    `getChainTipHeight()` re-checks the node (one `getheaders` round-trip,
    empty reply when unchanged), and block `inv` announcements trigger a
    refresh. `subscribeBlockHeaders` is implemented on top of that, so
    `startBackgroundSync` reacts to new blocks immediately.
  - Request/response matching keyed by command name: concurrent requests of
    the same type collided and the connect timeout could fire after a
    successful handshake. `P2PClient` now matches replies by content (block
    hash, txid, inventory hash), advertises no services (`NODE_NONE`, so the
    node does not choose it as a headers-sync peer), sends nothing between
    `version` and `verack` (the node disconnects peers that send
    `sendaddrv2`/`wtxidrelay` after `verack`), and rejects all pending
    requests on close so `TransactionKeysSync` reconnects.
  - Blocks for a scan batch are downloaded concurrently (`maxConcurrentBlockRequests`,
    default 8) and `BlockTransactionKeys` now carries `timestamp` / `isPoS`
    from the P2P provider too.
- `NavioClient.initialize()` with `createWalletIfNotExists` and an explicit
  `creationHeight` never connected to the backend (every other path does), so
  `isConnected()` was false and the first `sync()` did nothing on P2P.
- `KeyManager.getSubAddressBech32m` accepts `'regtest'` and `'signet'`.

### Added

- `src/p2p-block-parser.ts` (exported): `parseBlock` / `parseTransaction` /
  `computeTxid` for Navio's block and BLSCT transaction wire format (PoS
  proof skipping, output hashes, key extraction, witness stripping).
- `scripts/test-p2p-regtest.ts` (`npm run test:p2p:regtest`): spawns a
  `naviod -chain=blsctregtest` node and runs the full P2P flow — header sync,
  receiving a payment, spending it back over P2P, `getRawTransaction`, and
  background polling picking up a new block. Requires a navio-core build
  (`NAVIOD=/path/to/naviod`).
- Unit tests for the parser and codec helpers (`src/p2p-block-parser.test.ts`).

## [0.1.35] - 2026-09-10

### Added

- **Standing-order tracking** (maker side). `broadcastOrder` records every
  order it publishes (`listStandingOrders`, `forgetStandingOrder`) and keeps
  the coins committed to live orders out of the next order's coin selection
  (`reserveInputs`, default true). The network's order cache refuses an order
  spending an input of a stored order — `order rejected (expired, duplicate,
or input conflict)` — and evicts an order only on expiry or when an input
  is spent on chain, so re-publishing from the same coins could never work.
  A broadcast that times out keeps its reservation (the daemon may still have
  published the order after its proof-of-work grind) and says so in the
  error; other failures release it. Records are pruned when they expire or an
  input is spent. `MakerQuoteResult` now carries the `inputs` spent and, for
  standing orders, the `localId`. New `IWalletDB` methods
  `saveStandingOrder` / `getStandingOrders` / `deleteStandingOrder`
  (SQLite table `standing_orders`; IndexedDB store `standingOrders`, DB
  version 3).

## [0.1.34] - 2026-09-10

### Fixed

- **`Request timeout for method: blockchain.rfq.request_quote`** on testnet.
  Every p2pmsg message carries mandatory anti-spam proof-of-work that the
  daemon grinds before the RPC returns; a request-for-quote takes 10-30+ s on
  testnet and the time is probabilistic, so it regularly exceeded the electrum
  client's fixed 30 s request timeout. Calls that make the daemon broadcast —
  `requestQuote`, `acceptQuote`, maker `sendQuote`, `broadcastOrder` — now use
  a separate `p2pmsgTimeout` (default 180 s, configurable in the `electrum`
  options). Server operators: ElectrumX aborts any request over its own
  `REQUEST_TIMEOUT` (default 30 s, "server busy - request timed out"), so the
  bridge server needs `REQUEST_TIMEOUT=180` (or higher) as well.
- `requestQuote`, `setSwapIntent` and `broadcastOrder` validate `expiry` as a
  unix time in seconds and reject durations, millisecond timestamps and past
  times with an actionable message instead of a silent daemon-side expiry.

### Changed

- Depends on `@nav-io/navio-blsct` ^1.2.0 (supranational/blst backend,
  built from navio-core master).

## [0.1.33] - 2026-09-09

### Fixed

- **`mintToken` rejected with `failed-rangeproof-check` after the BLSCT proof
  transcript v2 activation** (testnet 70600, mainnet 42500). A fungible mint
  output carries a range proof, but it was always built under the v1
  transcript while the change output (and therefore the transaction marker)
  switched to v2. Mint outputs now follow the same transcript decision as
  every other output. Requires `@nav-io/navio-blsct` >= 1.1.20
  (`UnsignedOutput.mintToken(..., transcriptV2)`), backed by navio-core's new
  `build_unsigned_mint_token_output_with_transcript`. `createTokenCollection`
  with `initialMint` is covered by the same change.
- The proof transcript decision now also considers the connected backend's
  chain tip (refreshed before every spend), so a wallet that lags behind the
  activation height — or has not synced in this session — no longer emits
  v1 outputs the node rejects.
- **`Cannot derive spending key: output … does not map to a known sub-address
in this wallet`** when spending:
  - Sub-addresses generated past the default pools (fresh receive addresses
    handed out with `generateNewSubAddress`/`getNewDestination`) were never
    persisted, so after a reload outputs received on them were in the
    database but unspendable. Sub-address mappings are now saved by
    `saveWallet` and the new `IWalletDB.saveSubAddresses`, and the spend path
    recovers unknown sub-addresses by deriving candidates around the account
    counters (`KeyManager.findSubAddressIdByHashId`), persisting what it finds.
  - Restoring a wallet with a different seed into an existing database kept
    the previous wallet's outputs and sync progress; those outputs were then
    selected as inputs and the spend failed. Restore/create now drop outputs,
    created collections and sync data that belong to a different spending key
    (restoring the same seed keeps everything).
  - Automatic coin selection skips outputs the wallet's keys cannot sign for
    (with a warning) instead of failing the whole spend, and reports a clear
    error naming the cause when no spendable output is left. Stored key hex
    is validated (96 hex chars) before it reaches the native point decoder,
    which does not fail cleanly on malformed input.

## [0.1.29] - 2026-08-14

### Added

- **Navio birthday mnemonic (26 words)**: a standard BIP39 24-word phrase plus
  two extra words encoding the wallet creation time (weeks since 2026-01-01 UTC
  plus an HMAC-SHA256 check word bound to the seed). Restores from a birthday
  mnemonic start scanning at the encoded week instead of from genesis.
  New `crypto` exports: `mnemonicWithBirthday`, `generateBirthdayMnemonic`,
  `parseBirthdayMnemonic`, `isBirthdayMnemonic`. `KeyManager` accepts 26-word
  phrases everywhere a mnemonic is accepted (keys derive from the 24-word base),
  and `NavioClient.restoreFromMnemonic` derives `restoreFromHeight`
  automatically. Format aligned with navio-core and navio-electrum via a shared
  cross-implementation test vector.

## [0.1.28] - 2026-07-27

### Added

- `mintNfts()`: mint several NFTs from a collection in a SINGLE transaction
  (one broadcast, one fee, one block). Per-NFT metadata and optional per-NFT
  destination addresses; returns the full NFT token ids in input order.
- `getAssetBalances` NFT entries now carry `nftMetadata` — the metadata the
  specific NFT was minted with (from the collection's on-chain minted list) —
  alongside the collection `metadata`/`totalSupply`.

### Fixed

- Token-registry lookup failures were cached for the client's lifetime, so a
  single transient server error left assets without metadata for the rest of
  a long-lived session ("received NFT has no metadata"). Misses now expire
  after 5 minutes, and NFT-collection entries refresh on the same interval so
  newly minted NFTs pick up their metadata; fungible collection info stays
  cached forever (it is immutable).

## [0.1.27] - 2026-07-22

### Fixed

- NAV balance no longer reads 0 while the wallet's own change is unconfirmed.
  Mempool processing stored the change output's token id as
  `TokenId.serialize()`'s NAV spelling (zero hash + `ffff…` no-subid marker),
  which the databases' NAV balance filters (null / bare zero hash) did not
  match — so after any send or mint the entire balance disappeared until the
  next block. Token ids are now normalized to `null` for NAV at the single
  write choke point, and both database filters additionally accept the legacy
  spelling so existing wallet databases heal without a resync.

## [0.1.26] - 2026-07-22

### Fixed

- Minting an NFT no longer kills the process. Mint outputs carry their amount
  as a transparent value and an _empty_ range proof, and
  `RangeProof.recoverAmounts` on an empty proof terminates the process with an
  uncatchable native exception. The mempool-processing path that runs right
  after every own broadcast called it unconditionally, so any app died the
  moment it minted an NFT (the mint transaction itself was already broadcast
  and confirmed — only the local process crashed). All three amount-recovery
  sites now detect the empty proof and use the transparent value instead.
- Investigation of the same incident (testnet block 48020, the network's
  first NFT mint — made with this SDK's README example) uncovered the
  companion server-side bug: the ElectrumX indexer over-read empty range
  proofs by 304 bytes, corrupting the served keys, output hashes, and raw
  transaction for mint-carrying blocks. Fixed in nav-io/electrumx
  (`rfq-swap-bridge` branch); affected servers need a reindex of blocks
  containing mint outputs. The 0.1.25 malformed-key guard keeps wallets
  syncing past still-corrupted servers in the meantime.

## [0.1.25] - 2026-07-22

### Fixed

- Sync no longer aborts permanently on outputs whose BLSCT keys are not
  valid curve points. Anyone can broadcast such an output (testnet block
  48020 contains one); the server serves its keys verbatim, and
  `PublicKey.deserialize` threw, killing every sync attempt at that block —
  wallets stalled and re-scanned from their creation height in a loop
  (reported as "stuck at 48019, rolls back to 46700"). An output with
  invalid keys is spendable by no wallet, so it is now skipped and the rest
  of the block processes normally.

## [0.1.24] - 2026-07-22

### Added

- `publicTokenId` on `CreateCollectionResult`, `MintAssetResult`, and
  `CreatedCollectionInfo`: the public on-chain token id (hash of the token
  public key, computed locally) — the id explorers, `gettoken`, and the
  balance methods report. Collections from `listCreatedCollections` can now
  be joined directly against `getAssetBalances`/`getTokenBalances` rows.
  `collectionTokenId` (the creation id, needed for minting on any backend)
  is unchanged.
- `getAssetBalances` (and therefore `getTokenBalances`/`getNftBalances`)
  entries now carry the collection `metadata` and `totalSupply` when
  resolvable — from the wallet's own creation records, or from the server's
  token registry, cached for the client's lifetime (collection info is
  immutable). One call returns balances and display metadata. Pass
  `{ includeMetadata: false }` to skip.

## [0.1.23] - 2026-07-21

### Added

- `listCreatedCollections()`: list the token/NFT collections this wallet
  created. Creations are recorded in the wallet database at broadcast time;
  for restored wallets the method additionally discovers collections from
  chain in two ways — every distinct held token is looked up via
  `blockchain.token.get_token`, and the wallet's own transactions are scanned
  for create-token predicates (the create transaction spends the wallet's NAV,
  so its hash is known after a sync — this recovers collections that were
  created but never minted or held). A collection is reported when its
  on-chain token public key re-derives from the wallet's seed (the same
  ownership proof minting uses). Returned `collectionTokenId` is the creation
  id, directly usable with `mintToken`/`mintNft`.
  `{ discoverFromChain: false }` skips the chain passes.
- Wallet database: new `created_collections` table (SQLite) / store
  (IndexedDB, schema v2 — upgrades automatically).

## [0.1.22] - 2026-07-21

### Added

- `createTokenCollection` accepts `initialMint: { address, amount }` to mint the
  first supply of the new token in the **same transaction** as the collection
  creation (consensus executes output predicates in order, so the collection is
  registered before the mint is validated). Result gains `mintedAmount`.
  Without this, a mint can only be broadcast after the collection transaction
  has confirmed — two separate transactions cannot land in the same block
  because mempool validation cannot see an unconfirmed collection.
- This `CHANGELOG.md`; the GitHub release body now carries the version's
  changelog section.

## [0.1.21] - 2026-07-21

### Added

- `mintToken`/`mintNft` accept the _public_ on-chain token id (the hash shown
  by explorers and `gettoken`) as `collectionTokenId`: when the connected
  Electrum server bridges `blockchain.token.get_token`, the SDK resolves it
  back to the creation id (`Hash(metadata‖totalSupply)`), re-derives the mint
  key, and verifies ownership. Minting into a collection created by a different
  wallet, or into the wrong collection type (fungible vs NFT), now fails with a
  clear error _before_ broadcasting.
- `blockchain.token.get_token` bridge method on `ElectrumClient` (`getToken`).
- Network `failed-to-execute-predicate` rejections from mints now carry an
  explanation of the likely causes.

### Fixed

- Spends from a wallet database that was synced against a different network
  (e.g. testnet database used with a mainnet backend) were broadcast and
  rejected with an opaque `bad-txns-inputs-missingorspent`. Every spend now
  verifies the stored last-synced block hash against the connected backend and
  fails fast with a re-sync/wrong-network message.
- Destination addresses are validated against the client network's BLSCT
  address prefix (`nav`/`tnv`/`rnv`), so cross-network addresses error
  immediately instead of producing an invalid transaction.

### CI

- Allow install scripts for `navio-blsct`, `better-sqlite3`, and `esbuild`
  under npm's install-script policy (`package.json#allowScripts`); without it
  the native BLSCT module is never built and the publish pipeline fails.

## [0.1.20] - 2026-07-08

### Fixed

- Token/NFT mint output amounts are recovered reliably during sync: NFT mint
  outputs store their amount as a transparent value (now read), and a `0` from
  the serialized fast-path parser is treated as inconclusive and confirmed via
  the binding's full-transaction parser.

## [0.1.19] - 2026-07-07

### Added

- RFQ / atomic-swap trading for light wallets (taker and maker) over the
  ElectrumX p2pmsg bridge: `requestQuote`, `listQuotes`, `acceptQuote`,
  `broadcastSwapIntent`, `replyQuote`, and friends.
