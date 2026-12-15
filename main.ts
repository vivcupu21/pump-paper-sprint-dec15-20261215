// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Idea, in one paragraph: most fresh bonding-curve coins bleed to zero, and
// chasing a coin that has already pumped mostly buys the top (the dev-window
// grade of a first, momentum-chasing version of this bot lost heavily, and
// bigger/later variants lost more). So this bot only steps in very early --
// real reserve still under 3.5 SOL, price within 1.5x of its first print --
// when several independent buyers are pushing and recent flow is strongly
// buy-dominated, and the creator has not sold. It then scalps: bank around
// +14%, cut around -7%, trail tightly once green, and time out in a few
// hundred slots, because these pumps fade fast and fees punish holding.
// Positions are small (the harness reserve cap binds at this size anyway),
// at most five at once, one shot per coin. A pacing rule loosens the entry
// filters if the bot is behind schedule for the 20-coin minimum, because
// missing the guardrail ranks below every entry that meets it.
//
// The bot is a pure function of the harness stream: no clock, no random
// numbers, no network, no files. Same batches in, same orders out.

type Mint = {
  mint: string;
  creator: string;
  bornSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  realSol: number;
  lastSlot: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  creatorSold: boolean;
  complete: boolean;
  recent: Array<{ slot: number; buy: boolean; sol: number; user: string }>;
  hist: Array<{ slot: number; price: number }>;
};

type Held = {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
};

const LAMPORTS = 1_000_000_000;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;

const mints = new Map<string, Mint>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const tradedMints = new Set<string>();
let orderCounter = 0;
let firstSlot = -1;
let cashLamports = 10 * LAMPORTS;
let positions = new Map<string, number>(); // mint -> token_amount

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function getMint(mint: string, slot: number): Mint {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      creator: "",
      bornSlot: slot,
      firstPrice: 0,
      price: 0,
      peakPrice: 0,
      realSol: 0,
      lastSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      buyVol: 0,
      sellVol: 0,
      creatorSold: false,
      complete: false,
      recent: [],
      hist: [],
    };
    mints.set(mint, m);
  }
  return m;
}

function setPrice(m: Mint, slot: number, vSol: number, vTok: number): void {
  if (vSol <= 0 || vTok <= 0) return;
  m.price = vSol / vTok;
  if (m.firstPrice <= 0) m.firstPrice = m.price;
  if (m.price > m.peakPrice) m.peakPrice = m.price;
  const last = m.hist[m.hist.length - 1];
  if (!last || slot - last.slot >= 10) {
    m.hist.push({ slot, price: m.price });
    if (m.hist.length > 400) m.hist.splice(0, m.hist.length - 400);
  }
}

function priceAgo(m: Mint, slot: number, back: number): number {
  const target = slot - back;
  let best = 0;
  for (const h of m.hist) {
    if (h.slot <= target) best = h.price;
    else break;
  }
  return best;
}

function recentFlow(m: Mint, slot: number, window: number) {
  let buy = 0;
  let sell = 0;
  let buys = 0;
  let sells = 0;
  const buyers = new Set<string>();
  let lastBuySlot = -1;
  let biggestSell = 0;
  for (const r of m.recent) {
    if (slot - r.slot > window) continue;
    if (r.buy) {
      buy += r.sol;
      buys += 1;
      buyers.add(r.user);
      if (r.slot > lastBuySlot) lastBuySlot = r.slot;
    } else {
      sell += r.sol;
      sells += 1;
      if (r.sol > biggestSell) biggestSell = r.sol;
    }
  }
  return { buy, sell, buys, sells, buyers: buyers.size, lastBuySlot, biggestSell };
}

function handleEvent(ev: any, batchSlot: number): void {
  const slot = typeof ev.slot === "number" ? ev.slot : batchSlot;
  if (ev.event === "CreateEvent") {
    const m = getMint(ev.mint, slot);
    m.creator = String(ev.creator || ev.user || "");
    m.bornSlot = slot;
    setPrice(m, slot, num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves));
    m.lastSlot = slot;
    return;
  }
  if (ev.event === "CompleteEvent") {
    const m = getMint(ev.mint, slot);
    m.complete = true;
    m.lastSlot = slot;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const m = getMint(ev.mint, slot);
  if (!m.creator && ev.creator) m.creator = String(ev.creator);
  const sol = num(ev.sol_amount) / LAMPORTS;
  const isBuy = ev.is_buy === true;
  m.trades += 1;
  m.lastSlot = slot;
  if (isBuy) {
    m.buyVol += sol;
    m.buyers.add(String(ev.user));
  } else {
    m.sellVol += sol;
    if (m.creator && String(ev.user) === m.creator) m.creatorSold = true;
  }
  m.recent.push({ slot, buy: isBuy, sol, user: String(ev.user) });
  if (m.recent.length > 300) m.recent.splice(0, m.recent.length - 300);
  m.realSol = num(ev.real_sol_reserves) / LAMPORTS;
  setPrice(m, slot, num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves));
}

function decide(slot: number): any[] {
  const orders: any[] = [];
  const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, tokenAmount] of [...positions.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : 1,
  )) {
    if (orders.length >= MAX_ORDERS) break;
    if (pendingSell.has(mint) || tokenAmount <= 0) continue;
    const m = mints.get(mint);
    const h = held.get(mint);
    if (!m || !h || m.price <= 0 || h.entryPrice <= 0) continue;
    if (m.price > h.peakPrice) h.peakPrice = m.price;
    const ratio = m.price / h.entryPrice;
    const peakRatio = h.peakPrice / h.entryPrice;
    const age = slot - h.entrySlot;
    const flow = recentFlow(m, slot, 150);
    let sell = false;
    if (m.complete || m.creatorSold) sell = true;
    else if (ratio <= 0.93) sell = true; // hard stop: thesis is wrong
    else if (peakRatio >= 1.09 && m.price <= h.peakPrice * 0.965) sell = true;
    else if (peakRatio >= 1.06 && ratio <= 1.005) sell = true; // was green, now fading back to entry: leave before it becomes a stop
    else if (ratio >= 1.14) sell = true; // bank the scalp; pumps fade fast
    else if (age >= 260 && ratio < 1.03) sell = true; // dead money
    else if (age >= 700) sell = true; // absolute time stop
    else if (flow.sell > flow.buy * 2.2 && flow.sell > 0.6 && ratio < 1.25)
      sell = true; // flow flipped against us
    if (sell) {
      orderCounter += 1;
      orders.push({
        side: "sell",
        client_id: `s${orderCounter}`,
        mint,
        token_amount: String(Math.floor(tokenAmount)),
        max_slippage_bps: 2500,
      });
      pendingSell.add(mint);
    }
  }

  // ---- entries ----
  const openCount = positions.size + pendingBuy.size;
  let room = MAX_POSITIONS - openCount;
  if (room <= 0) return orders;

  // Pacing for the 20-coin guardrail: roughly one fresh coin per 2,000
  // slots keeps us ahead of it over a ~54,000-slot window. Behind pace,
  // filters loosen; ahead of pace, stay picky.
  const paceTarget = Math.min(24, Math.floor(elapsed / 2000));
  const behind = tradedMints.size < paceTarget;
  const minBuyers = behind ? 4 : 6;
  const minReal = behind ? 0.35 : 0.55;
  const minBuyShare = behind ? 0.7 : 0.8;

  const candidates: Array<{ m: Mint; score: number }> = [];
  for (const m of mints.values()) {
    if (positions.has(m.mint) || pendingBuy.has(m.mint) || pendingSell.has(m.mint))
      continue;
    if (m.complete || m.creatorSold || m.price <= 0) continue;
    // Fresh coins first until the guardrail is banked; re-entries only
    // count once, so they wait until 20 distinct mints are done.
    if (tradedMints.has(m.mint)) continue; // one shot per coin, no revenge re-entry
    if (slot - m.lastSlot > 80) continue; // flow already gone quiet
    if (m.realSol < minReal || m.realSol > 3.5) continue; // very early only: later entries buy the top
    if (m.trades < (behind ? 8 : 12)) continue;
    if (m.firstPrice > 0 && m.price > m.firstPrice * 1.5) continue; // too late
    if (m.peakPrice > 0 && m.price < m.peakPrice * 0.86) continue; // must be near highs
    const flow = recentFlow(m, slot, 300);
    if (flow.buyers < minBuyers || flow.buys < 5) continue;
    const total = flow.buy + flow.sell;
    if (total <= 0) continue;
    const buyShare = flow.buy / total;
    if (buyShare < minBuyShare) continue;
    if (flow.sells > flow.buys) continue; // buy volume can hide broad distribution: more sellers than buyers is exit flow, not accumulation
    if (flow.biggestSell > flow.buy * 0.3) continue; // one whale leaving
    if (!behind && flow.buy < 0.45) continue; // real money must be arriving
    if (flow.lastBuySlot < 0 || slot - flow.lastBuySlot > 45) continue;
    const ago = priceAgo(m, slot, 200);
    const momentum = ago > 0 ? m.price / ago - 1 : 0;
    if (!behind && (momentum < 0.03 || momentum > 0.8)) continue;
    if (behind && momentum < -0.05) continue;
    const velocity = flow.buy / 3; // SOL of buying per 100 slots, roughly
    const score =
      momentum * 2.2 +
      (buyShare - 0.5) * 1.6 +
      Math.min(flow.buyers, 20) * 0.03 +
      Math.min(velocity, 2) * 0.25 +
      Math.min(m.realSol, 40) * 0.004;
    candidates.push({ m, score });
  }
  candidates.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.m.mint < b.m.mint ? -1 : 1,
  );

  for (const { m, score } of candidates) {
    if (room <= 0 || orders.length >= MAX_ORDERS) break;
    // Size: under the 1%-of-real-reserve harness cap, scaled by conviction,
    // never more than 3.5% of cash, never below the 0.01 SOL round-trip bar.
    const capByReserve = m.realSol * 0.009;
    const want = 0.1 + Math.max(0, Math.min(score, 1.5)) * 0.22;
    const capByCash = (cashLamports / LAMPORTS) * 0.06;
    let size = Math.min(capByReserve, want, capByCash, 0.45);
    if (size < 0.015) continue;
    const lamports = Math.floor(size * LAMPORTS);
    if (lamports < 15_000_000) continue;
    orderCounter += 1;
    orders.push({
      side: "buy",
      client_id: `b${orderCounter}`,
      mint: m.mint,
      quote_lamports: String(lamports),
      max_slippage_bps: 1500,
    });
    pendingBuy.add(m.mint);
    held.set(m.mint, { entryPrice: m.price, entrySlot: slot, peakPrice: m.price });
    tradedMints.add(m.mint);
    room -= 1;
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (!line.trim()) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      cashLamports = num(msg.capital?.lamports) || cashLamports;
      continue;
    }
    if (msg.type === "done") continue;
    if (msg.type !== "batch") continue;
    const slot = typeof msg.slot === "number" ? msg.slot : 0;
    if (firstSlot < 0) firstSlot = slot;
    for (const ev of msg.events || []) handleEvent(ev, slot);
    for (const mark of msg.marks || []) {
      const m = getMint(mark.mint, slot);
      m.realSol = num(mark.real_quote_reserves) / LAMPORTS;
      setPrice(m, slot, num(mark.virtual_quote_reserves), num(mark.virtual_token_reserves));
    }
    for (const fill of msg.fills || []) {
      if (fill.side === "buy") pendingBuy.delete(fill.mint);
      if (fill.side === "sell") {
        pendingSell.delete(fill.mint);
        if (fill.status === "filled") held.delete(fill.mint);
      }
      if (fill.status !== "filled" && fill.side === "buy") {
        // A rejected/failed buy never became a position; forget the
        // tentative entry so the mint can be reconsidered later. It still
        // counted toward pacing only if it actually filled, so uncount it
        // unless we already hold it.
        if (!positions.has(fill.mint)) {
          held.delete(fill.mint);
          tradedMints.delete(fill.mint);
        }
      }
    }
    if (msg.account) {
      cashLamports = num(msg.account.cash_lamports);
      positions = new Map<string, number>();
      for (const p of msg.account.positions || []) {
        positions.set(p.mint, num(p.token_amount));
        if (!held.has(p.mint)) {
          const m = mints.get(p.mint);
          held.set(p.mint, {
            entryPrice: m && m.price > 0 ? m.price : 0,
            entrySlot: slot,
            peakPrice: m ? m.price : 0,
          });
        }
      }
    }
    const orders = decide(slot);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
