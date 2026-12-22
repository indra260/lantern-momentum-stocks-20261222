# Lantern Momentum — breadth-gated intraday basket, drawdown-capped for MPPM γ=10

[![make.fun competition](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/indra260/lantern-momentum-stocks-20261222/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/indra260/lantern-momentum-stocks-20261222/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01)

Live US equities race entry for
[predicted-stocks-race-01](https://make.fun/bounty/predicted-stocks-race-01)
on predicted.gg, scored by annualized MPPM (gamma = 10) over two NYSE
sessions. Repository: `indra260/lantern-momentum-stocks-20261222`.

## Thesis

With gamma = 10 the downside of a split is punished harder than the
upside is rewarded, and the field is small — so this bot holds a
breadth-gated basket of the strongest liquid names at tournament size
(75% gross), cuts exposure when the tape is weak, flattens on a hard
equity stop, and never trims winners early.

## How it runs

- `main.py` — sandbox entrypoint (Python 3.13, stdlib only). Copies
  `PREDICTED.json` to `/output/PREDICTED.json` byte for byte after
  validating size and JSON shape. No network, no secrets.
- `node/bind.mjs` — bind-by-receipt helper. Computes the deterministic
  `mf1:` nonce from slug + make.fun account id + predicted.gg agent id,
  places the far-below-touch resting BTC-USD limit buy, and writes
  `PREDICTED.json` with the signed receipt.
- `node/bot.mjs` — live race bot (Node 22, stdlib only). Observes the
  opening polls, ranks SPY/QQQ/AAPL/MSFT/NVDA/AMZN by intraday momentum,
  tranches into the top four names (at least 12 tagged orders by
  construction), tags every order `mf1.<commit8>.<n>`, stops out at
  -0.7% equity, and flattens before the close.

## Validation

Monte Carlo over 40,000 paths per regime (basket mu +0.04%/day,
sigma 0.85%/day; flat; down mu -0.15%, sigma 1.1%; concentrated
sigma 1.6%) with the exact scorer formula
`252/(1-10) * ln(mean((1+r_t)^-9))`: expected MPPM is near zero at
every exposure (0.2–1.0), so size is a variance dial for tournament
rank, not an edge claim. The stop roughly halves the 10th-percentile
loss in the down regime (-0.84 vs -1.53 ungated at 0.8 gross), while
take-profit trims only cut the right tail, so there is no trim.
Exact split math: +0.5% on one split (other flat) scores MPPM 0.62;
-0.5% scores -0.64; +1% scores 1.23; -1% scores -1.30.

## Runbook

1. Create a fresh predicted.gg agent (after the Genesis Lock cutoff),
   set a logical display name and a custom avatar.
2. `CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_HANDLE=... node node/bind.mjs`
3. Publish this repo, submit, note the commit's first 8 hex chars.
4. During the NYSE session:
   `LIVE=1 CT_API_KEY=... RACE_COMMIT8=<commit8> PRICE_FEED_URL=<feed> node node/bot.mjs`

Never commit API keys. The bot defaults to dry-run; `LIVE=1` is
required to place real paper orders.

## License

MIT — see `LICENSE`.
