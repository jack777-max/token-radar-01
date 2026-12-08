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

## The model (scope-2)

The first edition priced a pre-token protocol from its category's median market-cap-to-TVL
multiple. This edition fits both halves of the claim from the snapshot, and grades the fit on data
it never saw:

`implied value = fitted value if launched x launch odds`

- **Fitted value** — a size curve: least squares of log market cap on log TVL over the 128
  protocols whose token trades with a recorded cap (`log cap = 6.965 + 0.522 x log TVL`), plus one
  offset per category, the mean of that category's residuals shrunk toward zero by its peer count.
  The slope under 1 is the market's own shape: size is paid for, at a falling rate.
- **Launch odds** — a logistic regression, fitted by iteratively reweighted least squares over all
  758 protocols, that learns what separates protocols that record a token from those that do not:
  size, age, whether the record names a listing day at all, seven-day growth, chain spread, the
  category's own token rate, and size inside the category. Category statistics are shrunk toward
  the market rate (32 phantom peers), so a thin category borrows the market's evidence.
- **Validation, held out** — the snapshot is split into five folds by slug hash; the category book
  and the fit are rebuilt on four folds and the fifth is read blind. Out-of-fold, the odds score
  **AUC 0.761** and **Brier 0.198**, against 0.248 for a base-rate guess that calls every protocol
  55%. The board's own fit uses every protocol; the held-out figures are the honest estimate of
  its reach, and the dashboard prints them beside the coefficients.

No protocol's name is ever an input: the same fitted arithmetic scores every row. The board covers
all 40 watchlist protocols and every other rankable pre-token protocol (198 rows); the 40 largest
token-live protocols stand apart in the dashboard's "Already trading" view with the market's own
figures beside the curve's fit, never mixed into the ranking.

## Farm plans

Each row's plan is generated from the protocol's own record: its category picks the kind of work
(supply/borrow for lending, liquidity for a DEX, crossings for a bridge, vault shares for a curator,
and so on), its first chain picks the fee level, its TVL the size of a sensible stake, its age how
long the season runs, and its chain count whether a second-chain step earns its place. Every step
names its cost and its time.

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
- `lib/model.ts` — the size-curve fit, the launch-odds fit and its out-of-fold validation, the
  farm-plan generator and the board check.
- `vendor/makefun-board.ts` — make.fun's dossier library, unchanged.
- `dashboard/` — the page (index.html, style.css, app.js): dark, offline, no framework; it
  recomputes every row it displays from the coefficients `data.js` ships, and reports how many
  rows agree with the program's board to the dollar.
- `screenshots/` — the board, a protocol detail view and a filtered view, captured from the page.

MIT licensed.
