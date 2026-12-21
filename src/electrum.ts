/**
 * Electrum Client - Connect and interact with Electrum servers
 *
 * Supports WebSocket and TCP connections
 * Implements Electrum protocol for fetching transaction keys and blockchain data
 *
 * Based on electrumx server implementation and Navio-specific extensions
 */

import { sha256 } from '@noble/hashes/sha2';
import { ripemd160 } from '@noble/hashes/legacy';
import type { BlockHeaderNotification } from './sync-provider';

// Import WebSocket - use native WebSocket in browser, ws in Node.js
let WebSocketClass: any;
let isBrowserWebSocket = false;
let wsInitError: Error | null = null;

// Allow overriding WebSocket class for testing
let webSocketOverride: any = null;

/**
 * Set a custom WebSocket class for testing purposes.
 * Call with null to restore default behavior.
 * @internal
 */
export function setWebSocketClass(wsClass: any): void {
  webSocketOverride = wsClass;
}

/**
 * Get the current WebSocket class being used
 * @internal
 */
export function getWebSocketClass(): any {
  if (webSocketOverride) {
    return webSocketOverride;
  }
  if (wsInitError) {
    throw wsInitError;
  }
  return WebSocketClass;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
if (typeof (globalThis as any).window !== 'undefined' && (globalThis as any).window?.WebSocket) {
  // Browser environment - use native WebSocket
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  WebSocketClass = (globalThis as any).window.WebSocket;
  isBrowserWebSocket = true;
} else {
  // Node.js environment - use ws library
  // Handle both CommonJS (require available) and ESM (need createRequire)
  try {
    // Check if require is available (CommonJS)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    if (typeof require === 'function') {
      WebSocketClass = require('ws');
    } else {
      // ESM environment - defer error until ws is actually needed
      // The dynamic import will be handled by ensureWebSocketLoaded()
      wsInitError = new Error('WebSocket not available. In Node.js, install ws: npm install ws');
    }
  } catch {
    wsInitError = new Error('WebSocket not available. In Node.js, install ws: npm install ws');
  }
}

// For ESM environments, load ws dynamically
let wsLoadPromise: Promise<void> | null = null;

/**
 * Ensure WebSocket is loaded (handles async loading for ESM)
 * @internal
 */
export async function ensureWebSocketLoaded(): Promise<void> {
  if (WebSocketClass || webSocketOverride) {
    return;
  }
  if (!wsLoadPromise) {
    wsLoadPromise = (async () => {
      try {
        // Dynamic import for ESM
        const ws = await import('ws');
        WebSocketClass = ws.default || ws;
        wsInitError = null;
      } catch {
        wsInitError = new Error('WebSocket not available. In Node.js, install ws: npm install ws');
        throw wsInitError;
      }
    })();
  }
  return wsLoadPromise;
}

/**
 * Helper to attach WebSocket event handlers that works with both
 * Node.js ws library (.on()) and browser WebSocket (.onX / addEventListener)
 */
function attachWebSocketHandler(
  ws: any,
  event: 'open' | 'message' | 'error' | 'close',
  handler: (data?: any) => void
): void {
  if (isBrowserWebSocket) {
    // Browser WebSocket uses onX properties or addEventListener
    switch (event) {
      case 'open':
        ws.onopen = handler;
        break;
      case 'message':
        // Browser WebSocket passes MessageEvent, extract data
        ws.onmessage = (evt: MessageEvent) => handler(evt.data);
        break;
      case 'error':
        ws.onerror = () => handler(new Error('WebSocket error'));
        break;
      case 'close':
        ws.onclose = handler;
        break;
    }
  } else {
    // Node.js ws library uses .on()
    ws.on(event, handler);
  }
}

/**
 * Electrum server connection options
 */
export interface ElectrumOptions {
  /** Server host (default: localhost) */
  host?: string;
  /** Server port (default: 50001) */
  port?: number;
  /** Use SSL/TLS (default: false) */
  ssl?: boolean;
  /** Connection timeout in milliseconds (default: 30000) */
  timeout?: number;
  /**
   * Request timeout for methods that make the daemon broadcast a p2pmsg
   * message (RFQ request/accept, maker quote, standing order). Every p2pmsg
   * message carries mandatory anti-spam proof-of-work that the daemon grinds
   * before the RPC returns — a single request_quote takes ~10-30 s on
   * testnet and the time is probabilistic — so these calls need far more
   * than the regular `timeout`. Default: 180000.
   */
  p2pmsgTimeout?: number;
  /** Client name for server.version (default: 'navio-sdk') */
  clientName?: string;
  /** Client version for server.version (default: '1.4') */
  clientVersion?: string;
}

/**
 * Transaction keys structure
 * Represents the keys associated with a transaction
 */
export interface TransactionKeys {
  /** Transaction hash */
  txHash: string;
  /** Transaction keys (structure depends on coin implementation) */
  keys: any;
}

/**
 * Block transaction keys
 * Contains all transaction keys for a block
 */
export interface BlockTransactionKeys {
  /** Block height */
  height: number;
  /** Transaction keys for this block */
  txKeys: TransactionKeys[];
  /** Unix epoch timestamp from the block header */
  timestamp?: number;
  /** Whether this block is a Proof-of-Stake block */
  isPoS?: boolean;
  /**
   * Hash of the block the keys were read from (display hex), when the
   * provider knows it. Sync checks it against the header it stores for the
   * height, so keys and header cannot come from different branches of a reorg.
   */
  hash?: string;
}

/**
 * Range result for block transaction keys
 */
export interface BlockTransactionKeysRange {
  /** Blocks with their transaction keys */
  blocks: BlockTransactionKeys[];
  /** Next height to query (for pagination) */
  nextHeight: number;
}

/**
 * Block header information
 */
export interface BlockHeader {
  /** Block height */
  height: number;
  /** Block hash */
  hash: string;
  /** Previous block hash */
  prevHash: string;
  /** Merkle root */
  merkleRoot: string;
  /** Block timestamp */
  timestamp: number;
  /** Block version */
  version: number;
  /** Difficulty target */
  bits: number;
  /** Nonce */
  nonce: number;
}

/**
 * Electrum RPC error
 */
export class ElectrumError extends Error {
  constructor(
    message: string,
    public code?: number,
    public data?: any
  ) {
    super(message);
    this.name = 'ElectrumError';
  }
}



/**
 * Whether an error from `blockchain.transaction.get` means the daemon does
 * not have the transaction. ElectrumX relays the daemon's
 * `getrawtransaction` failure as `daemon error: DaemonError({'code': -5,
 * 'message': 'No such mempool or blockchain transaction. ...'})` (or "No such
 * mempool transaction" on a daemon without -txindex). Anything else (a
 * timeout, a dropped connection, a server error) leaves the answer unknown.
 *
 * @category Sync
 */
export function isTransactionNotFoundError(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? error ?? '');
  // While -txindex is still being built, the daemon cannot rule out a
  // confirmed copy: unknown, not "not found".
  return /No such mempool (or blockchain )?transaction/i.test(message) &&
    !/still in the process of being indexed/i.test(message);
}

/**
 * Subscription callback type
 */
export type SubscriptionCallback = (params: any) => void;

/**
 * Electrum Client - Connects to Electrum servers.
 * 
 * Low-level client for the Electrum protocol. For most use cases,
 * use NavioClient with the 'electrum' backend instead.
 * 
 * @category Protocol
 */
export class ElectrumClient {
  private ws: any = null;
  private requestId = 0;
  private pendingRequests = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void; timeout: NodeJS.Timeout }
  >();
  private connected = false;
  private options: Required<ElectrumOptions>;
  /** The connection attempt in progress, shared by concurrent connect() calls. */
  private connectInFlight: Promise<void> | null = null;
  /** Fails the connection attempt in progress (set while one runs). */
  private abortConnect: ((error: Error) => void) | null = null;

  /**
   * Cached chain tip from blockchain.headers.subscribe.
   * Updated via subscription notifications so we don't re-subscribe on every call.
   */
  private cachedChainTip: { height: number; hex: string } | null = null;
  private chainTipSubscribed = false;

  /**
   * Subscription callbacks map
   * Key: subscription method name (e.g., 'blockchain.headers.subscribe')
   * Value: Set of callbacks to invoke when notification is received
   */
  private subscriptionCallbacks = new Map<string, Set<SubscriptionCallback>>();

  /**
   * Single handler to update cached chain tip from `blockchain.headers.subscribe` notifications.
   * (Stable reference so the Set does not grow when re-subscribing after reconnect.)
   */
  private onChainTipCacheUpdate: SubscriptionCallback = (params: any) => {
    const header = Array.isArray(params) ? params[0] : params;
    if (header && typeof header.height === 'number') {
      this.cachedChainTip = { height: header.height, hex: header.hex || '' };
    }
  };

  constructor(options: ElectrumOptions = {}) {
    this.options = {
      host: options.host || 'localhost',
      port: options.port || 50001,
      ssl: options.ssl || false,
      timeout: options.timeout || 30000,
      p2pmsgTimeout: options.p2pmsgTimeout || 180000,
      clientName: options.clientName || 'navio-sdk',
      clientVersion: options.clientVersion || '1.4',
    };
  }

  /**
   * Connect to the Electrum server
   */
  async connect(): Promise<void> {
    if (this.connected && this.ws) {
      return;
    }
    // Concurrent callers share one attempt instead of each opening a socket.
    if (!this.connectInFlight) {
      const attempt = this.openConnection().finally(() => {
        if (this.connectInFlight === attempt) {
          this.connectInFlight = null;
        }
      });
      this.connectInFlight = attempt;
    }
    return this.connectInFlight;
  }

  /**
   * Open a socket and run the server.version handshake. Fails after the
   * `timeout` option if the socket does not open or the handshake does not
   * finish, closing the socket.
   */
  private async openConnection(): Promise<void> {
    // A disconnect() during the await below must cancel the attempt too, so
    // the abort hook is in place before the first await (which yields even
    // when the module is already loaded).
    let abortedBy: Error | null = null;
    const abortEarly = (error: Error) => {
      abortedBy = error;
    };
    this.abortConnect = abortEarly;
    try {
      // Ensure WebSocket is loaded (handles async loading for ESM)
      await ensureWebSocketLoaded();
    } finally {
      if (this.abortConnect === abortEarly) {
        this.abortConnect = null;
      }
    }
    if (abortedBy) {
      throw abortedBy;
    }

    return new Promise((resolve, reject) => {
      const protocol = this.options.ssl ? 'wss' : 'ws';
      const url = `${protocol}://${this.options.host}:${this.options.port}`;

      let ws: any = null;
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        this.abortConnect = null;
        if (error) {
          if (ws && this.ws === ws) {
            this.dropSocket(ws, error);
          }
          try {
            ws?.close();
          } catch {
            // already closed
          }
          reject(error);
        } else {
          resolve();
        }
      };
      const connectTimer = setTimeout(() => {
        settle(new Error(`Connection timeout (${url})`));
      }, this.options.timeout);
      this.abortConnect = (error: Error) => settle(error);

      try {
        const WsClass = getWebSocketClass();
        ws = new WsClass(url);
        this.ws = ws;

        // Every handler ignores events from a socket that is no longer the
        // live one: a stale socket's late `close` must not tear down its
        // replacement or fail the replacement's requests.
        attachWebSocketHandler(ws, 'open', async () => {
          if (this.ws !== ws || settled) return;
          this.connected = true;

          // Send server.version as required by Electrum protocol
          try {
            await this.call('server.version', this.options.clientName, this.options.clientVersion);
            // Re-register Electrum-side subscriptions; WebSocket sessions do not preserve them
            // after a drop, and we intentionally keep app callbacks across unexpected close.
            await this.renewSubscriptionsAfterReconnect();
            settle();
          } catch (error) {
            settle(error as Error);
          }
        });

        attachWebSocketHandler(ws, 'message', (data: Buffer | string) => {
          if (this.ws !== ws) return;
          try {
            // Handle both Buffer (Node.js) and string (browser) data
            const dataStr = typeof data === 'string' ? data : data.toString();
            const response = JSON.parse(dataStr);
            this.handleResponse(response);
          } catch (error) {
            console.error('Error parsing response:', error);
          }
        });

        attachWebSocketHandler(ws, 'error', (error: Error) => {
          if (this.ws !== ws) return;
          this.connected = false;
          settle(error ?? new Error('WebSocket error'));
        });

        attachWebSocketHandler(ws, 'close', () => {
          if (this.ws !== ws) return;
          this.dropSocket(ws, new Error('Connection closed'));
          settle(new Error('Connection closed before the handshake completed'));
        });
      } catch (error) {
        settle(error as Error);
      }
    });
  }

  /**
   * Forget the live socket after it closed or failed: reject its pending
   * requests and reset the chain-tip subscription state.
   */
  private dropSocket(ws: any, error: Error): void {
    if (this.ws !== ws) return;
    this.connected = false;
    this.chainTipSubscribed = false;
    this.cachedChainTip = null;
    this.ws = null;
    for (const [, { reject, timeout }] of Array.from(this.pendingRequests)) {
      clearTimeout(timeout);
      reject(error);
    }
    this.pendingRequests.clear();
    // Do not clear `subscriptionCallbacks` here — app handlers must survive
    // transient disconnects so we can re-send `blockchain.headers.subscribe` on reconnect.
    // Explicit `disconnect()` still clears callbacks.
  }

  /**
   * Handle incoming response from server
   */
  private handleResponse(response: any): void {
    // Handle subscription notifications (has method, no id or id is null)
    // Electrum sends notifications like: {"method": "blockchain.headers.subscribe", "params": [...]}
    if (response.method && response.params !== undefined && response.id === undefined) {
      this.handleNotification(response.method, response.params);
      return;
    }

    // Handle request/response messages
    if (response.id !== undefined && this.pendingRequests.has(response.id)) {
      const { resolve, reject, timeout } = this.pendingRequests.get(response.id)!;
      clearTimeout(timeout);
      this.pendingRequests.delete(response.id);

      if (response.error) {
        const error = new ElectrumError(
          response.error.message || JSON.stringify(response.error),
          response.error.code,
          response.error.data
        );
        reject(error);
      } else {
        resolve(response.result);
      }
    }
  }

  /**
   * After a new WebSocket is open, re-establish server-side Electrum subscriptions.
   * Local callback refs are kept across unexpected closes; the server only remembers
   * subscriptions for the current session.
   */
  private async renewSubscriptionsAfterReconnect(): Promise<void> {
    if (!this.hasBlockHeaderSubscriptions()) {
      return;
    }
    this.chainTipSubscribed = false;
    await this.ensureChainTipSubscription();
  }

  /**
   * Handle subscription notification from server
   * @param method - Subscription method name
   * @param params - Notification parameters
   */
  private handleNotification(method: string, params: any): void {
    const callbacks = this.subscriptionCallbacks.get(method);
    if (callbacks) {
      for (const callback of callbacks) {
        try {
          callback(params);
        } catch (error) {
          console.error(`Error in subscription callback for ${method}:`, error);
        }
      }
    }
  }

  /**
   * Make an RPC call to the Electrum server
   * @param method - RPC method name
   * @param params - Method parameters
   * @returns Promise resolving to the result
   */
  async call(method: string, ...params: any[]): Promise<any> {
    return this.callWithTimeout(this.options.timeout, method, ...params);
  }

  /**
   * Call a method that makes the daemon broadcast over the p2pmsg bus (and
   * therefore grind proof-of-work before replying), using `p2pmsgTimeout`.
   */
  private callP2pmsg(method: string, ...params: any[]): Promise<any> {
    return this.callWithTimeout(this.options.p2pmsgTimeout, method, ...params);
  }

  private async callWithTimeout(timeoutMs: number, method: string, ...params: any[]): Promise<any> {
    if (!this.connected || !this.ws) {
      try {
        await this.connect();
      } catch (reconnectError) {
        throw new Error(
          `Not connected to Electrum server and reconnection failed: ${(reconnectError as Error).message}`
        );
      }
    }

    return new Promise((resolve, reject) => {
      const id = ++this.requestId;
      const request = {
        id,
        method,
        params,
      };

      // Set timeout for request
      const timeout = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error(`Request timeout for method: ${method}`));
        }
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timeout });

      try {
        this.ws!.send(JSON.stringify(request));
      } catch (error) {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(error);
      }
    });
  }

  /**
   * Disconnect from the server
   */
  disconnect(): void {
    this.subscriptionCallbacks.clear();
    this.abortConnect?.(new Error('Disconnected'));
    // A connect() made right after this starts afresh instead of joining the
    // cancelled attempt.
    this.connectInFlight = null;
    const ws = this.ws;
    if (ws) {
      // Fail its requests now: the socket's own close event is ignored once
      // it is no longer the live socket.
      this.dropSocket(ws, new Error('Connection closed'));
      ws.close();
    }
    this.cachedChainTip = null;
    this.chainTipSubscribed = false;
    this.connected = false;
  }

  /**
   * Check if connected to server
   */
  isConnected(): boolean {
    return this.connected;
  }

  // ============================================================================
  // Blockchain Methods
  // ============================================================================

  /**
   * Get server version
   * @returns Server version information
   */
  async getServerVersion(): Promise<[string, string]> {
    return this.call('server.version', this.options.clientName, this.options.clientVersion);
  }

  /**
   * Get block header for a given height
   * @param height - Block height
   * @returns Block header
   */
  async getBlockHeader(height: number): Promise<string> {
    return this.call('blockchain.block.header', height);
  }

  /**
   * Get block headers for a range of heights
   * @param startHeight - Starting block height
   * @param count - Number of headers to fetch
   * @returns Block headers
   */
  async getBlockHeaders(
    startHeight: number,
    count: number
  ): Promise<{ count: number; hex: string; max: number }> {
    return this.call('blockchain.block.headers', startHeight, count);
  }

  /**
   * Subscribe to block headers
   * Registers a callback that will be invoked for each new block.
   * The callback receives block header notifications with height and hex.
   * 
   * @param callback - Callback function for new headers
   * @returns The initial header (current chain tip)
   */
  async subscribeBlockHeaders(callback: (header: BlockHeaderNotification) => void): Promise<BlockHeaderNotification> {
    const method = 'blockchain.headers.subscribe';

    // Ensure we have an active subscription (sends RPC only once)
    await this.ensureChainTipSubscription();

    // Register the caller's callback for ongoing notifications
    if (!this.subscriptionCallbacks.has(method)) {
      this.subscriptionCallbacks.set(method, new Set());
    }
    this.subscriptionCallbacks.get(method)!.add(callback);

    return { height: this.cachedChainTip!.height, hex: this.cachedChainTip!.hex };
  }

  /**
   * Unsubscribe from block headers
   * Removes a previously registered callback.
   * 
   * @param callback - The callback to remove (must be the same reference)
   * @returns True if callback was found and removed
   */
  unsubscribeBlockHeaders(callback: (header: BlockHeaderNotification) => void): boolean {
    const method = 'blockchain.headers.subscribe';
    const callbacks = this.subscriptionCallbacks.get(method);
    if (callbacks) {
      return callbacks.delete(callback);
    }
    return false;
  }

  /**
   * Remove all block header subscription callbacks
   */
  unsubscribeAllBlockHeaders(): void {
    const method = 'blockchain.headers.subscribe';
    this.subscriptionCallbacks.delete(method);
  }

  /**
   * Check if there are active block header subscriptions
   */
  hasBlockHeaderSubscriptions(): boolean {
    const method = 'blockchain.headers.subscribe';
    const callbacks = this.subscriptionCallbacks.get(method);
    return callbacks !== undefined && callbacks.size > 0;
  }

  /**
   * Get chain tip height
   * @returns Current chain tip height
   */
  async getChainTipHeight(): Promise<number> {
    if (!this.chainTipSubscribed) {
      await this.ensureChainTipSubscription();
    }
    return this.cachedChainTip!.height;
  }

  /**
   * Subscribe to chain tip once and cache the result.
   * Subsequent calls to getChainTipHeight() return the cached value,
   * which is kept up-to-date via subscription notifications.
   */
  private async ensureChainTipSubscription(): Promise<void> {
    if (this.chainTipSubscribed) return;

    const method = 'blockchain.headers.subscribe';
    const response = await this.call(method);

    if (typeof response === 'number') {
      this.cachedChainTip = { height: response, hex: '' };
    } else if (response && typeof response.height === 'number') {
      this.cachedChainTip = { height: response.height, hex: response.hex || '' };
    } else {
      throw new Error(`Unexpected blockchain.headers.subscribe response: ${JSON.stringify(response)}`);
    }

    // Register an internal callback to keep the cache updated
    if (!this.subscriptionCallbacks.has(method)) {
      this.subscriptionCallbacks.set(method, new Set());
    }
    this.subscriptionCallbacks.get(method)!.add(this.onChainTipCacheUpdate);

    this.chainTipSubscribed = true;
  }

  // ============================================================================
  // Transaction Key Methods (Navio-specific)
  // ============================================================================

  /**
   * Get transaction keys for a specific transaction
   * @param txHash - Transaction hash (hex string)
   * @returns Transaction keys
   */
  async getTransactionKeys(txHash: string): Promise<any> {
    return this.call('blockchain.transaction.get_keys', txHash);
  }

  /**
   * Look up an on-chain token by its public token ID (the hash reported by
   * explorers and `gettoken`). Resolves to the daemon's token record
   * (`{tokenId, publicKey, type, metadata, maxSupply, currentSupply}`), or
   * rejects if the token is unknown or the server does not bridge the RPC.
   * @param tokenId - Public token ID (64-char hex, display order)
   */
  async getToken(tokenId: string): Promise<any> {
    return this.call('blockchain.token.get_token', tokenId);
  }

  /**
   * Get all transaction keys for a block
   * @param height - Block height
   * @returns Array of transaction keys for the block
   */
  async getBlockTransactionKeys(height: number): Promise<any[]> {
    return this.call('blockchain.block.get_txs_keys', height);
  }

  /**
   * Get transaction keys for a range of blocks (paginated)
   * @param startHeight - Starting block height
   * @returns Range result with blocks and next height
   */
  async getBlockTransactionKeysRange(startHeight: number): Promise<BlockTransactionKeysRange> {
    const result = await this.call('blockchain.block.get_range_txs_keys', startHeight);

    // Transform result to our format
    // result.blocks is an array where each element is an array of transaction keys for that block
    const blocks: BlockTransactionKeys[] = [];

    if (result.blocks && Array.isArray(result.blocks)) {
      for (let i = 0; i < result.blocks.length; i++) {
        const blockData = result.blocks[i];
        const blockHeight = startHeight + i;

        // blockData is an array of transaction keys for this block
        // Each element may be just the keys object, or an object with txHash and keys
        const txKeys: TransactionKeys[] = [];

        if (Array.isArray(blockData)) {
          for (const txKeyData of blockData) {
            if (Array.isArray(txKeyData) && txKeyData.length >= 2) {
              // Server format: [txHash, {vin: [], vout: [...]}]
              txKeys.push({
                txHash: txKeyData[0] || '',
                keys: txKeyData,
              });
            } else if (typeof txKeyData === 'object' && txKeyData !== null) {
              // Check if it's already in our format
              if ('txHash' in txKeyData && 'keys' in txKeyData) {
                txKeys.push({
                  txHash: txKeyData.txHash || '',
                  keys: txKeyData.keys,
                });
              } else {
                // It's just the keys object, try to extract hash
                const txHash = (txKeyData as any).txHash || (txKeyData as any).hash || '';
                txKeys.push({
                  txHash,
                  keys: txKeyData,
                });
              }
            }
          }
        }

        blocks.push({
          height: blockHeight,
          txKeys,
        });
      }
    }

    // Blocks are positional (block i is startHeight + i), so the only resume
    // point consistent with what we actually received is startHeight +
    // blocks.length. Never trust a larger next_height: older electrumx servers
    // advanced it past blocks they dropped on a size-limited page, which made
    // wallets silently skip up to ~100 blocks (and any outputs in them).
    return {
      blocks,
      nextHeight:
        blocks.length > 0 ? startHeight + blocks.length : result.next_height || startHeight,
    };
  }

  /**
   * Fetch all transaction keys from genesis to chain tip
   * @param progressCallback - Optional callback for progress updates
   * @returns Array of all block transaction keys
   */
  async fetchAllTransactionKeys(
    progressCallback?: (height: number, totalHeight: number, blocksProcessed: number) => void
  ): Promise<BlockTransactionKeys[]> {
    const tipHeight = await this.getChainTipHeight();
    const allBlocks: BlockTransactionKeys[] = [];
    let currentHeight = 0;
    let totalBlocksProcessed = 0;

    while (currentHeight <= tipHeight) {
      const rangeResult = await this.getBlockTransactionKeysRange(currentHeight);
      if (rangeResult.blocks.length === 0) {
        // The server has nothing from here on (it is behind the tip it
        // reported); asking again from the same height would loop forever.
        break;
      }

      allBlocks.push(...rangeResult.blocks);
      totalBlocksProcessed += rangeResult.blocks.length;

      if (progressCallback) {
        progressCallback(currentHeight, tipHeight, totalBlocksProcessed);
      }

      currentHeight = rangeResult.nextHeight;

      // Safety check to prevent infinite loops
      if (currentHeight <= rangeResult.blocks[rangeResult.blocks.length - 1]?.height) {
        throw new Error('Server did not advance next_height properly');
      }
    }

    return allBlocks;
  }

  /**
   * Get serialized transaction output by output hash (Navio-specific)
   * @param outputHash - Output hash (hex string)
   * @returns Serialized output (hex string)
   */
  async getTransactionOutput(outputHash: string): Promise<string> {
    return this.call('blockchain.transaction.get_output', outputHash);
  }

  // ============================================================================
  // Transaction Methods
  // ============================================================================

  /**
   * Get raw transaction
   * @param txHash - Transaction hash (hex string)
   * @param verbose - Return verbose transaction data
   * @param blockHash - Optional block hash for context
   * @returns Raw transaction or verbose transaction data
   */
  async getRawTransaction(
    txHash: string,
    verbose = false,
    blockHash?: string
  ): Promise<string | any> {
    if (blockHash !== undefined) {
      return this.call('blockchain.transaction.get', txHash, verbose, blockHash);
    }
    return this.call('blockchain.transaction.get', txHash, verbose);
  }

  /**
   * Whether the server's daemon has a transaction, in its mempool or on
   * chain, via `blockchain.transaction.get`.
   *
   * @param txHash - Transaction hash (hex string)
   * @returns true if the server returns it; false if the daemon reports it
   *   unknown ("No such mempool ... transaction");
   *   null on any other error, when the answer is unknown
   */
  async hasTransaction(txHash: string): Promise<boolean | null> {
    try {
      const raw = await this.getRawTransaction(txHash, false);
      return typeof raw === 'string' && raw.length > 0 ? true : null;
    } catch (error) {
      return isTransactionNotFoundError(error) ? false : null;
    }
  }

  /**
   * Broadcast a transaction
   * @param rawTx - Raw transaction (hex string)
   * @returns Transaction hash if successful
   */
  async broadcastTransaction(rawTx: string): Promise<string> {
    return this.call('blockchain.transaction.broadcast', rawTx);
  }

  // ============================================================================
  // Address/Script Hash Methods
  // ============================================================================

  /**
   * Get transaction history for a script hash
   * @param scriptHash - Script hash (hex string, reversed)
   * @returns Transaction history
   */
  async getHistory(scriptHash: string): Promise<any[]> {
    return this.call('blockchain.scripthash.get_history', scriptHash);
  }

  /**
   * Get unspent transaction outputs for a script hash
   * @param scriptHash - Script hash (hex string, reversed)
   * @returns Unspent outputs
   */
  async getUnspent(scriptHash: string): Promise<any[]> {
    return this.call('blockchain.scripthash.listunspent', scriptHash);
  }

  /**
   * Subscribe to script hash updates
   * @param scriptHash - Script hash (hex string, reversed)
   * @param callback - Callback for status updates
   */
  async subscribeScriptHash(scriptHash: string, callback: (status: string) => void): Promise<void> {
    const status = await this.call('blockchain.scripthash.subscribe', scriptHash);
    callback(status);
  }

  // ============================================================================
  // RFQ / Atomic-Swap Bridge Methods (Navio p2pmsg bus)
  // ============================================================================

  /**
   * Get the daemon's p2p messaging subsystem state.
   * @returns Object with `enabled` and, when enabled, `inbox_pubkey`
   */
  async p2pmsgInfo(): Promise<{ enabled: boolean; inbox_pubkey?: string }> {
    return this.call('blockchain.p2pmsg.info');
  }

  /**
   * Open a request-for-quote (taker side). The daemon broadcasts it over the
   * encrypted bus and collects maker quotes on our behalf.
   * @param buyToken - Token hash hex to receive, '' for NAV
   * @param sellToken - Token hash hex to pay with, '' for NAV
   * @param size - Amount of the buy token wanted (base units)
   * @param expiry - Unix time the collection window closes
   * @returns Object with `uuid` and `reply_key`
   */
  async rfqRequestQuote(
    buyToken: string,
    sellToken: string,
    size: number,
    expiry: number
  ): Promise<{ uuid: string; reply_key: string }> {
    return this.callP2pmsg('blockchain.rfq.request_quote', buyToken, sellToken, size, expiry);
  }

  /**
   * List quotes collected for an open request, ranked cheapest first.
   * @param uuid - The request uuid
   * @param minFillRatio - Drop quotes filling less than this fraction of size
   */
  async rfqListQuotes(uuid: string, minFillRatio = 1.0): Promise<any[]> {
    return this.call('blockchain.rfq.list_quotes', uuid, minFillRatio);
  }

  /**
   * Accept a collected quote: submit the locally built and signed taker half;
   * the daemon combines it with the maker half and broadcasts the swap.
   * @returns Transaction id of the broadcast swap
   */
  async rfqAcceptQuote(uuid: string, quoteId: string, takerHalfHex: string): Promise<string> {
    return this.callP2pmsg('blockchain.rfq.accept_quote', uuid, quoteId, takerHalfHex);
  }

  /**
   * Cancel an open request-for-quote, discarding its collected quotes.
   */
  async rfqCancel(uuid: string): Promise<boolean> {
    return this.call('blockchain.rfq.cancel', uuid);
  }

  /**
   * Configure a maker swap intent on the daemon (maker side). Inbound RFQ
   * requests matching it are queued for this client to answer.
   * @returns The numeric intent id
   */
  async swapSetIntent(
    tokenIn: string,
    tokenOut: string,
    minSize: number,
    maxSize: number,
    priceMin: number,
    expiry: number
  ): Promise<number> {
    return this.call(
      'blockchain.swap.set_intent', tokenIn, tokenOut, minSize, maxSize, priceMin, expiry
    );
  }

  /** Remove a maker swap intent by id. */
  async swapClearIntent(intentId: number): Promise<boolean> {
    return this.call('blockchain.swap.clear_intent', intentId);
  }

  /** List the daemon's maker swap intents. */
  async swapListIntents(): Promise<any[]> {
    return this.call('blockchain.swap.list_intents');
  }

  /** List inbound RFQ requests that matched a local intent and await a reply. */
  async swapPendingRequests(): Promise<any[]> {
    return this.call('blockchain.swap.pending_requests');
  }

  /**
   * Send a maker quote (maker side). The half is built and signed locally;
   * the daemon wraps it, encrypts it to the taker's reply key and broadcasts.
   * @returns The quote id
   */
  async swapSendQuote(
    uuid: string,
    replyKey: string,
    halfTxHex: string,
    buyToken: string,
    sellToken: string,
    fill: number,
    sellCost: number,
    orderExpiry: number
  ): Promise<string> {
    return this.callP2pmsg(
      'blockchain.swap.send_quote', uuid, replyKey, halfTxHex,
      buyToken, sellToken, fill, sellCost, orderExpiry
    );
  }

  /**
   * Publish a standing swap order (maker side) that peers cache and can use
   * to answer matching RFQs while this wallet is offline.
   * @returns The quote id of the standing order
   */
  async swapBroadcastOrder(
    halfTxHex: string,
    offerToken: string,
    offerAmount: number,
    wantToken: string,
    wantAmount: number,
    expiry: number
  ): Promise<string> {
    return this.callP2pmsg(
      'blockchain.swap.broadcast_order', halfTxHex,
      offerToken, offerAmount, wantToken, wantAmount, expiry
    );
  }

  /**
   * Subscribe to pending matched RFQ requests (maker side). The callback
   * receives the full updated pending list whenever it changes server-side.
   * @returns The current pending list
   */
  async subscribeSwapPendingRequests(callback: (pending: any[]) => void): Promise<any[]> {
    const method = 'blockchain.swap.pending.subscribe';
    if (!this.subscriptionCallbacks.has(method)) {
      this.subscriptionCallbacks.set(method, new Set());
    }
    // Notifications carry the pending list as the first params element.
    this.subscriptionCallbacks.get(method)!.add((params: any) => {
      callback(Array.isArray(params) ? params[0] : params);
    });
    return this.call(method);
  }

  /** Stop pending matched RFQ request notifications. */
  async unsubscribeSwapPendingRequests(): Promise<boolean> {
    this.subscriptionCallbacks.delete('blockchain.swap.pending.subscribe');
    return this.call('blockchain.swap.pending.unsubscribe');
  }

  // ============================================================================
  // Utility Methods
  // ============================================================================

  /**
   * Calculate script hash from address (for Electrum protocol)
   * @param address - Address string
   * @returns Script hash (hex string, reversed for Electrum)
   */
  static calculateScriptHash(address: string): string {
    // This is a placeholder - actual implementation depends on address format
    // For Navio, this would need to handle BLS CT addresses
    const hash = ripemd160(sha256(Buffer.from(address, 'utf-8')));
    // Reverse for Electrum protocol
    return Buffer.from(hash).reverse().toString('hex');
  }

  /**
   * Reverse a hex string (for Electrum protocol hash format)
   * @param hex - Hex string
   * @returns Reversed hex string
   */
  static reverseHex(hex: string): string {
    const bytes = Buffer.from(hex, 'hex');
    return Buffer.from(bytes.reverse()).toString('hex');
  }
}
