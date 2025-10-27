import express from 'express';
import type { Express, Request, Response } from 'express';
import WebSocket from 'ws';
import fetch from 'node-fetch';

const app: Express = express();
const port = 3001;

// --- Whale Spotting Constants ---
const WHALE_TRADE_THRESHOLD_USD = 50000;
const spottedWhales = new Set<string>();

// --- Analysis Function ---
async function analyzeWhale(address: string) {
  console.log(`\n[Analysis]: Starting analysis for ${address}...`);
  try {
    // --- Fetch userFills (Historical Trades) ---
    const fillsResponse = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'userFills', user: address }),
    });

    if (!fillsResponse.ok) {
      throw new Error(`userFills API request failed with status ${fillsResponse.status}`);
    }

    const userFills = (await fillsResponse.json()) as any[];

    // Introduce a delay to avoid hitting rate limits
    await new Promise(resolve => setTimeout(resolve, 1000));

    let totalPnl = 0;
    let winningTrades = 0;
    let totalTradesWithPnl = 0;
    let totalTradeVolume = 0;
    let earliestTradeTime = Date.now(); // For Trading Days

    for (const fill of userFills) {
      const pnl = parseFloat(fill.closedPnl);
      const tradeVolume = parseFloat(fill.sz) * parseFloat(fill.px);
      totalTradeVolume += tradeVolume;

      // Update earliest trade time
      if (fill.time && fill.time < earliestTradeTime) {
        earliestTradeTime = fill.time;
      }

      // Only include trades that have a valid, non-zero realized PnL
      if (!isNaN(pnl) && pnl !== 0) {
        totalTradesWithPnl++;
        totalPnl += pnl;
        if (pnl > 0) {
          winningTrades++;
        }
      }
    }

    const losingTrades = totalTradesWithPnl - winningTrades;
    const winRate = totalTradesWithPnl > 0 ? (winningTrades / totalTradesWithPnl) * 100 : 0;
    const avgPnl = totalTradesWithPnl > 0 ? totalPnl / totalTradesWithPnl : 0;

    const tradingDays = userFills.length > 0 ? Math.ceil((Date.now() - earliestTradeTime) / (1000 * 60 * 60 * 24)) : 0;

    // --- Fetch clearinghouseState (Current Leverage) ---
    let currentLeverage = 0;
    try {
      const stateResponse = await fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'clearinghouseState', user: address }),
      });

      if (stateResponse.ok) {
        const stateData = (await stateResponse.json()) as any[];
        console.log('[Analysis]: Raw clearinghouseState data for ' + address, stateData); // Debug log for entire stateData
        // Corrected access path based on raw data
        if (stateData && stateData[0] && stateData[0].marginSummary) {
          const marginAccount = stateData[0].marginSummary;
          const totalNtIPos = parseFloat(marginAccount.totalNtlPos);
          const accountValue = parseFloat(marginAccount.accountValue);
          console.log('[Analysis]: Debug Leverage - totalNtIPos:', totalNtIPos, 'accountValue:', accountValue); // Debug log for parsed values
          if (!isNaN(totalNtIPos) && !isNaN(accountValue) && accountValue !== 0) {
            currentLeverage = Math.abs(totalNtIPos / accountValue);
          }
        } else {
          console.warn(`[Analysis]: marginSummary not found in stateData for ${address}. stateData:`, stateData);
        }
      }
    } catch (stateError) {
      console.warn(`[Analysis]: Could not fetch clearinghouseState for ${address}:`, stateError);
    }

    console.log(
`--- WHALE ANALYSIS REPORT ---\n` +
`Address: ${address}\n` +
`-----------------------------\n` +
`Cumulative Profit: ${totalPnl.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n` +
`Win Rate: ${winRate.toFixed(2)}%\n` +
`Avg. PnL per Trade: ${avgPnl.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n` +
`Total Trade Volume: ${totalTradeVolume.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n` +
`Winning Trades: ${winningTrades}\n` +
`Losing Trades: ${losingTrades}\n` +
`Total Closed Trades: ${totalTradesWithPnl}\n` +
`Trading Days: ${tradingDays}\n` +
`Current Leverage: ${currentLeverage.toFixed(2)}x\n` +
`-----------------------------`
    );

  } catch (error) {
    console.error(`[Analysis]: Failed to analyze whale ${address}.`, error);
  }
}


app.get('/', (req, res) => {
  res.send('Hello, World!');
});

app.get('/api/message', (req, res) => {
  res.json({ message: 'Hello from the server!' });
});

app.listen(port, () => {
  console.log(`[server]: Server is running at http://localhost:${port}`);
  connectWebSocket();
});

function connectWebSocket() {
  const ws = new WebSocket('wss://api.hyperliquid.xyz/ws');

  ws.on('open', () => {
    console.log('[websocket]: Connected to Hyperliquid WebSocket API.');
    const subscription = {
      method: 'subscribe',
      subscription: { type: 'trades', coin: 'BTC' },
    };
    ws.send(JSON.stringify(subscription));
  });

  ws.on('message', (data) => {
    const message = JSON.parse(data.toString());

    if (message.channel === 'trades' && message.data) {
      for (const trade of message.data) {
        const tradeValueUsd = parseFloat(trade.sz) * parseFloat(trade.px);

        if (tradeValueUsd > WHALE_TRADE_THRESHOLD_USD) {
          for (const userAddress of trade.users) {
            if (!spottedWhales.has(userAddress)) {
              spottedWhales.add(userAddress);
              console.log(`\n--- POTENTIAL WHALE SPOTTED ---\n` +
                          `Address: ${userAddress}\n` +
                          `Trade Value: ${tradeValueUsd.toLocaleString()}\n` +
                          `Coin: ${trade.coin}, Side: ${trade.side}, Size: ${trade.sz}\n` +
                          `------------------------------------\n`);
              // Trigger analysis for the newly spotted whale
              analyzeWhale(userAddress);
            }
          }
        }
      }
    }
  });

  ws.on('close', (code, reason) => {
    console.log(`[websocket]: Connection closed. Code: ${code}, Reason: ${reason.toString()}. Reconnecting in 5 seconds...`);
    setTimeout(connectWebSocket, 5000);
  });

  ws.on('error', (error) => {
    console.error('[websocket]: An error occurred:', error);
  });
}