import WebSocket from "ws";
import {
  ClientOptions,
  ConnectionState,
  Network,
  PriceData,
  OrderBook,
  OrderBookLevel,
  Trade,
  Position,
  Candle,
} from "./types";

// ═══════════════════════════════════════════════════════════════════════════
// NETWORK CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════

const NETWORK_CONFIGS: Record<Network, { wsUrl: string; apiUrl: string }> = {
  mainnet: {
    wsUrl: "wss://api.hyperliquid.xyz/ws",
    apiUrl: "https://api.hyperliquid.xyz",
  },
  testnet: {
    wsUrl: "wss://api.hyperliquid-testnet.xyz/ws",
    apiUrl: "https://api.hyperliquid-testnet.xyz",
  },
};

// ═══════════════════════════════════════════════════════════════════════════
// DEFAULT CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════

interface InternalOptions {
  network: Network;
  wsUrl: string;
  apiUrl: string;
  autoReconnect: boolean;
  reconnectDelay: number;
  maxReconnectAttempts: number;
  debug: boolean;
}

const DEFAULT_NETWORK: Network = "mainnet";

// Helper for cross-environment WebSocket creation
function createWebSocket(url: string): any {
  if (typeof globalThis !== "undefined" && (globalThis as any).WebSocket) {
    return new (globalThis as any).WebSocket(url);
  }
  return new WebSocket(url);
}

// Helper function for POST queries to Hyperliquid Info REST API
async function fetchInfoApi(apiUrl: string, body: object): Promise<any> {
  const response = await fetch(`${apiUrl}/info`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  }

  return await response.json();
}

// ═══════════════════════════════════════════════════════════════════════════
// HYPERLIQUID CLIENT
// ═══════════════════════════════════════════════════════════════════════════

/**
 * HyperliquidClient - Real-time serverless market data client for Hyperliquid
 *
 * Connects directly to official Hyperliquid WebSocket & REST APIs.
 *
 * @example
 * ```typescript
 * import { HyperliquidClient } from '@nylium/hyperliquid-sdk';
 *
 * // Mainnet (default)
 * const client = new HyperliquidClient();
 *
 * client.on('connected', () => {
 *   console.log('Connected directly to Hyperliquid!');
 *   client.subscribePrices();
 * });
 *
 * client.on('prices', (prices) => {
 *   console.log('Prices:', prices);
 * });
 *
 * await client.connect();
 * ```
 */
export class HyperliquidClient {
  private socket: any = null;
  private options: InternalOptions;
  private state: ConnectionState = "disconnected";
  private reconnectAttempts = 0;
  private reconnectTimer: any = null;
  private pingInterval: any = null;
  private metadataTimer: any = null;
  private authenticatedWallet: string | null = null;
  private clientId: string;

  // In-memory enriched data caches
  private prices = new Map<string, PriceData>();
  private spotTokens = new Map<number, { name: string; szDecimals: number }>();
  private assetTypes = new Map<string, "perp" | "spot">();
  private orderBooks = new Map<string, OrderBook>();
  private trades = new Map<string, Trade[]>();

  // Subscription state (for automatic re-hydration on reconnect)
  private activeSubscriptions = {
    allPrices: false,
    singlePrices: new Set<string>(),
    orderBooks: new Set<string>(),
    trades: new Set<string>(),
    candles: new Map<string, string>(), // asset -> interval
    userEvents: false,
  };

  // Event handlers
  private eventHandlers = new Map<string, Set<(...args: any[]) => void>>();

  constructor(options?: ClientOptions) {
    const network = options?.network || DEFAULT_NETWORK;
    const defaultConfig = NETWORK_CONFIGS[network];

    this.options = {
      network,
      wsUrl: options?.url || defaultConfig.wsUrl,
      apiUrl: defaultConfig.apiUrl,
      autoReconnect: options?.autoReconnect ?? true,
      reconnectDelay: options?.reconnectDelay ?? 1000,
      maxReconnectAttempts: options?.maxReconnectAttempts ?? 10,
      debug: options?.debug ?? false,
    };

    this.clientId = `hl-${Math.random().toString(36).substring(2, 9)}`;
    this.log(`Initialized direct client for ${network} at ${this.options.wsUrl}`);
  }

  /**
   * Get the current network
   */
  getNetwork(): Network {
    return this.options.network;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CONNECTION METHODS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Connect directly to Hyperliquid WebSocket
   */
  async connect(): Promise<void> {
    if (this.state === "connected" || this.state === "connecting") {
      return;
    }

    this.setState("connecting");
    this.log("Connecting directly to", this.options.wsUrl);

    // Initial metadata fetch to enrich prices before WS messages stream in
    await this.fetchMetadata().catch((err) => {
      this.log("Initial metadata fetch warning:", err.message);
    });

    return new Promise((resolve, reject) => {
      try {
        this.socket = createWebSocket(this.options.wsUrl);
      } catch (err: any) {
        this.handleConnectionError(err);
        return reject(err);
      }

      const onOpen = () => {
        this.setState("connected");
        this.reconnectAttempts = 0;
        this.log("Connected with client ID:", this.clientId);

        // Start ping keep-alive every 30s
        this.startPingInterval();

        // Start periodic metadata refresh every 30s
        this.startMetadataRefresh();

        // Re-hydrate existing active subscriptions
        this.rehydrateSubscriptions();

        this.emit("connected", { clientId: this.clientId, timestamp: Date.now() });
        resolve();
      };

      const onError = (error: any) => {
        const errObj = error?.error || error || new Error("WebSocket error");
        this.log("WebSocket connection error:", errObj.message || errObj);
        if (this.state === "connecting") {
          reject(errObj);
        }
        this.handleConnectionError(errObj);
      };

      const onClose = (event: any) => {
        const reason = event?.reason || `Code ${event?.code || "unknown"}`;
        this.log("WebSocket closed:", reason);
        this.stopPingInterval();
        this.stopMetadataRefresh();
        this.handleDisconnect(reason);
      };

      const onMessage = (data: any) => {
        try {
          const rawText = typeof data.data === "string" ? data.data : data.toString();
          const message = JSON.parse(rawText);
          this.handleWsMessage(message);
        } catch (err: any) {
          this.log("Failed to parse WS message:", err.message);
        }
      };

      if (typeof this.socket.addEventListener === "function") {
        this.socket.addEventListener("open", onOpen);
        this.socket.addEventListener("error", onError);
        this.socket.addEventListener("close", onClose);
        this.socket.addEventListener("message", onMessage);
      } else {
        this.socket.on("open", onOpen);
        this.socket.on("error", onError);
        this.socket.on("close", onClose);
        this.socket.on("message", onMessage);
      }
    });
  }

  /**
   * Disconnect from Hyperliquid
   */
  disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.stopPingInterval();
    this.stopMetadataRefresh();

    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Ignore close errors
      }
      this.socket = null;
    }

    this.setState("disconnected");
    this.authenticatedWallet = null;
    this.log("Disconnected");
  }

  /**
   * Get current connection state
   */
  getState(): ConnectionState {
    return this.state;
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.state === "connected";
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PRICE SUBSCRIPTIONS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Subscribe to all prices or a specific asset
   * @param asset - Optional asset symbol (e.g., "BTC"). If omitted, subscribes to all.
   */
  subscribePrices(asset?: string): void {
    this.ensureConnected();

    if (!asset) {
      this.activeSubscriptions.allPrices = true;
      this.sendWs({
        method: "subscribe",
        subscription: { type: "allMids" },
      });
      this.log("Subscribed to all prices");

      if (this.prices.size > 0) {
        this.emit("prices", Array.from(this.prices.values()));
      }
    } else {
      this.activeSubscriptions.singlePrices.add(asset);
      this.activeSubscriptions.allPrices = true; // allMids provides asset prices
      this.sendWs({
        method: "subscribe",
        subscription: { type: "allMids" },
      });
      this.log("Subscribed to price for:", asset);

      const existing = this.prices.get(asset);
      if (existing) {
        this.emit("price", existing);
      }
    }
  }

  /**
   * Get prices for specific assets (one-time request)
   * @param assets - Array of asset symbols
   */
  getPrices(assets: string[]): PriceData[] {
    const result: PriceData[] = [];
    assets.forEach((a) => {
      const p = this.prices.get(a);
      if (p) result.push(p);
    });
    return result;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ORDER BOOK SUBSCRIPTIONS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Subscribe to order book updates for an asset
   * @param asset - Asset symbol (e.g., "BTC")
   */
  subscribeOrderBook(asset: string): void {
    this.ensureConnected();
    this.activeSubscriptions.orderBooks.add(asset);

    this.sendWs({
      method: "subscribe",
      subscription: { type: "l2Book", coin: asset },
    });

    this.log("Subscribed to order book:", asset);

    const existing = this.orderBooks.get(asset);
    if (existing) {
      this.emit("orderbook", existing);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TRADE SUBSCRIPTIONS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Subscribe to trade stream for an asset
   * @param asset - Asset symbol (e.g., "BTC")
   */
  subscribeTrades(asset: string): void {
    this.ensureConnected();
    this.activeSubscriptions.trades.add(asset);

    this.sendWs({
      method: "subscribe",
      subscription: { type: "trades", coin: asset },
    });

    this.log("Subscribed to trades:", asset);

    const existing = this.trades.get(asset) || [];
    if (existing.length > 0) {
      this.emit("trades", { asset, trades: existing });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CANDLE SUBSCRIPTIONS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Subscribe to candle updates for an asset
   * @param asset - Asset symbol (e.g., "BTC")
   * @param interval - Candle interval (e.g., "1m", "5m", "1h", "1d")
   */
  subscribeCandles(asset: string, interval: string = "1h"): void {
    this.ensureConnected();
    this.activeSubscriptions.candles.set(asset, interval);

    this.sendWs({
      method: "subscribe",
      subscription: { type: "candle", coin: asset, interval },
    });

    this.log("Subscribed to candles:", asset, interval);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CONVENIENCE METHOD
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Subscribe to ALL data streams for a single asset.
   * Convenient one-liner for trading terminals.
   */
  subscribeAsset(asset: string, candleInterval: string = "1h"): void {
    this.ensureConnected();
    this.log(`Subscribing to all data for ${asset}...`);

    this.subscribePrices(asset);
    this.subscribeOrderBook(asset);
    this.subscribeTrades(asset);
    this.subscribeCandles(asset, candleInterval);

    this.emit("asset:subscribed", { asset, candleInterval });
  }

  /**
   * Unsubscribe from all data streams for a single asset
   */
  unsubscribeAsset(asset: string): void {
    this.ensureConnected();

    this.activeSubscriptions.singlePrices.delete(asset);
    this.activeSubscriptions.orderBooks.delete(asset);
    this.activeSubscriptions.trades.delete(asset);
    this.activeSubscriptions.candles.delete(asset);

    this.sendWs({
      method: "unsubscribe",
      subscription: { type: "l2Book", coin: asset },
    });
    this.sendWs({
      method: "unsubscribe",
      subscription: { type: "trades", coin: asset },
    });

    this.log(`Unsubscribed from all data for ${asset}`);
    this.emit("asset:unsubscribed", { asset });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // USER DATA (AUTHENTICATED)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Authenticate with a wallet address to receive user-specific data
   * @param wallet - Ethereum wallet address
   */
  async authenticate(wallet: string): Promise<void> {
    this.ensureConnected();
    this.authenticatedWallet = wallet.toLowerCase();
    this.activeSubscriptions.userEvents = true;

    // Subscribe to user events & webData2
    this.sendWs({
      method: "subscribe",
      subscription: { type: "userEvents", user: this.authenticatedWallet },
    });

    this.sendWs({
      method: "subscribe",
      subscription: { type: "webData2", user: this.authenticatedWallet },
    });

    // Fetch initial clearinghouse user state via REST API
    await this.fetchUserState(this.authenticatedWallet);

    this.log("Authenticated as:", this.authenticatedWallet);
    this.emit("authenticated", { wallet: this.authenticatedWallet });
  }

  /**
   * Get user balance (requires authentication)
   */
  async getBalance(): Promise<number> {
    this.ensureConnected();
    this.ensureAuthenticated();

    const state = await fetchInfoApi(this.options.apiUrl, {
      type: "clearinghouseState",
      user: this.authenticatedWallet,
    });

    const accountValue = parseFloat(state?.marginSummary?.accountValue || "0");
    return accountValue;
  }

  /**
   * Get authenticated wallet address
   */
  getAuthenticatedWallet(): string | null {
    return this.authenticatedWallet;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // UNSUBSCRIBE
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Unsubscribe from a specific stream/room
   */
  unsubscribe(room: string): void {
    this.ensureConnected();

    if (room === "prices:all") {
      this.activeSubscriptions.allPrices = false;
      this.sendWs({
        method: "unsubscribe",
        subscription: { type: "allMids" },
      });
    } else if (room.startsWith("orderbook:")) {
      const asset = room.split(":")[1];
      this.activeSubscriptions.orderBooks.delete(asset);
      this.sendWs({
        method: "unsubscribe",
        subscription: { type: "l2Book", coin: asset },
      });
    } else if (room.startsWith("trades:")) {
      const asset = room.split(":")[1];
      this.activeSubscriptions.trades.delete(asset);
      this.sendWs({
        method: "unsubscribe",
        subscription: { type: "trades", coin: asset },
      });
    }

    this.log("Unsubscribed from:", room);
    this.emit("unsubscribed", { room });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // EVENT HANDLING
  // ═══════════════════════════════════════════════════════════════════════════

  on<T = any>(event: string, handler: (data: T) => void): void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    this.eventHandlers.get(event)!.add(handler);
  }

  off(event: string, handler: (...args: any[]) => void): void {
    this.eventHandlers.get(event)?.delete(handler);
  }

  removeAllListeners(event?: string): void {
    if (event) {
      this.eventHandlers.delete(event);
    } else {
      this.eventHandlers.clear();
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PRIVATE WS & DATA HANDLERS
  // ═══════════════════════════════════════════════════════════════════════════

  private handleWsMessage(message: any): void {
    const { channel, data } = message;

    // Price updates from allMids
    if (channel === "allMids" && data?.mids) {
      const updatedList: PriceData[] = [];

      for (const [symbol, midPriceStr] of Object.entries(data.mids)) {
        const priceNum = parseFloat(midPriceStr as string);
        if (isNaN(priceNum)) continue;

        const assetType = this.getAssetType(symbol);
        const existing = this.prices.get(symbol) || {
          symbol,
          displayName: symbol,
          type: assetType,
          price: priceNum,
          volume24h: 0,
          high24h: 0,
          low24h: 0,
          change24h: 0,
          changePercent24h: 0,
          fundingRate: 0,
          openInterest: 0,
          lastUpdate: Date.now(),
        };

        existing.price = priceNum;
        existing.type = assetType;
        existing.lastUpdate = Date.now();
        this.prices.set(symbol, existing);

        updatedList.push(existing);

        if (this.activeSubscriptions.singlePrices.has(symbol)) {
          this.emit("price", existing);
        }
      }

      if (this.activeSubscriptions.allPrices) {
        this.emit("prices", Array.from(this.prices.values()));
      }
    }

    // Order book updates from l2Book
    if (channel === "l2Book" && data) {
      const { coin, levels } = data;
      if (coin && levels) {
        const orderBook = this.processOrderBook(coin, levels);
        this.orderBooks.set(coin, orderBook);
        this.emit("orderbook", orderBook);
      }
    }

    // Trade updates from trades
    if (channel === "trades" && data) {
      const rawTrades = Array.isArray(data) ? data : data.trades;
      const coin = data.coin || (rawTrades && rawTrades[0]?.coin);

      if (rawTrades && Array.isArray(rawTrades)) {
        const processedTrades: Trade[] = rawTrades.map((t: any) => ({
          id: `${t.time || Date.now()}-${t.px}-${t.sz}`,
          asset: t.coin || coin || "UNKNOWN",
          displayName: t.coin || coin || "UNKNOWN",
          type: this.getAssetType(t.coin || coin || ""),
          price: parseFloat(t.px),
          size: parseFloat(t.sz),
          side: t.side === "B" || t.side === "buy" ? "buy" : "sell",
          value: parseFloat(t.px) * parseFloat(t.sz),
          timestamp: t.time || Date.now(),
          hash: t.hash,
        }));

        if (coin) {
          const existing = this.trades.get(coin) || [];
          this.trades.set(coin, [...processedTrades, ...existing].slice(0, 100));
          this.emit("trades", { asset: coin, trades: processedTrades });
        }
      }
    }

    // Candle updates from candle
    if (channel === "candle" && data) {
      const candleObj: Candle = {
        time: data.t,
        open: parseFloat(data.o),
        high: parseFloat(data.h),
        low: parseFloat(data.l),
        close: parseFloat(data.c),
        volume: parseFloat(data.v),
      };

      this.emit("candle", candleObj);
      this.emit("candles", { coin: data.s, interval: data.i, candles: [candleObj] });
    }

    // User data updates (webData2 / userEvents)
    if ((channel === "webData2" || channel === "userEvents") && data) {
      this.handleUserUpdate(data);
    }
  }

  private processOrderBook(coin: string, levels: any[]): OrderBook {
    const [rawBids, rawAsks] = levels || [[], []];

    const bids: OrderBookLevel[] = (rawBids || []).slice(0, 20).map((l: any) => ({
      price: parseFloat(l.px),
      size: parseFloat(l.sz),
      total: parseFloat(l.px) * parseFloat(l.sz),
      orders: l.n || 1,
    }));

    const asks: OrderBookLevel[] = (rawAsks || []).slice(0, 20).map((l: any) => ({
      price: parseFloat(l.px),
      size: parseFloat(l.sz),
      total: parseFloat(l.px) * parseFloat(l.sz),
      orders: l.n || 1,
    }));

    const bestBid = bids[0]?.price || 0;
    const bestAsk = asks[0]?.price || 0;
    const midPrice = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : bestBid || bestAsk;
    const spread = bestAsk && bestBid ? bestAsk - bestBid : 0;
    const spreadPercent = midPrice > 0 ? (spread / midPrice) * 100 : 0;

    return {
      asset: coin,
      displayName: coin,
      type: this.getAssetType(coin),
      bids,
      asks,
      spread,
      spreadPercent,
      midPrice,
      bestBid,
      bestAsk,
      lastUpdate: Date.now(),
    };
  }

  private handleUserUpdate(data: any): void {
    if (data.clearinghouseState) {
      const state = data.clearinghouseState;
      const balance = parseFloat(state.marginSummary?.accountValue || "0");
      this.emit("balance", balance);

      if (state.assetPositions) {
        const positions: Position[] = state.assetPositions.map((ap: any) => {
          const pos = ap.position;
          const szi = parseFloat(pos.szi || "0");
          const entryPx = parseFloat(pos.entryPx || "0");
          const positionValue = parseFloat(pos.positionValue || "0");
          const returnOnEquity = parseFloat(pos.returnOnEquity || "0");
          const unrealizedPnl = parseFloat(pos.unrealizedPnl || "0");

          return {
            asset: pos.coin,
            displayName: pos.coin,
            side: szi >= 0 ? "long" : "short",
            size: Math.abs(szi),
            entryPrice: entryPx,
            markPrice: entryPx > 0 ? (positionValue / Math.abs(szi)) || entryPx : 0,
            pnl: unrealizedPnl,
            pnlPercent: returnOnEquity * 100,
            leverage: pos.leverage?.value || 1,
            liquidationPx: parseFloat(pos.liquidationPx || "0") || undefined,
            timestamp: Date.now(),
          };
        });

        this.emit("positions", positions);
      }
    }
  }

  private async fetchUserState(wallet: string): Promise<void> {
    try {
      const state = await fetchInfoApi(this.options.apiUrl, {
        type: "clearinghouseState",
        user: wallet,
      });

      this.handleUserUpdate({ clearinghouseState: state });
    } catch (err: any) {
      this.log("Failed to fetch user state:", err.message);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // REST METADATA ENRICHMENT
  // ═══════════════════════════════════════════════════════════════════════════

  private async fetchMetadata(): Promise<void> {
    this.log("Fetching REST metadata from Hyperliquid...");

    try {
      // 1. Fetch Perpetual metadata & asset contexts
      const perpData = await fetchInfoApi(this.options.apiUrl, {
        type: "metaAndAssetCtxs",
      });

      if (Array.isArray(perpData) && perpData.length >= 2) {
        const [meta, ctxs] = perpData;

        meta.universe?.forEach((asset: any, index: number) => {
          const symbol = asset.name;
          const ctx = ctxs[index];

          this.assetTypes.set(symbol, "perp");

          const existing = this.prices.get(symbol) || {
            symbol,
            displayName: symbol,
            type: "perp" as const,
            price: 0,
            volume24h: 0,
            high24h: 0,
            low24h: 0,
            change24h: 0,
            changePercent24h: 0,
            fundingRate: 0,
            openInterest: 0,
            maxLeverage: asset.maxLeverage,
            lastUpdate: Date.now(),
          };

          existing.type = "perp";
          existing.maxLeverage = asset.maxLeverage;

          if (ctx) {
            existing.volume24h = parseFloat(ctx.dayNtlVlm || "0");
            existing.openInterest =
              parseFloat(ctx.openInterest || "0") * parseFloat(ctx.markPx || "0");
            existing.fundingRate = parseFloat(ctx.funding || "0") * 100;

            const prevPrice = parseFloat(ctx.prevDayPx || "0");
            const markPrice = parseFloat(ctx.markPx || "0");
            if (prevPrice > 0 && markPrice > 0) {
              existing.change24h = markPrice - prevPrice;
              existing.changePercent24h =
                ((markPrice - prevPrice) / prevPrice) * 100;
            }

            if (markPrice > 0 && existing.price === 0) {
              existing.price = markPrice;
            }
          }

          existing.lastUpdate = Date.now();
          this.prices.set(symbol, existing);
        });
      }

      // 2. Fetch Spot metadata & asset contexts
      try {
        const spotMeta = await fetchInfoApi(this.options.apiUrl, {
          type: "spotMeta",
        });

        this.spotTokens.clear();
        spotMeta?.tokens?.forEach((token: any) => {
          if (token.name && token.index !== undefined) {
            this.spotTokens.set(token.index, {
              name: token.name,
              szDecimals: token.szDecimals ?? 6,
            });
          }
        });

        const spotCtxData = await fetchInfoApi(this.options.apiUrl, {
          type: "spotMetaAndAssetCtxs",
        });

        if (Array.isArray(spotCtxData) && spotCtxData.length >= 2) {
          const [spotMetaInfo, spotCtxs] = spotCtxData;

          spotMetaInfo.universe?.forEach((pair: any, index: number) => {
            const base = this.spotTokens.get(pair.tokens[0]);
            const quote = this.spotTokens.get(pair.tokens[1]);
            if (!base || !quote) return;

            const displayName = `${base.name}/${quote.name}`;
            const symbol = pair.name || displayName;
            const ctx = spotCtxs[index];

            this.assetTypes.set(symbol, "spot");

            const existing = this.prices.get(symbol) || {
              symbol,
              displayName,
              type: "spot" as const,
              price: 0,
              volume24h: 0,
              high24h: 0,
              low24h: 0,
              change24h: 0,
              changePercent24h: 0,
              fundingRate: 0,
              openInterest: 0,
              lastUpdate: Date.now(),
            };

            existing.type = "spot";
            existing.displayName = displayName;

            if (ctx) {
              existing.volume24h = parseFloat(ctx.dayNtlVlm || "0");
              const prevPrice = parseFloat(ctx.prevDayPx || "0");
              const markPrice = parseFloat(ctx.midPx || ctx.markPx || "0");
              if (prevPrice > 0 && markPrice > 0) {
                existing.change24h = markPrice - prevPrice;
                existing.changePercent24h =
                  ((markPrice - prevPrice) / prevPrice) * 100;
              }

              if (markPrice > 0 && existing.price === 0) {
                existing.price = markPrice;
              }
            }

            existing.lastUpdate = Date.now();
            this.prices.set(symbol, existing);
          });
        }
      } catch (spotErr: any) {
        this.log("Spot metadata not available on this network:", spotErr.message);
      }

      this.log(`Loaded metadata for ${this.prices.size} assets`);
    } catch (err: any) {
      this.log("Failed to fetch metadata:", err.message);
    }
  }

  private getAssetType(symbol: string): "perp" | "spot" {
    if (this.assetTypes.has(symbol)) {
      return this.assetTypes.get(symbol)!;
    }
    return symbol.includes("/") || symbol.startsWith("@") ? "spot" : "perp";
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // RECONNECTION & RE-HYDRATION
  // ═══════════════════════════════════════════════════════════════════════════

  private rehydrateSubscriptions(): void {
    this.log("Re-hydrating active subscriptions...");

    if (this.activeSubscriptions.allPrices) {
      this.sendWs({
        method: "subscribe",
        subscription: { type: "allMids" },
      });
    }

    this.activeSubscriptions.orderBooks.forEach((asset) => {
      this.sendWs({
        method: "subscribe",
        subscription: { type: "l2Book", coin: asset },
      });
    });

    this.activeSubscriptions.trades.forEach((asset) => {
      this.sendWs({
        method: "subscribe",
        subscription: { type: "trades", coin: asset },
      });
    });

    this.activeSubscriptions.candles.forEach((interval, asset) => {
      this.sendWs({
        method: "subscribe",
        subscription: { type: "candle", coin: asset, interval },
      });
    });

    if (this.activeSubscriptions.userEvents && this.authenticatedWallet) {
      this.sendWs({
        method: "subscribe",
        subscription: { type: "userEvents", user: this.authenticatedWallet },
      });
      this.sendWs({
        method: "subscribe",
        subscription: { type: "webData2", user: this.authenticatedWallet },
      });
    }
  }

  private sendWs(payload: object): void {
    if (this.socket && this.state === "connected") {
      try {
        const json = JSON.stringify(payload);
        this.socket.send(json);
      } catch (err: any) {
        this.log("Send WS error:", err.message);
      }
    }
  }

  private startPingInterval(): void {
    this.stopPingInterval();
    this.pingInterval = setInterval(() => {
      this.sendWs({ method: "ping" });
    }, 30000);
  }

  private stopPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private startMetadataRefresh(): void {
    this.stopMetadataRefresh();
    this.metadataTimer = setInterval(() => {
      this.fetchMetadata().catch(() => {});
    }, 30000);
  }

  private stopMetadataRefresh(): void {
    if (this.metadataTimer) {
      clearInterval(this.metadataTimer);
      this.metadataTimer = null;
    }
  }

  private handleConnectionError(error: any): void {
    const msg = error?.message || "Connection error";
    this.emit("error", { code: "CONNECTION_ERROR", message: msg });

    if (this.options.autoReconnect) {
      this.scheduleReconnect();
    } else {
      this.setState("error");
    }
  }

  private handleDisconnect(reason: string): void {
    this.setState("disconnected");
    this.emit("disconnected", { reason });

    if (this.options.autoReconnect) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
      this.log("Max reconnection attempts reached");
      this.setState("error");
      this.emit("error", {
        code: "MAX_RECONNECT_ATTEMPTS",
        message: "Maximum reconnection attempts reached",
      });
      return;
    }

    this.reconnectAttempts++;
    this.setState("reconnecting");

    const delay =
      this.options.reconnectDelay * Math.pow(1.5, this.reconnectAttempts - 1);
    this.log(
      `Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${this.options.maxReconnectAttempts})`
    );

    this.emit("reconnecting", {
      attempt: this.reconnectAttempts,
      maxAttempts: this.options.maxReconnectAttempts,
    });

    this.reconnectTimer = setTimeout(() => {
      this.connect().catch(() => {
        // Error handled in connect()
      });
    }, delay);
  }

  private ensureConnected(): void {
    if (this.state !== "connected") {
      throw new Error("Not connected. Call connect() first.");
    }
  }

  private ensureAuthenticated(): void {
    if (!this.authenticatedWallet) {
      throw new Error("Not authenticated. Call authenticate(wallet) first.");
    }
  }

  private emit(event: string, data?: any): void {
    const handlers = this.eventHandlers.get(event);
    if (handlers) {
      handlers.forEach((handler) => {
        try {
          handler(data);
        } catch (error) {
          console.error(`Error in ${event} handler:`, error);
        }
      });
    }
  }

  private setState(state: ConnectionState): void {
    this.state = state;
    this.emit("stateChange", state);
  }

  private log(...args: any[]): void {
    if (this.options.debug) {
      console.log("[HyperliquidClient]", ...args);
    }
  }
}
