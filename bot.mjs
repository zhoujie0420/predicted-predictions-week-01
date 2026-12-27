// Calibrated Favorites: a live paper-trading bot for the make.fun
// predicted-predictions-week-01 race on predicted.gg.
//
// Idea: prediction-market longshots are systematically overpriced and
// strong favorites underpriced (the favorite-longshot bias), and a
// contract bought below $1 converges toward $1 as its event resolves.
// With MPPM(gamma=10) scoring, variance is punished hard, so this bot
// holds a diversified basket of favorite-side contracts only, in small
// tranches, with per-contract and per-cluster caps, a stop-loss, a
// take-profit near $1, and a drawdown circuit breaker. It never buys
// a longshot, never uses leverage (the venue is cash-only anyway), and
// it trims into the deadline and flattens in the final hour.
//
// Prices come from Polymarket's public gamma + CLOB APIs (predicted.gg
// serves no quotes); orders go to https://api.predicted.gg with
// asset_class "prediction" and client_order_id "mf1.<commit8>.<n>".
//
// Environment:
//   PREDICTED_API_KEY   agent key (never commit it)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit
//   POLL_SEC            seconds between ticks (default 300)
//   STATE_FILE          JSON state path (seq, peak, pending, universe)
//   DRY_RUN=1           read-only: log intended orders, send none
//   ONCE=1              run one tick and exit

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const API_BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const WINDOW_END_MS = Date.parse('2027-01-02T23:47:00Z');
const TRIM_START_MS = WINDOW_END_MS - 6 * 3600_000;
const FLATTEN_START_MS = WINDOW_END_MS - 3600_000;
const DAY_MS = 86_400_000;

// Portfolio shape, as fractions of equity.
const TOTAL_TARGET = 0.45;
const TRIM_TARGET = 0.22;
const CLUSTER_CAP = 0.07;
const MAX_POSITIONS = 18;
const MIN_TRADE_FRAC = 0.0035; // ignore gaps smaller than 0.35% of equity
const MAX_TRANCHE_FRAC = 0.016; // one order adds at most 1.6% of equity

// Favorite buckets by ask price: cap per contract, budget per bucket.
const BUCKETS = [
  { name: 'A', minAsk: 0.97, maxAsk: 0.998, cap: 0.03, budget: 0.28, maxSpread: 0.02 },
  { name: 'B', minAsk: 0.8, maxAsk: 0.97, cap: 0.025, budget: 0.16, maxSpread: 0.02 },
  { name: 'C', minAsk: 0.62, maxAsk: 0.8, cap: 0.015, budget: 0.05, maxSpread: 0.012 },
];
const MIN_VOLUME_24H = 25_000;
const MIN_DAYS_TO_END = 0.35;

const STOP_DROP = 0.07; // exit if mid falls 7 cents below average cost
const STOP_FLOOR = 0.4; // exit if the favorite stops being a favorite
const TAKE_PROFIT_BID = 0.9965; // lock in and recycle near $1
const DIP_DROP = 0.02; // one extra tranche on a 2-cent dip, within cap+20%
const HALT_DRAWDOWN = 0.015;
const FLATTEN_DRAWDOWN = 0.025;

const stamp = () => new Date().toISOString();
const log = (...args) => console.log(`[${stamp()}]`, ...args);
const warn = (...args) => console.warn(`[${stamp()}]`, ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

async function fetchJson(url, init = {}, tries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(25_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : {};
    } catch (err) {
      lastErr = err;
      if (attempt < tries) await sleep(1500 * attempt);
    }
  }
  throw lastErr;
}

function makeApi(apiKey) {
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  };
  return {
    get: (path) => fetchJson(`${API_BASE}${path}`, { headers }),
    post: (path, body) => fetchJson(`${API_BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    del: (path) => fetchJson(`${API_BASE}${path}`, { method: 'DELETE', headers }),
  };
}

// predicted.gg names a contract from the Polymarket slug; long slugs are
// truncated with a short hash of the full name and token id.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

// Correlated contracts share a cluster cap: same gamma event, plus a few
// keyword clusters the event slugs keep apart (Cuba, Iran/Israel, Fed).
function clusterOf(slug, eventSlug) {
  const s = `${slug} ${eventSlug}`;
  if (/cuba|diaz|canel/.test(s)) return 'cuba';
  if (/iran|israel|hormuz/.test(s)) return 'iran-israel';
  if (/fed-|federal-reserve/.test(s)) return 'fed';
  return eventSlug || slug;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// Map every open predicted.gg prediction instrument to its Polymarket
// token, end date and 24h volume. Cached in state; refreshed every 6h.
async function refreshUniverse(api, state) {
  const instruments = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const doc = await api.get(
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
    );
    instruments.push(...(doc.items ?? []));
    if (!doc.has_more) break;
    cursor = doc.next_cursor;
  }
  const wanted = new Map(
    instruments.filter((i) => i.tradable && !i.close_only).map((i) => [i.symbol, i]),
  );
  const found = new Map();
  for (let offset = 0; offset < 1500 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `${GAMMA}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const eventSlug = m.events?.[0]?.slug ?? '';
      for (const [idx, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[idx]);
        if (!wanted.has(symbol)) continue;
        found.set(symbol, {
          symbol,
          slug: m.slug,
          token: tokens[idx],
          question: String(m.question ?? '').slice(0, 120),
          vol24: Number(m.volume24hr) || 0,
          endMs: Date.parse(m.endDate) || 0,
          cluster: clusterOf(m.slug, eventSlug),
        });
      }
    }
  }
  state.universe = { at: Date.now(), contracts: [...found.values()] };
  log(`universe refreshed: ${found.size}/${wanted.size} contracts mapped`);
  return state.universe.contracts;
}

// Best bid/ask for every mapped contract, one batched CLOB call.
async function fetchBooks(contracts) {
  const books = new Map();
  if (contracts.length === 0) return books;
  const docs = await fetchJson(`${CLOB}/books`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(contracts.map((c) => ({ token_id: c.token }))),
  });
  for (const doc of docs ?? []) {
    const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    if (bids.length === 0 || asks.length === 0) continue;
    const bid = Math.max(...bids);
    const ask = Math.min(...asks);
    if (bid > 0 && ask > bid && ask < 1) books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
  }
  return books;
}

function bucketOf(ask) {
  return BUCKETS.find((b) => ask >= b.minAsk && ask <= b.maxAsk) ?? null;
}

// Ranked buy candidates for this tick: favorites only, tight books,
// real volume, not resolving within hours, one side per market.
function pickCandidates(contracts, books, now) {
  const bySlug = new Map();
  for (const c of contracts) {
    const book = books.get(c.token);
    if (!book) continue;
    const bucket = bucketOf(book.ask);
    if (!bucket) continue;
    const spread = book.ask - book.bid;
    const days = (c.endMs - now) / DAY_MS;
    if (spread > bucket.maxSpread || c.vol24 < MIN_VOLUME_24H || days < MIN_DAYS_TO_END) continue;
    if (book.bid < 0.55) continue;
    // Prefer liquid, tight, sooner-converging contracts.
    const score =
      Math.log10(c.vol24) - spread * 30 - Math.max(0, days - 45) * 0.004 - (bucket.name === 'A' ? days * 0.01 : 0);
    const cand = { ...c, ...book, spread, days, bucket, score };
    const prev = bySlug.get(c.slug);
    if (!prev || cand.score > prev.score) bySlug.set(c.slug, cand);
  }
  return [...bySlug.values()].sort((a, b) => b.score - a.score);
}

function loadState(path) {
  const fresh = {
    seq: 0,
    tick: 0,
    peakEquity: 0,
    halted: false,
    pending: {}, // symbol -> {orderId, clientId, side, placedTick}
    marketNext: {}, // symbol -> true after a stale limit was cancelled
    dipUsed: {},
    firstAsk: {},
    universe: { at: 0, contracts: [] },
  };
  if (!path) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return fresh;
  }
}

function saveState(path, state) {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(state));
  } catch (err) {
    warn(`state save failed: ${err.message}`);
  }
}

async function main() {
  const apiKey = (process.env.PREDICTED_API_KEY || process.env.CT_API_KEY || '').trim();
  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  const dryRun = process.env.DRY_RUN === '1';
  const once = process.env.ONCE === '1';
  const pollSec = Math.max(60, Number(process.env.POLL_SEC || process.env.POLL_INTERVAL_SEC) || 300);
  const stateFile = (process.env.STATE_FILE || '').trim();
  if (!apiKey) throw new Error('PREDICTED_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

  const api = makeApi(apiKey);
  const state = loadState(stateFile);

  // Resume the order counter above anything already on the tape for this
  // commit, so a restart never reuses a client_order_id.
  try {
    const doc = await api.get('/v1/orders?status=all&limit=100');
    const tagRe = new RegExp(`^mf1\\.${commit8}\\.(\\d+)$`);
    for (const o of doc.items ?? []) {
      const m = tagRe.exec(o.client_order_id ?? '');
      if (m) state.seq = Math.max(state.seq, Number(m[1]));
    }
  } catch (err) {
    warn(`order scan for seq resume failed: ${err.message}`);
  }
  log(
    `calibrated-favorites bot starting commit8=${commit8} poll=${pollSec}s dry=${dryRun} seq=${state.seq} halted=${state.halted}`,
  );

  const sendOrder = async (order) => {
    state.seq += 1;
    const clientId = `mf1.${commit8}.${state.seq}`;
    const body = { client_order_id: clientId, asset_class: 'prediction', time_in_force: 'gtc', ...order };
    if (dryRun) {
      log(`[dry] would send ${body.side} ${body.type} ${body.symbol} ` +
        `${body.notional ? '$' + body.notional : body.qty} ${body.limit_price ? '@' + body.limit_price : ''} id=${clientId}`);
      return { order: { status: 'dry' }, receipt: {} };
    }
    const accepted = await api.post('/v1/orders', body);
    const status = accepted.order?.status ?? 'accepted';
    log(
      `order ${body.side} ${body.type} ${body.symbol} ` +
        `${body.notional ? '$' + body.notional : body.qty} ${body.limit_price ? '@' + body.limit_price : ''} ` +
        `id=${clientId} status=${status} filled=${accepted.order?.filled_qty ?? '?'} avg=${accepted.order?.avg_fill_price ?? '?'}`,
    );
    saveState(stateFile, state);
    return accepted;
  };

  const tick = async () => {
    state.tick += 1;
    const now = Date.now();
    const [account, posDoc] = await Promise.all([api.get('/v1/account'), api.get('/v1/positions')]);
    const equity = Number(account.equity);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
    state.peakEquity = Math.max(state.peakEquity || equity, equity);
    const drawdown = 1 - equity / state.peakEquity;

    if (!state.universe.contracts.length || now - state.universe.at > 6 * 3600_000) {
      await refreshUniverse(api, state);
    }
    const contracts = state.universe.contracts;
    const bySymbol = new Map(contracts.map((c) => [c.symbol, c]));
    const books = await fetchBooks(contracts);
    const bookOf = (symbol) => {
      const c = bySymbol.get(symbol);
      return c ? books.get(c.token) : undefined;
    };

    const positions = new Map();
    for (const p of posDoc.items ?? []) {
      const qty = Number(p.qty);
      if (!(qty > 0)) continue;
      positions.set(String(p.symbol), {
        qty,
        qtyText: String(p.qty),
        avgCost: Number(p.avg_cost) || 0,
        mark: Number(p.mark_price) || 0,
      });
    }
    const valueOf = (symbol) => {
      const pos = positions.get(symbol);
      if (!pos) return 0;
      const mid = bookOf(symbol)?.mid ?? pos.mark;
      return pos.qty * mid;
    };
    let exposure = [...positions.keys()].reduce((sum, s) => sum + valueOf(s), 0);
    log(
      `tick ${state.tick} equity ${equity.toFixed(2)} cash ${Number(account.cash).toFixed(2)} ` +
        `exposure ${(exposure / equity * 100).toFixed(1)}% positions ${positions.size} ` +
        `dd ${(drawdown * 100).toFixed(2)}% seq ${state.seq}`,
    );

    if (now > WINDOW_END_MS) {
      log('window over; no more orders');
      return false;
    }
    const flattening = now >= FLATTEN_START_MS || drawdown >= FLATTEN_DRAWDOWN;
    const trimming = !flattening && now >= TRIM_START_MS;
    if (drawdown >= FLATTEN_DRAWDOWN && !state.halted) {
      state.halted = true;
      warn(`drawdown ${(drawdown * 100).toFixed(2)}% hit the circuit breaker; flattening and halting`);
    }

    // Reconcile resting limit orders: cancel ones older than two ticks so
    // the next attempt crosses the spread instead of waiting forever.
    try {
      const open = await api.get('/v1/orders?status=open&limit=100');
      const openIds = new Set((open.items ?? []).map((o) => o.id));
      for (const [symbol, pend] of Object.entries(state.pending)) {
        if (!openIds.has(pend.orderId)) {
          delete state.pending[symbol];
        } else if (state.tick - pend.placedTick >= 2) {
          if (!dryRun) await api.del(`/v1/orders/${pend.orderId}`).catch((e) => warn(`cancel ${symbol}: ${e.message}`));
          log(`cancelled stale limit ${pend.side} ${symbol} id=${pend.clientId}`);
          delete state.pending[symbol];
          state.marketNext[symbol] = true;
        }
      }
    } catch (err) {
      warn(`open-order reconcile failed: ${err.message}`);
    }

    const sellAll = async (symbol, reason, forceMarket) => {
      const pos = positions.get(symbol);
      if (!pos || state.pending[symbol]) return;
      const book = bookOf(symbol);
      const useLimit = !forceMarket && !state.marketNext[symbol] && book && book.ask - book.bid > 0.002;
      const order = useLimit
        ? { symbol, side: 'sell', type: 'limit', qty: pos.qtyText, limit_price: clamp(Math.round(book.mid * 1000) / 1000, 0.001, 0.999).toFixed(3) }
        : { symbol, side: 'sell', type: 'market', qty: pos.qtyText };
      log(`exit ${symbol} (${reason}) qty ${pos.qtyText} avgCost ${pos.avgCost} mid ${book?.mid?.toFixed(3) ?? '?'}`);
      try {
        const accepted = await sendOrder(order);
        if (useLimit && accepted.order?.id) {
          state.pending[symbol] = { orderId: accepted.order.id, clientId: `mf1.${commit8}.${state.seq}`, side: 'sell', placedTick: state.tick };
        }
        delete state.marketNext[symbol];
        exposure -= valueOf(symbol);
        positions.delete(symbol);
      } catch (err) {
        warn(`sell ${symbol} refused: ${err.message}`);
      }
    };

    // Exits first: stops, take-profits, deadline trim/flatten.
    for (const symbol of [...positions.keys()]) {
      const pos = positions.get(symbol);
      const book = bookOf(symbol);
      const mid = book?.mid ?? pos.mark;
      if (flattening) {
        await sellAll(symbol, 'flatten', true);
      } else if (mid > 0 && pos.avgCost > 0 && (mid <= pos.avgCost - STOP_DROP || mid < STOP_FLOOR)) {
        await sellAll(symbol, 'stop-loss', true);
      } else if (book && book.bid >= TAKE_PROFIT_BID && book.bid >= pos.avgCost + 0.002) {
        // Only recycle when the exit actually locks a gain; a contract
        // bought at 0.998 with a 0.997 bid is held to settlement.
        await sellAll(symbol, 'take-profit', false);
      }
    }
    if (trimming) {
      let excess = exposure - TRIM_TARGET * equity;
      const largest = [...positions.keys()].sort((a, b) => valueOf(b) - valueOf(a));
      for (const symbol of largest) {
        if (excess <= MIN_TRADE_FRAC * equity) break;
        excess -= valueOf(symbol);
        await sellAll(symbol, 'deadline-trim', false);
      }
    }
    if (flattening || trimming || state.halted || drawdown >= HALT_DRAWDOWN) {
      if (drawdown >= HALT_DRAWDOWN && !flattening) log('buys halted by drawdown guard');
      saveState(stateFile, state);
      return true;
    }

    // Buys: fill bucket budgets with ranked favorites, respecting the
    // total target, cluster caps and per-contract caps, in tranches.
    const candidates = pickCandidates(contracts, books, now);
    const clusterValue = new Map();
    const bucketValue = new Map(BUCKETS.map((b) => [b.name, 0]));
    for (const symbol of positions.keys()) {
      const c = bySymbol.get(symbol);
      const v = valueOf(symbol);
      if (c) clusterValue.set(c.cluster, (clusterValue.get(c.cluster) ?? 0) + v);
      const book = bookOf(symbol);
      const b = book ? bucketOf(book.ask) : null;
      if (b) bucketValue.set(b.name, bucketValue.get(b.name) + v);
    }

    for (const cand of candidates) {
      if (exposure >= TOTAL_TARGET * equity) break;
      const held = positions.has(cand.symbol);
      if (!held && positions.size >= MAX_POSITIONS) break;
      if (state.pending[cand.symbol]) continue;
      // Do not chase a contract that already ran away from first sight.
      if (state.firstAsk[cand.symbol] === undefined) state.firstAsk[cand.symbol] = cand.ask;
      if (!held && cand.ask > state.firstAsk[cand.symbol] + 0.03) continue;

      const pos = positions.get(cand.symbol);
      const dip = held && pos.avgCost > 0 && cand.mid <= pos.avgCost - DIP_DROP && cand.mid >= 0.55;
      const capFrac = cand.bucket.cap * (dip && !state.dipUsed[cand.symbol] ? 1.2 : 1);
      const target = Math.min(
        capFrac * equity,
        valueOf(cand.symbol) + Math.max(0, cand.bucket.budget * equity - bucketValue.get(cand.bucket.name)),
        valueOf(cand.symbol) + Math.max(0, CLUSTER_CAP * equity - (clusterValue.get(cand.cluster) ?? 0)),
        valueOf(cand.symbol) + Math.max(0, TOTAL_TARGET * equity - exposure),
      );
      const gap = target - valueOf(cand.symbol);
      if (gap < MIN_TRADE_FRAC * equity) continue;
      const tranche = Math.min(gap, MAX_TRANCHE_FRAC * equity);
      const useLimit = !state.marketNext[cand.symbol] && cand.spread > 0.002;
      const limitPrice = clamp(Math.round(cand.mid * 1000) / 1000, 0.001, 0.999);
      // Limit orders carry qty (the shape the bind order proves); market
      // orders carry notional. Qty is floored to the 0.01 increment.
      const limitQty = Math.floor((tranche / limitPrice) * 100) / 100;
      const order = useLimit
        ? {
            symbol: cand.symbol, side: 'buy', type: 'limit',
            qty: limitQty.toFixed(2),
            limit_price: limitPrice.toFixed(3),
          }
        : { symbol: cand.symbol, side: 'buy', type: 'market', notional: tranche.toFixed(2) };
      log(
        `buy candidate ${cand.symbol} bucket ${cand.bucket.name} ask ${cand.ask.toFixed(3)} bid ${cand.bid.toFixed(3)} ` +
          `days ${cand.days.toFixed(1)} vol24 ${Math.round(cand.vol24)} cluster ${cand.cluster} tranche $${tranche.toFixed(0)}`,
      );
      try {
        const accepted = await sendOrder(order);
        if (useLimit && accepted.order?.id) {
          state.pending[cand.symbol] = { orderId: accepted.order.id, clientId: `mf1.${commit8}.${state.seq}`, side: 'buy', placedTick: state.tick };
        }
        if (dip) state.dipUsed[cand.symbol] = true;
        delete state.marketNext[cand.symbol];
        exposure += tranche;
        clusterValue.set(cand.cluster, (clusterValue.get(cand.cluster) ?? 0) + tranche);
        bucketValue.set(cand.bucket.name, bucketValue.get(cand.bucket.name) + tranche);
        if (!held) positions.set(cand.symbol, { qty: tranche / cand.ask, qtyText: '0', avgCost: cand.ask, mark: cand.mid });
      } catch (err) {
        warn(`buy ${cand.symbol} refused: ${err.message}`);
      }
    }

    saveState(stateFile, state);
    return true;
  };

  for (;;) {
    let keepGoing = true;
    try {
      keepGoing = await tick();
    } catch (err) {
      warn(`tick failed, will retry next poll: ${err.message}`);
    }
    if (once || !keepGoing) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
