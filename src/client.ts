/**
 * Navio SDK Client
 * Main client class for interacting with the Navio blockchain
 *
 * This is the primary entry point for the SDK. It manages:
 * - Wallet database connection
 * - Backend connection (Electrum or P2P)
 * - Transaction keys synchronization
 * - Key management
 */

import { WalletDB, WalletDBOptions } from './wallet-db';
import { ElectrumClient, ElectrumError, ElectrumOptions } from './electrum';
import { TransactionKeysSync, SyncOptions, BackgroundSyncOptions } from './tx-keys-sync';
import { KeyManager } from './key-manager';
import type { MnemonicDerivation, RestoreMnemonicOptions } from './key-manager.types';
import { parseBirthdayMnemonic } from './crypto/birthday-mnemonic';
import { findHeightForTimestamp } from './birthday-height';
import { randomBytes } from './crypto/encryption';
import { encodeAmount } from './storage-codec';
import type { IWalletDB, WalletOutput, StandingOrderRow, PendingSpend, SwapIntentRow, TokenRegistryEntry } from './wallet-db.interface';
import { SyncProvider } from './sync-provider';
import { P2PSyncProvider } from './p2p-sync';
import { P2PConnectionOptions } from './p2p-protocol';
import { ElectrumSyncProvider } from './electrum-sync';
import { hash256Display, parseOutputHex, parseTransaction } from './p2p-block-parser';
import { recoverStakeDelegation, type StakeDelegation } from './staking';
import {
  BlindingKeyAllocator,
  MAX_GENERATION_SEARCH,
  MAX_OUTPUT_SEARCH,
  blindingPublicKeyHex,
  canonicalAnchorOutid,
  searchBlindingKey,
} from './blinding-key';
import {
  ensureOutputBlindingKeysSealed,
  markOutputBlindingKeysSealed,
  openOutputBlindingKey,
  sealOutputBlindingKey,
  sealPlaintextOutputBlindingKeys,
} from './output-blinding-key-store';
import * as blsctModule from '@nav-io/navio-blsct';
import { BlsctChain, setChain } from '@nav-io/navio-blsct';
import type { DatabaseAdapterType } from './database-adapter';
import type {
  RequestQuoteOptions,
  RequestQuoteResult,
  QuoteSummary,
  AcceptQuoteOptions,
  AcceptQuoteResult,
  SwapIntentOptions,
  SwapIntent,
  PendingQuoteRequest,
  ReplyQuoteOptions,
  MakerQuoteResult,
  BroadcastOrderOptions,
  StandingOrderRecord,
  ReplyQuoteBounds,
  LocalSwapIntent,
  CancelSwapHalfOptions,
  CancelSwapHalfResult,
} from './trading.types';

const {
  Scalar, PublicKey, Point, SubAddr, Signature,
  Address, AddressEncoding, TokenId, CTxId, OutPoint, TxIn, TxOut,
  TxOutputType, PrivSpendingKey,
  CTx, UnsignedInput, UnsignedOutput, UnsignedTransaction,
  TokenInfo, TokenType,
  calcCollectionTokenHashHex, deriveCollectionTokenKeyFromMaster, deriveCollectionTokenPublicKeyFromMaster,
} = blsctModule as any;

/**
 * Network type for Navio
 */
export type NetworkType = 'mainnet' | 'testnet' | 'signet' | 'regtest';

/**
 * Fee per input+output in satoshis (matches navio-core default)
 */
const DEFAULT_FEE_PER_COMPONENT = 200_000;

/**
 * BLSCT address prefix per network: the prefix navio-blsct encodes and
 * decodes addresses with once `setChain` has selected the network
 * (`blsct::bech32_hrp` in navio-core's src/blsct/key_io.h).
 *
 * Signet is "snv" there. navio-core's signet chainparams still set
 * `bech32_mod_hrp = "nav"`, so a signet node's own wallet uses mainnet-looking
 * addresses this SDK can neither produce nor decode on signet; the library
 * prefix is what the check below must match, or every signet send fails it.
 */
const NETWORK_ADDRESS_HRP: Record<NetworkType, string> = {
  mainnet: 'nav',
  testnet: 'tnv',
  signet: 'snv',
  regtest: 'rnv',
};

/**
 * Consensus activation height for the BLSCT range-proof v2 transcript, per
 * network (from navio-core chainparams). At or above this height a BLSCT
 * transaction must build its outputs under the v2 transcript and carry
 * BLSCT_PROOF_V2_MARKER, or the node rejects it. Mainnet and signet are dormant
 * (INT_MAX) until an activation height is chosen; testnet is armed at 70600 and
 * regtest from genesis.
 */
const NETWORK_BLSCT_PROOF_V2_HEIGHT: Record<NetworkType, number> = {
  mainnet: 42500,      // flag day ~2026-09-02 21:00 Berlin; see navio-core chainparams
  testnet: 70600,
  signet: 2147483647,  // dormant
  regtest: 0,
};

/** Satoshis per NAV (navio-core `COIN`). */
const SATS_PER_NAV = 100_000_000n;

/**
 * Consensus minimum stake (`nPePoSMinStakeAmount`) per network, in satoshis,
 * from navio-core chainparams. A staked output's range proof is built against
 * this amount and the node verifies it against its own, so the two must match.
 * Core's blsctregtest chain shares the regtest address prefix but uses a lower
 * minimum; a client on it sets `minStakeAmount` in its config.
 */
const NETWORK_MIN_STAKE: Record<NetworkType, bigint> = {
  mainnet: 10_000n * SATS_PER_NAV,
  testnet: 10_000n * SATS_PER_NAV,
  signet: 10_000n * SATS_PER_NAV,
  regtest: 10_000n * SATS_PER_NAV,
};

/** The compressed encoding of the BLS12-381 G1 identity point (hex). */
const G1_IDENTITY_HEX = 'c0' + '00'.repeat(47);

/**
 * Extra fee a maker's swap half over-funds so the combined transaction (its
 * half + the taker's fee-free half) clears the consensus minimum for the
 * COMBINED weight. Mirrors navio-core's per-candidate allowance:
 * aggregation::CANDIDATE_WEIGHT_ESTIMATE (2500) * BLSCT_DEFAULT_FEE (125).
 */
const MAKER_TAKER_FEE_ALLOWANCE = 2500n * 125n;
/**
 * navio-core's rfq PRICE_SCALE: a swap intent's priceMin is tokenOut units per
 * tokenIn unit times 1e8, and the daemon quotes sellCost = ceil(fill * priceMin / 1e8).
 */
const SWAP_PRICE_SCALE = 100_000_000n;
/** How far past its orderExpiry acceptQuote still takes a quote (clock skew). */
const QUOTE_EXPIRY_SKEW_SECONDS = 30;
/** How long at least acceptQuote keeps coins reserved when it cannot tell whether the swap went out. */
const UNRESOLVED_ACCEPT_RESERVE_SECONDS = 30 * 60;
/** RFQ reply key: a compressed BLS G1 public key (48 bytes) as hex. */
const REPLY_KEY_HEX_LENGTH = 96;
const HASH_HEX_RE = /^[0-9a-f]{64}$/;
const TOKEN_HASH_HEX_LENGTH = 64;
const TOKEN_ID_HEX_LENGTH = 80;
const TOKEN_ID_SUBID_HEX_LENGTH = 16;
const TOKEN_ID_NO_SUBID_HEX = 'f'.repeat(TOKEN_ID_SUBID_HEX_LENGTH);
const DEFAULT_NAV_TOKEN_HASH_HEX = '0'.repeat(TOKEN_HASH_HEX_LENGTH);
const DEFAULT_NAV_STORED_TOKEN_ID_HEX = DEFAULT_NAV_TOKEN_HASH_HEX + TOKEN_ID_NO_SUBID_HEX;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const BLSCT_DEFAULT_FEE_RATE = 125n;

/**
 * Consensus (blsct::VerifyTx) requires
 *   nFee >= GetTransactionWeight(tx) * nBLSCTDefaultFee
 * where the weight is `GetSerializeSize(TX_WITH_WITNESS(tx))` — the witness-
 * inclusive serialization. The light-client `serializeCTx` produces the
 * base (non-witness) form, which is a handful of bytes shorter (BLSCT witness
 * framing the binding does not expose a size for), so fee = base_bytes * rate
 * lands just under the consensus minimum and the node rejects the tx with
 * `blsct-fee-below-min`. Add headroom — the larger of 10% or 256 bytes — over
 * the measured base size. BLSCT outputs are large (range proofs), so the
 * overpay is a negligible fraction of the fee while guaranteeing acceptance
 * regardless of input/output count.
 */
function requiredBlsctFee(baseBytes: number): bigint {
  const bytes = BigInt(baseBytes);
  const headroom = bytes / 10n > 256n ? bytes / 10n : 256n;
  return (bytes + headroom) * BLSCT_DEFAULT_FEE_RATE;
}

/**
 * Options for sending a transaction
 */
export interface SendTransactionOptions {
  /** Destination address (bech32m encoded) */
  address: string;
  /** Amount to send in satoshis */
  amount: bigint;
  /** Optional memo to include in the output */
  memo?: string;
  /** Whether to subtract the fee from the sent amount (default: false) */
  subtractFeeFromAmount?: boolean;
  /** Optional token ID (null for NAV) */
  tokenId?: string | null;
  /**
   * Optional list of specific UTXOs to use as inputs.
   * Each entry must be an outputHash of an unspent, confirmed output.
   * When provided, automatic UTXO selection is skipped.
   */
  selectedUtxos?: string[];
  /**
   * Use a fresh random blinding key for every output instead of the
   * recoverable, seed-derived one (default: false).
   *
   * Deterministic keys are what make `recoverBlindingKey` / `signOutput` work
   * after a seed-only restore. Opt out only when you specifically do not want
   * the outputs of this transaction to be attributable to this seed; the
   * scalars are then discarded and those outputs can never be recovered.
   */
  randomBlindingKeys?: boolean;
}

/**
 * A single recipient when sending NAV to multiple destinations.
 */
export interface SendRecipient {
  /** Destination address (bech32m encoded) */
  address: string;
  /** Amount to send to this recipient in satoshis */
  amount: bigint;
  /** Optional memo to include in this output */
  memo?: string;
  /**
   * Whether this recipient should pay (a share of) the fee.
   * When set on multiple recipients, the fee is split evenly among them
   * (any rounding remainder is absorbed by the first such recipient).
   * Defaults to false.
   */
  subtractFeeFromAmount?: boolean;
}

/**
 * Options for sending NAV to multiple destinations in a single transaction.
 *
 * All recipients share the same set of selected/auto-selected NAV inputs
 * and a single optional change output. Token/NFT sends are not supported
 * by this helper – use `sendToken`/`sendNft` for those.
 */
export interface SendToManyOptions {
  /** One or more destinations to receive NAV. Must be non-empty. */
  recipients: SendRecipient[];
  /**
   * Optional list of specific UTXOs to use as inputs.
   * Each entry must be an outputHash of an unspent, confirmed NAV output.
   * When provided, automatic UTXO selection is skipped.
   */
  selectedUtxos?: string[];
  /**
   * Use a fresh random blinding key for every output instead of the
   * recoverable, seed-derived one (default: false).
   *
   * Deterministic keys are what make `recoverBlindingKey` / `signOutput` work
   * after a seed-only restore. Opt out only when you specifically do not want
   * the outputs of this transaction to be attributable to this seed; the
   * scalars are then discarded and those outputs can never be recovered.
   */
  randomBlindingKeys?: boolean;
}

/**
 * Options for delegating a stake to a third-party staker (cold staking).
 */
export interface DelegateStakeOptions {
  /** Amount to stake in satoshis; at least {@link NavioClient.getMinStakeAmount} */
  amount: bigint;
  /**
   * The staker's delegation public key: a 48-byte G1 point (hex), published
   * by the staking operator.
   */
  delegateKey: string;
  /**
   * Address the staker is asked to pay block rewards to. Defaults, when
   * omitted or empty as in navio-core's `delegatestake`, to this wallet's
   * primary receive address. Advisory only: the staker controls its own
   * coinbase.
   */
  rewardAddress?: string;
  /**
   * Optional list of specific UTXOs to fund the stake and fee from.
   * Each entry must be an outputHash of an unspent, confirmed output.
   */
  selectedUtxos?: string[];
  /** See {@link SendTransactionOptions.randomBlindingKeys}. */
  randomBlindingKeys?: boolean;
}

/**
 * Options for unstaking: spending staked commitments back into spendable NAV.
 */
export interface UnstakeOptions {
  /**
   * The staked commitments to spend, by outputHash. Defaults to every
   * confirmed staked commitment of the wallet.
   */
  stakedOutputs?: string[];
  /**
   * NAV to unlock in satoshis, the fee included. Defaults to the whole of the
   * spent commitments. The rest is staked again, under the same delegation,
   * and must reach the minimum stake.
   */
  amount?: bigint;
  /** See {@link SendTransactionOptions.randomBlindingKeys}. */
  randomBlindingKeys?: boolean;
}

/**
 * Options for sending a fungible token.
 */
export interface SendTokenOptions extends Omit<SendTransactionOptions, 'tokenId'> {
  /**
   * Token ID to spend.
   * Accepts either:
   * - a 64-hex collection token hash from navio-core RPCs, or
   * - an 80-hex token ID in the same byte order (`token hash || subid`).
   */
  tokenId: string;
}

/**
 * Options for sending a single NFT.
 */
export interface SendNftOptions extends Omit<SendTransactionOptions, 'tokenId' | 'amount' | 'subtractFeeFromAmount'> {
  /**
   * Full 80-hex NFT token ID in navio-core/RPC byte order.
   * Optional when `collectionTokenId` + `nftId` are provided.
   */
  tokenId?: string;
  /**
   * Collection token ID.
   * Accepts either:
   * - a 64-hex collection token hash from navio-core RPCs, or
   * - an 80-hex token ID with `ffffffffffffffff` as the subid suffix.
   */
  collectionTokenId?: string;
  /** NFT id within the collection. Required with `collectionTokenId`. */
  nftId?: bigint | number;
}

export type TokenMetadata = Record<string, string>;

export interface CreateTokenCollectionOptions {
  /** Metadata embedded in the collection predicate. */
  metadata?: TokenMetadata;
  /** Maximum total supply allowed for the collection. */
  totalSupply: bigint | number;
  /** Optional NAV UTXOs to fund the transaction fee. */
  selectedUtxos?: string[];
  /**
   * Optionally mint an initial amount of the new token in the SAME
   * transaction as the collection creation. Consensus executes output
   * predicates in order, so the create-collection output registers the token
   * before the mint output is validated — collection and first supply land
   * in one transaction (and therefore one block). Without this, a mint can
   * only be broadcast after the collection transaction has confirmed.
   */
  initialMint?: {
    /** Destination address receiving the minted fungible token output. */
    address: string;
    /** Amount of fungible tokens to mint. */
    amount: bigint | number;
  };
}

export interface CreateNftCollectionOptions {
  /** Metadata embedded in the collection predicate. */
  metadata?: TokenMetadata;
  /** Optional maximum total supply recorded for the collection. Defaults to 0. */
  totalSupply?: bigint | number;
  /** Optional NAV UTXOs to fund the transaction fee. */
  selectedUtxos?: string[];
}

export interface MintTokenOptions {
  /** Destination address receiving the minted fungible token output. */
  address: string;
  /** Collection token ID or collection token hash. */
  collectionTokenId: string;
  /** Amount of fungible tokens to mint. */
  amount: bigint | number;
  /** Optional NAV UTXOs to fund the transaction fee. */
  selectedUtxos?: string[];
}

export interface MintNftOptions {
  /** Destination address receiving the minted NFT. */
  address: string;
  /** Collection token ID or collection token hash. */
  collectionTokenId: string;
  /** NFT sub-id within the collection. */
  nftId: bigint | number;
  /** Metadata embedded in the mint predicate. */
  metadata?: TokenMetadata;
  /** Optional NAV UTXOs to fund the transaction fee. */
  selectedUtxos?: string[];
}

export interface MintNftsOptions {
  /** Default destination address for all minted NFTs. */
  address: string;
  /** Collection token ID or collection token hash. */
  collectionTokenId: string;
  /** NFTs to mint — all in one transaction (and therefore one block). */
  nfts: Array<{
    /** NFT sub-id within the collection. */
    nftId: bigint | number;
    /** Metadata embedded in this NFT's mint predicate. */
    metadata?: TokenMetadata;
    /** Optional per-NFT destination overriding the default address. */
    address?: string;
  }>;
  /** Optional NAV UTXOs to fund the transaction fee. */
  selectedUtxos?: string[];
}

export interface MintNftsResult extends SendTransactionResult {
  kind: 'nft';
  /** Collection token ID in navio-core/RPC byte order. */
  collectionTokenId: string;
  /** Full 80-hex NFT token ids of every minted NFT, in input order. */
  tokenIds: string[];
  /** Derived collection token public key. */
  tokenPublicKey: string;
  /** Public on-chain token id — matches getAssetBalances/getTokenBalances. */
  publicTokenId: string;
}

/**
 * Identifies one on-chain output.
 */
export interface OutputRef {
  /** Transaction id of the transaction that contains the output. */
  txid: string;
  /** Index of the output within that transaction. */
  vout: number;
}

/**
 * Options for signing a message with an output's blinding key.
 */
export interface SignOutputOptions extends OutputRef {
  /**
   * The message to sign, passed to the BLS scheme exactly as given (no length
   * prefix, no extra hashing), so it verifies under
   * `Signature.verify(publicKey, message)`.
   */
  message: string;
}

/**
 * A recovered output blinding key.
 */
export interface RecoveredBlindingKey {
  /** The PRIVATE blinding scalar, 64 hex characters. Treat as a secret. */
  blindingKey: string;
  /**
   * The public counterpart `k * G`, 96 hex characters — the output's
   * `blsctData.ephemeralKey` on chain.
   *
   * Note this is NOT the field navio-core calls `blsctData.blindingKey`,
   * which is `k * sk_destination` and verifies nothing signed with `k`.
   */
  publicKey: string;
  /**
   * How the scalar was obtained:
   * - `stored`: read back from this wallet's database (the fast path)
   * - `derived`: recomputed from the seed (the seed-restore fallback)
   */
  source: 'stored' | 'derived';
  /** The sender-assigned counter that matched, when derived. */
  counter?: number;
  /**
   * The input outid the derivation was anchored on, when derived.
   *
   * Not necessarily `vin[0]` of the containing transaction: block aggregation
   * merges other senders' inputs in, and navio-core shuffles `vin` before
   * broadcast, so recovery searches every input.
   */
  anchorOutid?: string;
  /**
   * The build generation that matched, when derived. `null` means the output
   * was built with the generation-less derivation of navio-sdk 0.4 and earlier.
   */
  generation?: number | null;
}

/**
 * A signature produced with an output's blinding key.
 */
export interface SignOutputResult {
  /** The signature, 192 hex characters (96 bytes). */
  signature: string;
  /**
   * The PUBLIC key the signature verifies against, 96 hex characters: `k * G`,
   * which is on chain as the output's `blsctData.ephemeralKey`.
   *
   * Deliberately not `blsctData.blindingKey` — that field is
   * `k * sk_destination` and no signature made with `k` verifies against it.
   */
  blindingKey: string;
}

/**
 * Result of a sent transaction
 */
export interface SendTransactionResult {
  /** Transaction ID (hex) */
  txId: string;
  /** Serialized transaction (hex) */
  rawTx: string;
  /** Fee paid in satoshis */
  fee: bigint;
  /** Inputs used */
  inputCount: number;
  /** Outputs created (including change) */
  outputCount: number;
}

export interface AggregateTransactionsResult {
  /** Transaction ID (hex) of the aggregated transaction */
  txId: string;
  /** Serialized aggregated transaction (hex) */
  rawTx: string;
  /** Total inputs in the aggregated transaction */
  inputCount: number;
  /** Total outputs in the aggregated transaction */
  outputCount: number;
}

export type WalletAssetKind = 'token' | 'nft';

/** A collection's on-chain info, as resolved for asset balances. */
interface CollectionInfo {
  metadata: TokenMetadata;
  totalSupply: bigint;
  kind: WalletAssetKind;
  /** For NFT collections: minted per-NFT metadata keyed by nft id (decimal string). */
  mintedNft: Record<string, TokenMetadata>;
}

/**
 * Current balance summary for a wallet-owned asset.
 */
export interface WalletAssetBalance {
  /** Asset token ID */
  tokenId: string;
  /** Asset type derived from token ID shape */
  kind: WalletAssetKind;
  /** Current unspent balance for this asset */
  balance: bigint;
  /** Number of unspent outputs contributing to the balance */
  outputCount: number;
  /** Collection token ID for NFTs, otherwise null */
  collectionTokenId: string | null;
  /** NFT sub-id for NFTs, otherwise null */
  nftId: bigint | null;
  /** Collection metadata, when known (local creation record or server token registry). */
  metadata?: TokenMetadata;
  /** Collection max total supply, when known. */
  totalSupply?: bigint;
  /** For NFTs: the metadata this specific NFT was minted with, when known. */
  nftMetadata?: TokenMetadata;
}

export interface CreateCollectionResult extends SendTransactionResult {
  /** Asset type for the created collection. */
  kind: WalletAssetKind;
  /** Collection token ID in navio-core/RPC byte order. */
  collectionTokenId: string;
  /** Derived collection token public key. */
  tokenPublicKey: string;
  /** Public on-chain token id (hash of the token public key) — the id explorers, `gettoken`, and balance methods report. */
  publicTokenId: string;
  /** Amount minted in the same transaction when `initialMint` was used. */
  mintedAmount?: bigint;
}

/**
 * A collection this wallet created, as reported by
 * {@link NavioClient.listCreatedCollections}.
 */
export interface CreatedCollectionInfo {
  /** Asset type of the collection. */
  kind: WalletAssetKind;
  /** Creation id — pass this to mintToken/mintNft. */
  collectionTokenId: string;
  /** Public on-chain token id (hash of the token public key) — matches getAssetBalances/getTokenBalances and the explorer. */
  publicTokenId: string;
  /** Derived collection token public key (hex). */
  tokenPublicKey: string;
  /** Metadata the collection was created with. */
  metadata: TokenMetadata;
  /** Maximum total supply recorded at creation. */
  totalSupply: bigint;
  /** Create-collection transaction id (known for locally recorded creations). */
  txId?: string;
  /** Unix timestamp (seconds) of the creation broadcast (locally recorded creations). */
  createdAt?: number;
  /**
   * Where the entry came from: `local` = recorded by this wallet database at
   * creation time; `chain` = re-derived from an owned token output via the
   * server's token registry (covers restored wallets).
   */
  source: 'local' | 'chain';
}

export interface MintAssetResult extends SendTransactionResult {
  /** Asset type for the minted output. */
  kind: WalletAssetKind;
  /** Collection token ID in navio-core/RPC byte order. */
  collectionTokenId: string;
  /** Token ID of the minted asset in navio-core/RPC byte order. */
  tokenId: string;
  /** Derived collection token public key. */
  tokenPublicKey: string;
  /** Public on-chain token id (hash of the token public key) — matches getAssetBalances/getTokenBalances. */
  publicTokenId: string;
}

function reverseHexBytes(hex: string): string {
  if (hex.length % 2 !== 0) {
    throw new Error('Hex string must have an even length');
  }

  const bytes = hex.match(/../g);
  if (!bytes) {
    return '';
  }
  return bytes.reverse().join('');
}

function normalizeHex(tokenIdHex: string): string {
  const normalized = tokenIdHex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(normalized)) {
    throw new Error('Token ID must be hexadecimal');
  }
  return normalized;
}

function normalizePublicTokenIdHex(tokenIdHex: string): string {
  const normalized = normalizeHex(tokenIdHex);
  if (normalized.length === TOKEN_HASH_HEX_LENGTH) {
    return normalized;
  }
  if (normalized.length !== TOKEN_ID_HEX_LENGTH) {
    throw new Error(`Invalid tokenId length: expected ${TOKEN_HASH_HEX_LENGTH} or ${TOKEN_ID_HEX_LENGTH} hex chars`);
  }
  const tokenHashHex = normalized.slice(0, TOKEN_HASH_HEX_LENGTH);
  const subidHex = normalized.slice(TOKEN_HASH_HEX_LENGTH);
  return subidHex === TOKEN_ID_NO_SUBID_HEX ? tokenHashHex : normalized;
}

function normalizeStoredTokenIdHex(tokenIdHex: string): string {
  const normalized = normalizeHex(tokenIdHex);
  if (normalized.length === TOKEN_ID_HEX_LENGTH) {
    return normalized;
  }
  if (normalized.length === 128) {
    return normalized.slice(0, TOKEN_ID_HEX_LENGTH);
  }
  throw new Error(`Invalid stored tokenId length: expected ${TOKEN_ID_HEX_LENGTH} or 128 hex chars`);
}

function publicToStoredTokenIdHex(tokenIdHex: string): string {
  const normalized = normalizePublicTokenIdHex(tokenIdHex);
  const fullTokenId = normalized.length === TOKEN_HASH_HEX_LENGTH
    ? normalized + TOKEN_ID_NO_SUBID_HEX
    : normalized;
  return reverseHexBytes(fullTokenId.slice(0, TOKEN_HASH_HEX_LENGTH)) + fullTokenId.slice(TOKEN_HASH_HEX_LENGTH);
}

function storedToPublicTokenIdHex(tokenIdHex: string): string {
  const normalized = normalizeStoredTokenIdHex(tokenIdHex);
  const tokenHashHex = reverseHexBytes(normalized.slice(0, TOKEN_HASH_HEX_LENGTH));
  const subidHex = normalized.slice(TOKEN_HASH_HEX_LENGTH);
  return subidHex === TOKEN_ID_NO_SUBID_HEX ? tokenHashHex : tokenHashHex + subidHex;
}

function normalizeTokenIdHex(tokenIdHex: string): string {
  return normalizePublicTokenIdHex(tokenIdHex);
}

function getTokenIdCandidates(tokenIdHex: string): string[] {
  const normalized = normalizeHex(tokenIdHex);
  if (normalized.length === TOKEN_HASH_HEX_LENGTH) {
    return [normalizePublicTokenIdHex(normalized)];
  }

  if (normalized.length !== TOKEN_ID_HEX_LENGTH) {
    throw new Error(`Invalid tokenId length: expected ${TOKEN_HASH_HEX_LENGTH} or ${TOKEN_ID_HEX_LENGTH} hex chars`);
  }

  const publicCandidate = normalizePublicTokenIdHex(normalized);
  const legacySerializedCandidate = storedToPublicTokenIdHex(normalized);
  return legacySerializedCandidate === publicCandidate
    ? [publicCandidate]
    : [publicCandidate, legacySerializedCandidate];
}

function toPublicTokenId(tokenIdHex: string | null): string | null {
  if (tokenIdHex === null) {
    return null;
  }

  const normalizedStoredTokenId = normalizeStoredTokenIdHex(tokenIdHex);
  if (normalizedStoredTokenId === DEFAULT_NAV_STORED_TOKEN_ID_HEX) {
    return null;
  }

  const publicTokenId = storedToPublicTokenIdHex(normalizedStoredTokenId);
  return publicTokenId === DEFAULT_NAV_TOKEN_HASH_HEX ? null : publicTokenId;
}

function encodeUint64LEHex(value: bigint): string {
  if (value < 0n || value > MAX_UINT64) {
    throw new Error(`NFT id must be between 0 and ${MAX_UINT64.toString()}`);
  }

  let remaining = value;
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += Number(remaining & 0xffn).toString(16).padStart(2, '0');
    remaining >>= 8n;
  }
  return hex;
}

function composeNftTokenId(collectionTokenIdHex: string, nftId: bigint | number): string {
  const collectionTokenId = normalizeTokenIdHex(collectionTokenIdHex);
  const normalizedNftId = typeof nftId === 'bigint' ? nftId : BigInt(nftId);
  const tokenHashHex = collectionTokenId.slice(0, TOKEN_HASH_HEX_LENGTH);
  return tokenHashHex + encodeUint64LEHex(normalizedNftId);
}

function describeTokenId(tokenIdHex: string): Pick<WalletAssetBalance, 'kind' | 'collectionTokenId' | 'nftId'> {
  const normalizedTokenId = normalizeTokenIdHex(tokenIdHex);
  if (normalizedTokenId.length === TOKEN_HASH_HEX_LENGTH) {
    return {
      kind: 'token',
      collectionTokenId: normalizedTokenId,
      nftId: null,
    };
  }

  const subidHex = normalizedTokenId.slice(TOKEN_ID_HEX_LENGTH - TOKEN_ID_SUBID_HEX_LENGTH);

  if (subidHex === TOKEN_ID_NO_SUBID_HEX) {
    return {
      kind: 'token',
      collectionTokenId: normalizedTokenId.slice(0, TOKEN_HASH_HEX_LENGTH),
      nftId: null,
    };
  }

  const nftIdBytes = Buffer.from(subidHex, 'hex');
  const nftId = nftIdBytes.reduceRight((acc, byte) => (acc << 8n) + BigInt(byte), 0n);

  return {
    kind: 'nft',
    collectionTokenId: normalizedTokenId.slice(0, TOKEN_HASH_HEX_LENGTH),
    nftId,
  };
}

function normalizeCollectionTokenHashHex(tokenIdHex: string): string {
  const normalizedTokenId = normalizeTokenIdHex(tokenIdHex);
  const tokenInfo = describeTokenId(normalizedTokenId);
  if (tokenInfo.kind !== 'token' || !tokenInfo.collectionTokenId) {
    throw new Error('collectionTokenId must reference a fungible collection token hash.');
  }
  return tokenInfo.collectionTokenId;
}

function normalizeTokenMetadata(metadata?: TokenMetadata): TokenMetadata {
  if (!metadata) {
    return {};
  }

  return Object.fromEntries(Object.entries(metadata).map(([key, value]) => {
    if (typeof value !== 'string') {
      throw new Error(`Metadata value for "${key}" must be a string.`);
    }
    return [key, value];
  }));
}

/**
 * Compute the public on-chain token id of a collection from its token public
 * key: navio-core `PublicKey::GetHash()` double-SHA256s the *serialized
 * vector* (compact-size length prefix + point bytes), and token ids display
 * in reversed byte order. This is the id explorers, `gettoken`, and wallet
 * outputs use — verified against live registry entries.
 */
function publicTokenIdFromPublicKeyHex(tokenPublicKeyHex: string): string {
  const keyBytes = Buffer.from(tokenPublicKeyHex, 'hex');
  if (keyBytes.length === 0 || keyBytes.length >= 0xfd) {
    throw new Error('Unexpected token public key length');
  }
  const prefixed = Buffer.concat([Buffer.from([keyBytes.length]), keyBytes]);
  return hash256Display(prefixed);
}

/**
 * Convert the metadata shape served by `gettoken`/`blockchain.token.get_token`
 * (an array of `{key, value}` entries, or already a plain object) back into
 * the SDK's TokenMetadata record.
 */
function tokenMetadataFromChainRecord(metadata: unknown): TokenMetadata {
  if (!metadata) {
    return {};
  }
  if (Array.isArray(metadata)) {
    return Object.fromEntries(
      metadata
        .filter((entry) => entry && typeof entry.key === 'string')
        .map((entry) => [entry.key, String(entry.value ?? '')])
    );
  }
  if (typeof metadata === 'object') {
    return normalizeTokenMetadata(metadata as TokenMetadata);
  }
  return {};
}

/**
 * Give the opaque `failed-to-execute-predicate` network rejection an
 * actionable explanation when it comes out of a mint.
 */
function augmentMintBroadcastError(err: unknown, collectionTokenId: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (!message.includes('failed-to-execute-predicate')) {
    return err instanceof Error ? err : new Error(message);
  }
  return new Error(
    `${message}\n` +
    `The network rejected the mint predicate for collection ${collectionTokenId.slice(0, 16)}…. Common causes: ` +
    '(1) the id passed is the on-chain/explorer token id instead of the creation id returned by ' +
    'createTokenCollection/createNftCollection — the SDK resolves this automatically when the connected server ' +
    'bridges blockchain.token.get_token, but this server does not; ' +
    '(2) the collection was created by a different wallet (the mint key derives from the creator\'s seed); ' +
    '(3) the mint type does not match the collection type (fungible amount into an NFT collection, or vice versa).'
  );
}

function toSafeInteger(value: bigint | number, fieldName: string): number {
  const bigintValue = typeof value === 'bigint' ? value : BigInt(value);

  if (bigintValue < 0n) {
    throw new Error(`${fieldName} must be non-negative`);
  }
  if (bigintValue > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error(`${fieldName} exceeds JavaScript's safe integer range`);
  }

  return Number(bigintValue);
}

function mapOutputToPublic(output: WalletOutput): WalletOutput {
  let tokenId = output.tokenId;
  try {
    tokenId = toPublicTokenId(output.tokenId);
  } catch {
    tokenId = output.tokenId;
  }

  return {
    ...output,
    tokenId,
  };
}

function resolveRequestedTokenId(tokenIdHex: string, outputs: readonly Pick<WalletOutput, 'tokenId'>[]): string {
  const candidates = getTokenIdCandidates(tokenIdHex);
  if (candidates.length === 1) {
    return candidates[0];
  }

  const matchedCandidates = candidates.filter((candidate) =>
    outputs.some((output) => output.tokenId === candidate)
  );

  return matchedCandidates.length === 1 ? matchedCandidates[0] : candidates[0];
}

/**
 * Backend type for NavioClient
 */
export type BackendType = 'electrum' | 'p2p';

/**
 * P2P connection options for NavioClient
 */
export interface P2POptions extends P2PConnectionOptions {
  /** Maximum headers to fetch per request */
  maxHeadersPerRequest?: number;
}

/**
 * Configuration for NavioClient
 */
export interface NavioClientConfig {
  /** Path to wallet database file */
  walletDbPath: string;

  /**
   * Database adapter type to use for wallet storage.
   * - 'indexeddb' / 'browser': Native IndexedDB (used automatically in browsers)
   * - 'better-sqlite3': Node.js native SQLite (use ':memory:' path for testing)
   * 
   * If not specified, auto-detected: IndexedDB in browsers, better-sqlite3 in Node.js.
   */
  databaseAdapter?: DatabaseAdapterType;

  /**
   * Backend type to use for synchronization
   * - 'electrum': Connect to an Electrum server (recommended for wallets)
   * - 'p2p': Connect directly to a Navio full node
   * @default 'electrum'
   */
  backend?: BackendType;

  /**
   * Electrum server connection options
   * Required when backend is 'electrum'
   */
  electrum?: ElectrumOptions;

  /**
   * P2P connection options
   * Required when backend is 'p2p'
   */
  p2p?: P2POptions;

  /** Create wallet if it doesn't exist (default: false) */
  createWalletIfNotExists?: boolean;

  /**
   * Derive output blinding keys deterministically from the wallet seed so they
   * can be recovered later (default: true).
   *
   * This is what makes `recoverBlindingKey` and `signOutput` work, including
   * after restoring the wallet from its mnemonic alone. Set to false to go
   * back to a fresh random scalar per output, which is unrecoverable.
   * Individual sends can override this with `randomBlindingKeys`.
   */
  deterministicBlindingKeys?: boolean;

  /**
   * The chain's minimum stake in satoshis, for a chain whose minimum differs
   * from the network default (navio-core's blsctregtest, which uses the
   * regtest address prefix). See {@link NavioClient.getMinStakeAmount}.
   */
  minStakeAmount?: bigint;

  /** Restore wallet from seed (hex string) */
  restoreFromSeed?: string;

  /**
   * Restore wallet from mnemonic phrase: 24 BIP39 words, or 26 words for a
   * Navio birthday mnemonic whose two extra words encode the wallet creation
   * time (the scan then starts at that week instead of from genesis).
   *
   * The wallet is the one navio-core and navio-electrum restore from the same
   * phrase. A wallet created by navio-sdk 0.4.0 or earlier needs
   * `mnemonicDerivation: 'legacy'`, unless the database already holds it.
   *
   * When the database already holds the wallet this phrase restores (with
   * either derivation), it is kept with its derivation, passphrase, outputs
   * and sync state, so passing the phrase on every start is safe. An
   * encrypted wallet stays encrypted and loads locked: call
   * `getKeyManager().unlock(password)` before spending. When it
   * holds a wallet the phrase does not restore, `initialize()` throws unless
   * the stored plaintext phrase shows it is a different wallet or
   * `replaceExistingWallet` is set. See {@link RestoreMnemonicOptions}.
   */
  restoreFromMnemonic?: string;

  /**
   * How `restoreFromMnemonic` derives the wallet's keys (default `'core'`).
   * Set `'legacy'` to restore a wallet created by navio-sdk 0.4.0 or
   * earlier. A wallet already in the database keeps the derivation it was
   * stored with. See {@link MnemonicDerivation}.
   */
  mnemonicDerivation?: MnemonicDerivation;

  /**
   * Let `restoreFromMnemonic` replace a stored wallet the phrase does not
   * restore, deleting its outputs and sync state (default false).
   */
  replaceExistingWallet?: boolean;

  /**
   * BIP39 passphrase for `restoreFromMnemonic`, or for the wallet
   * `createWalletIfNotExists` creates (which must use an ASCII passphrase).
   * `'core'` derivation only. The wallet stores it with its mnemonic, so it
   * is not needed again on reload.
   */
  mnemonicPassphrase?: string;

  /**
   * Restore a watch-only wallet from a BLSCT audit key.
   * Format matches navio-core getblsctauditkey / IMPORT_VIEW_KEY:
   * 32-byte private view key || 48-byte public spending key.
   */
  restoreFromAuditKey?: string;

  /**
   * Block height to start scanning from when restoring a wallet from seed, mnemonic, or audit key.
   * This is the height when the wallet was originally created.
   * Setting this avoids scanning blocks before the wallet existed.
   *
   * Note: This option is only used when a restore input is provided.
   * For newly created wallets, the creation height is automatically set
   * to the current chain tip minus a safety margin (100 blocks).
   *
   * @default 0 (scan from genesis when restoring)
   */
  restoreFromHeight?: number;

  /**
   * Override the creation height for newly created wallets.
   * By default, new wallets use `chainTip - 100` to avoid scanning old blocks.
   * Set this to 0 to sync from genesis (useful for testing).
   *
   * Note: This is only used when `createWalletIfNotExists` is true and
   * no wallet exists. It does NOT override `restoreFromHeight` when
   * restoring from seed.
   */
  creationHeight?: number;

  /**
   * Network to use for address encoding/decoding and cryptographic operations.
   * This configures the navio-blsct library to use the correct chain parameters.
   *
   * @default 'mainnet'
   */
  network?: NetworkType;
}

/**
 * Navio SDK Client
 * Main client for wallet operations and blockchain synchronization.
 *
 * Supports two backend types:
 * - Electrum: Connect to an Electrum server (recommended for light wallets)
 * - P2P: Connect directly to a Navio full node (for advanced use cases)
 *
 * @example
 * // Using Electrum backend (recommended)
 * const client = new NavioClient({
 *   walletDbPath: './wallet.db',
 *   backend: 'electrum',
 *   electrum: { host: 'electrum.example.com', port: 50001, ssl: true }
 * });
 *
 * @example
 * // Using P2P backend
 * const client = new NavioClient({
 *   walletDbPath: './wallet.db',
 *   backend: 'p2p',
 *   p2p: { host: '127.0.0.1', port: 48470, network: 'mainnet' }
 * });
 *
 * @category Client
 */
export class NavioClient {
  private walletDB: IWalletDB | null = null;
  private syncProvider: SyncProvider;
  private syncManager: TransactionKeysSync | null = null;
  private keyManager: KeyManager | null = null;
  private config: NavioClientConfig;
  private initialized = false;
  /** Reasons already warned about by warnRandomBlindingFallbackOnce. */
  private readonly randomBlindingFallbackWarnings = new Set<string>();

  // Legacy: keep electrumClient reference for backwards compatibility
  private electrumClient: ElectrumClient | null = null;

  /**
   * Cache of collection info keyed by public token id, backed by the wallet
   * database so it survives restarts. Fungible collection info is immutable
   * once created, so it never expires. `null` marks a lookup the server
   * refused (unknown token, or a server without the get_token bridge) so it
   * is not retried every call; a lookup that got no answer is not cached.
   */
  private tokenRegistryCache = new Map<string, {
    info: CollectionInfo | null;
    /** When the info was fetched; NFT info and misses expire after a TTL. */
    at: number;
  }>();

  /** Token-registry lookups in flight, shared by concurrent balance calls. */
  private tokenRegistryLookups = new Map<string, Promise<CollectionInfo | null>>();

  /**
   * How long a refused token-registry lookup, or an NFT collection's minted
   * list, is used before asking the server again.
   */
  private static readonly TOKEN_REGISTRY_MISS_TTL_MS = 5 * 60 * 1000;

  // Background sync state
  private backgroundSyncTimer: ReturnType<typeof setInterval> | null = null;
  private backgroundSyncOptions: BackgroundSyncOptions | null = null;
  private isBackgroundSyncing = false;
  private isSyncInProgress = false;
  private lastKnownBalance: bigint = 0n;

  // Block header subscription callback (for unsubscribe)
  private blockHeaderCallback: ((header: { height: number; hex: string }) => void) | null = null;
  private usingSubscriptions = false;

  /** Tail of the spend queue; see {@link withSpendLock}. */
  private spendLockTail: Promise<void> = Promise.resolve();

  /**
   * Create a new NavioClient instance
   * @param config - Client configuration
   */
  constructor(config: NavioClientConfig) {
    // Handle legacy config (just electrum, no backend specified)
    if ('electrum' in config && !('backend' in config)) {
      this.config = {
        ...config,
        backend: 'electrum',
      };
    } else {
      this.config = config as NavioClientConfig;
    }

    // Default to electrum if no backend specified
    this.config.backend = this.config.backend || 'electrum';

    // Default to mainnet if no network specified
    this.config.network = this.config.network || 'mainnet';

    // Configure navio-blsct for the correct network
    NavioClient.configureNetwork(this.config.network);

    // Validate config
    if (this.config.backend === 'electrum' && !this.config.electrum) {
      throw new Error('Electrum options required when backend is "electrum"');
    }
    if (this.config.backend === 'p2p' && !this.config.p2p) {
      throw new Error('P2P options required when backend is "p2p"');
    }
    const restoreSources = [
      this.config.restoreFromSeed,
      this.config.restoreFromMnemonic,
      this.config.restoreFromAuditKey,
    ].filter((value) => value !== undefined);
    if (restoreSources.length > 1) {
      throw new Error('Specify only one of restoreFromSeed, restoreFromMnemonic, or restoreFromAuditKey');
    }

    // Create sync provider based on backend type
    if (this.config.backend === 'p2p') {
      // The P2P network (magic bytes / default port) follows the client's
      // network unless the p2p options name one explicitly. Signet has no
      // fixed P2P magic in the SDK, so it must be given explicitly.
      const p2pNetwork = this.config.network === 'signet' ? undefined : this.config.network;
      this.syncProvider = new P2PSyncProvider({
        ...(p2pNetwork ? { network: p2pNetwork } : {}),
        ...this.config.p2p!,
      });
    } else {
      // Electrum backend
      this.electrumClient = new ElectrumClient(this.config.electrum!);
      this.syncProvider = new ElectrumSyncProvider(this.config.electrum!);
    }

    // Note: WalletDB and SyncManager are created in initialize() since open() is async
  }

  /**
   * Parse the walletDbPath and determine adapter options
   */
  private getWalletDbOptions(): { path: string; options: WalletDBOptions } {
    const path = this.config.walletDbPath;
    const options: WalletDBOptions = {};

    // Use explicit adapter type if specified
    if (this.config.databaseAdapter) {
      options.type = this.config.databaseAdapter;
    }

    return { path, options };
  }

  /**
   * Configure the navio-blsct library for the specified network
   */
  private static configureNetwork(network: NetworkType): void {
    const chainMap: Record<NetworkType, BlsctChain> = {
      mainnet: BlsctChain.Mainnet,
      testnet: BlsctChain.Testnet,
      signet: BlsctChain.Signet,
      regtest: BlsctChain.Regtest,
    };

    setChain(chainMap[network]);
  }

  /**
   * Get the current network configuration
   */
  getNetwork(): NetworkType {
    return this.config.network || 'mainnet';
  }

  /**
   * Safety margin (in blocks) when setting creation height for new wallets.
   * This ensures we don't miss any transactions that might be in recent blocks.
   */
  private static readonly CREATION_HEIGHT_MARGIN = 100;

  /**
   * Initialize the client
   * Loads or creates wallet, connects to backend, and initializes sync manager
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    // Create and open WalletDB
    // Browser environments use IndexedDB (no WASM needed).
    // Node.js environments use the SQL adapter (better-sqlite3).
    const adapterType = this.config.databaseAdapter;
    const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
    const useIndexedDB = adapterType === 'indexeddb'
      || adapterType === 'browser'
      || (!adapterType && isBrowser);

    if (useIndexedDB) {
      const { IndexedDBWalletDB } = await import('./adapters/indexeddb-wallet-db');
      this.walletDB = new IndexedDBWalletDB();
      await this.walletDB.open(this.config.walletDbPath);
    } else {
      const { path, options } = this.getWalletDbOptions();
      this.walletDB = new WalletDB(options);
      await this.walletDB.open(path);
    }

    // Create sync manager now that WalletDB is ready
    this.syncManager = new TransactionKeysSync(this.walletDB, this.syncProvider);

    // Load or create wallet
    if (this.config.restoreFromSeed) {
      // Restore from seed with user-provided height (or 0 to scan from genesis)
      this.keyManager = await this.walletDB.restoreWallet(
        this.config.restoreFromSeed,
        this.config.restoreFromHeight
      );

      // Set KeyManager for sync manager (enables output detection)
      this.syncManager.setKeyManager(this.keyManager);

      // Connect to backend
      await this.syncProvider.connect();
    } else if (this.config.restoreFromMnemonic) {
      // Restore from mnemonic. A 26-word Navio birthday mnemonic carries the
      // wallet creation time; when no explicit height is given, start
      // scanning a day before the first block at that time (found from the
      // chain's headers) instead of from genesis.
      let restoreHeight = this.config.restoreFromHeight;
      if (restoreHeight === undefined) {
        let birthday: number | null = null;
        try {
          birthday = parseBirthdayMnemonic(this.config.restoreFromMnemonic).birthday;
        } catch {
          // invalid phrases surface from restoreWalletFromMnemonic below
        }
        if (birthday !== null) {
          await this.syncProvider.connect();
          restoreHeight = await findHeightForTimestamp(
            this.syncProvider,
            this.config.network ?? 'mainnet',
            birthday
          );
        }
      }
      this.keyManager = await this.walletDB.restoreWalletFromMnemonic(
        this.config.restoreFromMnemonic,
        restoreHeight,
        {
          derivation: this.config.mnemonicDerivation,
          passphrase: this.config.mnemonicPassphrase,
          replaceExisting: this.config.replaceExistingWallet,
        }
      );

      // Set KeyManager for sync manager (enables output detection)
      this.syncManager.setKeyManager(this.keyManager);

      // Connect to backend
      await this.syncProvider.connect();
    } else if (this.config.restoreFromAuditKey) {
      // Restore watch-only wallet from audit key with user-provided height (or 0 to scan from genesis)
      this.keyManager = await this.walletDB.restoreWalletFromAuditKey(
        this.config.restoreFromAuditKey,
        this.config.restoreFromHeight
      );

      // Set KeyManager for sync manager (enables output detection)
      this.syncManager.setKeyManager(this.keyManager);

      // Connect to backend
      await this.syncProvider.connect();
    } else {
      // Try to load existing wallet
      let walletLoaded = false;
      try {
        this.keyManager = await this.walletDB.loadWallet();
        walletLoaded = true;
      } catch {
        // Wallet doesn't exist in the database
      }

      if (walletLoaded) {
        this.syncManager.setKeyManager(this.keyManager!);
        await this.syncProvider.connect();
      } else if (this.config.createWalletIfNotExists) {
        // Determine creation height
        let creationHeight: number;

        if (this.config.creationHeight !== undefined) {
          creationHeight = this.config.creationHeight;
        } else {
          await this.syncProvider.connect();
          const chainTip = await this.syncProvider.getChainTipHeight();
          creationHeight = Math.max(0, chainTip - NavioClient.CREATION_HEIGHT_MARGIN);
        }

        this.keyManager = await this.walletDB.createWallet(creationHeight, {
          passphrase: this.config.mnemonicPassphrase,
        });
        this.syncManager.setKeyManager(this.keyManager);

        // Connect to backend (an explicit creationHeight skipped the
        // connect above; every other initialize path ends connected)
        if (!this.syncProvider.isConnected()) {
          await this.syncProvider.connect();
        }
      } else {
        throw new Error(
          `Wallet not found at ${this.config.walletDbPath}. ` +
            `Set createWalletIfNotExists: true to create a new wallet.`
        );
      }
    }

    // Initialize sync manager
    await this.syncManager.initialize();

    this.initialized = true;
  }

  /**
   * Get the backend type being used
   */
  getBackendType(): BackendType {
    return this.config.backend || 'electrum';
  }

  /**
   * Get the sync provider
   */
  getSyncProvider(): SyncProvider {
    return this.syncProvider;
  }

  /**
   * Get the KeyManager instance
   * @returns KeyManager instance
   */
  getKeyManager(): KeyManager {
    if (!this.keyManager) {
      throw new Error('Client not initialized. Call initialize() first.');
    }
    return this.keyManager;
  }

  /**
   * Export the BLSCT audit key as hex.
   * Format matches navio-core getblsctauditkey / IMPORT_VIEW_KEY payload:
   *   32-byte private view key || 48-byte public spending key
   */
  getAuditKeyHex(): string {
    return this.getKeyManager().getAuditKeyHex();
  }

  /**
   * Backward-compatible alias for the audit key export.
   * @deprecated Use getAuditKeyHex()
   */
  getWalletViewKeyHex(): string {
    return this.getAuditKeyHex();
  }

  /**
   * Get the WalletDB instance
   * @returns WalletDB instance (WalletDB or IndexedDBWalletDB)
   */
  getWalletDB(): IWalletDB {
    if (!this.walletDB) {
      throw new Error('Client not initialized. Call initialize() first.');
    }
    return this.walletDB;
  }

  /**
   * Get the ElectrumClient instance (only available when using electrum backend)
   * @returns ElectrumClient instance or null if using P2P backend
   * @deprecated Use getSyncProvider() instead for backend-agnostic code
   */
  getElectrumClient(): ElectrumClient | null {
    return this.electrumClient;
  }

  /**
   * Get the TransactionKeysSync instance
   * @returns TransactionKeysSync instance
   */
  getSyncManager(): TransactionKeysSync {
    if (!this.syncManager) {
      throw new Error('Client not initialized. Call initialize() first.');
    }
    return this.syncManager;
  }

  /**
   * Synchronize transaction keys from the backend.
   * 
   * By default, syncs once to the current chain tip and returns.
   * Use `startBackgroundSync()` to enable continuous synchronization.
   * 
   * @param options - Sync options
   * @returns Number of transaction keys synced
   */
  async sync(options?: SyncOptions): Promise<number> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.syncManager) {
      throw new Error('Client not initialized');
    }
    return this.syncManager.sync(options || {});
  }

  // ============================================================
  // Background Sync Methods
  // ============================================================

  /**
   * Start continuous background synchronization.
   * 
   * The client will poll for new blocks and automatically sync new transactions.
   * Callbacks are invoked for new blocks, transactions, and balance changes.
   * 
   * @param options - Background sync options
   * 
   * @example
   * ```typescript
   * await client.startBackgroundSync({
   *   pollInterval: 10000, // Check every 10 seconds
   *   onNewBlock: (height) => console.log(`New block: ${height}`),
   *   onBalanceChange: (newBal, oldBal) => {
   *     console.log(`Balance changed: ${Number(oldBal)/1e8} -> ${Number(newBal)/1e8} NAV`);
   *   },
   *   onError: (err) => console.error('Sync error:', err),
   * });
   * ```
   */
  async startBackgroundSync(options: BackgroundSyncOptions = {}): Promise<void> {
    if (this.isBackgroundSyncing) {
      return; // Already running
    }

    if (!this.initialized) {
      await this.initialize();
    }

    this.backgroundSyncOptions = {
      pollInterval: options.pollInterval ?? 10000,
      ...options,
    };
    this.isBackgroundSyncing = true;

    // Get initial balance
    this.lastKnownBalance = await this.getBalance();

    // Perform initial sync to tip
    await this.performBackgroundSync();

    // Try to use subscriptions if available (Electrum backend supports this)
    if (this.syncProvider.subscribeBlockHeaders) {
      try {
        // Create callback for block notifications
        this.blockHeaderCallback = async (_header: { height: number; hex: string }) => {
          // New block received - trigger sync
          await this.performBackgroundSync();
        };

        // Subscribe to block headers
        await this.syncProvider.subscribeBlockHeaders(this.blockHeaderCallback);
        this.usingSubscriptions = true;

        // Still use polling as backup, but with longer interval when using subscriptions
        // This handles cases where subscription notifications might be missed
        const backupInterval = Math.max(this.backgroundSyncOptions.pollInterval! * 3, 30000);
        this.backgroundSyncTimer = setInterval(async () => {
          await this.performBackgroundSync();
        }, backupInterval);

        return;
      } catch (error) {
        // Subscription failed, fall back to polling
        console.warn('Block header subscription failed, falling back to polling:', error);
        this.usingSubscriptions = false;
        this.blockHeaderCallback = null;
      }
    }

    // Polling-based sync (for P2P backend or when subscriptions fail)
    this.backgroundSyncTimer = setInterval(async () => {
      await this.performBackgroundSync();
    }, this.backgroundSyncOptions.pollInterval!);
  }

  /**
   * Stop background synchronization.
   */
  stopBackgroundSync(): void {
    // Stop polling timer
    if (this.backgroundSyncTimer) {
      clearInterval(this.backgroundSyncTimer);
      this.backgroundSyncTimer = null;
    }

    // Unsubscribe from block headers if using subscriptions
    if (this.usingSubscriptions && this.blockHeaderCallback && this.syncProvider.unsubscribeBlockHeaders) {
      this.syncProvider.unsubscribeBlockHeaders(this.blockHeaderCallback);
    }

    this.blockHeaderCallback = null;
    this.usingSubscriptions = false;
    this.isBackgroundSyncing = false;
    this.backgroundSyncOptions = null;
  }

  /**
   * Check if background sync is running.
   * @returns True if background sync is active
   */
  isBackgroundSyncActive(): boolean {
    return this.isBackgroundSyncing;
  }

  /**
   * Check if background sync is using real-time subscriptions.
   * When true, the client receives instant notifications on new blocks.
   * When false, the client uses polling at the configured interval.
   * @returns True if using subscriptions
   */
  isUsingSubscriptions(): boolean {
    return this.usingSubscriptions;
  }

  /**
   * Perform a single background sync cycle.
   * Called by the polling timer.
   */
  private async performBackgroundSync(): Promise<void> {
    if (this.isSyncInProgress) {
      return; // Skip if sync already in progress
    }

    this.isSyncInProgress = true;
    const opts = this.backgroundSyncOptions;

    try {
      // Check if we need to sync
      const needsSync = await this.isSyncNeeded();
      const chainTip = await this.syncProvider.getChainTipHeight();
      const lastSynced = this.getLastSyncedHeight();

      if (!needsSync) {
        // Fire onProgress once so callers know the current state
        if (opts?.onProgress) {
          opts.onProgress(lastSynced, chainTip, 0, 0, false);
        }
        this.isSyncInProgress = false;
        return;
      }

      // Sync to tip
      if (!this.syncManager) {
        throw new Error('Client not initialized');
      }
      await this.syncManager.sync({
        onProgress: opts?.onProgress,
        saveInterval: opts?.saveInterval,
        verifyHashes: opts?.verifyHashes,
        keepTxKeys: opts?.keepTxKeys,
        blockHashRetention: opts?.blockHashRetention,
        pendingSpendTimeoutMs: opts?.pendingSpendTimeoutMs,
        stopOnReorg: false,
      });

      // Notify of new block(s) if we synced past our last known height
      if (opts?.onNewBlock && chainTip > lastSynced) {
        // Get the block hash for the tip
        try {
          const headerHex = await this.syncProvider.getBlockHeader(chainTip);
          const hash = this.hashBlockHeader(headerHex);
          opts.onNewBlock(chainTip, hash);
        } catch {
          opts.onNewBlock(chainTip, '');
        }
      }

      // Check for balance change
      if (opts?.onBalanceChange) {
        const newBalance = await this.getBalance();
        if (newBalance !== this.lastKnownBalance) {
          opts.onBalanceChange(newBalance, this.lastKnownBalance);
          this.lastKnownBalance = newBalance;
        }
      }

    } catch (error) {
      if (opts?.onError) {
        opts.onError(error as Error);
      }
    } finally {
      this.isSyncInProgress = false;
    }
  }

  /**
   * Check if synchronization is needed
   * @returns True if sync is needed
   */
  async isSyncNeeded(): Promise<boolean> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.syncManager) {
      throw new Error('Client not initialized');
    }
    return this.syncManager.isSyncNeeded();
  }

  /**
   * Get last synced block height
   * @returns Last synced height, or -1 if never synced
   */
  getLastSyncedHeight(): number {
    if (!this.syncManager) {
      return -1;
    }
    return this.syncManager.getLastSyncedHeight();
  }

  /**
   * Backend chain tip as last observed by {@link refreshBackendTipHint}, or -1.
   * Lets {@link wantsTranscriptV2} pick the right proof transcript even when
   * the wallet has not caught up to the activation height yet (or has not
   * synced at all in this session).
   */
  private backendTipHeightHint = -1;

  /**
   * Whether outputs built now must use the BLSCT range-proof v2 transcript,
   * i.e. the next block is at or above this network's activation height. Below
   * the gate (and on nets where it is dormant) this is false and we keep
   * emitting v1 outputs, which stay valid before activation.
   *
   * The decision uses the higher of the wallet's synced height and the
   * backend tip seen in {@link ensureSpendReady}: a spend from a wallet that
   * lags behind the tip is still validated against the tip.
   */
  private wantsTranscriptV2(): boolean {
    const nextHeight = Math.max(this.getLastSyncedHeight(), this.backendTipHeightHint) + 1;
    return nextHeight >= NETWORK_BLSCT_PROOF_V2_HEIGHT[this.getNetwork()];
  }

  /**
   * Best-effort refresh of {@link backendTipHeightHint} from the connected
   * backend. Failures are swallowed: the synced height remains the fallback.
   */
  private async refreshBackendTipHint(): Promise<void> {
    if (!this.syncProvider || typeof this.syncProvider.getChainTipHeight !== 'function') {
      return;
    }
    try {
      const tip = await this.syncProvider.getChainTipHeight();
      if (Number.isFinite(tip) && tip > this.backendTipHeightHint) {
        this.backendTipHeightHint = tip;
      }
    } catch {
      // Backend/transport errors must not add a failure mode to spending.
    }
  }

  /**
   * Wrap a freshly built TxOut as an UnsignedOutput, requesting the v2
   * range-proof transcript when the chain is at/after the activation gate. Any
   * v2 output makes the assembled transaction carry BLSCT_PROOF_V2_MARKER, so
   * every normal output is routed through here.
   */
  private toUnsignedOutput(
    txOut: InstanceType<typeof TxOut>,
  ): InstanceType<typeof UnsignedOutput> {
    if (this.wantsTranscriptV2()) {
      txOut.setTranscriptV2(true);
    }
    return UnsignedOutput.fromTxOut(txOut);
  }

  /**
   * Get sync state
   * @returns Current sync state
   */
  getSyncState() {
    if (!this.syncManager) {
      return null;
    }
    return this.syncManager.getSyncState();
  }

  /**
   * Get the wallet creation height (block height to start scanning from)
   * @returns Creation height or 0 if not set
   */
  async getCreationHeight(): Promise<number> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    return this.walletDB.getCreationHeight();
  }

  /**
   * Set the wallet creation height
   * @param height - Block height when wallet was created
   */
  async setCreationHeight(height: number): Promise<void> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    await this.walletDB.setCreationHeight(height);
  }

  /**
   * Get wallet metadata
   * @returns Wallet metadata or null if not available
   */
  async getWalletMetadata(): Promise<{
    creationHeight: number;
    creationTime: number;
    restoredFromSeed: boolean;
    version: number;
  } | null> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    return this.walletDB.getWalletMetadata();
  }

  /**
   * Get chain tip from the backend
   * @returns Current chain tip height and hash
   */
  async getChainTip(): Promise<{ height: number; hash: string }> {
    if (!this.initialized) {
      await this.initialize();
    }

    const height = await this.syncProvider.getChainTipHeight();

    // For P2P provider, we can get the chain tip directly if available
    if (this.config.backend === 'p2p') {
      const p2pProvider = this.syncProvider as any;
      if (typeof p2pProvider.getChainTip === 'function') {
        return p2pProvider.getChainTip();
      }
    }

    // Fallback: try to get header at tip height
    try {
      const headerHex = await this.syncProvider.getBlockHeader(height);
      const hash = this.hashBlockHeader(headerHex);
      return { height, hash };
    } catch {
      // If we can't get the header, return height with empty hash
      return { height, hash: '' };
    }
  }

  /**
   * Disconnect from backend and close database
   */
  async disconnect(): Promise<void> {
    // Stop background sync if running
    this.stopBackgroundSync();

    if (this.syncProvider) {
      this.syncProvider.disconnect();
    }
    if (this.walletDB) {
      await this.walletDB.close();
    }
    this.initialized = false;
  }

  /**
   * Get the current configuration
   */
  getConfig(): NavioClientConfig {
    return { ...this.config };
  }

  /**
   * Check if client is connected to the backend
   */
  isConnected(): boolean {
    return this.syncProvider?.isConnected() ?? false;
  }

  /**
   * Hash a block header to get block hash
   */
  private hashBlockHeader(headerHex: string): string {
    return hash256Display(Buffer.from(headerHex, 'hex'));
  }

  // ============================================================
  // Wallet Balance & Output Methods
  // ============================================================

  /**
   * Get wallet balance in satoshis
   * @param tokenId - Optional token ID to filter by (null for NAV)
   * @returns Balance in satoshis as bigint
   */
  async getBalance(tokenId: string | null = null): Promise<bigint> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    if (tokenId !== null) {
      const outputs = await this.getAllOutputs();
      const resolvedTokenId = resolveRequestedTokenId(tokenId, outputs);
      return outputs.reduce((total, output) => {
        if (output.isSpent || output.tokenId !== resolvedTokenId) {
          return total;
        }
        return total + output.amount;
      }, 0n);
    }
    return this.walletDB.getBalance(tokenId);
  }

  /**
   * Get wallet balance in NAV (with decimals)
   * @param tokenId - Optional token ID to filter by (null for NAV)
   * @returns Balance as a number with 8 decimal places
   */
  async getBalanceNav(tokenId: string | null = null): Promise<number> {
    const balanceSatoshis = await this.getBalance(tokenId);
    return Number(balanceSatoshis) / 1e8;
  }

  /**
   * Get the current balance for a specific token or NFT.
   * @param tokenId - Asset token ID
   * @returns Balance in raw on-chain units
   */
  async getTokenBalance(tokenId: string): Promise<bigint> {
    return this.getBalance(tokenId);
  }

  /**
   * Get unspent outputs for a specific token or NFT.
   * @param tokenId - Asset token ID
   * @returns Matching unspent outputs
   */
  async getTokenOutputs(tokenId: string): Promise<WalletOutput[]> {
    return this.getUnspentOutputs(tokenId);
  }

  /**
   * Get current balances for all non-NAV assets owned by the wallet.
   * Aggregates unspent outputs by token ID.
   *
   * Each entry carries the collection `metadata` and `totalSupply` when they
   * can be resolved — from this wallet's own creation records, or from the
   * server's token registry (`blockchain.token.get_token`), cached for the
   * client's lifetime since collection info is immutable. Pass
   * `{ includeMetadata: false }` to skip resolution.
   */
  async getAssetBalances(options: { includeMetadata?: boolean } = {}): Promise<WalletAssetBalance[]> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }

    const outputs = await this.getAllOutputs();
    const balances = new Map<string, WalletAssetBalance>();

    for (const output of outputs) {
      if (output.isSpent || output.tokenId === null) {
        continue;
      }

      const current = balances.get(output.tokenId);
      if (current) {
        current.balance += output.amount;
        current.outputCount += 1;
        continue;
      }

      let tokenInfo: Pick<WalletAssetBalance, 'kind' | 'collectionTokenId' | 'nftId'>;
      try {
        tokenInfo = describeTokenId(output.tokenId);
      } catch {
        // Skip malformed token IDs from older sync data instead of failing the whole asset view.
        continue;
      }
      balances.set(output.tokenId, {
        tokenId: output.tokenId,
        balance: output.amount,
        outputCount: 1,
        ...tokenInfo,
      });
    }

    const assets = [...balances.values()].sort((a, b) => a.tokenId.localeCompare(b.tokenId));

    if (options.includeMetadata ?? true) {
      // One lookup per collection, all at once: an NFT collection's items
      // share it, and each lookup may wait on the server.
      const collectionIds = [...new Set(
        assets.map((asset) => asset.collectionTokenId).filter((id): id is string => id !== null),
      )];
      const infos = new Map(await Promise.all(collectionIds.map(async (id) => {
        try {
          return [id, await this.resolveCollectionInfoByPublicId(id)] as const;
        } catch {
          // Metadata resolution is best-effort; balances stay authoritative.
          return [id, null] as const;
        }
      })));
      for (const asset of assets) {
        const info = asset.collectionTokenId === null ? null : infos.get(asset.collectionTokenId);
        if (!info) {
          continue;
        }
        asset.metadata = info.metadata;
        asset.totalSupply = info.totalSupply;
        if (asset.kind === 'nft' && asset.nftId !== null) {
          const nftMetadata = info.mintedNft[asset.nftId.toString()];
          if (nftMetadata) {
            asset.nftMetadata = nftMetadata;
          }
        }
      }
    }

    return assets;
  }

  /**
   * Resolve collection metadata/supply by public token id. Known info comes
   * first, from memory or the wallet database, so it shows as soon as the
   * wallet opens; then this wallet's own creation records; then the server's
   * token registry. Stale NFT info is returned at once and refreshed in the
   * background, since an NFT collection only gains minted entries.
   */
  private async resolveCollectionInfoByPublicId(publicTokenId: string): Promise<CollectionInfo | null> {
    const known = await this.knownCollectionInfo(publicTokenId);
    if (known !== undefined) {
      const fresh = Date.now() - known.at < NavioClient.TOKEN_REGISTRY_MISS_TTL_MS;
      if (known.info?.kind === 'token' || fresh) {
        return known.info;
      }
      if (known.info !== null) {
        void this.lookUpCollectionInfo(publicTokenId, known.info);
        return known.info;
      }
    }

    // Registry lookup still runs for NFT collections to pick up minted
    // per-NFT metadata, which local records do not carry.
    const localInfo = await this.createdCollectionInfo(publicTokenId);
    if (localInfo && localInfo.kind === 'token') {
      this.tokenRegistryCache.set(publicTokenId, { info: localInfo, at: Date.now() });
      return localInfo;
    }
    return this.lookUpCollectionInfo(publicTokenId, localInfo);
  }

  /** Collection info held in memory, else in the wallet database. */
  private async knownCollectionInfo(
    publicTokenId: string,
  ): Promise<{ info: CollectionInfo | null; at: number } | undefined> {
    const cached = this.tokenRegistryCache.get(publicTokenId);
    if (cached !== undefined || !this.walletDB) {
      return cached;
    }
    let entry: TokenRegistryEntry | null;
    try {
      entry = await this.walletDB.getTokenRegistryEntry(publicTokenId);
    } catch (error) {
      console.warn(`[NavioClient] Could not read stored info for token ${publicTokenId.slice(0, 16)}…:`, error);
      return undefined;
    }
    if (entry === null) {
      return undefined;
    }
    const stored = {
      info: {
        metadata: entry.metadata,
        totalSupply: entry.totalSupply,
        kind: entry.kind,
        mintedNft: entry.mintedNft,
      },
      at: entry.fetchedAt,
    };
    this.tokenRegistryCache.set(publicTokenId, stored);
    return stored;
  }

  /** Collection info from this wallet's own creation records, if it made it. */
  private async createdCollectionInfo(publicTokenId: string): Promise<CollectionInfo | null> {
    if (!this.walletDB) {
      return null;
    }
    try {
      for (const record of await this.walletDB.getCreatedCollections()) {
        if (publicTokenIdFromPublicKeyHex(record.tokenPublicKey) === publicTokenId) {
          return {
            metadata: record.metadata,
            totalSupply: BigInt(record.totalSupply),
            kind: record.kind,
            mintedNft: {},
          };
        }
      }
    } catch {
      // Fall through to the registry lookup.
    }
    return null;
  }

  /**
   * Ask the server's token registry, once at a time per collection: callers
   * arriving while a lookup is in flight share it. Resolves to `fallback`
   * when the registry has nothing better; never rejects.
   */
  private lookUpCollectionInfo(
    publicTokenId: string,
    fallback: CollectionInfo | null,
  ): Promise<CollectionInfo | null> {
    const inFlight = this.tokenRegistryLookups.get(publicTokenId);
    if (inFlight) {
      return inFlight;
    }
    const lookup = this.fetchCollectionInfo(publicTokenId, fallback).finally(() => {
      this.tokenRegistryLookups.delete(publicTokenId);
    });
    this.tokenRegistryLookups.set(publicTokenId, lookup);
    return lookup;
  }

  private async fetchCollectionInfo(
    publicTokenId: string,
    fallback: CollectionInfo | null,
  ): Promise<CollectionInfo | null> {
    if (!this.electrumClient) {
      return fallback; // not cached: a later connection may resolve more
    }

    let onChainToken: any;
    try {
      onChainToken = await this.electrumClient.getToken(publicTokenId);
    } catch (error) {
      // Remember a refusal (unknown token, or no get_token bridge) for the
      // TTL. A request that got no answer (connection lost, timeout) says
      // nothing about the token, so the next call asks again.
      if (error instanceof ElectrumError) {
        this.tokenRegistryCache.set(publicTokenId, { info: fallback, at: Date.now() });
      }
      return fallback;
    }

    let info: CollectionInfo;
    try {
      if (!onChainToken || typeof onChainToken !== 'object' || !onChainToken.publicKey) {
        throw new Error('no token record');
      }
      const mintedNft: Record<string, TokenMetadata> = {};
      if (Array.isArray(onChainToken.mintedNft)) {
        for (const entry of onChainToken.mintedNft) {
          if (entry && entry.index !== undefined) {
            mintedNft[String(entry.index)] = tokenMetadataFromChainRecord(entry.metadata);
          }
        }
      }
      info = {
        metadata: tokenMetadataFromChainRecord(onChainToken.metadata),
        totalSupply: BigInt(onChainToken.maxSupply ?? 0),
        kind: onChainToken.type === 'nft' ? 'nft' : 'token',
        mintedNft,
      };
      // A supply the wallet database could not store makes the reply unreadable.
      encodeAmount(info.totalSupply, 'maxSupply');
    } catch {
      // A reply we can't read is a miss, remembered like a refusal.
      this.tokenRegistryCache.set(publicTokenId, { info: fallback, at: Date.now() });
      return fallback;
    }
    const fetchedAt = Date.now();
    this.tokenRegistryCache.set(publicTokenId, { info, at: fetchedAt });
    if (this.walletDB) {
      try {
        await this.walletDB.saveTokenRegistryEntry({
          publicTokenId,
          kind: info.kind,
          metadata: info.metadata,
          totalSupply: info.totalSupply,
          mintedNft: info.mintedNft,
          fetchedAt,
        });
      } catch (error) {
        // Still served from memory; the next open asks the server again.
        console.warn(`[NavioClient] Could not store info for token ${publicTokenId.slice(0, 16)}…:`, error);
      }
    }
    return info;
  }

  /**
   * Get current balances for all fungible tokens owned by the wallet.
   */
  async getTokenBalances(): Promise<WalletAssetBalance[]> {
    return (await this.getAssetBalances()).filter((asset) => asset.kind === 'token');
  }

  /**
   * Get current balances for all NFTs owned by the wallet.
   */
  async getNftBalances(): Promise<WalletAssetBalance[]> {
    return (await this.getAssetBalances()).filter((asset) => asset.kind === 'nft');
  }

  /**
   * Get the total amount locked in unconfirmed (mempool) spends, in satoshis.
   */
  async getPendingSpentAmount(tokenId: string | null = null): Promise<bigint> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    if (tokenId !== null) {
      const outputs = await this.getAllOutputs();
      const resolvedTokenId = resolveRequestedTokenId(tokenId, outputs);
      return outputs.reduce((total, output) => {
        if (!output.isSpent || output.spentBlockHeight !== 0 || output.tokenId !== resolvedTokenId) {
          return total;
        }
        return total + output.amount;
      }, 0n);
    }
    return this.walletDB.getPendingSpentAmount(tokenId);
  }

  /**
   * Get the total amount locked in unconfirmed (mempool) spends, in NAV.
   */
  async getPendingSpentNav(tokenId: string | null = null): Promise<number> {
    const satoshis = await this.getPendingSpentAmount(tokenId);
    return Number(satoshis) / 1e8;
  }

  /**
   * Unconfirmed spends: outputs marked spent by a transaction that has not
   * confirmed yet, with when they were marked.
   */
  async getPendingSpends(): Promise<PendingSpend[]> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    return this.walletDB.getPendingSpends();
  }

  /**
   * Give up on an unconfirmed transaction: mark the outputs it spends
   * unspent again and drop its unconfirmed outputs from the wallet.
   *
   * Sync does this on its own for a transaction that stays unconfirmed past
   * `pendingSpendTimeoutMs` (30 minutes by default) once the backend no
   * longer has it; this is the manual override, and it does not ask the
   * backend. Use it only for a transaction you know will not confirm: if it
   * is still in a mempool, spending the released outputs again is rejected
   * as a double spend. Should it confirm after all, the next sync marks the
   * outputs spent again.
   *
   * @param txId - The unconfirmed transaction
   * @returns The outputs that were released (empty if `txId` spent none
   *   unconfirmed)
   */
  async releasePendingSpend(txId: string): Promise<string[]> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    const walletDB = this.walletDB;
    const released = await this.withSpendLock(() => walletDB.releasePendingSpend(txId));
    await walletDB.saveDatabase();
    return released;
  }

  /**
   * Get unspent outputs (UTXOs) that can be spent: staked commitments, which
   * are locked for staking, are left out (see {@link getStakedOutputs}).
   * @param tokenId - Optional token ID to filter by (null for NAV)
   * @returns Array of unspent wallet outputs
   */
  async getUnspentOutputs(tokenId: string | null = null): Promise<WalletOutput[]> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    const outputs = await this.getAllOutputs();
    const resolvedTokenId = tokenId === null ? null : resolveRequestedTokenId(tokenId, outputs);
    return outputs.filter((output) => {
      if (output.isSpent || output.isStakedCommitment) {
        return false;
      }
      if (resolvedTokenId === null) {
        return output.tokenId === null;
      }
      return output.tokenId === resolvedTokenId;
    });
  }

  /**
   * Get the wallet's unspent staked commitments: NAV locked for staking,
   * which {@link getUnspentOutputs} and the spendable balance leave out.
   */
  async getStakedOutputs(): Promise<WalletOutput[]> {
    return (await this.getAllOutputs()).filter((output) => !output.isSpent && output.isStakedCommitment);
  }

  /**
   * Get the NAV locked in the wallet's unspent staked commitments, in
   * satoshis. Not part of {@link getBalance}.
   */
  async getStakedBalance(): Promise<bigint> {
    return (await this.getStakedOutputs()).reduce((total, output) => total + output.amount, 0n);
  }

  /**
   * Staked outputs whose delegation this wallet could not read. Anyone can
   * send an output carrying a payload it cannot open, so each is warned about
   * once per session rather than on every {@link getStakeDelegations} call.
   */
  private readonly unreadableDelegationOutputs = new Set<string>();

  /**
   * Get the wallet's stake delegations: the unspent staked commitments it has
   * delegated to a third-party staker, each with the staker's key and reward
   * address read back from the output. Like navio-core's `listdelegations`,
   * this works from the outputs sync already stored, so it needs no state of
   * its own and survives a restore from seed. An output is listed once it
   * confirms; mempool outputs and outputs whose serialized form the sync
   * backend did not supply are not. A delegation this wallet cannot read is
   * skipped, with a warning the first time in a session.
   */
  async getStakeDelegations(): Promise<StakeDelegation[]> {
    if (!this.keyManager) {
      throw new Error('KeyManager not available');
    }
    const delegations: StakeDelegation[] = [];
    for (const output of await this.getStakedOutputs()) {
      try {
        const found = await this.readStakeDelegation(output);
        if (found.status === 'delegated') {
          delegations.push({
            outputHash: output.outputHash,
            amount: output.amount,
            blockHeight: output.blockHeight,
            delegateKey: found.delegateKey,
            rewardAddress: found.rewardAddress,
          });
        }
      } catch (error) {
        if (!this.unreadableDelegationOutputs.has(output.outputHash)) {
          this.unreadableDelegationOutputs.add(output.outputHash);
          console.warn(
            `[NavioClient] Could not read the stake delegation of output ${output.outputHash.slice(0, 16)}…:`,
            error
          );
        }
      }
    }
    return delegations;
  }

  /**
   * Read the delegation a staked output of this wallet carries, from the
   * serialized output sync stored. `unknown` when none was stored.
   *
   * @throws When the output carries a delegation payload this wallet's view
   *   key does not open
   */
  private async readStakeDelegation(
    output: WalletOutput
  ): Promise<
    | { status: 'delegated'; delegateKey: string; rewardAddress: string }
    | { status: 'none' }
    | { status: 'unknown' }
  > {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    if (!this.keyManager) {
      throw new Error('KeyManager not available');
    }
    const outputData = await this.walletDB.getOutputData(output.outputHash);
    if (outputData === null) {
      return { status: 'unknown' };
    }
    const delegation = recoverStakeDelegation(
      parseOutputHex(outputData),
      this.keyManager.calculateNonce(PublicKey.deserialize(output.blindingKey))
    );
    return delegation === null ? { status: 'none' } : { status: 'delegated', ...delegation };
  }

  /**
   * The minimum stake in satoshis on this client's chain: `minStakeAmount`
   * from the config, else the network's consensus minimum.
   */
  getMinStakeAmount(): bigint {
    return this.config.minStakeAmount ?? NETWORK_MIN_STAKE[this.getNetwork()];
  }

  /**
   * Stake NAV and delegate block production to a third-party staker (cold
   * staking), as navio-core's `delegatestake` does. The new staked commitment
   * goes to this wallet's staking address and carries an encrypted copy of
   * its opening for the staker, who can then stake it but never spend it.
   * The wallet keeps the spending keys and can unstake at any time.
   *
   * Unlike `delegatestake`, existing staked commitments are not folded into
   * the new one: each call adds a separate commitment.
   *
   * @param options - Amount, staker key and reward address
   * @returns Transaction result with txId and details
   */
  async delegateStake(options: DelegateStakeOptions): Promise<SendTransactionResult> {
    NavioClient.assertBigintAmount(options.amount, 'amount');
    const { keyManager } = await this.ensureSpendReady();
    const { amount, selectedUtxos, randomBlindingKeys } = options;

    const minStake = this.getMinStakeAmount();
    if (amount < minStake) {
      throw new Error(`A minimum of ${minStake} sat is required to stake, got ${amount} sat`);
    }
    const delegateKey = NavioClient.parseDelegateKey(options.delegateKey);
    const rewardAddress =
      options.rewardAddress === undefined || options.rewardAddress === ''
        ? keyManager.getSubAddressBech32m({ account: 0, address: 0 }, this.getNetwork())
        : this.canonicalRewardAddress(options.rewardAddress);
    const stakeAddress = this.getStakeSubAddress();

    return this.buildAndBroadcastUnsignedTransaction(
      blindingKeys => {
        const staked = this.toUnsignedOutput(
          TxOut.generate(
            stakeAddress,
            toSafeInteger(amount, 'amount'),
            '',
            TokenId.default(),
            TxOutputType.StakedCommitment,
            toSafeInteger(minStake, 'minimum stake'),
            false,
            blindingKeys.next()
          )
        );
        staked.setStakeDelegation(stakeAddress, delegateKey, rewardAddress);
        return [staked];
      },
      selectedUtxos,
      randomBlindingKeys,
      amount
    );
  }

  /**
   * Unstake: spend staked commitments back into spendable NAV, as navio-core's
   * `stakeunlock` does. This also revokes their delegation: the staker can no
   * longer stake them. The unlocked NAV, less the fee, goes to the wallet's
   * staking address as a normal output.
   *
   * A partial unstake stakes the rest again. Unlike `stakeunlock`, which
   * leaves that remainder undelegated, it keeps the delegation the spent
   * commitments share; it refuses commitments delegated differently, or
   * whose delegation the wallet cannot read, rather than choose for them.
   *
   * @param options - Which commitments to spend and how much to unlock
   * @returns Transaction result with txId and details
   */
  async unstake(options: UnstakeOptions = {}): Promise<SendTransactionResult> {
    if (options.amount !== undefined) {
      NavioClient.assertBigintAmount(options.amount, 'amount');
    }
    return this.withSpendLock(() => this.unstakeLocked(options));
  }

  /** {@link unstake}, run under the spend lock. */
  private async unstakeLocked(options: UnstakeOptions): Promise<SendTransactionResult> {
    const { walletDB } = await this.ensureSpendReady();

    const confirmed = (await this.getStakedOutputs()).filter(output => output.blockHeight > 0);
    let spent: WalletOutput[];
    if (options.stakedOutputs === undefined) {
      if (confirmed.length === 0) {
        throw new Error('No confirmed staked outputs to unstake');
      }
      spent = confirmed;
    } else {
      if (options.stakedOutputs.length === 0) {
        throw new Error('stakedOutputs must not be empty');
      }
      if (new Set(options.stakedOutputs).size !== options.stakedOutputs.length) {
        throw new Error('stakedOutputs lists an output more than once');
      }
      const byHash = new Map(confirmed.map(output => [output.outputHash, output]));
      spent = options.stakedOutputs.map(hash => {
        const output = byHash.get(hash);
        if (!output) {
          throw new Error(
            `Not a confirmed, unspent staked output of this wallet: ${hash.slice(0, 16)}...`
          );
        }
        return output;
      });
    }

    const total = spent.reduce((sum, output) => sum + output.amount, 0n);
    const amount = options.amount ?? total;
    if (amount <= 0n || amount > total) {
      throw new Error(
        `amount must be positive and at most the ${total} sat staked in the spent outputs, got ${amount}`
      );
    }
    const restake = total - amount;
    const minStake = this.getMinStakeAmount();
    if (restake > 0n && restake < minStake) {
      throw new Error(
        `Unstaking ${amount} sat would leave ${restake} sat staked, below the minimum stake of ${minStake} sat`
      );
    }
    const delegation = restake > 0n ? await this.sharedStakeDelegation(spent) : null;

    const inputs = spent.map(output => ({ output, tokenId: TokenId.default() }));
    const blindingKeys = await this.makeBlindingKeyAllocator(inputs, options.randomBlindingKeys);
    const stakeAddress = this.getStakeSubAddress();
    const buildOutputs = (fee: bigint): InstanceType<typeof UnsignedOutput>[] => {
      if (amount <= fee) {
        throw new Error(`Unlocking ${amount} sat does not cover the ${fee} sat fee`);
      }
      // Rebuilt once per fee round; restart the counters so each output's key
      // follows its position rather than the number of rounds taken.
      blindingKeys.reset();
      const outputs = [
        this.toUnsignedOutput(
          TxOut.generate(
            stakeAddress,
            toSafeInteger(amount - fee, 'unlocked amount'),
            'Stake Unlock',
            TokenId.default(),
            TxOutputType.Normal,
            0,
            false,
            blindingKeys.next()
          )
        ),
      ];
      if (restake > 0n) {
        const staked = this.toUnsignedOutput(
          TxOut.generate(
            stakeAddress,
            toSafeInteger(restake, 'restaked amount'),
            '',
            TokenId.default(),
            TxOutputType.StakedCommitment,
            toSafeInteger(minStake, 'minimum stake'),
            false,
            blindingKeys.next()
          )
        );
        if (delegation !== null) {
          staked.setStakeDelegation(
            stakeAddress,
            Point.deserialize(delegation.delegateKey),
            delegation.rewardAddress
          );
        }
        outputs.push(staked);
      }
      return outputs;
    };

    // Fee fixpoint on the signed size, as in sendTransaction.
    let fee = 0n;
    let outputs = buildOutputs(fee);
    for (let i = 0; i < 6; i++) {
      const { rawTx } = this.signUnsignedTransaction(inputs, outputs, fee);
      const required = requiredBlsctFee(rawTx.length / 2);
      if (fee >= required) break;
      fee = required;
      outputs = buildOutputs(fee);
    }

    return this.signAndBroadcastUnsignedTransaction(walletDB, inputs, outputs, fee, blindingKeys);
  }

  /**
   * The delegation every one of `outputs` carries, or null when none carries
   * one. Throws when they differ, or when one's delegation cannot be read.
   */
  private async sharedStakeDelegation(
    outputs: WalletOutput[]
  ): Promise<{ delegateKey: string; rewardAddress: string } | null> {
    const found = await Promise.all(outputs.map(output => this.readStakeDelegation(output)));
    if (found.some(f => f.status === 'unknown')) {
      throw new Error(
        'Cannot read the delegation of every staked output being spent, so the stake left behind could not keep it. ' +
          'Unstake those outputs in full.'
      );
    }
    const identities = new Set(
      found.map(f => (f.status === 'delegated' ? `${f.delegateKey}|${f.rewardAddress}` : 'none'))
    );
    if (identities.size > 1) {
      throw new Error(
        'The staked outputs being spent are delegated differently, so the stake left behind has no single delegation ' +
          'to keep. Unstake them in full, or pick outputs that share one with stakedOutputs.'
      );
    }
    const first = found[0];
    return first.status === 'delegated'
      ? { delegateKey: first.delegateKey, rewardAddress: first.rewardAddress }
      : null;
  }

  /**
   * A staker's delegation key, refusing anything but a non-identity G1 point
   * as navio-core's `delegatestake` does.
   */
  private static parseDelegateKey(hex: string): InstanceType<typeof Point> {
    // Checked before the native decoder sees it; see resolveOutputSubAddress.
    if (!/^[0-9a-fA-F]{96}$/.test(hex) || hex.toLowerCase() === G1_IDENTITY_HEX) {
      throw new Error('delegateKey must be a non-identity G1 point (96 hex characters)');
    }
    try {
      return Point.deserialize(hex);
    } catch (err) {
      throw new Error(`delegateKey is not a valid G1 point: ${(err as Error).message}`);
    }
  }

  /**
   * Validate a reward address and return its canonical encoding, refusing
   * one whose keys include the identity point: the staker would then pay the
   * reward into an output anyone can spend. Mirrors navio-core's
   * `EnsureRewardAddress`, minus the transparent addresses it also allows.
   */
  private canonicalRewardAddress(address: string): string {
    this.decodeDestinationAddress(address);
    const keys = Address.decode(address);
    const keysHex: string = keys.serialize().toLowerCase();
    const half = keysHex.length / 2;
    if (keysHex.slice(0, half) === G1_IDENTITY_HEX || keysHex.slice(half) === G1_IDENTITY_HEX) {
      throw new Error(`Reward address "${address.slice(0, 12)}…" has null keys`);
    }
    return Address.encode(keys, AddressEncoding.Bech32M);
  }

  /**
   * Get all wallet outputs (spent and unspent)
   * @returns Array of all wallet outputs
   */
  async getAllOutputs(): Promise<WalletOutput[]> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    return (await this.walletDB.getAllOutputs()).map(mapOutputToPublic);
  }

  // ============================================================
  // Transaction Creation & Broadcasting
  // ============================================================

  /**
   * Aggregate one or more signed transaction hex strings into a single signed transaction.
   *
   * This is a thin wrapper around `navio-blsct`'s `CTx.aggregateTransactions()`.
   * The returned transaction is not broadcast automatically.
   */
  aggregateTransactions(txHexes: string[]): AggregateTransactionsResult {
    if (!Array.isArray(txHexes) || txHexes.length === 0) {
      throw new Error('Provide at least one signed transaction hex to aggregate.');
    }

    const normalizedTxHexes = txHexes.map((txHex, index) => {
      const normalized = txHex.trim();
      if (normalized.length === 0) {
        throw new Error(`Transaction hex at index ${index} is empty.`);
      }
      if (normalized.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(normalized)) {
        throw new Error(`Transaction hex at index ${index} is not valid hex.`);
      }
      return normalized.toLowerCase();
    });

    const rawTx = CTx.aggregateTransactions(normalizedTxHexes);
    const ctx = CTx.deserialize(rawTx);

    return {
      txId: ctx.getCTxId().serialize(),
      rawTx,
      inputCount: ctx.getCTxIns().size(),
      outputCount: ctx.getCTxOuts().size(),
    };
  }

  /**
   * Send NAV (or a token) to a destination address.
   *
   * Selects UTXOs, builds a confidential transaction with change,
   * and broadcasts it via the connected backend.
   *
   * @param options - Send options (address, amount, memo, etc.)
   * @returns Transaction result with txId and details
   *
   * @example
   * ```typescript
   * const result = await client.sendTransaction({
   *   address: 'tnv1...',
   *   amount: 100_000_000n, // 1 NAV
   *   memo: 'Payment',
   * });
   * console.log('Sent tx:', result.txId);
   * ```
   */
  async sendTransaction(options: SendTransactionOptions): Promise<SendTransactionResult> {
    NavioClient.assertBigintAmount(options.amount, 'amount');
    NavioClient.assertNoDuplicateSelection(options.selectedUtxos);
    return this.withSpendLock(() => this.sendTransactionLocked(options));
  }

  /**
   * {@link sendTransaction}, run under the spend lock, never selecting a coin
   * in `excludeUtxos` automatically (a manual `selectedUtxos` choice is taken
   * as given).
   */
  private async sendTransactionLocked(
    options: SendTransactionOptions,
    excludeUtxos: ReadonlySet<string> = new Set(),
  ): Promise<SendTransactionResult> {
    const { walletDB } = await this.ensureSpendReady();

    const {
      address,
      amount,
      memo = '',
      subtractFeeFromAmount = false,
      tokenId = null,
      selectedUtxos,
      randomBlindingKeys,
    } = options;

    if (amount <= 0n) {
      throw new Error('Amount must be positive');
    }

    // --- Decode destination address ---
    const destSubAddr = this.decodeDestinationAddress(address);

    if (tokenId !== null) {
      if (subtractFeeFromAmount) {
        throw new Error('subtractFeeFromAmount is not supported for token or NFT sends. Fees are paid with NAV.');
      }

      const allOutputs = await this.getAllOutputs();
      const normalizedTokenId = resolveRequestedTokenId(tokenId, allOutputs);
      const blsctTokenId = TokenId.deserialize(publicToStoredTokenIdHex(normalizedTokenId));
      const requestedAssetOutputs = allOutputs.filter((output) => !output.isSpent && output.tokenId === normalizedTokenId);
      const navOutputs = allOutputs.filter(
        (output) => !output.isSpent && !output.isStakedCommitment && output.tokenId === null,
      );
      const confirmedAssetOutputs = requestedAssetOutputs.filter((output) => output.blockHeight > 0);
      const confirmedNavOutputs = navOutputs.filter((output) => output.blockHeight > 0);
      const autoAssetOutputs = confirmedAssetOutputs.filter((output) => !excludeUtxos.has(output.outputHash));
      const autoNavOutputs = confirmedNavOutputs.filter((output) => !excludeUtxos.has(output.outputHash));

      const manualHashes = selectedUtxos ?? [];
      const manualAssetByHash = new Map(confirmedAssetOutputs.map((output) => [output.outputHash, output]));
      const manualNavByHash = new Map(confirmedNavOutputs.map((output) => [output.outputHash, output]));

      const manualAssetOutputs: WalletOutput[] = [];
      const manualNavOutputs: WalletOutput[] = [];
      if (manualHashes.length > 0) {
        const spendableOutputHashes = new Set([
          ...requestedAssetOutputs.map((output) => output.outputHash),
          ...navOutputs.map((output) => output.outputHash),
        ]);

        for (const hash of manualHashes) {
          const assetOutput = manualAssetByHash.get(hash);
          if (assetOutput) {
            manualAssetOutputs.push(assetOutput);
            continue;
          }

          const navOutput = manualNavByHash.get(hash);
          if (navOutput) {
            manualNavOutputs.push(navOutput);
            continue;
          }

          if (spendableOutputHashes.has(hash)) {
            throw new Error(`Selected UTXO is unconfirmed and cannot be spent yet: ${hash.slice(0, 16)}...`);
          }
          throw new Error(`Selected UTXO not found or not spendable: ${hash.slice(0, 16)}...`);
        }
      }

      let selectedAssetOutputs: WalletOutput[];
      let totalAssetIn: bigint;

      if (manualAssetOutputs.length > 0) {
        selectedAssetOutputs = manualAssetOutputs;
        totalAssetIn = manualAssetOutputs.reduce((sum, output) => sum + output.amount, 0n);
      } else {
        if (confirmedAssetOutputs.length === 0) {
          if (requestedAssetOutputs.length > 0) {
            throw new Error('All requested asset outputs are unconfirmed. Wait for block confirmation before spending.');
          }
          throw new Error('No unspent outputs available for the requested asset.');
        }
        ({ selected: selectedAssetOutputs, totalIn: totalAssetIn } = NavioClient.selectInputsByAmount(
          this.selectableUtxos(autoAssetOutputs),
          amount,
        ));
      }

      if (totalAssetIn < amount) {
        throw new Error(
          `Insufficient asset funds: need ${amount} units but only have ${totalAssetIn} units available`
        );
      }

      const assetChangeAmount = totalAssetIn - amount;
      let selectedNavOutputs = manualNavOutputs;
      let totalNavIn = manualNavOutputs.reduce((sum, output) => sum + output.amount, 0n);
      let fee = 0n;
      let includeNavChange = selectedNavOutputs.length > 0;
      // Fee-funding candidates for automatic selection, filtered once.
      let selectableNavOutputs: WalletOutput[] | null = null;
      const navCandidates = (): WalletOutput[] =>
        (selectableNavOutputs ??= this.selectableUtxos(autoNavOutputs));

      for (let attempt = 0; attempt < 6; attempt++) {
        if (manualNavOutputs.length === 0 && selectedNavOutputs.length === 0) {
          if (autoNavOutputs.length === 0) {
            if (navOutputs.length > 0 && confirmedNavOutputs.length === 0) {
              throw new Error('All NAV outputs available for fees are unconfirmed. Wait for block confirmation before spending.');
            }
            if (confirmedNavOutputs.length > 0) {
              throw new Error(
                'Every confirmed NAV output that could fund the transaction fee is reserved by a standing order, ' +
                'a sent quote or an unresolved quote accept. Cancel one of those or add NAV.'
              );
            }
            throw new Error('No unspent NAV outputs available to fund the transaction fee.');
          }

          ({ selected: selectedNavOutputs, totalIn: totalNavIn } = NavioClient.selectInputsByAmount(
            navCandidates(),
            1n,
          ));
        }

        const candidateInputs = [
          ...selectedAssetOutputs.map((output) => ({ output, tokenId: blsctTokenId })),
          ...selectedNavOutputs.map((output) => ({ output, tokenId: TokenId.default() })),
        ];
        const candidateOutputs = this.buildUnsignedSendOutputs(
          destSubAddr,
          blsctTokenId,
          amount,
          memo,
          assetChangeAmount,
          includeNavChange ? 1n : 0n,
          // Only sized, never broadcast: random keys build the same size
          // without claiming a generation per estimation round.
          BlindingKeyAllocator.random(),
        );
        const estimatedFee = this.estimateSignedUnsignedTransactionFee(candidateInputs, candidateOutputs);

        if (manualNavOutputs.length > 0) {
          if (totalNavIn < estimatedFee) {
            throw new Error(
              `Insufficient NAV funds for fees: need ${estimatedFee} sat but only have ${totalNavIn} sat selected`
            );
          }
        } else if (totalNavIn < estimatedFee) {
          ({ selected: selectedNavOutputs, totalIn: totalNavIn } = NavioClient.selectInputsByAmount(
            navCandidates(),
            estimatedFee,
          ));
          if (totalNavIn < estimatedFee) {
            throw new Error(
              `Insufficient NAV funds for fees: need ${estimatedFee} sat but only have ${totalNavIn} sat available`
            );
          }
        }

        const nextIncludeNavChange = totalNavIn > estimatedFee;
        if (estimatedFee === fee && nextIncludeNavChange === includeNavChange) {
          fee = estimatedFee;
          includeNavChange = nextIncludeNavChange;
          break;
        }

        fee = estimatedFee;
        includeNavChange = nextIncludeNavChange;
      }

      const navChangeAmount = totalNavIn - fee;
      const selectedInputs = [
        ...selectedAssetOutputs.map((output) => ({ output, tokenId: blsctTokenId })),
        ...selectedNavOutputs.map((output) => ({ output, tokenId: TokenId.default() })),
      ];
      // Coin selection has settled, so the first input — which the derivation
      // binds to — is now fixed.
      const blindingKeys = await this.makeBlindingKeyAllocator(selectedInputs, randomBlindingKeys);
      const outputs = this.buildUnsignedSendOutputs(
        destSubAddr,
        blsctTokenId,
        amount,
        memo,
        assetChangeAmount,
        navChangeAmount,
        blindingKeys,
      );

      return this.signAndBroadcastUnsignedTransaction(
        walletDB, selectedInputs, outputs, fee, blindingKeys,
      );
    }

    // --- Select inputs ---
    const allOutputs = tokenId === null ? null : await walletDB.getAllOutputs();
    const normalizedTokenCandidates = tokenId === null ? null : getTokenIdCandidates(tokenId);
    const normalizedTokenId = normalizedTokenCandidates === null
      ? null
      : allOutputs?.reduce<string | null>((matched, output) => {
        if (matched !== null) {
          return matched;
        }
        try {
          const publicTokenId = toPublicTokenId(output.tokenId);
          return publicTokenId !== null && normalizedTokenCandidates.includes(publicTokenId)
            ? publicTokenId
            : null;
        } catch {
          return null;
        }
      }, null) ?? normalizedTokenCandidates[0];

    const allUtxos = tokenId === null
      ? await walletDB.getUnspentOutputs(null)
      : (allOutputs ?? []).filter((utxo) => {
        if (utxo.isSpent) {
          return false;
        }

        try {
          return toPublicTokenId(utxo.tokenId) === normalizedTokenId;
        } catch {
          return false;
        }
      });

    // Filter out unconfirmed (mempool) outputs – they have synthetic output
    // hashes that are not valid CTxIds and cannot be spent until confirmed.
    const confirmedUtxos = allUtxos.filter(u => u.blockHeight > 0);

    let selected: WalletOutput[];
    let totalIn: bigint;

      if (selectedUtxos && selectedUtxos.length > 0) {
      // Manual UTXO selection
      const utxoMap = new Map(confirmedUtxos.map(u => [u.outputHash, u]));
      selected = [];
      totalIn = 0n;
      for (const hash of selectedUtxos) {
        const utxo = utxoMap.get(hash);
        if (!utxo) {
          throw new Error(`Selected UTXO not found or not spendable: ${hash.slice(0, 16)}...`);
        }
        selected.push(utxo);
        totalIn += utxo.amount;
      }
    } else {
      // Automatic selection
      if (confirmedUtxos.length === 0) {
        if (allUtxos.length > 0) {
          throw new Error('All outputs are unconfirmed. Wait for block confirmation before spending.');
        }
        throw new Error('No unspent outputs available');
      }
      ({ selected, totalIn } = NavioClient.selectInputs(
        this.selectableUtxos(confirmedUtxos.filter((u) => !excludeUtxos.has(u.outputHash))),
        amount,
        subtractFeeFromAmount,
      ));
    }

    // --- Build token ID ---
    const blsctTokenId = normalizedTokenId
      ? TokenId.deserialize(publicToStoredTokenIdHex(normalizedTokenId))
      : TokenId.default();

    // --- Build inputs (independent of the fee) ---
    const inputs = selected.map((utxo) => ({ output: utxo, tokenId: blsctTokenId }));

    // Coin selection is done, so the first input the signed transaction will
    // carry is settled and the blinding keys can be bound to it.
    const blindingKeys = await this.makeBlindingKeyAllocator(inputs, randomBlindingKeys);

    // Build the dest + change outputs for a given fee via the manual
    // UnsignedTransaction path. NOTE: we do *not* use build_ctx here — that
    // native helper appends its own change output (to a zero/burn destination)
    // for any input-vs-output surplus and recomputes the fee itself, so any fee
    // we overpay is siphoned into a spurious extra output (an unspendable burn)
    // instead of being paid as fee. The unsigned path emits exactly the outputs
    // we specify plus a single fee output whose value is the fee we set.
    const buildOutputs = (fee: bigint): { outputs: InstanceType<typeof UnsignedOutput>[]; changeAmount: bigint } => {
      let sendAmount: bigint;
      let changeAmount: bigint;
      if (subtractFeeFromAmount) {
        if (totalIn < amount) {
          throw new Error(`Insufficient funds: need ${amount} sat but only have ${totalIn} sat`);
        }
        sendAmount = amount - fee;
        if (sendAmount <= 0n) {
          throw new Error(`Fee (${fee} sat) exceeds send amount (${amount} sat)`);
        }
        changeAmount = totalIn - amount;
      } else {
        sendAmount = amount;
        const needed = amount + fee;
        if (totalIn < needed) {
          throw new Error(
            `Insufficient funds: need ${needed} sat (${amount} + ${fee} fee) but only have ${totalIn} sat`
          );
        }
        changeAmount = totalIn - amount - fee;
      }

      // Rebuilt once per fee round; restart the counters so each output's key
      // follows its position rather than the number of rounds taken.
      blindingKeys.reset();
      const outputs: InstanceType<typeof UnsignedOutput>[] = [];
      outputs.push(this.toUnsignedOutput(
        TxOut.generate(destSubAddr, Number(sendAmount), memo, blsctTokenId, TxOutputType.Normal, 0, false, blindingKeys.next()),
      ));
      if (changeAmount > 0n) {
        outputs.push(this.toUnsignedOutput(
          TxOut.generate(this.getChangeSubAddress(), Number(changeAmount), '', blsctTokenId, TxOutputType.Normal, 0, false, blindingKeys.next()),
        ));
      }
      return { outputs, changeAmount };
    };

    // Consensus rule (blsct::VerifyTx): nFee >= GetTransactionWeight(tx) *
    // nBLSCTDefaultFee. Unlike build_ctx, the fee we set here is the literal
    // on-chain fee, so it must clear the consensus minimum. Iterate to a
    // fixpoint on the actual signed (witness-inclusive) serialized size; raising
    // the fee shrinks the change (and thus the tx) monotonically, so this
    // converges in a couple of rounds.
    let fee = BigInt((selected.length + 2) * DEFAULT_FEE_PER_COMPONENT);
    let { outputs } = buildOutputs(fee);
    for (let i = 0; i < 6; i++) {
      const { rawTx } = this.signUnsignedTransaction(inputs, outputs, fee);
      const required = requiredBlsctFee(rawTx.length / 2);
      if (fee >= required) break;
      fee = required;
      ({ outputs } = buildOutputs(fee));
    }

    return this.signAndBroadcastUnsignedTransaction(walletDB, inputs, outputs, fee, blindingKeys);
  }

  /**
   * Send NAV to multiple destinations in a single confidential transaction.
   *
   * Selects (or accepts a manual selection of) NAV UTXOs sufficient to cover
   * the sum of all recipient amounts plus the fee, builds one output per
   * recipient, plus an optional change output, and broadcasts the result via
   * the connected backend.
   *
   * Token and NFT sends are not supported here; use `sendToken` / `sendNft`
   * for asset transfers.
   *
   * @param options - Recipients and optional manual UTXO selection
   * @returns Transaction result with txId and details
   *
   * @example
   * ```typescript
   * const result = await client.sendToMany({
   *   recipients: [
   *     { address: 'tnv1...', amount: 100_000_000n, memo: 'invoice 1' },
   *     { address: 'tnv1...', amount:  50_000_000n },
   *     { address: 'tnv1...', amount:  25_000_000n, subtractFeeFromAmount: true },
   *   ],
   * });
   * console.log('Sent tx:', result.txId);
   * ```
   */
  async sendToMany(options: SendToManyOptions): Promise<SendTransactionResult> {
    NavioClient.assertNoDuplicateSelection(options.selectedUtxos);
    return this.withSpendLock(() => this.sendToManyLocked(options));
  }

  /** {@link sendToMany}, run under the spend lock. */
  private async sendToManyLocked(options: SendToManyOptions): Promise<SendTransactionResult> {
    const { walletDB } = await this.ensureSpendReady();

    const { recipients, selectedUtxos, randomBlindingKeys } = options;

    if (!Array.isArray(recipients) || recipients.length === 0) {
      throw new Error('At least one recipient is required');
    }

    const decodedRecipients = recipients.map((recipient, index) => {
      if (recipient.amount === undefined || recipient.amount === null) {
        throw new Error(`Recipient at index ${index} is missing an amount`);
      }
      if (typeof recipient.amount !== 'bigint') {
        throw new Error(`Recipient amount at index ${index} must be a bigint`);
      }
      if (recipient.amount <= 0n) {
        throw new Error(`Recipient amount at index ${index} must be positive`);
      }

      return {
        subAddr: this.decodeDestinationAddress(recipient.address),
        amount: recipient.amount,
        memo: recipient.memo ?? '',
        subtractFee: recipient.subtractFeeFromAmount === true,
      };
    });

    const totalSendAmount = decodedRecipients.reduce((sum, r) => sum + r.amount, 0n);
    const subtractIndices = decodedRecipients
      .map((recipient, index) => (recipient.subtractFee ? index : -1))
      .filter((index) => index >= 0);
    const subtractFee = subtractIndices.length > 0;

    // --- Select inputs ---
    const allUtxos = await walletDB.getUnspentOutputs(null);
    const confirmedUtxos = allUtxos.filter((utxo) => utxo.blockHeight > 0);

    let selected: WalletOutput[];
    let totalIn: bigint;

    if (selectedUtxos && selectedUtxos.length > 0) {
      const utxoMap = new Map(confirmedUtxos.map((utxo) => [utxo.outputHash, utxo]));
      selected = [];
      totalIn = 0n;
      for (const hash of selectedUtxos) {
        const utxo = utxoMap.get(hash);
        if (!utxo) {
          throw new Error(`Selected UTXO not found or not spendable: ${hash.slice(0, 16)}...`);
        }
        selected.push(utxo);
        totalIn += utxo.amount;
      }
    } else {
      if (confirmedUtxos.length === 0) {
        if (allUtxos.length > 0) {
          throw new Error('All outputs are unconfirmed. Wait for block confirmation before spending.');
        }
        throw new Error('No unspent outputs available');
      }

      const sorted = [...this.selectableUtxos(confirmedUtxos)].sort((a, b) => {
        if (b.amount > a.amount) return 1;
        if (b.amount < a.amount) return -1;
        return 0;
      });

      selected = [];
      totalIn = 0n;
      for (const utxo of sorted) {
        selected.push(utxo);
        totalIn += utxo.amount;

        // Estimate fee against the current input count, recipients + change.
        const numComponents = selected.length + recipients.length + 1;
        const estimatedFee = BigInt(numComponents * DEFAULT_FEE_PER_COMPONENT);
        const needed = subtractFee ? totalSendAmount : totalSendAmount + estimatedFee;
        if (totalIn >= needed) {
          break;
        }
      }
    }

    const navTokenId = TokenId.default();
    const inputs = selected.map((utxo) => ({ output: utxo, tokenId: navTokenId }));
    const baseAmounts = decodedRecipients.map((recipient) => recipient.amount);

    // Coin selection is done, so the first input is settled and the blinding
    // keys can be bound to it.
    const blindingKeys = await this.makeBlindingKeyAllocator(inputs, randomBlindingKeys);

    // Build the recipient + change outputs for a candidate fee. Uses the manual
    // UnsignedTransaction path (not build_ctx): the tx then contains exactly the
    // recipient outputs, a single change output, and a single fee output.
    // build_ctx instead appends its own change output to a zero/burn destination
    // for any input-vs-output surplus and recomputes the fee itself, so an
    // overpaid fee would be siphoned into a spurious, unspendable extra output.
    const buildOutputs = (fee: bigint): { outputs: InstanceType<typeof UnsignedOutput>[]; changeAmount: bigint } => {
      const sendAmounts = [...baseAmounts];
      let changeAmount: bigint;

      if (subtractFee) {
        const payerCount = BigInt(subtractIndices.length);
        const baseShare = fee / payerCount;
        const remainder = fee % payerCount;

        for (let k = 0; k < subtractIndices.length; k++) {
          const recipientIndex = subtractIndices[k];
          const extra = BigInt(k) < remainder ? 1n : 0n;
          const share = baseShare + extra;
          const adjusted = sendAmounts[recipientIndex] - share;
          if (adjusted <= 0n) {
            throw new Error(
              `Fee share (${share} sat) exceeds recipient ${recipientIndex} amount ` +
              `(${baseAmounts[recipientIndex]} sat)`
            );
          }
          sendAmounts[recipientIndex] = adjusted;
        }

        if (totalIn < totalSendAmount) {
          throw new Error(
            `Insufficient funds: need ${totalSendAmount} sat but only have ${totalIn} sat`
          );
        }
        changeAmount = totalIn - totalSendAmount;
      } else {
        const needed = totalSendAmount + fee;
        if (totalIn < needed) {
          throw new Error(
            `Insufficient funds: need ${needed} sat (${totalSendAmount} + ${fee} fee) but only have ${totalIn} sat`
          );
        }
        changeAmount = totalIn - totalSendAmount - fee;
      }

      // Rebuilt once per fee round; restart the counters so each output's key
      // follows its position rather than the number of rounds taken.
      blindingKeys.reset();
      const outputs: InstanceType<typeof UnsignedOutput>[] = [];
      for (let i = 0; i < decodedRecipients.length; i++) {
        const recipient = decodedRecipients[i];
        outputs.push(this.toUnsignedOutput(TxOut.generate(
          recipient.subAddr,
          Number(sendAmounts[i]),
          recipient.memo,
          navTokenId,
          TxOutputType.Normal,
          0,
          false,
          blindingKeys.next(),
        )));
      }

      if (changeAmount > 0n) {
        outputs.push(this.toUnsignedOutput(TxOut.generate(
          this.getChangeSubAddress(),
          Number(changeAmount),
          '',
          navTokenId,
          TxOutputType.Normal,
          0,
          false,
          blindingKeys.next(),
        )));
      }

      return { outputs, changeAmount };
    };

    // Fee fixpoint on the actual signed (witness-inclusive) size. The flat
    // per-component estimate underprices BLSCT range proofs and the node rejects
    // with `blsct-fee-below-min`; iterate until the size-implied requirement
    // stops growing (raising the fee shrinks change and thus the tx).
    let fee = BigInt((selected.length + recipients.length + 1) * DEFAULT_FEE_PER_COMPONENT);
    let { outputs } = buildOutputs(fee);
    for (let i = 0; i < 6; i++) {
      const { rawTx } = this.signUnsignedTransaction(inputs, outputs, fee);
      const required = requiredBlsctFee(rawTx.length / 2);
      if (fee >= required) break;
      fee = required;
      ({ outputs } = buildOutputs(fee));
    }

    return this.signAndBroadcastUnsignedTransaction(walletDB, inputs, outputs, fee, blindingKeys);
  }

  /**
   * Send a fungible token output.
   */
  async sendToken(options: SendTokenOptions): Promise<SendTransactionResult> {
    const normalizedTokenId = normalizeTokenIdHex(options.tokenId);
    const tokenInfo = describeTokenId(normalizedTokenId);
    if (tokenInfo.kind !== 'token') {
      throw new Error('sendToken only supports fungible token IDs. Use sendNft() for NFT token IDs.');
    }

    return this.sendTransaction({
      ...options,
      tokenId: normalizedTokenId,
    });
  }

  /**
   * Send a single NFT.
   */
  async sendNft(options: SendNftOptions): Promise<SendTransactionResult> {
    const hasTokenId = options.tokenId !== undefined && options.tokenId.trim().length > 0;
    const hasCollectionSource = options.collectionTokenId !== undefined || options.nftId !== undefined;

    if (hasTokenId && hasCollectionSource) {
      throw new Error('Specify either tokenId or collectionTokenId + nftId for sendNft().');
    }

    let nftTokenId: string;
    if (hasTokenId) {
      nftTokenId = normalizeTokenIdHex(options.tokenId!);
    } else {
      if (!options.collectionTokenId || options.nftId === undefined) {
        throw new Error('sendNft requires tokenId, or collectionTokenId + nftId.');
      }
      nftTokenId = composeNftTokenId(options.collectionTokenId, options.nftId);
    }

    const tokenInfo = describeTokenId(nftTokenId);
    if (tokenInfo.kind !== 'nft') {
      throw new Error('sendNft requires an NFT token ID.');
    }

    const { tokenId: _tokenId, collectionTokenId: _collectionTokenId, nftId: _nftId, ...sendOptions } = options;

    return this.sendTransaction({
      ...sendOptions,
      amount: 1n,
      tokenId: nftTokenId,
    });
  }

  /**
   * Create a fungible token collection.
   */
  async createTokenCollection(options: CreateTokenCollectionOptions): Promise<CreateCollectionResult> {
    await this.ensureSpendReady();

    const metadata = normalizeTokenMetadata(options.metadata);
    const totalSupply = toSafeInteger(options.totalSupply, 'totalSupply');
    if (totalSupply <= 0) {
      throw new Error('totalSupply must be positive');
    }

    const collectionTokenId = calcCollectionTokenHashHex(metadata, totalSupply);
    const { tokenKey, tokenPublicKey } = this.buildCollectionTokenContext(collectionTokenId);
    const tokenInfo = TokenInfo.build(TokenType.Token, tokenPublicKey, metadata, totalSupply);

    let mintedAmount: bigint | undefined;
    let mintAmount = 0;
    let mintDestination: InstanceType<typeof SubAddr> | null = null;
    if (options.initialMint) {
      mintAmount = toSafeInteger(options.initialMint.amount, 'initialMint.amount');
      if (mintAmount <= 0) {
        throw new Error('initialMint.amount must be positive');
      }
      if (mintAmount > totalSupply) {
        throw new Error('initialMint.amount exceeds totalSupply');
      }
      mintDestination = this.decodeDestinationAddress(options.initialMint.address);
      mintedAmount = BigInt(mintAmount);
    }

    let result: SendTransactionResult;
    try {
      result = await this.buildAndBroadcastUnsignedTransaction((blindingKeys) => {
        const outputs = [UnsignedOutput.createTokenCollection(tokenKey, tokenInfo)];
        if (mintDestination !== null) {
          // The create output must precede the mint output: consensus executes
          // predicates in output order, and the mint predicate requires the
          // token to already exist in the view.
          outputs.push(
            UnsignedOutput.mintToken(
              mintDestination, mintAmount, blindingKeys.next(), tokenKey, tokenPublicKey,
              this.wantsTranscriptV2(),
            )
          );
        }
        return outputs;
      }, options.selectedUtxos);
    } catch (err) {
      throw options.initialMint ? augmentMintBroadcastError(err, collectionTokenId) : err;
    }

    await this.recordCreatedCollection('token', collectionTokenId, tokenPublicKey.serialize(), metadata, totalSupply, result.txId);

    return {
      ...result,
      kind: 'token',
      collectionTokenId,
      tokenPublicKey: tokenPublicKey.serialize(),
      publicTokenId: publicTokenIdFromPublicKeyHex(tokenPublicKey.serialize()),
      ...(mintedAmount !== undefined ? { mintedAmount } : {}),
    };
  }

  /**
   * Create an NFT collection.
   */
  async createNftCollection(options: CreateNftCollectionOptions): Promise<CreateCollectionResult> {
    await this.ensureSpendReady();

    const metadata = normalizeTokenMetadata(options.metadata);
    const totalSupply = toSafeInteger(options.totalSupply ?? 0, 'totalSupply');
    const collectionTokenId = calcCollectionTokenHashHex(metadata, totalSupply);
    const { tokenKey, tokenPublicKey } = this.buildCollectionTokenContext(collectionTokenId);
    const tokenInfo = TokenInfo.build(TokenType.Nft, tokenPublicKey, metadata, totalSupply);

    const result = await this.buildAndBroadcastUnsignedTransaction(
      () => [UnsignedOutput.createTokenCollection(tokenKey, tokenInfo)],
      options.selectedUtxos
    );

    await this.recordCreatedCollection('nft', collectionTokenId, tokenPublicKey.serialize(), metadata, totalSupply, result.txId);

    return {
      ...result,
      kind: 'nft',
      collectionTokenId,
      tokenPublicKey: tokenPublicKey.serialize(),
      publicTokenId: publicTokenIdFromPublicKeyHex(tokenPublicKey.serialize()),
    };
  }

  /**
   * Best-effort record of a collection created by this wallet, so
   * listCreatedCollections can report it without a chain lookup. Failure to
   * record never fails the (already broadcast) creation.
   */
  private async recordCreatedCollection(
    kind: 'token' | 'nft',
    collectionTokenId: string,
    tokenPublicKey: string,
    metadata: TokenMetadata,
    totalSupply: number,
    txId: string,
  ): Promise<void> {
    try {
      await this.walletDB?.saveCreatedCollection({
        collectionTokenId,
        kind,
        tokenPublicKey,
        metadata,
        totalSupply: BigInt(totalSupply),
        txId,
        createdAt: Math.floor(Date.now() / 1000),
      });
    } catch {
      // Recording is informational only.
    }
  }

  /**
   * List the token/NFT collections this wallet created.
   *
   * Combines two sources:
   * - `local`: collections recorded in the wallet database when
   *   createTokenCollection/createNftCollection broadcast them.
   * - `chain`: for restored wallets (whose database has no local records),
   *   two discovery passes run against the electrum backend. Every distinct
   *   token held by the wallet is looked up in the server's token registry
   *   (`blockchain.token.get_token`), and the wallet's own transactions are
   *   scanned for create-token predicates — the create transaction spends
   *   the wallet's NAV, so its hash is known after a sync even when the
   *   collection was never minted or held. A collection is reported when its
   *   on-chain token public key re-derives from this wallet's seed — the
   *   same ownership proof minting uses.
   *
   * The returned `collectionTokenId` is the creation id, directly usable with
   * mintToken/mintNft.
   */
  async listCreatedCollections(options: { discoverFromChain?: boolean } = {}): Promise<CreatedCollectionInfo[]> {
    if (!this.initialized) {
      await this.initialize();
    }
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }

    const collections = new Map<string, CreatedCollectionInfo>();
    for (const record of await this.walletDB.getCreatedCollections()) {
      collections.set(record.collectionTokenId, {
        kind: record.kind,
        collectionTokenId: record.collectionTokenId,
        publicTokenId: publicTokenIdFromPublicKeyHex(record.tokenPublicKey),
        tokenPublicKey: record.tokenPublicKey,
        metadata: record.metadata,
        totalSupply: BigInt(record.totalSupply),
        txId: record.txId,
        createdAt: record.createdAt,
        source: 'local',
      });
    }

    const discover = options.discoverFromChain ?? true;
    if (discover && this.electrumClient && this.keyManager) {
      const assets = await this.getAssetBalances();
      const tokenHashes = new Set<string>();
      for (const asset of assets) {
        try {
          const hash = describeTokenId(asset.tokenId).collectionTokenId;
          if (hash) {
            tokenHashes.add(hash);
          }
        } catch {
          // Ignore malformed stored token ids.
        }
      }

      for (const tokenHash of tokenHashes) {
        let onChainToken: any;
        try {
          onChainToken = await this.electrumClient.getToken(tokenHash);
        } catch {
          continue; // unknown token or server without the bridge
        }
        if (!onChainToken || typeof onChainToken !== 'object' || !onChainToken.publicKey) {
          continue;
        }
        try {
          const kind: 'token' | 'nft' = onChainToken.type === 'nft' ? 'nft' : 'token';
          const metadata = tokenMetadataFromChainRecord(onChainToken.metadata);
          const totalSupply = toSafeInteger(BigInt(onChainToken.maxSupply ?? 0), 'maxSupply');
          const creationTokenId = normalizeCollectionTokenHashHex(calcCollectionTokenHashHex(metadata, totalSupply));
          const derived = this.buildCollectionTokenContext(creationTokenId);
          if (String(derived.tokenPublicKey.serialize()).toLowerCase()
              !== String(onChainToken.publicKey).toLowerCase()) {
            continue; // held, but created by someone else
          }
          if (!collections.has(creationTokenId)) {
            collections.set(creationTokenId, {
              kind,
              collectionTokenId: creationTokenId,
              publicTokenId: publicTokenIdFromPublicKeyHex(String(onChainToken.publicKey)),
              tokenPublicKey: String(onChainToken.publicKey).toLowerCase(),
              metadata,
              totalSupply: BigInt(totalSupply),
              source: 'chain',
            });
          }
        } catch {
          // Skip records that fail to parse or derive.
        }
      }

      // Second pass: scan the wallet's own transactions for create-token
      // predicates. This recovers collections the wallet created but never
      // minted or held an output of — the create transaction spends the
      // wallet's NAV and pays change back, so its hash is known even to a
      // freshly restored wallet after a sync.
      const txHashes = new Set<string>();
      for (const output of await this.getAllOutputs()) {
        if (output.txType === 'sent' && output.txHash && !output.txHash.startsWith('mempool:')) {
          txHashes.add(output.txHash);
        }
        if (output.isSpent && output.spentTxHash) {
          txHashes.add(output.spentTxHash);
        }
      }

      const {
        getPredicateType, parseCreateTokenPredicateTokenInfo, BlsctPredicateType,
      } = blsctModule as any;

      for (const txHash of txHashes) {
        let ctx: any;
        try {
          const rawTx = await this.electrumClient.getRawTransaction(txHash);
          ctx = CTx.deserialize(rawTx);
        } catch {
          continue; // pruned/unknown tx — nothing to scan
        }

        const outs = ctx.getCTxOuts();
        const numOuts = outs.size();
        for (let i = 0; i < numOuts; i++) {
          try {
            const predicateHex = outs.at(i).getVectorPredicate();
            if (!predicateHex
                || getPredicateType(predicateHex) !== BlsctPredicateType.BlsctCreateTokenPredicateType) {
              continue;
            }
            const info = parseCreateTokenPredicateTokenInfo(predicateHex);
            const metadata = normalizeTokenMetadata(info.getMetadata());
            const totalSupply = toSafeInteger(info.getTotalSupply(), 'totalSupply');
            const creationTokenId = normalizeCollectionTokenHashHex(
              calcCollectionTokenHashHex(metadata, totalSupply)
            );
            if (collections.has(creationTokenId)) {
              continue;
            }
            const derived = this.buildCollectionTokenContext(creationTokenId);
            const predicatePublicKey = String(info.getPublicKey().serialize()).toLowerCase();
            if (String(derived.tokenPublicKey.serialize()).toLowerCase() !== predicatePublicKey) {
              continue; // a create in the same (aggregated) tx by someone else
            }
            collections.set(creationTokenId, {
              kind: info.getType() === TokenType.Nft ? 'nft' : 'token',
              collectionTokenId: creationTokenId,
              publicTokenId: publicTokenIdFromPublicKeyHex(predicatePublicKey),
              tokenPublicKey: predicatePublicKey,
              metadata,
              totalSupply: BigInt(totalSupply),
              txId: txHash,
              source: 'chain',
            });
          } catch {
            // Skip outputs whose predicate fails to parse.
          }
        }
      }
    }

    return [...collections.values()];
  }

  /**
   * Mint a fungible token output from an existing collection.
   */
  async mintToken(options: MintTokenOptions): Promise<MintAssetResult> {
    await this.ensureSpendReady();

    const mintAmount = toSafeInteger(options.amount, 'amount');
    if (mintAmount <= 0) {
      throw new Error('amount must be positive');
    }

    const destination = this.decodeDestinationAddress(options.address);
    const { collectionTokenId, tokenKey, tokenPublicKey } =
      await this.resolveCollectionTokenContext(options.collectionTokenId, 'token');

    let result: SendTransactionResult;
    try {
      // A fungible mint output carries a range proof, so it must be built under
      // the same proof transcript as the rest of the transaction (see
      // wantsTranscriptV2); a v1 mint output in a v2 transaction is rejected
      // with failed-rangeproof-check.
      result = await this.buildAndBroadcastUnsignedTransaction(
        (blindingKeys) => [UnsignedOutput.mintToken(
          destination, mintAmount, blindingKeys.next(), tokenKey, tokenPublicKey, this.wantsTranscriptV2(),
        )],
        options.selectedUtxos
      );
    } catch (err) {
      throw augmentMintBroadcastError(err, collectionTokenId);
    }

    return {
      ...result,
      kind: 'token',
      collectionTokenId,
      tokenId: collectionTokenId,
      tokenPublicKey: tokenPublicKey.serialize(),
      publicTokenId: publicTokenIdFromPublicKeyHex(tokenPublicKey.serialize()),
    };
  }

  /**
   * Mint an NFT output from an existing collection.
   */
  async mintNft(options: MintNftOptions): Promise<MintAssetResult> {
    await this.ensureSpendReady();

    const normalizedNftId = typeof options.nftId === 'bigint' ? options.nftId : BigInt(options.nftId);
    const nftId = toSafeInteger(normalizedNftId, 'nftId');
    const metadata = normalizeTokenMetadata(options.metadata);
    const destination = this.decodeDestinationAddress(options.address);
    const { collectionTokenId, tokenKey, tokenPublicKey } =
      await this.resolveCollectionTokenContext(options.collectionTokenId, 'nft');

    let result: SendTransactionResult;
    try {
      result = await this.buildAndBroadcastUnsignedTransaction(
        (blindingKeys) => [
          UnsignedOutput.mintNft(destination, blindingKeys.next(), tokenKey, tokenPublicKey, nftId, metadata),
        ],
        options.selectedUtxos
      );
    } catch (err) {
      throw augmentMintBroadcastError(err, collectionTokenId);
    }

    return {
      ...result,
      kind: 'nft',
      collectionTokenId,
      tokenId: composeNftTokenId(collectionTokenId, normalizedNftId),
      tokenPublicKey: tokenPublicKey.serialize(),
      publicTokenId: publicTokenIdFromPublicKeyHex(tokenPublicKey.serialize()),
    };
  }

  /**
   * Mint several NFTs from an existing collection in a SINGLE transaction.
   *
   * Consensus executes output predicates in order against a shared view, so
   * any number of mint-NFT outputs for the same collection validate together
   * — one broadcast, one fee, one block. Ids must be distinct and unminted.
   */
  async mintNfts(options: MintNftsOptions): Promise<MintNftsResult> {
    await this.ensureSpendReady();

    if (!Array.isArray(options.nfts) || options.nfts.length === 0) {
      throw new Error('mintNfts requires at least one NFT.');
    }

    const seenIds = new Set<string>();
    const normalized = options.nfts.map((nft) => {
      const normalizedNftId = typeof nft.nftId === 'bigint' ? nft.nftId : BigInt(nft.nftId);
      const key = normalizedNftId.toString();
      if (seenIds.has(key)) {
        throw new Error(`Duplicate nftId ${key} in mintNfts.`);
      }
      seenIds.add(key);
      return {
        nftId: toSafeInteger(normalizedNftId, 'nftId'),
        normalizedNftId,
        metadata: normalizeTokenMetadata(nft.metadata),
        destination: this.decodeDestinationAddress(nft.address ?? options.address),
      };
    });

    const { collectionTokenId, tokenKey, tokenPublicKey } =
      await this.resolveCollectionTokenContext(options.collectionTokenId, 'nft');

    let result: SendTransactionResult;
    try {
      result = await this.buildAndBroadcastUnsignedTransaction(
        (blindingKeys) => normalized.map((nft) =>
          UnsignedOutput.mintNft(
            nft.destination, blindingKeys.next(), tokenKey, tokenPublicKey, nft.nftId, nft.metadata,
          )
        ),
        options.selectedUtxos,
      );
    } catch (err) {
      throw augmentMintBroadcastError(err, collectionTokenId);
    }

    return {
      ...result,
      kind: 'nft',
      collectionTokenId,
      tokenIds: normalized.map((nft) => composeNftTokenId(collectionTokenId, nft.normalizedNftId)),
      tokenPublicKey: tokenPublicKey.serialize(),
      publicTokenId: publicTokenIdFromPublicKeyHex(tokenPublicKey.serialize()),
    };
  }

  /**
   * Broadcast a raw transaction hex via the connected backend.
   * @param rawTx - Serialized transaction hex
   * @returns Transaction hash returned by the server
   */
  async broadcastRawTransaction(rawTx: string): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.isConnected()) {
      throw new Error('Not connected to backend. Please reconnect before broadcasting.');
    }

    // Use the sync provider which holds the active connection
    const provider = this.syncProvider as any;
    if (typeof provider.broadcastTransaction === 'function') {
      return provider.broadcastTransaction(rawTx);
    }

    throw new Error('Connected backend does not support transaction broadcasting');
  }

  // ============================================================================
  // Output blinding key recovery
  //
  // A BLSCT output's public blinding point is on chain; the private scalar is
  // the sender's. Recovering it proves, after the fact, that this wallet
  // created the output — which is the only thing that identifies the sender of
  // a confidential payment. See src/blinding-key.ts for the derivation, which
  // is normative and shared with navio-core.
  // ============================================================================

  /**
   * Fetch and parse the transaction containing an output.
   */
  private async fetchOutputContext(ref: OutputRef): Promise<{
    /** Every input outid of the containing transaction, in wire order. */
    inputOutids: string[];
    outputHash: string;
    /** The on-chain point equal to k*G. See the note in this method. */
    blindingPublicKey: string;
  }> {
    if (!this.initialized) {
      await this.initialize();
    }
    if (!this.isConnected()) {
      throw new Error('Not connected to backend. Please reconnect before recovering blinding keys.');
    }
    if (!Number.isInteger(ref.vout) || ref.vout < 0) {
      throw new Error(`Invalid vout: ${ref.vout}`);
    }

    let rawTx: string;
    try {
      const fetched = await this.syncProvider.getRawTransaction(ref.txid, false);
      rawTx = typeof fetched === 'string' ? fetched : String((fetched as any)?.hex ?? '');
    } catch (err) {
      throw new Error(
        `Could not fetch transaction ${ref.txid}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!rawTx) {
      throw new Error(`Backend returned no raw transaction for ${ref.txid}`);
    }

    const parsed = parseTransaction(Buffer.from(rawTx, 'hex'));
    if (ref.vout >= parsed.outputs.length) {
      throw new Error(
        `Transaction ${ref.txid} has ${parsed.outputs.length} outputs; vout ${ref.vout} is out of range`
      );
    }
    if (parsed.inputHashes.length === 0) {
      throw new Error(
        `Transaction ${ref.txid} has no inputs, so it carries no outid to derive from ` +
        '(coinbase and staking outputs are not recoverable this way)'
      );
    }

    const output = parsed.outputs[ref.vout];

    // The public counterpart of the blinding scalar k is the output's
    // EPHEMERAL key, not the field that navio-core calls
    // `blsctData.blindingKey`.
    //
    // From navio-core's UnsignedOutput::GenerateKeys
    // (src/blsct/wallet/txfactory_global.cpp):
    //
    //     out.blsctData.ephemeralKey = PrivateKey(blindingKey).GetPoint();  // k*G
    //     out.blsctData.blindingKey  = sk * blindingKey;                    // k*sk_dest
    //
    // so only ephemeralKey equals k*G and only it verifies a signature made
    // with k. Comparing against blsctData.blindingKey would never match, and
    // a signature would never verify against it.
    const blindingPublicKey = output.keys?.ephemeralKey?.toLowerCase();
    if (!blindingPublicKey) {
      throw new Error(`Output ${ref.txid}:${ref.vout} carries no BLSCT keys`);
    }

    return {
      inputOutids: parsed.inputHashes,
      outputHash: output.outputHash,
      blindingPublicKey,
    };
  }

  /**
   * The derivation anchor for an output this wallet created, if the wallet can
   * still tell which of the transaction's inputs were its own.
   *
   * After block aggregation a transaction carries other senders' inputs too,
   * so the anchor is the canonical one over the subset this wallet owns.
   * Returns null when that subset cannot be determined, and the caller falls
   * back to scanning every input.
   *
   * @param inputOutids - Every input outid of the containing transaction
   */
  private async ownAnchorOutid(inputOutids: string[]): Promise<string | null> {
    if (!this.walletDB) {
      return null;
    }
    try {
      const owned = new Set((await this.walletDB.getAllOutputs()).map((output) => output.outputHash));
      return canonicalAnchorOutid(inputOutids.filter((outid) => owned.has(outid)));
    } catch {
      return null;
    }
  }

  /**
   * Recover the private blinding scalar of an output this wallet created.
   *
   * Tries the scalar persisted when the output was built, then falls back to
   * recomputing it from the wallet seed — which is what survives restoring the
   * wallet from its mnemonic alone. Either way the result is checked against
   * the public blinding point on chain before being returned, so a success is
   * proof rather than an assumption.
   *
   * Because Navio merges every non-coinbase transaction in a block into one,
   * an output's on-chain index is not the index its sender assigned, so the
   * derivation is searched over the first {@link MAX_OUTPUT_SEARCH} counters
   * rather than trusting `vout`, and over the first
   * {@link MAX_GENERATION_SEARCH} build generations of each, then the
   * generation-less derivation of navio-sdk 0.4 and earlier.
   *
   * Only works for outputs created by navio-sdk 0.2.0 or later (or a
   * navio-core wallet with recoverable blinding keys): earlier outputs used a
   * random scalar that was discarded.
   *
   * An encrypted wallet keeps the stored scalars encrypted; this also
   * encrypts any it still stores in plaintext (see
   * {@link sealStoredBlindingKeys}).
   *
   * @param ref - The output to recover
   * @returns The private scalar, the public point, and how it was obtained
   * @throws If the wallet is locked, the transaction cannot be fetched, or the
   *   output was not created by this wallet
   *
   * @example
   * ```typescript
   * const { blindingKey } = await client.recoverBlindingKey({ txid, vout: 0 });
   * ```
   */
  async recoverBlindingKey(ref: OutputRef): Promise<RecoveredBlindingKey> {
    const context = await this.fetchOutputContext(ref);

    if (!this.keyManager) {
      throw new Error('Client not initialized');
    }
    if (!this.keyManager.isUnlocked()) {
      throw new Error('Wallet is locked. Unlock it before recovering blinding keys.');
    }

    // Fast path: the scalar this wallet stored when it built the output.
    if (this.walletDB) {
      await this.sealStoredBlindingKeysOnce();
      const record = await this.walletDB.getOutputBlindingKey(context.outputHash);
      // Null when the record does not decrypt: sealed under an earlier
      // password. The derivation below finds the scalar anyway, and the
      // record is rewritten under the current one.
      const stored = record ? await openOutputBlindingKey(this.keyManager, record) : null;
      if (stored) {
        const scalar = Scalar.deserialize(stored);
        if (blindingPublicKeyHex(scalar) === context.blindingPublicKey) {
          return {
            blindingKey: stored,
            publicKey: context.blindingPublicKey,
            source: 'stored',
          };
        }
        // A stored value that does not match the chain is stale or foreign;
        // ignore it and let the derivation speak.
      }
    }

    // Fallback: recompute from the seed. Survives a seed-only restore.
    let seed: InstanceType<typeof Scalar>;
    try {
      seed = this.keyManager.getMasterSeedKey();
    } catch {
      // lock() can run while the stored-key lookup above is pending
      if (!this.keyManager.isUnlocked()) {
        throw new Error('Wallet is locked. Unlock it before recovering blinding keys.');
      }
      throw new Error(
        'This wallet has no HD seed (view-key-only wallets cannot recover blinding keys).'
      );
    }

    // The canonical anchor over our own inputs is what the sender derived
    // from, so it normally hits on the first try; every input is kept as a
    // fallback for when this wallet can no longer tell which were its own (a
    // partial rescan, say). A wrong anchor can only cost time — the search
    // verifies every candidate against the chain.
    const anchor = await this.ownAnchorOutid(context.inputOutids);
    const candidates = anchor === null ? context.inputOutids : [anchor, ...context.inputOutids];

    const match = searchBlindingKey(seed, candidates, context.blindingPublicKey);
    if (match) {
      const blindingKey = match.scalar.serialize().padStart(64, '0');
      if (this.walletDB) {
        // Restore the fast path (after a seed-only restore, or a password
        // change that left the stored record undecryptable). Best effort.
        try {
          await this.walletDB.saveOutputBlindingKey(
            context.outputHash,
            await sealOutputBlindingKey(this.keyManager, blindingKey),
          );
        } catch {
          // The derivation stays the source of truth.
        }
      }
      return {
        blindingKey,
        publicKey: context.blindingPublicKey,
        source: 'derived',
        counter: match.counter,
        anchorOutid: match.outid,
        generation: match.generation,
      };
    }

    throw new Error(
      `Could not recover the blinding key for ${ref.txid}:${ref.vout}. The output was not created ` +
      'by this wallet, or it was given a random key, which cannot be recovered: outputs built ' +
      `before navio-sdk 0.2.0, with randomBlindingKeys, past the first ${MAX_OUTPUT_SEARCH} outputs ` +
      `of their transaction, or after ${MAX_GENERATION_SEARCH} builds on the same inputs.`
    );
  }

  /**
   * Sign an arbitrary message with the blinding key of an output this wallet
   * created — a proof that this wallet was the sender of that output.
   *
   * The message is signed exactly as given, with no length prefix and no
   * hashing beyond what the BLS scheme does, so the returned signature
   * verifies under `Signature.verify(publicKey, message)` in navio-blsct.
   *
   * Note what this does and does not prove: it shows the signer created the
   * output, not that they currently own the funds. That is the right property
   * for a refund claim — the person who paid is the person entitled to the
   * reversal.
   *
   * @param options - The output and the message to sign
   * @returns The signature and the PUBLIC blinding key it verifies against
   *
   * @example
   * ```typescript
   * const { signature, blindingKey } = await client.signOutput({
   *   txid, vout: 0, message: `navio-hl-refund/v1|${txid}|0|wrong address`,
   * });
   * ```
   */
  async signOutput(options: SignOutputOptions): Promise<SignOutputResult> {
    const { txid, vout, message } = options;
    if (typeof message !== 'string') {
      throw new Error('message must be a string');
    }

    const recovered = await this.recoverBlindingKey({ txid, vout });
    const scalar = Scalar.deserialize(recovered.blindingKey);
    const signature = Signature.generate(scalar, message);

    return {
      signature: signature.serialize(),
      blindingKey: recovered.publicKey,
    };
  }

  // ============================================================================
  // RFQ / Atomic-Swap Trading (Navio p2pmsg bus)
  //
  // Light-wallet participation in on-chain atomic swaps, both as taker and as
  // maker, bridged through the connected ElectrumX server. Swap halves are
  // BLSCT transactions that deliberately output a token they do not input
  // (the received leg); the counterparty's half supplies it, so the combined
  // transaction balances per token and the aggregate BLS signature verifies.
  // Halves are always built and signed locally — keys never leave the client.
  // ============================================================================

  /**
   * Require the electrum backend and return its client. Trading needs the
   * ElectrumX RFQ bridge; the raw P2P backend does not carry it.
   */
  private getTradingClient(): ElectrumClient {
    if (!this.electrumClient) {
      throw new Error('Trading requires the electrum backend');
    }
    return this.electrumClient;
  }

  /**
   * Normalize a public tokenId to the daemon's token-hash argument:
   * 64-hex display-order hash, or the empty string for NAV. NFT sub-ids are
   * not supported by the swap protocol.
   */
  /**
   * Validate an `expiry` option: the daemon expects a unix time in SECONDS.
   * Catches the two common slips — a duration (e.g. the collection window in
   * minutes) or a millisecond timestamp — with an actionable message instead
   * of letting the daemon reject or, worse, silently expire the request.
   */
  private static assertUnixExpiry(expiry: number, name: string): void {
    if (!Number.isInteger(expiry) || expiry <= 0) {
      throw new Error(`${name} must be a positive integer unix time in seconds (got ${expiry})`);
    }
    const now = Math.floor(Date.now() / 1000);
    if (expiry < 1_000_000_000) {
      throw new Error(
        `${name} must be a unix time in seconds, not a duration (got ${expiry}); ` +
        'use Math.floor(Date.now() / 1000) + <seconds from now>'
      );
    }
    if (expiry > now * 100) {
      throw new Error(`${name} must be a unix time in seconds, not milliseconds (got ${expiry})`);
    }
    if (expiry <= now) {
      throw new Error(`${name} is already in the past (${expiry} <= now ${now})`);
    }
  }

  private static toDaemonToken(tokenId: string | null): string {
    if (tokenId === null) {
      return '';
    }
    const normalized = tokenId.toLowerCase().replace(/^0x/, '');
    if (normalized.length === TOKEN_ID_HEX_LENGTH
        && normalized.slice(TOKEN_HASH_HEX_LENGTH) !== TOKEN_ID_NO_SUBID_HEX) {
      throw new Error('NFT token ids (with sub-id) are not supported for swaps');
    }
    if (normalized.length !== TOKEN_HASH_HEX_LENGTH
        && normalized.length !== TOKEN_ID_HEX_LENGTH) {
      throw new Error(`Invalid tokenId length: expected ${TOKEN_HASH_HEX_LENGTH} or ${TOKEN_ID_HEX_LENGTH} hex chars`);
    }
    const hash = normalized.slice(0, TOKEN_HASH_HEX_LENGTH);
    return hash === DEFAULT_NAV_TOKEN_HASH_HEX ? '' : hash;
  }

  /** Map a daemon token-hash result back to a public tokenId (null = NAV). */
  private static fromDaemonToken(tokenHash: string): string | null {
    if (!tokenHash || tokenHash === DEFAULT_NAV_TOKEN_HASH_HEX) {
      return null;
    }
    return tokenHash;
  }

  private static parseQuoteSummary(raw: any): QuoteSummary {
    return {
      quoteId: raw.quote_id,
      fill: BigInt(raw.fill),
      sellCost: BigInt(raw.sell_cost),
      price: Number(raw.price),
      orderExpiry: Number(raw.order_expiry),
    };
  }

  /**
   * Parse and validate one pending quote request from the server. Throws on
   * a malformed entry: a 64-hex uuid, 64-hex token hashes (NFT ids are not
   * swappable), positive integer amounts and a 96-hex reply key.
   */
  private static parsePendingQuoteRequest(raw: any): PendingQuoteRequest {
    if (raw === null || typeof raw !== 'object') {
      throw new Error('Pending quote request is not an object');
    }
    const token = (value: unknown, name: string): string | null => {
      if (typeof value !== 'string' || (value !== '' && !HASH_HEX_RE.test(value.toLowerCase()))) {
        throw new Error(`Pending quote request has an invalid ${name}`);
      }
      return NavioClient.fromDaemonToken(value.toLowerCase());
    };
    const amount = (value: unknown, name: string): bigint => {
      if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') {
        throw new Error(`Pending quote request has an invalid ${name}`);
      }
      let parsed: bigint;
      try {
        parsed = BigInt(value);
      } catch {
        throw new Error(`Pending quote request has an invalid ${name}`);
      }
      if (parsed <= 0n) {
        throw new Error(`Pending quote request has a non-positive ${name}`);
      }
      return parsed;
    };
    const request: PendingQuoteRequest = {
      uuid: typeof raw.uuid === 'string' ? raw.uuid.toLowerCase() : raw.uuid,
      buyTokenId: token(raw.buy_token, 'buy_token'),
      sellTokenId: token(raw.sell_token, 'sell_token'),
      fill: amount(raw.fill, 'fill'),
      sellCost: amount(raw.sell_cost, 'sell_cost'),
      replyKey: typeof raw.reply_key === 'string' ? raw.reply_key.toLowerCase() : raw.reply_key,
    };
    NavioClient.assertPendingQuoteRequest(request);
    return request;
  }

  /** Parse a pending-request list, dropping malformed entries. */
  private static parsePendingQuoteRequests(raw: unknown): PendingQuoteRequest[] {
    if (!Array.isArray(raw)) {
      return [];
    }
    const parsed: PendingQuoteRequest[] = [];
    for (const entry of raw) {
      try {
        parsed.push(NavioClient.parsePendingQuoteRequest(entry));
      } catch (err) {
        // A malformed entry is never answerable; skip it rather than hide
        // the well-formed requests behind it, but say so, or a daemon format
        // change would just show an empty list.
        let shown: string;
        try {
          shown = JSON.stringify(entry) ?? String(entry);
        } catch {
          shown = String(entry);
        }
        console.warn(
          `Skipping malformed pending quote request: ${(err as Error)?.message ?? String(err)}: ${shown.slice(0, 200)}`
        );
      }
    }
    return parsed;
  }

  /** Validate a pending quote request's fields before signing anything for it. */
  private static assertPendingQuoteRequest(request: PendingQuoteRequest): void {
    if (typeof request?.uuid !== 'string' || !HASH_HEX_RE.test(request.uuid)) {
      throw new Error('Quote request uuid must be 64 lowercase hex chars');
    }
    if (typeof request.replyKey !== 'string'
        || request.replyKey.length !== REPLY_KEY_HEX_LENGTH
        || !/^[0-9a-f]+$/.test(request.replyKey)) {
      throw new Error(`Quote request replyKey must be ${REPLY_KEY_HEX_LENGTH} lowercase hex chars`);
    }
    if (typeof request.fill !== 'bigint' || request.fill <= 0n
        || typeof request.sellCost !== 'bigint' || request.sellCost <= 0n) {
      throw new Error('Quote request amounts must be positive');
    }
    // Throws on a malformed or NFT token id.
    NavioClient.toDaemonToken(request.buyTokenId);
    NavioClient.toDaemonToken(request.sellTokenId);
    if (NavioClient.toDaemonToken(request.buyTokenId) === NavioClient.toDaemonToken(request.sellTokenId)) {
      throw new Error('Quote request buys and sells the same token');
    }
  }

  /**
   * Why `request` falls outside `bounds`, or null when it is within them.
   * Mirrors the daemon's IntentStore::TryMatch: the taker buys tokenIn and
   * sells tokenOut, minSize <= fill <= maxSize, and the price clears
   * priceMin. The price check is exact: sellCost / fill >= priceMin / 1e8,
   * cross-multiplied in bigint.
   */
  private static quoteRequestOutsideBounds(
    request: PendingQuoteRequest,
    bounds: ReplyQuoteBounds,
  ): string | null {
    if (NavioClient.toDaemonToken(bounds.tokenInId) !== NavioClient.toDaemonToken(request.buyTokenId)
        || NavioClient.toDaemonToken(bounds.tokenOutId) !== NavioClient.toDaemonToken(request.sellTokenId)) {
      return 'token pair differs';
    }
    if (request.fill < bounds.minSize || request.fill > bounds.maxSize) {
      return `fill ${request.fill} outside [${bounds.minSize}, ${bounds.maxSize}]`;
    }
    if (request.sellCost * SWAP_PRICE_SCALE < request.fill * bounds.priceMin) {
      return `price ${request.sellCost}/${request.fill} below priceMin ${bounds.priceMin}/1e8`;
    }
    return null;
  }

  private static assertReplyQuoteBounds(bounds: ReplyQuoteBounds, name: string): void {
    if (bounds.minSize < 0n || bounds.maxSize < bounds.minSize) {
      throw new Error(`Invalid size band in ${name}`);
    }
    if (bounds.priceMin < 0n) {
      throw new Error(`${name}.priceMin must be non-negative`);
    }
  }

  /**
   * Open a request-for-quote to buy `amount` of a token, paying with another
   * (taker side). The daemon broadcasts the request over the encrypted p2p
   * messaging bus and collects maker quotes; poll {@link listQuotes} and
   * accept one with {@link acceptQuote} before `expiry`.
   *
   * @example
   * ```typescript
   * const req = await client.requestQuote({
   *   buyTokenId: token, sellTokenId: null,
   *   amount: 100_000_000n, expiry: Math.floor(Date.now() / 1000) + 300,
   * });
   * // later:
   * const quotes = await client.listQuotes(req.uuid);
   * ```
   */
  async requestQuote(options: RequestQuoteOptions): Promise<RequestQuoteResult> {
    if (options.amount <= 0n) {
      throw new Error('Amount must be positive');
    }
    NavioClient.assertUnixExpiry(options.expiry, 'expiry');
    const electrum = this.getTradingClient();
    const res = await electrum.rfqRequestQuote(
      NavioClient.toDaemonToken(options.buyTokenId),
      NavioClient.toDaemonToken(options.sellTokenId),
      toSafeInteger(options.amount, 'amount'),
      options.expiry,
    );
    return { uuid: res.uuid, replyKey: res.reply_key };
  }

  /**
   * List maker quotes collected so far for an open request, cheapest first.
   */
  async listQuotes(uuid: string, minFillRatio = 1.0): Promise<QuoteSummary[]> {
    const electrum = this.getTradingClient();
    const quotes = await electrum.rfqListQuotes(uuid, minFillRatio);
    return quotes.map(NavioClient.parseQuoteSummary);
  }

  /** Cancel an open request-for-quote, discarding its collected quotes. */
  async cancelQuoteRequest(uuid: string): Promise<boolean> {
    return this.getTradingClient().rfqCancel(uuid);
  }

  /**
   * Accept a collected quote (taker side): builds and signs this wallet's
   * unbalanced half — paying the quoted sell amount from its coins and
   * receiving the quoted fill of the buy token — and submits it; the server's
   * daemon combines it with the maker half and broadcasts the atomic swap.
   *
   * `maxPay` / `minRecv` are mandatory slippage bounds. The BLSCT balance
   * proof guarantees no funds move unless both halves commit the same
   * amounts, but it cannot protect against an unfavourable *rate* — these
   * bounds are the taker's only trust anchor against a malicious quote.
   *
   * A quote past its `orderExpiry` (beyond a 30-second clock-skew
   * allowance) is refused. Automatic coin selection skips coins committed to
   * this wallet's live standing orders and sent quotes. The spend lock is held
   * until the selected coins are marked spent or the submission fails, so
   * other spends and trades wait. When the outcome is unknown (the request
   * times out, or the server returns no valid transaction id) the coins stay
   * reserved for at least 30 minutes, so other trades do not pick them while
   * the swap may still confirm; {@link cancelSwapHalf} releases them early.
   * Like quote reservations, this is in memory only and plain sends ignore it.
   */
  async acceptQuote(options: AcceptQuoteOptions): Promise<AcceptQuoteResult> {
    const { uuid, quoteId, maxPay, minRecv } = options;
    if (maxPay === undefined || minRecv === undefined) {
      throw new Error('maxPay and minRecv slippage bounds are required');
    }
    const electrum = this.getTradingClient();

    const quotes = await this.listQuotes(uuid, 0);
    const quote = quotes.find((q) => q.quoteId === quoteId);
    if (!quote) {
      throw new Error(`Quote ${quoteId} not found for request ${uuid}`);
    }
    if (quote.sellCost > maxPay) {
      throw new Error(`Quote charges ${quote.sellCost} which exceeds maxPay ${maxPay}`);
    }
    if (quote.fill < minRecv) {
      throw new Error(`Quote delivers ${quote.fill} which is below minRecv ${minRecv}`);
    }
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(quote.orderExpiry) || quote.orderExpiry + QUOTE_EXPIRY_SKEW_SECONDS <= now) {
      throw new Error(
        `Quote ${quoteId} expired at ${quote.orderExpiry} (now ${now}); request a fresh quote`
      );
    }

    // Select, hand over and mark spent under the spend lock, like any other
    // spend: an overlapping send or trade must not pick the same coins.
    return this.withSpendLock(async () => {
      // The taker half pays no fee: the maker half over-funds the combined fee.
      const { halfHex, fee, spentInputs } = await this.buildSwapHalf({
        payTokenId: options.sellTokenId,
        payAmount: quote.sellCost,
        recvTokenId: options.buyTokenId,
        recvAmount: quote.fill,
        makerFee: false,
        selectedUtxos: options.selectedUtxos,
        excludeUtxos: await this.reservedSwapInputs(),
      });

      // When the outcome is unknown the swap may still confirm, so other
      // trades must keep off its coins until sync has had time to see it.
      const reserveUnresolved = (): void => this.reserveSwapInputs(
        spentInputs,
        Math.max(quote.orderExpiry, Math.floor(Date.now() / 1000) + UNRESOLVED_ACCEPT_RESERVE_SECONDS)
          + QUOTE_EXPIRY_SKEW_SECONDS,
      );

      let rawTxId: unknown;
      try {
        rawTxId = await electrum.rfqAcceptQuote(uuid, quoteId, halfHex);
      } catch (err) {
        if (NavioClient.isRequestTimeout(err)) {
          reserveUnresolved();
        }
        throw err;
      }
      const txId = typeof rawTxId === 'string' ? rawTxId.toLowerCase() : '';
      if (!HASH_HEX_RE.test(txId)) {
        // Do not record a spend under an id that names no transaction. The
        // half was submitted, so the swap may still confirm; the inputs show
        // as spent once sync sees it.
        reserveUnresolved();
        throw new Error(
          `Server returned an invalid transaction id for the accepted quote (${String(rawTxId).slice(0, 80)}). ` +
          'The swap may still have been broadcast; its inputs are not marked spent locally.'
        );
      }

      const { walletDB } = await this.ensureSpendReady();
      for (const outputHash of spentInputs) {
        await walletDB.markOutputSpent(outputHash, txId, 0);
      }

      return { txId, quote, fee };
    });
  }

  /**
   * Configure a maker swap intent on the connected daemon: offer to pay out
   * `tokenInId` for `tokenOutId` within a size band at a minimum price.
   * Matching inbound RFQ requests surface via
   * {@link getPendingQuoteRequests} / {@link subscribePendingQuoteRequests}
   * and are answered with {@link replyQuote}.
   *
   * The daemon's intents are shared by all clients of the same ElectrumX
   * server (any of them can add or clear one) and do not survive a daemon
   * restart. So the intent is also stored in this wallet, and
   * {@link replyQuote} signs only for requests within a stored, unexpired
   * intent; the daemon's copy only routes matching requests here.
   *
   * The daemon registers the intent first. If the wallet then fails to
   * store it, the daemon's copy is cleared again before the error is thrown,
   * so no intent is left on the daemon that the caller has no id for.
   *
   * @returns The daemon's id for the intent. Clear it with
   * {@link clearSwapIntent}, preferably by the `localId` that
   * {@link listLocalSwapIntents} reports for it.
   */
  async setSwapIntent(options: SwapIntentOptions): Promise<number> {
    if (options.minSize < 0n || options.maxSize < options.minSize) {
      throw new Error('Invalid size band');
    }
    if (options.priceMin < 0n) {
      throw new Error('priceMin must be non-negative');
    }
    NavioClient.assertUnixExpiry(options.expiry, 'expiry');
    const tokenIn = NavioClient.toDaemonToken(options.tokenInId);
    const tokenOut = NavioClient.toDaemonToken(options.tokenOutId);
    const electrum = this.getTradingClient();
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    const rawIntentId: unknown = await electrum.swapSetIntent(
      tokenIn,
      tokenOut,
      toSafeInteger(options.minSize, 'minSize'),
      toSafeInteger(options.maxSize, 'maxSize'),
      toSafeInteger(options.priceMin, 'priceMin'),
      options.expiry,
    );
    const intentId = typeof rawIntentId === 'number' || typeof rawIntentId === 'string'
      ? Number(rawIntentId)
      : Number.NaN;
    if (!Number.isSafeInteger(intentId) || intentId < 0
        || (typeof rawIntentId === 'string' && !/^\d+$/.test(rawIntentId))) {
      // Nothing to store or clear under: the result names no intent.
      throw new Error(
        `Daemon returned an invalid swap intent id (${String(rawIntentId).slice(0, 80)}); the intent was not stored`
      );
    }
    try {
      await this.walletDB.saveSwapIntent({
        localId: NavioClient.randomLocalId(),
        intentId,
        tokenInId: NavioClient.fromDaemonToken(tokenIn),
        tokenOutId: NavioClient.fromDaemonToken(tokenOut),
        minSize: options.minSize.toString(),
        maxSize: options.maxSize.toString(),
        priceMin: options.priceMin.toString(),
        expiry: options.expiry,
        createdAt: Math.floor(Date.now() / 1000),
      });
    } catch (err) {
      // Do not leave the daemon matching takers against an intent the caller
      // never got an id for.
      let cleared: string;
      try {
        await electrum.swapClearIntent(intentId);
        cleared = 'cleared it on the daemon again';
      } catch (clearErr) {
        cleared = `could not clear daemon intent ${intentId} (${(clearErr as Error)?.message ?? String(clearErr)}); ` +
          `clear it with clearSwapIntent(${intentId})`;
      }
      throw new Error(`Failed to store the swap intent locally (${(err as Error)?.message ?? String(err)}); ${cleared}`);
    }
    return intentId;
  }

  /**
   * Remove a maker swap intent. The wallet's stored copy is dropped first,
   * so {@link replyQuote} stops answering under it even if the daemon call
   * fails (or another client of the server already cleared the daemon's
   * copy); then the daemon's copy is cleared.
   *
   * Pass the intent's `localId` (from {@link listLocalSwapIntents}): it names
   * exactly one stored intent. A daemon id (the number
   * {@link setSwapIntent} returned) is not unique across daemons or daemon
   * restarts, so with a number only the newest stored intent under that id
   * is dropped. If no stored intent has that id, only the daemon is asked.
   *
   * @param id - The intent's `localId`, or the daemon's intent id
   * @returns Whether the daemon still held the intent
   * @throws If a `localId` names no stored intent
   */
  async clearSwapIntent(id: string | number): Promise<boolean> {
    const electrum = this.getTradingClient();
    const rows = await this.walletDB?.getSwapIntents() ?? [];
    let row: SwapIntentRow | undefined;
    if (typeof id === 'string') {
      row = rows.find((r) => r.localId === id);
      if (!row) {
        throw new Error(`Swap intent ${id} is not stored in this wallet`);
      }
    } else {
      // getSwapIntents is oldest first.
      row = rows.filter((r) => r.intentId === id).pop();
    }
    if (row) {
      await this.walletDB!.deleteSwapIntent(row.localId);
    }
    return electrum.swapClearIntent(row ? row.intentId : (id as number));
  }

  /**
   * The swap intents this wallet configured that have not expired: the terms
   * {@link replyQuote} answers within. Expired ones are dropped on the way.
   */
  async listLocalSwapIntents(): Promise<LocalSwapIntent[]> {
    return (await this.liveSwapIntentRows()).map((row) => ({
      localId: row.localId,
      intentId: row.intentId,
      tokenInId: row.tokenInId,
      tokenOutId: row.tokenOutId,
      minSize: BigInt(row.minSize),
      maxSize: BigInt(row.maxSize),
      priceMin: BigInt(row.priceMin),
      expiry: row.expiry,
      createdAt: row.createdAt,
    }));
  }

  private async liveSwapIntentRows(): Promise<SwapIntentRow[]> {
    if (!this.walletDB) {
      return [];
    }
    const now = Math.floor(Date.now() / 1000);
    const live: SwapIntentRow[] = [];
    for (const row of await this.walletDB.getSwapIntents()) {
      if (row.expiry <= now) {
        await this.walletDB.deleteSwapIntent(row.localId);
        continue;
      }
      live.push(row);
    }
    return live;
  }

  private static randomLocalId(): string {
    return Array.from(randomBytes(16)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * List the daemon's maker swap intents. These are shared by every client
   * of the server, so the list may include intents this wallet never set;
   * see {@link listLocalSwapIntents} for the wallet's own.
   */
  async listSwapIntents(): Promise<SwapIntent[]> {
    const intents = await this.getTradingClient().swapListIntents();
    return intents.map((raw: any) => ({
      id: Number(raw.id),
      tokenIn: NavioClient.fromDaemonToken(raw.token_in),
      tokenOut: NavioClient.fromDaemonToken(raw.token_out),
      minSize: BigInt(raw.min_size),
      maxSize: BigInt(raw.max_size),
      priceMin: BigInt(raw.price_min),
      expiry: Number(raw.expiry),
    }));
  }

  /**
   * List inbound RFQ requests that matched a swap intent and await a reply
   * (maker side). Answer with {@link replyQuote}. The daemon matched them
   * against all its intents, not only this wallet's; malformed entries are
   * dropped.
   */
  async getPendingQuoteRequests(): Promise<PendingQuoteRequest[]> {
    const pending = await this.getTradingClient().swapPendingRequests();
    return NavioClient.parsePendingQuoteRequests(pending);
  }

  /**
   * Subscribe to pending matched RFQ requests (maker side). The callback
   * fires with the full updated list whenever it changes.
   * @returns The current pending list
   */
  async subscribePendingQuoteRequests(
    callback: (pending: PendingQuoteRequest[]) => void,
  ): Promise<PendingQuoteRequest[]> {
    const electrum = this.getTradingClient();
    const current = await electrum.subscribeSwapPendingRequests((pending) => {
      callback(NavioClient.parsePendingQuoteRequests(pending));
    });
    return NavioClient.parsePendingQuoteRequests(current);
  }

  /** Stop pending quote request notifications. */
  async unsubscribePendingQuoteRequests(): Promise<boolean> {
    return this.getTradingClient().unsubscribeSwapPendingRequests();
  }

  /**
   * Answer a pending quote request (maker side): builds and signs this
   * wallet's unbalanced half — delivering the requested fill and receiving
   * the sell cost — and hands it to the daemon, which wraps it in a quote,
   * encrypts it to the taker's reply key and broadcasts it over the bus.
   *
   * The request comes from the server, and the daemon's intents are shared
   * by all its clients, so it is checked against this wallet's own terms
   * before anything is signed: it must fall within an unexpired intent set
   * with {@link setSwapIntent} on this wallet (token pair, size band, exact
   * price floor), or within `options.bounds` when given. Anything else is
   * refused.
   *
   * The half over-funds the transaction fee so the taker can accept with a
   * fee-free half. Automatic coin selection skips coins committed to this
   * wallet's live standing orders, other sent quotes and unresolved
   * acceptQuote calls.
   *
   * The quote's coins are then reserved until `orderExpiry` (plus the
   * 30-second skew allowance takers get), so {@link broadcastOrder},
   * {@link acceptQuote} and further replies do not commit them again while
   * the taker can still accept. {@link cancelSwapHalf} releases them early.
   * This reservation is held in memory only: it does not survive a restart
   * of the client, and plain sends ignore it.
   *
   * **The signed half does not expire.** `orderExpiry` is daemon metadata
   * only: the taker's daemon stops offering the quote after it, but the half
   * itself stays valid, and whoever holds it (the taker, the server) can
   * complete the swap at these terms until one of its inputs is spent. To
   * withdraw a quote that was not accepted, call {@link cancelSwapHalf} with
   * the returned `inputs`.
   */
  async replyQuote(options: ReplyQuoteOptions): Promise<MakerQuoteResult> {
    const { request } = options;
    NavioClient.assertPendingQuoteRequest(request);
    const electrum = this.getTradingClient();
    const orderExpiry = options.orderExpiry ?? Math.floor(Date.now() / 1000) + 600;
    await this.assertQuoteRequestAuthorized(request, options.bounds);

    // The maker pays what the taker buys, and receives what the taker sells.
    // Select and reserve under the lock, so no other trade picks the coins
    // while the quote is open.
    const { halfHex, fee, spentInputs } = await this.withSpendLock(async () => {
      const half = await this.buildSwapHalf({
        payTokenId: request.buyTokenId,
        payAmount: request.fill,
        recvTokenId: request.sellTokenId,
        recvAmount: request.sellCost,
        makerFee: true,
        selectedUtxos: options.selectedUtxos,
        excludeUtxos: await this.reservedSwapInputs(),
      });
      this.reserveSwapInputs(half.spentInputs, orderExpiry + QUOTE_EXPIRY_SKEW_SECONDS);
      return half;
    });

    let quoteId: string;
    try {
      quoteId = await electrum.swapSendQuote(
        request.uuid,
        request.replyKey,
        halfHex,
        NavioClient.toDaemonToken(request.buyTokenId),
        NavioClient.toDaemonToken(request.sellTokenId),
        toSafeInteger(request.fill, 'fill'),
        toSafeInteger(request.sellCost, 'sellCost'),
        orderExpiry,
      );
    } catch (err) {
      // A timed-out call may still have sent the quote: keep the coins
      // reserved until it expires. Any other failure sent nothing.
      if (!NavioClient.isRequestTimeout(err)) {
        this.releaseSwapInputs(spentInputs);
      }
      throw err;
    }

    return { quoteId, fee, halfTxHex: halfHex, inputs: spentInputs };
  }

  /**
   * Refuse a quote request outside the maker's own terms: `bounds` when
   * given, else this wallet's stored, unexpired swap intents.
   */
  private async assertQuoteRequestAuthorized(
    request: PendingQuoteRequest,
    bounds?: ReplyQuoteBounds,
  ): Promise<void> {
    if (bounds !== undefined) {
      NavioClient.assertReplyQuoteBounds(bounds, 'bounds');
      const reason = NavioClient.quoteRequestOutsideBounds(request, bounds);
      if (reason !== null) {
        throw new Error(`Quote request ${request.uuid.slice(0, 16)}... is outside the given bounds: ${reason}`);
      }
      return;
    }
    const intents = await this.listLocalSwapIntents();
    if (intents.length === 0) {
      throw new Error(
        'This wallet has no unexpired swap intent to answer under. Set one with setSwapIntent, ' +
        'or pass bounds to replyQuote.'
      );
    }
    const reasons: string[] = [];
    for (const intent of intents) {
      const reason = NavioClient.quoteRequestOutsideBounds(request, intent);
      if (reason === null) {
        return;
      }
      reasons.push(`intent ${intent.intentId}: ${reason}`);
    }
    throw new Error(
      `Quote request ${request.uuid.slice(0, 16)}... matches none of this wallet's swap intents (${reasons.join('; ')})`
    );
  }

  /**
   * Publish a standing swap order (maker side): a pre-signed half offering
   * `offerAmount` of `offerTokenId` for `wantAmount` of `wantTokenId`. Peers
   * cache it (up to 14 days) and can answer matching RFQs with it while this
   * wallet is offline.
   *
   * **The signed half does not expire.** `expiry` only tells peers when to
   * drop the order from their caches; every peer that cached the half can
   * still complete the swap at these terms until one of its inputs is spent.
   * Its coins stay reserved against this wallet's other trades while the
   * order is tracked (see {@link listStandingOrders}). Withdraw an order with
   * {@link cancelSwapHalf} (`{ orderId: localId }`); forgetStandingOrder
   * alone does not.
   */
  async broadcastOrder(options: BroadcastOrderOptions): Promise<MakerQuoteResult> {
    if (options.offerAmount <= 0n || options.wantAmount <= 0n) {
      throw new Error('Amounts must be positive');
    }
    NavioClient.assertUnixExpiry(options.expiry, 'expiry');
    const electrum = this.getTradingClient();

    // Reserve atomically: reading the reservations, selecting coins and
    // recording this order happen under one lock, so concurrent calls cannot
    // pick the same coins.
    const { row, halfHex, fee, spentInputs } = await this.withSpendLock(async () => {
      // Coins committed to other live standing orders are off limits: the
      // network's order cache refuses an order spending an input of a stored
      // order, and only evicts orders on expiry or when an input is spent.
      // Coins of open quotes and unresolved accepts are off limits either way.
      const reserved = options.reserveInputs === false
        ? this.reservedQuoteInputs()
        : await this.reservedSwapInputs();

      const half = await this.buildSwapHalf({
        payTokenId: options.offerTokenId,
        payAmount: options.offerAmount,
        recvTokenId: options.wantTokenId,
        recvAmount: options.wantAmount,
        makerFee: true,
        selectedUtxos: options.selectedUtxos,
        excludeUtxos: reserved,
      });

      // Track the order BEFORE broadcasting. The daemon grinds proof-of-work
      // before it answers, so a timed-out call may still have published the
      // order; recording first keeps those coins reserved either way.
      const orderRow: StandingOrderRow = {
        localId: NavioClient.randomLocalId(),
        quoteId: null,
        status: 'unconfirmed',
        offerTokenId: options.offerTokenId,
        offerAmount: options.offerAmount.toString(),
        wantTokenId: options.wantTokenId,
        wantAmount: options.wantAmount.toString(),
        expiry: options.expiry,
        inputs: half.spentInputs,
        halfTxHex: half.halfHex,
        fee: half.fee.toString(),
        createdAt: Math.floor(Date.now() / 1000),
      };
      await this.saveStandingOrderRow(orderRow);
      return { row: orderRow, ...half };
    });
    const { localId } = row;

    let quoteId: string;
    try {
      quoteId = await electrum.swapBroadcastOrder(
        halfHex,
        NavioClient.toDaemonToken(options.offerTokenId),
        toSafeInteger(options.offerAmount, 'offerAmount'),
        NavioClient.toDaemonToken(options.wantTokenId),
        toSafeInteger(options.wantAmount, 'wantAmount'),
        options.expiry,
      );
    } catch (err) {
      if (NavioClient.isRequestTimeout(err)) {
        // Outcome unknown: keep the reservation (status stays 'unconfirmed').
        throw new Error(
          `${(err as Error).message}. The daemon may still have published the order; its ${spentInputs.length} ` +
          `input(s) stay reserved locally until it expires (${new Date(options.expiry * 1000).toISOString()}). ` +
          `Call forgetStandingOrder('${localId}') to release them if you know it was not published.`
        );
      }
      await this.deleteStandingOrderRow(localId);
      throw err;
    }

    await this.saveStandingOrderRow({ ...row, quoteId, status: 'live' });
    return { quoteId, fee, halfTxHex: halfHex, inputs: spentInputs, localId };
  }

  /**
   * Standing orders this wallet published and still tracks: live ones and
   * ones whose broadcast timed out (outcome unknown). Orders that expired,
   * or whose inputs were spent on chain (the network evicts those too), are
   * dropped from the store on the way.
   */
  async listStandingOrders(): Promise<StandingOrderRecord[]> {
    const rows = await this.liveStandingOrderRows();
    return rows.map((row) => ({
      localId: row.localId,
      quoteId: row.quoteId,
      status: row.status,
      offerTokenId: row.offerTokenId,
      offerAmount: BigInt(row.offerAmount),
      wantTokenId: row.wantTokenId,
      wantAmount: BigInt(row.wantAmount),
      expiry: row.expiry,
      inputs: [...row.inputs],
      halfTxHex: row.halfTxHex,
      fee: BigInt(row.fee),
      createdAt: row.createdAt,
    }));
  }

  /**
   * Stop tracking a standing order (by local id or quote id), releasing its
   * inputs for new orders. This is local bookkeeping only and does NOT
   * withdraw the order: peers keep relaying it until it expires or an input
   * is spent, and its signed half stays valid until an input is spent, so a
   * taker can still fill it. A new order built from the same coins is also
   * rejected while the old one is cached. To withdraw it, use
   * {@link cancelSwapHalf}.
   */
  async forgetStandingOrder(id: string): Promise<boolean> {
    const rows = await this.walletDB?.getStandingOrders() ?? [];
    const row = rows.find((r) => r.localId === id || r.quoteId === id);
    if (!row) {
      return false;
    }
    await this.deleteStandingOrderRow(row.localId);
    return true;
  }

  /**
   * Cancel a signed swap half (maker side): spend its inputs back to this
   * wallet, which invalidates the half. Use it to withdraw a standing order
   * (`{ orderId }`, its local id or quote id) or a quote sent with
   * {@link replyQuote} (`{ inputs }`, the `inputs` it returned).
   *
   * This is the only way to retract a half. Its `orderExpiry` / `expiry` is
   * daemon metadata: daemons stop relaying it then, but the half has no
   * expiry the chain enforces, and anyone who saw it can complete the swap
   * until one of its inputs is spent.
   *
   * Spending one input is enough. When the half has NAV inputs, they are
   * swept back to the wallet's primary address with the fee taken from them;
   * otherwise its token inputs are sent there, with the fee paid from other
   * NAV. Either way the cancel costs a normal transaction fee. That fee coin
   * is never one reserved by another standing order, sent quote or unresolved
   * acceptQuote, and the cancel runs under the spend lock, so no other
   * spend or trade selects coins meanwhile. The tracked standing order, if any, is
   * dropped, and the half's coins are released.
   *
   * Fails if an input is already spent (the half is then already unusable),
   * or is not a confirmed coin of this wallet.
   */
  async cancelSwapHalf(options: CancelSwapHalfOptions): Promise<CancelSwapHalfResult> {
    return this.withSpendLock(() => this.cancelSwapHalfLocked(options));
  }

  private async cancelSwapHalfLocked(options: CancelSwapHalfOptions): Promise<CancelSwapHalfResult> {
    let inputs: string[];
    let orderRow: StandingOrderRow | undefined;
    if (options.orderId !== undefined) {
      const rows = await this.walletDB?.getStandingOrders() ?? [];
      orderRow = rows.find((r) => r.localId === options.orderId || r.quoteId === options.orderId);
      if (!orderRow) {
        throw new Error(`Standing order ${options.orderId} is not tracked by this wallet; pass its inputs instead`);
      }
      inputs = orderRow.inputs;
    } else {
      inputs = options.inputs ?? [];
    }
    if (inputs.length === 0) {
      throw new Error('cancelSwapHalf needs the half\'s inputs or a standing order id');
    }

    const { keyManager } = await this.ensureSpendReady();
    const byHash = new Map((await this.getAllOutputs()).map((o) => [o.outputHash, o]));
    const coins: WalletOutput[] = [];
    for (const hash of inputs) {
      const coin = byHash.get(hash);
      if (!coin || coin.blockHeight <= 0) {
        throw new Error(`Swap half input ${hash.slice(0, 16)}... is not a confirmed coin of this wallet`);
      }
      if (coin.isSpent) {
        throw new Error(
          `Swap half input ${hash.slice(0, 16)}... is already spent` +
          `${coin.spentTxHash ? ` (tx ${coin.spentTxHash})` : ''}; the half can no longer complete`
        );
      }
      coins.push(coin);
    }

    const address = keyManager.getSubAddressBech32m({ account: 0, address: 0 }, this.getNetwork());
    const navCoins = coins.filter((coin) => coin.tokenId === null);
    const spend = navCoins.length > 0
      ? navCoins
      : coins.filter((coin) => coin.tokenId === coins[0].tokenId);
    const amount = spend.reduce((sum, coin) => sum + coin.amount, 0n);
    // A token-only half needs a NAV fee coin from elsewhere in the wallet: it
    // must not be a coin another live half (or unresolved accept) commits.
    const ownInputs = new Set(inputs);
    const reserved = new Set([...await this.reservedSwapInputs()].filter((hash) => !ownInputs.has(hash)));
    const result = await this.sendTransactionLocked({
      address,
      amount,
      subtractFeeFromAmount: navCoins.length > 0,
      tokenId: navCoins.length > 0 ? null : spend[0].tokenId,
      selectedUtxos: spend.map((coin) => coin.outputHash),
    }, reserved);

    // The half is invalid now: its other coins are free again.
    this.releaseSwapInputs(inputs);
    const spentInputs = spend.map((coin) => coin.outputHash);
    const spentSet = new Set(spentInputs);
    for (const row of await this.walletDB?.getStandingOrders() ?? []) {
      if (row.localId === orderRow?.localId || row.inputs.some((hash) => spentSet.has(hash))) {
        await this.deleteStandingOrderRow(row.localId);
      }
    }
    return { txId: result.txId, fee: result.fee, spentInputs };
  }

  /**
   * Coins committed by trades that have no standing-order row: sent quotes
   * (until their `orderExpiry` plus skew) and acceptQuote calls whose outcome
   * is unknown (a timeout, or a reply that is not a transaction id). outputHash -> unix time the
   * reservation lapses. In memory only.
   */
  private swapInputReservations = new Map<string, number>();

  private reserveSwapInputs(hashes: readonly string[], until: number): void {
    for (const hash of hashes) {
      this.swapInputReservations.set(hash, Math.max(until, this.swapInputReservations.get(hash) ?? 0));
    }
  }

  private releaseSwapInputs(hashes: readonly string[]): void {
    for (const hash of hashes) this.swapInputReservations.delete(hash);
  }

  /** Inputs of sent quotes and unresolved accepts, pruning lapsed ones. */
  private reservedQuoteInputs(): Set<string> {
    const now = Math.floor(Date.now() / 1000);
    const reserved = new Set<string>();
    for (const [hash, until] of this.swapInputReservations) {
      if (until <= now) {
        this.swapInputReservations.delete(hash);
      } else {
        reserved.add(hash);
      }
    }
    return reserved;
  }

  /** Every coin a trade must not select: standing orders, sent quotes, unresolved accepts. */
  private async reservedSwapInputs(): Promise<Set<string>> {
    const reserved = await this.reservedStandingOrderInputs();
    for (const hash of this.reservedQuoteInputs()) reserved.add(hash);
    return reserved;
  }

  private static isRequestTimeout(err: unknown): boolean {
    return err instanceof Error && /^Request timeout for method/.test(err.message);
  }

  private async saveStandingOrderRow(row: StandingOrderRow): Promise<void> {
    if (!this.walletDB) {
      throw new Error('Client not initialized');
    }
    await this.walletDB.saveStandingOrder(row);
  }

  private async deleteStandingOrderRow(localId: string): Promise<void> {
    await this.walletDB?.deleteStandingOrder(localId);
  }

  /**
   * Tracked standing orders still worth reserving coins for, pruning expired
   * ones and ones with an input already spent (mirrors the daemon's order
   * cache eviction rules).
   */
  private async liveStandingOrderRows(): Promise<StandingOrderRow[]> {
    if (!this.walletDB) {
      return [];
    }
    const rows = await this.walletDB.getStandingOrders();
    if (rows.length === 0) {
      return [];
    }
    const now = Math.floor(Date.now() / 1000);
    const spent = new Set(
      (await this.getAllOutputs()).filter((o) => o.isSpent).map((o) => o.outputHash),
    );
    const live: StandingOrderRow[] = [];
    for (const row of rows) {
      const evicted = row.expiry <= now || row.inputs.some((hash) => spent.has(hash));
      if (evicted) {
        await this.deleteStandingOrderRow(row.localId);
        continue;
      }
      live.push(row);
    }
    return live;
  }

  private async reservedStandingOrderInputs(): Promise<Set<string>> {
    const reserved = new Set<string>();
    for (const row of await this.liveStandingOrderRows()) {
      for (const hash of row.inputs) reserved.add(hash);
    }
    return reserved;
  }

  /**
   * Build and sign an unbalanced swap half; callers run it inside
   * {@link withSpendLock}. Inputs cover `payAmount` of the
   * pay token (plus the fee, when this half funds it); outputs are the
   * received leg (recv token, no matching input — the counterparty's half
   * supplies it), pay-token change, and NAV change when the fee is funded
   * from separate NAV inputs.
   *
   * Fee: a taker half sets fee = 0 (the maker over-funds); a maker half
   * iterates to the consensus-required fee for its own size plus a fixed
   * allowance covering the taker's fee-free half.
   */
  private async buildSwapHalf(params: {
    payTokenId: string | null;
    payAmount: bigint;
    recvTokenId: string | null;
    recvAmount: bigint;
    makerFee: boolean;
    selectedUtxos?: string[];
    /** outputHashes never to select (reserved by standing orders, quotes or unresolved accepts) */
    excludeUtxos?: Set<string>;
  }): Promise<{ halfHex: string; fee: bigint; spentInputs: string[] }> {
    NavioClient.assertNoDuplicateSelection(params.selectedUtxos);
    const { keyManager, walletDB } = await this.ensureSpendReady();
    const { payAmount, recvAmount, makerFee } = params;
    if (payAmount <= 0n || recvAmount <= 0n) {
      throw new Error('Swap amounts must be positive');
    }

    // Resolve token ids to the wallet's stored representation.
    const allOutputs = await this.getAllOutputs();
    const resolveToken = (tokenId: string | null): { publicId: string | null; blsct: InstanceType<typeof TokenId> } => {
      if (tokenId === null) {
        return { publicId: null, blsct: TokenId.default() };
      }
      const normalized = resolveRequestedTokenId(tokenId, allOutputs);
      return { publicId: normalized, blsct: TokenId.deserialize(publicToStoredTokenIdHex(normalized)) };
    };
    const pay = resolveToken(params.payTokenId);
    const recv = params.recvTokenId === null
      ? { publicId: null, blsct: TokenId.default() }
      : (() => {
        // The recv token may not appear in this wallet yet; fall back to the
        // raw public id when resolution finds no owned outputs.
        try {
          return resolveToken(params.recvTokenId);
        } catch {
          return {
            publicId: params.recvTokenId,
            blsct: TokenId.deserialize(publicToStoredTokenIdHex(params.recvTokenId!)),
          };
        }
      })();

    // resolveRequestedTokenId already yields the stored representation, so
    // compare stored tokenIds directly (same convention as sendTransaction's
    // token branch). NAV outputs are stored with tokenId === null.
    const exclude = params.excludeUtxos ?? new Set<string>();
    const spendable = (utxo: WalletOutput, publicId: string | null): boolean =>
      !utxo.isSpent &&
      !utxo.isStakedCommitment &&
      utxo.blockHeight > 0 &&
      utxo.tokenId === publicId &&
      !exclude.has(utxo.outputHash);
    const payUtxos = allOutputs.filter((utxo) => spendable(utxo, pay.publicId));
    const navUtxos = pay.publicId === null
      ? payUtxos
      : allOutputs.filter((utxo) => spendable(utxo, null));

    const manualHashes = params.selectedUtxos ?? [];
    const manualPay: WalletOutput[] = [];
    const manualNav: WalletOutput[] = [];
    if (manualHashes.length > 0) {
      const payByHash = new Map(payUtxos.map((utxo) => [utxo.outputHash, utxo]));
      const navByHash = new Map(navUtxos.map((utxo) => [utxo.outputHash, utxo]));
      for (const hash of manualHashes) {
        if (exclude.has(hash)) {
          throw new Error(
            `Selected UTXO ${hash.slice(0, 16)}... is reserved by one of this wallet's standing orders, ` +
            'sent quotes or unresolved quote accepts (see listStandingOrders / forgetStandingOrder / cancelSwapHalf)'
          );
        }
        const payUtxo = payByHash.get(hash);
        if (payUtxo) {
          manualPay.push(payUtxo);
          continue;
        }
        const navUtxo = navByHash.get(hash);
        if (navUtxo) {
          manualNav.push(navUtxo);
          continue;
        }
        throw new Error(`Selected UTXO not found or not spendable: ${hash.slice(0, 16)}...`);
      }
    }

    // Receive the swapped leg on the wallet's primary subaddress: it is part
    // of the tracked subaddress pool, so the scanner detects the output when
    // the swap confirms (a freshly generated destination would not be).
    const recvDestination = keyManager.getSubAddress({ account: 0, address: 0 });
    const changeSubAddr = this.getChangeSubAddress();

    // Assigned once coin selection below has settled; a swap half's outputs are
    // only ever built inside the fee loop, which runs after that.
    let blindingKeys = BlindingKeyAllocator.random();

    const buildOutputs = (
      payChange: bigint,
      navChange: bigint,
    ): InstanceType<typeof UnsignedOutput>[] => {
      blindingKeys.reset();
      const outputs: InstanceType<typeof UnsignedOutput>[] = [];
      // The received leg: an output with no matching input in this half.
      outputs.push(this.toUnsignedOutput(TxOut.generate(
        recvDestination, toSafeInteger(recvAmount, 'recvAmount'), 'swap-recv', recv.blsct,
        TxOutputType.Normal, 0, false, blindingKeys.next(),
      )));
      if (payChange > 0n) {
        outputs.push(this.toUnsignedOutput(TxOut.generate(
          changeSubAddr, toSafeInteger(payChange, 'pay change'), '', pay.blsct,
          TxOutputType.Normal, 0, false, blindingKeys.next(),
        )));
      }
      if (navChange > 0n) {
        outputs.push(this.toUnsignedOutput(TxOut.generate(
          changeSubAddr, toSafeInteger(navChange, 'NAV change'), '', TokenId.default(),
          TxOutputType.Normal, 0, false, blindingKeys.next(),
        )));
      }
      return outputs;
    };

    const payIsNav = pay.publicId === null;
    const feeGuess = makerFee
      ? BigInt(4 * DEFAULT_FEE_PER_COMPONENT) + MAKER_TAKER_FEE_ALLOWANCE
      : 0n;

    // Select pay-token inputs (covering the fee too when paying in NAV).
    let selectedPay: WalletOutput[];
    let totalPayIn: bigint;
    if (manualPay.length > 0) {
      selectedPay = manualPay;
      totalPayIn = manualPay.reduce((sum, utxo) => sum + utxo.amount, 0n);
    } else {
      ({ selected: selectedPay, totalIn: totalPayIn } = NavioClient.selectInputsByAmount(
        payUtxos, payAmount + (payIsNav ? feeGuess : 0n),
      ));
    }
    if (totalPayIn < payAmount) {
      throw new Error(
        `Insufficient funds: need ${payAmount} of the pay token but only have ${totalPayIn}`
      );
    }

    // Select separate NAV inputs for the fee when paying with a token.
    let selectedNav: WalletOutput[] = manualNav;
    let totalNavIn = manualNav.reduce((sum, utxo) => sum + utxo.amount, 0n);
    if (makerFee && !payIsNav && selectedNav.length === 0) {
      ({ selected: selectedNav, totalIn: totalNavIn } = NavioClient.selectInputsByAmount(
        navUtxos, feeGuess,
      ));
      if (totalNavIn === 0n) {
        throw new Error('No unspent NAV outputs available to fund the swap fee');
      }
    }

    const makeInputs = (): Array<{ output: WalletOutput; tokenId: InstanceType<typeof TokenId> }> => [
      ...selectedPay.map((output) => ({ output, tokenId: pay.blsct })),
      ...selectedNav.filter(() => !payIsNav).map((output) => ({ output, tokenId: TokenId.default() })),
    ];

    // Selection has settled, so the canonical anchor over this half's own
    // inputs is fixed and the blinding keys can be derived from it.
    //
    // A swap half is later aggregated with the counterparty's half, so the
    // combined transaction carries their inputs too and its first input may
    // well be theirs. That is fine: the anchor is canonical over *our* inputs
    // rather than positional, and recovery falls back to scanning every input
    // of the containing transaction, so these outputs stay recoverable from
    // the seed alone. The scalars are also persisted below, keyed by output
    // hash — which aggregation does not change — as the fast path.
    blindingKeys = await this.makeBlindingKeyAllocator(makeInputs());

    // Fee fixpoint. Taker halves pay 0; maker halves must clear the consensus
    // minimum for their own signed size plus the taker allowance.
    let fee = 0n;
    let halfHex = '';
    for (let i = 0; i < 6; i++) {
      const feeFromNav = payIsNav ? fee : 0n;
      const payChange = totalPayIn - payAmount - feeFromNav;
      const navChange = payIsNav ? 0n : totalNavIn - fee;
      if (payChange < 0n) {
        throw new Error(
          `Insufficient funds: need ${payAmount + feeFromNav} (amount + fee) but only have ${totalPayIn}`
        );
      }
      if (navChange < 0n) {
        throw new Error(
          `Insufficient NAV funds for the swap fee: need ${fee} but only have ${totalNavIn}`
        );
      }

      const outputs = buildOutputs(payChange, navChange);
      const { rawTx } = this.signUnsignedTransaction(makeInputs(), outputs, fee);
      halfHex = rawTx;

      if (!makerFee) {
        break;
      }
      const required = requiredBlsctFee(rawTx.length / 2) + MAKER_TAKER_FEE_ALLOWANCE;
      if (fee >= required) {
        break;
      }
      fee = required;
    }

    await this.persistBlindingKeys(walletDB, halfHex, blindingKeys);

    return {
      halfHex,
      fee,
      spentInputs: [
        ...selectedPay.map((utxo) => utxo.outputHash),
        ...(payIsNav ? [] : selectedNav.map((utxo) => utxo.outputHash)),
      ],
    };
  }

  /**
   * Decode a bech32m address string into a SubAddr for use as a destination.
   */
  private static decodeAddress(addressStr: string): InstanceType<typeof SubAddr> {
    try {
      const dpk = Address.decode(addressStr);
      return SubAddr.fromDoublePublicKey(dpk);
    } catch (err: any) {
      throw new Error(`Invalid address "${addressStr}": ${err.message}`);
    }
  }

  /**
   * Decode a destination address, first checking that its bech32 prefix
   * belongs to the network this client is configured for. Catches wallets
   * that mix up networks (e.g. a testnet address sent to a mainnet client)
   * before an invalid transaction is built and broadcast.
   */
  private decodeDestinationAddress(addressStr: string): InstanceType<typeof SubAddr> {
    const network = this.getNetwork();
    const expectedHrp = NETWORK_ADDRESS_HRP[network];
    const separator = addressStr.lastIndexOf('1');
    const hrp = separator > 0 ? addressStr.slice(0, separator).toLowerCase() : '';
    if (expectedHrp && hrp && hrp !== expectedHrp) {
      const addressNetworks = Object.entries(NETWORK_ADDRESS_HRP)
        .filter(([, prefix]) => prefix === hrp)
        .map(([net]) => net);
      const belongsTo = addressNetworks.length > 0 ? addressNetworks.join('/') : `unknown network (prefix "${hrp}")`;
      throw new Error(
        `Address "${addressStr.slice(0, 12)}…" is a ${belongsTo} address, but this client is configured for ${network} ` +
        `(expected prefix "${expectedHrp}1…").`
      );
    }
    return NavioClient.decodeAddress(addressStr);
  }

  /**
   * Select UTXOs to cover the target amount.
   * Uses a simple largest-first strategy.
   */
  private static selectInputs(
    utxos: WalletOutput[],
    targetAmount: bigint,
    subtractFee: boolean,
  ): { selected: WalletOutput[]; totalIn: bigint } {
    // Sort descending by amount for efficient selection
    const sorted = [...utxos].sort((a, b) => {
      if (b.amount > a.amount) return 1;
      if (b.amount < a.amount) return -1;
      return 0;
    });

    const selected: WalletOutput[] = [];
    let totalIn = 0n;

    for (const utxo of sorted) {
      selected.push(utxo);
      totalIn += utxo.amount;

      // Estimate fee with current selection
      const numComponents = selected.length + 2;
      const estimatedFee = BigInt(numComponents * DEFAULT_FEE_PER_COMPONENT);
      const needed = subtractFee ? targetAmount : targetAmount + estimatedFee;

      if (totalIn >= needed) {
        return { selected, totalIn };
      }
    }

    // Not enough, but return what we have; the caller will check and throw
    return { selected, totalIn };
  }

  private static selectInputsByAmount(
    utxos: WalletOutput[],
    targetAmount: bigint,
  ): { selected: WalletOutput[]; totalIn: bigint } {
    const sorted = [...utxos].sort((a, b) => {
      if (b.amount > a.amount) return 1;
      if (b.amount < a.amount) return -1;
      return 0;
    });

    const selected: WalletOutput[] = [];
    let totalIn = 0n;

    for (const utxo of sorted) {
      selected.push(utxo);
      totalIn += utxo.amount;

      if (totalIn >= targetAmount) {
        return { selected, totalIn };
      }
    }

    return { selected, totalIn };
  }

  /**
   * Run `fn` with this client's spend lock held, after every spend started
   * before it has finished.
   *
   * Every path that selects wallet outputs and broadcasts a transaction
   * spending them must run its select → sign → broadcast → markOutputSpent
   * sequence inside this lock; otherwise two overlapping spends select the
   * same outputs before either marks them spent, and the second is rejected
   * as a double spend. That includes swap halves: a taker half's inputs are
   * marked spent once it is handed over, and a standing order's are reserved
   * once its row is saved.
   *
   * Not reentrant: `fn` must not call another public spend method (or this)
   * — it would wait on itself forever.
   */
  private async withSpendLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.spendLockTail;
    let release!: () => void;
    this.spendLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Refuse a non-bigint amount up front, before it reaches bigint arithmetic
   * (where a number throws "Cannot mix BigInt and other types").
   */
  private static assertBigintAmount(value: unknown, fieldName: string): void {
    if (typeof value !== 'bigint') {
      throw new Error(
        `${fieldName} must be a bigint in satoshis (e.g. 100_000_000n for 1 NAV), got ${typeof value}`
      );
    }
  }

  /** Refuse a manual input selection that names an output more than once. */
  private static assertNoDuplicateSelection(selectedUtxos: string[] | undefined): void {
    if (selectedUtxos && new Set(selectedUtxos).size !== selectedUtxos.length) {
      throw new Error('selectedUtxos lists an output more than once');
    }
  }

  private async ensureSpendReady(): Promise<{ keyManager: KeyManager; walletDB: IWalletDB }> {
    if (!this.initialized) {
      await this.initialize();
    }
    if (!this.keyManager || !this.walletDB) {
      throw new Error('Client not initialized');
    }
    if (!this.isConnected()) {
      throw new Error('Not connected to backend. Please reconnect before sending.');
    }
    if (!this.keyManager.isUnlocked()) {
      throw new Error('Wallet is locked. Unlock it before sending.');
    }

    await this.verifyWalletMatchesChain();
    await this.refreshBackendTipHint();

    return {
      keyManager: this.keyManager,
      walletDB: this.walletDB,
    };
  }

  /**
   * Verify the wallet database was synced against the chain the connected
   * backend serves, by comparing the stored hash of the last synced block
   * with the backend's header at that height. A wallet database synced on
   * one network but spent against another selects UTXOs the node has never
   * seen, and every spend is rejected with `bad-txns-inputs-missingorspent`
   * — fail fast with an actionable message instead. A deep-reorg mismatch
   * trips the same check; re-syncing resolves both.
   *
   * Backend/transport errors are swallowed: this is a safety net and must
   * not add a new failure mode to spending.
   */
  private async verifyWalletMatchesChain(): Promise<void> {
    if (!this.walletDB || !this.syncProvider) {
      return;
    }

    let state;
    try {
      state = await this.walletDB.loadSyncState();
    } catch {
      return;
    }
    if (!state || state.lastSyncedHeight <= 0 || !state.lastSyncedHash) {
      return;
    }

    let headerHex: string;
    try {
      headerHex = await this.syncProvider.getBlockHeader(state.lastSyncedHeight);
    } catch {
      return;
    }
    if (!headerHex || typeof headerHex !== 'string') {
      return;
    }

    const headerHash = hash256Display(Buffer.from(headerHex, 'hex'));
    if (headerHash !== state.lastSyncedHash.toLowerCase()) {
      throw new Error(
        `Wallet state does not match the connected ${this.getNetwork()} chain: block ${state.lastSyncedHeight} ` +
        `is ${state.lastSyncedHash.slice(0, 16)}… in the wallet but ${headerHash.slice(0, 16)}… on the backend. ` +
        'The wallet database was synced against a different network (or the chain reorged past it). ' +
        'Re-sync this wallet against the connected backend — or use the wallet database that belongs to this network — before spending.'
      );
    }
  }

  private buildCollectionTokenContext(collectionTokenId: string): {
    tokenKey: InstanceType<typeof Scalar>;
    tokenPublicKey: InstanceType<typeof PublicKey>;
  } {
    if (!this.keyManager) {
      throw new Error('KeyManager not available');
    }

    const collectionTokenHashHex = normalizeCollectionTokenHashHex(collectionTokenId);
    const masterTokenKey = this.keyManager.getMasterTokenKey();

    return {
      tokenKey: deriveCollectionTokenKeyFromMaster(masterTokenKey, collectionTokenHashHex),
      tokenPublicKey: deriveCollectionTokenPublicKeyFromMaster(masterTokenKey, collectionTokenHashHex),
    };
  }

  /**
   * Resolve the collection id a caller passed to a mint into the CREATION id
   * the mint predicate key derives from.
   *
   * A collection has two distinct 64-hex ids and mixing them up is the #1
   * mint failure: the creation id `Hash(metadata‖totalSupply)` (returned by
   * createTokenCollection/createNftCollection, input to the key derivation)
   * and the public on-chain id `hash(tokenPublicKey)` (what explorers,
   * `gettoken`, and wallet balances report). Deriving the mint key from the
   * public id produces a key the predicate rejects, and the node's only
   * feedback is an opaque `failed-to-execute-predicate`.
   *
   * When the connected server bridges `blockchain.token.get_token`, look the
   * id up on-chain: if it names an existing token, recompute the creation id
   * from the token's metadata and supply, re-derive the collection key, and
   * prove ownership by comparing the derived public key with the on-chain
   * one. Unknown ids (or servers without the bridge) fall back to treating
   * the id as a creation id, which is the pre-existing behavior.
   */
  private async resolveCollectionTokenContext(
    collectionTokenIdInput: string,
    expectedKind: 'token' | 'nft',
  ): Promise<{
    collectionTokenId: string;
    tokenKey: InstanceType<typeof Scalar>;
    tokenPublicKey: InstanceType<typeof PublicKey>;
  }> {
    const collectionTokenId = normalizeCollectionTokenHashHex(collectionTokenIdInput);

    let onChainToken: any = null;
    if (this.electrumClient) {
      try {
        onChainToken = await this.electrumClient.getToken(collectionTokenId);
      } catch {
        // Unknown token or a server without the RPC bridge — treat the id as
        // a creation id below.
        onChainToken = null;
      }
    }

    if (!onChainToken || typeof onChainToken !== 'object' || !onChainToken.publicKey) {
      return { collectionTokenId, ...this.buildCollectionTokenContext(collectionTokenId) };
    }

    const onChainKind: 'token' | 'nft' = onChainToken.type === 'nft' ? 'nft' : 'token';
    if (onChainKind !== expectedKind) {
      throw new Error(
        `Collection ${collectionTokenId.slice(0, 16)}… is an ${onChainKind === 'nft' ? 'NFT' : 'fungible token'} ` +
        `collection; use ${onChainKind === 'nft' ? 'mintNft' : 'mintToken'} for it.`
      );
    }

    const metadata = tokenMetadataFromChainRecord(onChainToken.metadata);
    const totalSupply = toSafeInteger(BigInt(onChainToken.maxSupply ?? 0), 'maxSupply');
    const creationTokenId = normalizeCollectionTokenHashHex(calcCollectionTokenHashHex(metadata, totalSupply));
    const resolved = this.buildCollectionTokenContext(creationTokenId);

    const derivedPublicKey = String(resolved.tokenPublicKey.serialize()).toLowerCase();
    const onChainPublicKey = String(onChainToken.publicKey).toLowerCase();
    if (derivedPublicKey !== onChainPublicKey) {
      throw new Error(
        `Collection ${collectionTokenId.slice(0, 16)}… exists on-chain but was not created by this wallet: ` +
        'its token key does not derive from this wallet\'s seed, so this wallet cannot sign the mint predicate. ' +
        'Mint from the wallet that created the collection.'
      );
    }

    return { collectionTokenId: creationTokenId, ...resolved };
  }

  private static insufficientFundingError(totalIn: bigint, fundedAmount: bigint, fee: bigint): Error {
    return new Error(
      fundedAmount === 0n
        ? `Insufficient funds: need ${fee} sat for fees but only have ${totalIn} sat`
        : `Insufficient funds: need ${fundedAmount + fee} sat (${fundedAmount} + ${fee} fee) but only have ${totalIn} sat`
    );
  }

  private async selectFundingUtxos(
    walletDB: IWalletDB,
    selectedUtxos?: string[],
    fundedAmount: bigint = 0n,
  ): Promise<{ selected: WalletOutput[]; totalIn: bigint }> {
    const allUtxos = await walletDB.getUnspentOutputs(null);
    const confirmedUtxos = allUtxos.filter((utxo) => utxo.blockHeight > 0);

    let selected: WalletOutput[];
    let totalIn: bigint;

    if (selectedUtxos && selectedUtxos.length > 0) {
      const utxoMap = new Map(confirmedUtxos.map((utxo) => [utxo.outputHash, utxo]));
      selected = [];
      totalIn = 0n;

      for (const hash of selectedUtxos) {
        const utxo = utxoMap.get(hash);
        if (!utxo) {
          throw new Error(`Selected UTXO not found or not spendable: ${hash.slice(0, 16)}...`);
        }
        selected.push(utxo);
        totalIn += utxo.amount;
      }
    } else {
      if (confirmedUtxos.length === 0) {
        if (allUtxos.length > 0) {
          throw new Error('All outputs are unconfirmed. Wait for block confirmation before spending.');
        }
        throw new Error('No unspent NAV outputs available to fund the transaction.');
      }
      ({ selected, totalIn } = NavioClient.selectInputs(this.selectableUtxos(confirmedUtxos), fundedAmount, false));
    }

    // Nothing left for a fee: refuse before building outputs that overspend.
    // Otherwise whether the inputs cover the fee is checked once the outputs
    // are built and the real fee is known; a per-component estimate here
    // would refuse spends whose actual fee fits.
    if (totalIn <= fundedAmount) {
      const estimatedFee = BigInt((selected.length + 2) * DEFAULT_FEE_PER_COMPONENT);
      throw NavioClient.insufficientFundingError(totalIn, fundedAmount, estimatedFee);
    }
    return { selected, totalIn };
  }

  /**
   * Select NAV funding, then build and broadcast a transaction around outputs
   * the caller supplies.
   *
   * Outputs are produced by a factory rather than passed in ready-made: the
   * blinding-key derivation needs the first input's outid, so coin selection
   * has to happen first. The factory is called with the allocator to draw keys
   * from, and may be called more than once while the fee converges.
   *
   * @param buildAssetOutputs - Produces the transaction's non-change outputs
   * @param selectedUtxos - Optional manual funding selection
   * @param useRandomBlindingKeys - Opt out of recoverable blinding keys
   * @param fundedAmount - NAV the asset outputs carry, funded from the
   *   selected inputs on top of the fee
   */
  private async buildAndBroadcastUnsignedTransaction(
    buildAssetOutputs: (blindingKeys: BlindingKeyAllocator) => InstanceType<typeof UnsignedOutput>[],
    selectedUtxos?: string[],
    useRandomBlindingKeys?: boolean,
    fundedAmount: bigint = 0n,
  ): Promise<SendTransactionResult> {
    NavioClient.assertNoDuplicateSelection(selectedUtxos);
    return this.withSpendLock(() => this.buildAndBroadcastUnsignedTransactionLocked(
      buildAssetOutputs, selectedUtxos, useRandomBlindingKeys, fundedAmount,
    ));
  }

  /** {@link buildAndBroadcastUnsignedTransaction}, run under the spend lock. */
  private async buildAndBroadcastUnsignedTransactionLocked(
    buildAssetOutputs: (blindingKeys: BlindingKeyAllocator) => InstanceType<typeof UnsignedOutput>[],
    selectedUtxos: string[] | undefined,
    useRandomBlindingKeys: boolean | undefined,
    fundedAmount: bigint,
  ): Promise<SendTransactionResult> {
    const { walletDB } = await this.ensureSpendReady();
    const { selected, totalIn } = await this.selectFundingUtxos(walletDB, selectedUtxos, fundedAmount);
    const inputs = selected.map((utxo) => ({ output: utxo, tokenId: TokenId.default() }));
    const blindingKeys = await this.makeBlindingKeyAllocator(inputs, useRandomBlindingKeys);

    // Output order is preserved through signing and consensus executes output
    // predicates in order, so callers may rely on it (e.g. a create-collection
    // output registering the token before a mint output in the same tx).
    //
    // The asset outputs are built once — mint outputs carry range proofs and
    // are expensive — and only the change output is rebuilt as the fee moves.
    // Rewinding the counter to the same position each round keeps the change
    // output's key tied to its ordinal rather than to the round number.
    blindingKeys.reset();
    const assetOutputs = buildAssetOutputs(blindingKeys);
    const changeCounter = blindingKeys.position;

    const buildAll = (navChangeAmount: bigint): InstanceType<typeof UnsignedOutput>[] => {
      const built = [...assetOutputs];
      if (navChangeAmount > 0n) {
        blindingKeys.reset(changeCounter);
        built.push(this.buildUnsignedNavChangeOutput(navChangeAmount, blindingKeys));
      }
      return built;
    };

    let outputs = buildAll(0n);
    let fee = 0n;
    let previousNavChange: bigint | null = null;

    // Creating collections and minting only consume NAV for fees, so they need
    // an explicit NAV change output whenever the selected funding input exceeds
    // the final fee.
    for (let i = 0; i < 3; i++) {
      fee = this.estimateSignedUnsignedTransactionFee(inputs, outputs);
      if (totalIn < fundedAmount + fee) {
        throw NavioClient.insufficientFundingError(totalIn, fundedAmount, fee);
      }

      const navChangeAmount = totalIn - fundedAmount - fee;
      const nextOutputs = buildAll(navChangeAmount);

      outputs = nextOutputs;
      if (previousNavChange !== null && navChangeAmount === previousNavChange) {
        break;
      }
      previousNavChange = navChangeAmount;
    }

    return this.signAndBroadcastUnsignedTransaction(
      walletDB,
      inputs,
      outputs,
      fee,
      blindingKeys,
    );
  }

  private buildUnsignedNavChangeOutput(
    amount: bigint,
    blindingKeys: BlindingKeyAllocator,
  ): InstanceType<typeof UnsignedOutput> {
    return this.toUnsignedOutput(TxOut.generate(
      this.getChangeSubAddress(),
      Number(amount),
      '',
      TokenId.default(),
      TxOutputType.Normal,
      0,
      false,
      blindingKeys.next(),
    ));
  }

  private buildUnsignedSendOutputs(
    destination: InstanceType<typeof SubAddr>,
    assetTokenId: InstanceType<typeof TokenId>,
    amount: bigint,
    memo: string,
    assetChangeAmount: bigint,
    navChangeAmount: bigint,
    blindingKeys: BlindingKeyAllocator,
  ): InstanceType<typeof UnsignedOutput>[] {
    const outputs: InstanceType<typeof UnsignedOutput>[] = [];
    const changeSubAddr = this.getChangeSubAddress();

    // Fee estimation rebuilds the outputs several times; restart the counters
    // so the key each output gets depends on its position, not on how many
    // rounds the fee fixpoint happened to take.
    blindingKeys.reset();

    outputs.push(this.toUnsignedOutput(TxOut.generate(
      destination,
      Number(amount),
      memo,
      assetTokenId,
      TxOutputType.Normal,
      0,
      false,
      blindingKeys.next(),
    )));

    if (assetChangeAmount > 0n) {
      outputs.push(this.toUnsignedOutput(TxOut.generate(
        changeSubAddr,
        Number(assetChangeAmount),
        '',
        assetTokenId,
        TxOutputType.Normal,
        0,
        false,
        blindingKeys.next(),
      )));
    }

    if (navChangeAmount > 0n) {
      outputs.push(this.toUnsignedOutput(TxOut.generate(
        changeSubAddr,
        Number(navChangeAmount),
        '',
        TokenId.default(),
        TxOutputType.Normal,
        0,
        false,
        blindingKeys.next(),
      )));
    }

    return outputs;
  }

  private estimateSignedUnsignedTransactionFee(
    inputs: Array<{ output: WalletOutput; tokenId: InstanceType<typeof TokenId> }>,
    outputs: InstanceType<typeof UnsignedOutput>[],
  ): bigint {
    // Consensus requires nFee >= GetTransactionWeight(tx) * BLSCT_DEFAULT_FEE_RATE,
    // where the weight is the *fully serialized* (witness-inclusive) byte length
    // of the broadcast transaction. The BLSCT fee output encodes the fee amount
    // as a variable-length script push, so a tx signed with fee=0 serializes
    // smaller than the final fee-bearing tx — estimating at fee=0 underpays and
    // the node rejects with `blsct-fee-below-min`. Iterate to a fixpoint: sign
    // with the current fee, measure the actual size, and bump until the
    // size-implied requirement stops growing (converges in 2-3 rounds since the
    // fee value's encoded length grows only logarithmically).
    let fee = 0n;
    for (let i = 0; i < 5; i++) {
      const { rawTx } = this.signUnsignedTransaction(inputs, outputs, fee);
      const required = requiredBlsctFee(rawTx.length / 2);
      if (required <= fee) break;
      fee = required;
    }
    return fee;
  }

  /**
   * Build the blinding-key source for a transaction.
   *
   * The derivation binds to the canonical anchor over the wallet's own
   * selected inputs, so this must be called only once coin selection has
   * settled — the anchor depends on the whole input set, not on their order.
   *
   * Each call claims a fresh build generation for that anchor, persisted
   * before any key is derived, so a rebuild over the same inputs (a resend
   * after a failed or abandoned send) never reuses a blinding scalar. Call it
   * once per transaction actually built, not per fee-estimation round: fee
   * rounds of one build share its generation, since only one is broadcast.
   *
   * Falls back to random, unrecoverable keys when the generation cannot be
   * persisted or the anchor's generations are used up — never to a derived
   * key that might repeat or that recovery could not find — and warns once
   * per reason when it does. A build that fails after this call (say, the
   * inputs do not cover the fee) still uses up its generation: the client
   * cannot prove its keys never left the process, so it never hands one out
   * again.
   *
   * @param inputs - The selected inputs (all of them this wallet's own)
   * @param useRandom - Caller opted out of recoverable keys
   */
  private async makeBlindingKeyAllocator(
    inputs: Array<{ output: WalletOutput }>,
    useRandom?: boolean,
  ): Promise<BlindingKeyAllocator> {
    const deterministic = useRandom === undefined
      ? this.config.deterministicBlindingKeys !== false
      : !useRandom;

    if (!deterministic || inputs.length === 0 || !this.keyManager || !this.walletDB) {
      return BlindingKeyAllocator.random();
    }

    let seed: InstanceType<typeof Scalar>;
    try {
      seed = this.keyManager.getMasterSeedKey();
    } catch {
      // Watch-only / view-key-only wallets have no seed. They cannot spend
      // either, so this is belt and braces, but random keys keep the build
      // working rather than throwing from a key-derivation detail.
      return BlindingKeyAllocator.random();
    }

    const anchor = canonicalAnchorOutid(inputs.map((input) => input.output.outputHash));
    if (anchor === null) {
      return BlindingKeyAllocator.random();
    }

    let generation: number;
    try {
      generation = await this.walletDB.reserveBlindingGeneration(anchor);
    } catch (error) {
      // Without a persisted bump the next build could claim the same
      // generation, which is the reuse this exists to prevent.
      this.warnRandomBlindingFallbackOnce(
        'reserve',
        'Could not persist a blinding-key generation; this and any further such builds use ' +
          'random blinding keys, which cannot be recovered from the seed.',
        error,
      );
      return BlindingKeyAllocator.random();
    }
    if (generation >= MAX_GENERATION_SEARCH) {
      // Recovery never searches this far, so a derived key would only look
      // recoverable.
      this.warnRandomBlindingFallbackOnce(
        `exhausted:${anchor}`,
        `Input ${anchor} has been built on ${MAX_GENERATION_SEARCH} times (failed or abandoned ` +
          'sends included); further transactions spending it use random blinding keys, which ' +
          'cannot be recovered from the seed. Spending a different set of inputs avoids this.',
      );
      return BlindingKeyAllocator.random();
    }

    return new BlindingKeyAllocator(seed, [anchor], generation);
  }

  /**
   * Warn, once per client and reason, that a build which asked for
   * recoverable blinding keys is getting random ones.
   */
  private warnRandomBlindingFallbackOnce(reason: string, message: string, error?: unknown): void {
    if (this.randomBlindingFallbackWarnings.has(reason)) {
      return;
    }
    this.randomBlindingFallbackWarnings.add(reason);
    if (error === undefined) {
      console.warn(message);
    } else {
      console.warn(message, error);
    }
  }

  /**
   * Persist the private blinding scalars of the outputs we just created.
   *
   * Outputs are matched to scalars by their public blinding point rather than
   * by position: the signed transaction carries an extra fee output, and this
   * way the mapping does not depend on where the native builder puts it.
   * An encrypted wallet stores them encrypted with the wallet key.
   *
   * Failure is non-fatal — the transaction is already broadcast, and the seed
   * derivation recovers the same scalars without this table.
   */
  private async persistBlindingKeys(
    walletDB: IWalletDB,
    rawTx: string,
    blindingKeys: BlindingKeyAllocator,
  ): Promise<void> {
    const keyManager = this.keyManager;
    if (!blindingKeys.isDeterministic || !keyManager) {
      return;
    }
    try {
      const assigned = blindingKeys.assignedByPublicKey();
      if (assigned.size === 0) {
        return;
      }
      await this.sealStoredBlindingKeysOnce();
      const parsed = parseTransaction(Buffer.from(rawTx, 'hex'));
      for (const output of parsed.outputs) {
        // ephemeralKey, not the field named blindingKey — see
        // fetchOutputContext for why those are different points.
        const publicHex = output.keys?.ephemeralKey?.toLowerCase();
        if (!publicHex) continue;
        const scalarHex = assigned.get(publicHex);
        if (scalarHex) {
          await walletDB.saveOutputBlindingKey(
            output.outputHash,
            await sealOutputBlindingKey(keyManager, scalarHex),
          );
        }
      }
    } catch {
      // Best effort: the derivation is the source of truth.
    }
  }

  /**
   * Encrypt the output blinding scalars an encrypted wallet still stores in
   * plaintext: rows written before the wallet was encrypted, or by navio-sdk
   * 0.4 and earlier, which never encrypted them.
   *
   * Call it after `getKeyManager().unlock()` or `setPassword()`. Otherwise the
   * plaintext stays on disk until the client next touches the table while the
   * wallet is unlocked — recovering a blinding key, building a transaction,
   * or sync storing one — which runs the same pass on its own (once per
   * database, retried on failure with a `console.warn`). Does nothing for an
   * unencrypted or locked wallet; safe to call repeatedly.
   *
   * @returns How many rows were encrypted
   */
  async sealStoredBlindingKeys(): Promise<number> {
    if (!this.walletDB || !this.keyManager) {
      throw new Error('Client not initialized');
    }
    const sealed = await sealPlaintextOutputBlindingKeys(this.walletDB, this.keyManager);
    if (this.keyManager.isEncrypted() && this.keyManager.isUnlocked()) {
      markOutputBlindingKeysSealed(this.walletDB);
    }
    return sealed;
  }

  /** {@link sealStoredBlindingKeys} once per database, never throwing. */
  private async sealStoredBlindingKeysOnce(): Promise<void> {
    if (this.walletDB && this.keyManager) {
      await ensureOutputBlindingKeysSealed(this.walletDB, this.keyManager);
    }
  }

  private async signAndBroadcastUnsignedTransaction(
    walletDB: IWalletDB,
    inputs: Array<{ output: WalletOutput; tokenId: InstanceType<typeof TokenId> }>,
    outputs: InstanceType<typeof UnsignedOutput>[],
    fee: bigint,
    blindingKeys?: BlindingKeyAllocator,
  ): Promise<SendTransactionResult> {
    const { rawTx, txId, ctx } = this.signUnsignedTransaction(inputs, outputs, fee);

    // The fee loops stop after a fixed number of rounds; one that ends with
    // the selection still moving can leave a fee sized for a smaller
    // transaction. Check the transaction actually being broadcast.
    const required = requiredBlsctFee(rawTx.length / 2);
    if (fee < required) {
      throw new Error(
        `Fee did not converge: the transaction needs ${required} sat but the fee is ${fee} sat. ` +
        'Nothing was broadcast; try again, or select inputs manually.'
      );
    }

    await this.broadcastRawTransaction(rawTx);

    if (blindingKeys) {
      await this.persistBlindingKeys(walletDB, rawTx, blindingKeys);
    }

    for (const input of inputs) {
      await walletDB.markOutputSpent(input.output.outputHash, txId, 0);
    }

    if (this.syncManager) {
      try {
        await this.syncManager.processMempoolTransaction(txId, rawTx);
      } catch {
        // Mempool tx processing is best-effort; failures are non-fatal
      }
    }

    return {
      txId,
      rawTx,
      fee,
      inputCount: ctx.getCTxIns().size(),
      outputCount: ctx.getCTxOuts().size(),
    };
  }

  private signUnsignedTransaction(
    inputs: Array<{ output: WalletOutput; tokenId: InstanceType<typeof TokenId> }>,
    outputs: InstanceType<typeof UnsignedOutput>[],
    fee: bigint,
  ): { rawTx: string; txId: string; ctx: InstanceType<typeof CTx> } {
    const unsignedTx = UnsignedTransaction.create();
    for (const input of inputs) {
      const txIn = this.buildTxInput(input.output, input.tokenId);
      unsignedTx.addInput(UnsignedInput.fromTxIn(txIn));
    }
    for (const output of outputs) {
      unsignedTx.addOutput(output);
    }
    unsignedTx.setFee(Number(fee));

    const rawTx = unsignedTx.sign();
    const ctx = CTx.deserialize(rawTx);
    const txId = ctx.getCTxId().serialize();

    return { rawTx, txId, ctx };
  }

  /**
   * Build a TxIn from a wallet output.
   */
  private buildTxInput(
    utxo: WalletOutput,
    tokenId: InstanceType<typeof TokenId>,
  ): InstanceType<typeof TxIn> {
    if (!this.keyManager) {
      throw new Error('KeyManager not available');
    }

    // Reconstruct the blinding public key from the stored hex
    const blindingPubKey = PublicKey.deserialize(utxo.blindingKey);

    // Derive the private spending key for this output
    const viewKey = this.keyManager.getPrivateViewKey();
    const masterSpendKey = this.keyManager.getSpendingKey();

    // Find the sub-address this output belongs to via hash ID
    const subAddrId = this.resolveOutputSubAddress(utxo);
    if (!subAddrId) {
      const spendingPubKey = PublicKey.deserialize(utxo.spendingKey);
      const hashId = this.keyManager.calculateHashId(blindingPubKey, spendingPubKey);
      const hashIdHex = Array.from(hashId).map(b => b.toString(16).padStart(2, '0')).join('');
      throw new Error(
        `Cannot derive spending key: output ${utxo.outputHash.slice(0, 16)}… ` +
        `does not map to a known sub-address in this wallet (hashId=${hashIdHex}). ` +
        'The wallet database holds an output this wallet\'s keys did not detect — usually one left over from ' +
        'a wallet with a different seed that used the same database. Clear the sync data and re-sync.'
      );
    }

    // Compute the private spending key for this output
    const privSpendingKey = new PrivSpendingKey(
      blindingPubKey,
      viewKey,
      masterSpendKey,
      subAddrId.account,
      subAddrId.address,
    );

    const ctxId = CTxId.deserialize(utxo.outputHash);
    const outPoint = OutPoint.generate(ctxId);

    const gamma = utxo.gamma && utxo.gamma !== '0' && utxo.gamma.length > 0
      ? Scalar.deserialize(utxo.gamma)
      : new Scalar(0);

    return TxIn.generate(
      Number(utxo.amount),
      gamma,
      privSpendingKey,
      tokenId,
      outPoint,
      utxo.isStakedCommitment,
    );
  }

  /**
   * Hash IDs already proven not to belong to this wallet's keys, so a foreign
   * output is scanned for at most once per session.
   */
  private readonly unresolvableHashIds = new Set<string>();

  /**
   * Resolve the sub-address an output was received on, or null when the
   * output does not belong to this wallet's keys.
   *
   * The tracked sub-address set covers the default pools; anything past them
   * (fresh receive addresses handed out in an earlier session) is recovered by
   * deriving candidates around the account counters, then persisted so the
   * next session finds it directly.
   */
  private resolveOutputSubAddress(utxo: WalletOutput): { account: number; address: number } | null {
    if (!this.keyManager) {
      throw new Error('KeyManager not available');
    }
    // Validate before touching the native decoder: a G1 point is 48 bytes
    // (96 hex chars), and feeding it a shorter/garbage string is not a clean
    // failure in the binding (it corrupts memory instead of throwing).
    for (const [label, hex] of [['blindingKey', utxo.blindingKey], ['spendingKey', utxo.spendingKey]] as const) {
      if (typeof hex !== 'string' || !/^[0-9a-fA-F]{96}$/.test(hex)) {
        throw new Error(`Output ${utxo.outputHash.slice(0, 16)}… has a malformed ${label} (expected 96 hex chars)`);
      }
    }
    const blindingPubKey = PublicKey.deserialize(utxo.blindingKey);
    const spendingPubKey = PublicKey.deserialize(utxo.spendingKey);
    const hashId = this.keyManager.calculateHashId(blindingPubKey, spendingPubKey);
    const hashIdHex = Array.from(hashId).map(b => b.toString(16).padStart(2, '0')).join('');

    const subAddrId = { account: 0, address: 0 };
    if (this.keyManager.getSubAddressId(hashId, subAddrId)) {
      return subAddrId;
    }
    if (this.unresolvableHashIds.has(hashIdHex)) {
      return null;
    }

    const recovered = this.keyManager.findSubAddressIdByHashId(hashId);
    if (!recovered) {
      this.unresolvableHashIds.add(hashIdHex);
      return null;
    }
    // Persist the recovered mapping (best effort) so it survives a reload.
    void this.walletDB?.saveSubAddresses([{ hashId: hashIdHex, ...recovered }]).catch(() => undefined);
    return recovered;
  }

  /**
   * Split confirmed outputs into those this wallet can sign for and those it
   * cannot (see {@link resolveOutputSubAddress}). When the check itself is
   * unavailable the output is treated as spendable and buildTxInput reports
   * the precise failure.
   */
  private partitionSpendableUtxos(utxos: WalletOutput[]): { spendable: WalletOutput[]; foreign: WalletOutput[] } {
    const spendable: WalletOutput[] = [];
    const foreign: WalletOutput[] = [];
    for (const utxo of utxos) {
      let ok = true;
      try {
        ok = this.resolveOutputSubAddress(utxo) !== null;
      } catch {
        ok = true;
      }
      (ok ? spendable : foreign).push(utxo);
    }
    return { spendable, foreign };
  }

  /**
   * Automatic coin selection candidates: confirmed outputs this wallet can
   * sign for. Throws when every candidate is foreign, naming the cause.
   */
  private selectableUtxos(confirmedUtxos: WalletOutput[]): WalletOutput[] {
    const { spendable, foreign } = this.partitionSpendableUtxos(confirmedUtxos);
    if (spendable.length === 0 && foreign.length > 0) {
      throw new Error(
        `None of the ${foreign.length} confirmed unspent output(s) in the wallet database belong to this wallet's keys ` +
        `(e.g. output ${foreign[0].outputHash.slice(0, 16)}…). They were most likely synced by a wallet with a different ` +
        'seed that used the same database. Clear the sync data and re-sync before spending.'
      );
    }
    if (foreign.length > 0) {
      console.warn(
        `[NavioClient] Skipping ${foreign.length} unspent output(s) that do not belong to this wallet's keys ` +
        `(e.g. ${foreign[0].outputHash.slice(0, 16)}…); clear the sync data and re-sync to drop them.`
      );
    }
    return spendable;
  }

  /**
   * Get a SubAddr for receiving change.
   * Uses the change account (account -1).
   */
  private getChangeSubAddress(): InstanceType<typeof SubAddr> {
    if (!this.keyManager) {
      throw new Error('KeyManager not available');
    }
    return this.keyManager.getSubAddress({ account: -1, address: 0 });
  }

  /**
   * The SubAddr staked commitments go to: the staking account (-2), whose
   * single address navio-core's wallet also stakes to.
   */
  private getStakeSubAddress(): InstanceType<typeof SubAddr> {
    if (!this.keyManager) {
      throw new Error('KeyManager not available');
    }
    return this.keyManager.getSubAddress({ account: -2, address: 0 });
  }
}
