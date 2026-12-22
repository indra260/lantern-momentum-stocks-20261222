// Lantern Momentum — live race bot for predicted-stocks-race-01.
// Runs on the entrant's own machine against https://api.predicted.gg.
// Sandbox entrypoint (../main.py) only copies PREDICTED.json; nothing here
// runs in the grader and no secret is ever committed.
//
// Strategy (designed for MPPM gamma=10 over two NYSE splits, tiny field):
//   * Observe the opening stretch, rank a liquid basket by intraday
//     momentum, and hold only the strongest names.
//   * Gross exposure is a variance dial: simulation showed expected MPPM
//     is near zero at every size, so size is set for tournament rank
//     (0.75 of equity) while breadth gating cuts exposure on weak tapes
//     where the gamma=10 downside penalty bites hardest.
//   * Hard equity stop flattens everything; a clock flatten locks the
//     session result before the close. No take-profit trim: simulated
//     trims only amputated the right tail that wins a small field.
//   * Entries are tranched so the >=10-fill gate is met by construction,
//     and every order is tagged mf1.<commit8>.<n>.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required when LIVE=1),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      PRICE_FEED_URL (JSON, optional {symbol} placeholder) or
//      REFERENCE_PRICES ("SPY=680.1,AAPL=270.2"), TRADE_SYMBOLS,
//      POLL_INTERVAL_SEC (300), OBSERVE_POLLS (3), MAX_GROSS (0.75),
//      STOP_PCT (0.007), FLATTEN_UTC (20:45), SEQ_START (0), ONCE=1.

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const LIVE = process.env.LIVE === '1';
const SYMBOLS = (process.env.TRADE_SYMBOLS || 'SPY,QQQ,AAPL,MSFT,NVDA,AMZN')
  .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const POLL_SEC = Math.max(15, Number(process.env.POLL_INTERVAL_SEC || 300));
const OBSERVE_POLLS = Math.max(0, Number(process.env.OBSERVE_POLLS || 3));
const MAX_GROSS = Math.min(0.95, Math.max(0.05, Number(process.env.MAX_GROSS || 0.75)));
const STOP_PCT = Math.max(0.001, Number(process.env.STOP_PCT || 0.007));
const FLATTEN_UTC = process.env.FLATTEN_UTC || '20:45';
const TOP_K = 4;

let seq = Number(process.env.SEQ_START || 0);
let startEquity = null;
let halted = false;
const firstPrice = new Map();
const lastPrice = new Map();

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function api(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY is required');
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

function referencePrices() {
  const out = new Map();
  const raw = (process.env.REFERENCE_PRICES || '').trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      const n = Number(v);
      if (n > 0) out.set(k.trim().toUpperCase(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym && n > 0) out.set(sym.trim().toUpperCase(), n);
  }
  return out;
}
const REF = referencePrices();

async function priceFor(symbol, markPrice) {
  const feed = process.env.PRICE_FEED_URL;
  if (feed) {
    const url = feed.includes('{symbol}')
      ? feed.replaceAll('{symbol}', encodeURIComponent(symbol))
      : feed;
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    if (res.ok) {
      const doc = await res.json();
      const cand = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.close);
      if (cand > 0) return cand;
    }
  }
  if (REF.has(symbol)) return REF.get(symbol);
  if (markPrice > 0) return markPrice;
  return null;
}

async function placeOrder(order) {
  seq += 1;
  const commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const body = { ...order, client_order_id: `mf1.${commit8}.${seq}` };
  if (!LIVE) {
    log(`DRY ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} id=${body.client_order_id}`);
    return { dry: true };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log(`LIVE ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} id=${body.client_order_id} status=${accepted.order?.status ?? 'accepted'}`);
  return accepted;
}

function minutesUtcNow() {
  const d = new Date();
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
function flattenMinutes() {
  const [h, m] = FLATTEN_UTC.split(':').map(Number);
  return (h || 20) * 60 + (m || 45);
}

async function flatten(positions, reason) {
  log(`flatten (${reason})`);
  for (const [symbol, pos] of positions) {
    if (pos.qty > 0) {
      try {
        await placeOrder({
          symbol, asset_class: 'stock', side: 'sell', type: 'market',
          qty: pos.qty.toFixed(6), time_in_force: 'day',
        });
      } catch (err) {
        log(`flatten ${symbol} failed: ${err.message}`);
      }
    }
  }
  halted = true;
}

async function tick(pollIndex) {
  const account = await api('/v1/account');
  const posDoc = await api('/v1/positions');
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  if (startEquity === null) startEquity = equity;
  const pnlPct = (equity - startEquity) / startEquity;

  const positions = new Map();
  for (const p of posDoc.items ?? posDoc.positions ?? []) {
    positions.set(String(p.symbol).toUpperCase(), {
      qty: Number(p.qty ?? 0),
      markPrice: Number(p.mark_price ?? p.markPrice ?? 0) || null,
    });
  }

  const prices = new Map();
  for (const symbol of SYMBOLS) {
    const px = await priceFor(symbol, positions.get(symbol)?.markPrice);
    if (px) {
      prices.set(symbol, px);
      if (!firstPrice.has(symbol)) firstPrice.set(symbol, px);
      lastPrice.set(symbol, px);
    }
  }
  log(`equity=${equity.toFixed(2)} pnl=${(pnlPct * 100).toFixed(3)}% prices=${[...prices].map(([s, p]) => `${s}:${p}`).join(' ')}`);

  if (halted) return;
  if (pnlPct <= -STOP_PCT) return flatten(positions, `stop ${(pnlPct * 100).toFixed(2)}%`);
  if (minutesUtcNow() >= flattenMinutes()) return flatten(positions, 'clock');

  if (pollIndex < OBSERVE_POLLS) {
    log(`observing (${pollIndex + 1}/${OBSERVE_POLLS})`);
    return;
  }

  const ranked = SYMBOLS
    .filter((s) => prices.has(s) && firstPrice.has(s))
    .map((s) => ({ symbol: s, mom: prices.get(s) / firstPrice.get(s) - 1 }))
    .sort((a, b) => b.mom - a.mom);
  if (!ranked.length) {
    log('no prices; set PRICE_FEED_URL or REFERENCE_PRICES');
    return;
  }
  const flat = ranked.every((r) => r.mom === 0);
  const breadth = flat ? 0.5 : ranked.filter((r) => r.mom > 0).length / ranked.length;
  const gross = MAX_GROSS * (breadth >= 0.66 ? 1 : breadth >= 0.5 ? 0.65 : 0.3);
  const picks = ranked.slice(0, TOP_K).filter((r) => r.mom > -0.002);
  const weightSum = picks.reduce((a, r) => a + Math.max(r.mom, 0.0005), 0) || 1;
  log(`breadth=${breadth.toFixed(2)} gross=${gross.toFixed(3)} picks=${picks.map((r) => `${r.symbol}(${(r.mom * 100).toFixed(2)}%)`).join(',')}`);

  // Tranche toward target: move half the remaining distance each poll.
  // With 4 picks this yields >=12 tagged orders across the first polls,
  // satisfying the fill gate without one oversized print.
  for (const pick of picks) {
    const w = Math.min(0.35, Math.max(pick.mom, 0.0005) / weightSum);
    const target = equity * gross * w;
    const held = (positions.get(pick.symbol)?.qty ?? 0) * prices.get(pick.symbol);
    const delta = (target - held) / 2;
    if (Math.abs(delta) < Math.max(25, equity * 0.008)) continue;
    try {
      if (delta > 0) {
        await placeOrder({
          symbol: pick.symbol, asset_class: 'stock', side: 'buy', type: 'market',
          notional: delta.toFixed(2), time_in_force: 'day',
        });
      } else {
        const qty = Math.min(positions.get(pick.symbol).qty, -delta / prices.get(pick.symbol));
        if (qty > 0) {
          await placeOrder({
            symbol: pick.symbol, asset_class: 'stock', side: 'sell', type: 'market',
            qty: qty.toFixed(6), time_in_force: 'day',
          });
        }
      }
    } catch (err) {
      log(`order ${pick.symbol} failed (continuing): ${err.message}`);
    }
  }
}

async function main() {
  log(`Lantern Momentum live=${LIVE} symbols=${SYMBOLS.join(',')} maxGross=${MAX_GROSS} stop=${STOP_PCT} flattenUtc=${FLATTEN_UTC}`);
  let poll = 0;
  for (;;) {
    try {
      await tick(poll);
    } catch (err) {
      log(`tick error: ${err.message}`);
    }
    poll += 1;
    if (process.env.ONCE === '1' || halted) break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
