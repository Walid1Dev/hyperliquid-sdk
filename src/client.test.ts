import { describe, it, expect, beforeEach } from "vitest";
import { HyperliquidClient } from "./client";

describe("HyperliquidClient", () => {
  let client: HyperliquidClient;

  beforeEach(() => {
    client = new HyperliquidClient({
      network: "testnet",
      autoReconnect: false,
      debug: false,
    });
  });

  it("should initialize with testnet configuration", () => {
    expect(client).toBeDefined();
    expect(client.getNetwork()).toBe("testnet");
    expect(client.getState()).toBe("disconnected");
    expect(client.isConnected()).toBe(false);
  });

  it("should initialize default mainnet network", () => {
    const mainnetClient = new HyperliquidClient();
    expect(mainnetClient.getNetwork()).toBe("mainnet");
  });

  it("should manage event listener registrations properly", () => {
    let fired = false;
    const handler = (data: any) => {
      fired = data;
    };

    client.on("testEvent", handler);
    // @ts-ignore private method access for test
    client.emit("testEvent", true);
    expect(fired).toBe(true);

    fired = false;
    client.off("testEvent", handler);
    // @ts-ignore private method access for test
    client.emit("testEvent", true);
    expect(fired).toBe(false);
  });

  it("should process orderbook level calculations correctly", () => {
    const rawLevels = [
      [
        { px: "60000.0", sz: "1.5", n: 2 },
        { px: "59990.0", sz: "2.0", n: 1 },
      ],
      [
        { px: "60010.0", sz: "1.0", n: 1 },
        { px: "60020.0", sz: "3.0", n: 3 },
      ],
    ];

    // @ts-ignore private method access for test
    const processed = client.processOrderBook("BTC", rawLevels);

    expect(processed.asset).toBe("BTC");
    expect(processed.bestBid).toBe(60000.0);
    expect(processed.bestAsk).toBe(60010.0);
    expect(processed.midPrice).toBe(60005.0);
    expect(processed.spread).toBe(10.0);
    expect(processed.spreadPercent).toBeCloseTo((10.0 / 60005.0) * 100, 4);
    expect(processed.bids[0].total).toBe(90000.0);
  });

  it("should detect asset types accurately", () => {
    // @ts-ignore private method access for test
    expect(client.getAssetType("BTC")).toBe("perp");
    // @ts-ignore private method access for test
    expect(client.getAssetType("HYPE/USDC")).toBe("spot");
    // @ts-ignore private method access for test
    expect(client.getAssetType("@123")).toBe("spot");
  });
});
