[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/jack777-max/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/jack777-max/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Launch Scope — a token launch radar

Entry for the make.fun bounty **"Build the best token launch radar"**
(https://make.fun/bounty/token-radar-01).

Launch Scope reads the sealed DefiLlama snapshot (758 protocols at $5M+ TVL, fetched 2026-11-14),
works out which protocols still record no token and are not a wrapped, staked or bridged product of
one that trades, ranks them by what their launch would be worth if their record stayed as it is, and
hands the reader a dashboard: the ranked board, a detail view for every protocol, filters and sorts,
and a concrete farm plan per protocol.

## The model (scope-1)

No flat multiple. The model calibrates from the snapshot's own market:

- For every protocol whose token already trades, take its market-cap-to-TVL multiple, winsorised to
  [0.005, 4] so one absurd print cannot bend a category.
- Per category, take the median of those multiples and shrink it toward the market-wide median
  (0.169x) by the number of traded peers (prior weight 5), clamped to [0.02, 2.5].
- A pre-token protocol is then valued as its category's traded peers are valued:

  `implied = TVL x category multiple x momentum(7d TVL change) x longevity(token-free days)`

  Momentum is a saturating curve over the seven-day change (a +200% week lifts value ~43%, it does
  not triple it); longevity rises with the log of token-free days and flattens near seven years. A
  protocol with no listing day on record is scored at the board's median age (513 days). No protocol
  name is ever read by the model.

The board covers all 40 watchlist protocols and every other rankable pre-token protocol (198 rows);
the 40 largest token-live protocols stand apart in the dashboard's "Already trading" view with the
market's own figures, never mixed into the ranking.

## Farm plans

Each row's plan is generated from the protocol's own record: its category picks the kind of work
(supply/borrow for lending, liquidity for a DEX, crossings for a bridge, vault shares for a curator,
and so on), its first chain picks the fee level, its TVL the size of a sensible position, its age how
long to hold, and its chain count whether a second-chain step earns its place. Every step names its
cost and its time.

## Run it

Node 22, standard library only, no network:

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
```

This writes `board.json`, `data.js`, `dashboard/`, `screenshots/` and `dossier.json` (built with
`vendor/makefun-board.ts`, copied unchanged from the kit) into the output directory. Two runs write
the same bytes. Open `dashboard/index.html` from the output directory to read the radar.

## Layout

- `main.ts` — the program: snapshot in, board and dossier out.
- `lib/model.ts` — the calibration, the value model, the farm-plan generator and the board check.
- `vendor/makefun-board.ts` — make.fun's dossier library, unchanged.
- `dashboard/` — the page (index.html, style.css, app.js): dark, offline, no framework; it recomputes
  every row it displays with the same arithmetic as the program, so page and board agree.
- `screenshots/` — the board, a protocol detail view and a filtered view, captured from the page.

MIT licensed.
