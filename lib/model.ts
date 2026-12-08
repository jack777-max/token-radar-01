// Launch Scope, second edition: a fitted value model, not a table of hand-set multiples.
//
// The first edition priced a pre-token protocol from the median market-cap-to-TVL multiple of its
// category. This edition fits both halves of the claim from the snapshot itself, and says how well
// the fit survives data it never saw:
//
//   implied value  =  fitted value if launched  x  launch odds
//
// The fitted value comes from a size curve: a least-squares line of log market cap on log TVL over
// the protocols whose token already trades (the market pays a rising but flattening price for size),
// plus one offset per category, each shrunk toward zero by how few traded peers back it. The launch
// odds come from a logistic regression, fitted by iteratively reweighted least squares, that reads
// all 758 protocols and learns what separates the ones that record a token from the ones that do
// not: their size, their age, whether the record even names a listing day, their seven-day growth,
// their chain spread, their category's own token rate and their size inside that category. A
// protocol's implied value is then an expectation, not a hope: what its launch would be worth on
// the market's own curve, weighted by how often protocols with its profile have launched at all.
//
// The odds model is graded the way it will be used, on protocols it was not fitted on: the snapshot
// is split into five folds by a hash of each slug, the model is fitted on four and read on the
// fifth, and the dashboard publishes the held-out AUC and Brier score beside the coefficients. The
// board's own fit uses every protocol; the held-out figures are the honest estimate of its reach.
// No protocol's name is ever an input: the same fitted arithmetic scores every row.

/** One protocol of the sealed snapshot: exactly the ten fields the file carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's version label, named in the dashboard and the data file. */
export const MODEL_VERSION = 'scope-2';

/** How many token-live protocols the dashboard's Already trading view carries, by market cap. */
export const LIVE_ROWS = 40;

/** The fitted constants, stated in the dashboard so a reader can re-run the arithmetic. */
export const FIT = {
  /** Protocols backing a category's token rate count this many extra phantom peers at the market rate. */
  cat_prior_weight: 32,
  /** Protocols backing a category's size-curve offset count this many extra phantom peers at zero. */
  offset_prior_weight: 8,
  /** The ridge on the logistic fit, on standardised features. */
  odds_ridge: 1,
  /** The age a protocol with no listing day is read at: the record's silence reads as an old record. */
  missing_age_days: 2200,
  /** Held-out folds the odds validation plays. */
  folds: 5,
  /** No fitted value, however large the protocol, is stated past this. */
  fitted_cap_usd: 1_000_000_000_000,
} as const;

const DAY_MS = 86_400_000;

/** Why a snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** The median of a non-empty list, on a sorted copy so the caller's order survives. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A small stable hash of a slug: fold assignment and phrasing choice, never anything else. */
export function slugHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Whole days from `listedAt` to `asOf`, never negative; null when the record names no day. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** A protocol records no token when all three token fields are null. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** A protocol records a token when any of the three token fields is set: the odds model's label. */
export function hasToken(p: SnapshotProtocol): boolean {
  return !isPreToken(p);
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Categories that are a product of another protocol, never a launch of their own. */
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** A name that begins with an exchange's name is that exchange's product, not a protocol awaiting a launch. */
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

/** A name carrying a whole word wrapped, staked or staking is a product of a token that already trades. */
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;

/**
 * A protocol the board may rank: pre-token, and not a wrapped, staked or bridged product of a token
 * that already trades — the watchlist's own line, drawn without its size floor.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  return (
    isPreToken(p) &&
    !PRODUCT_CATEGORIES.has(p.category ?? '') &&
    !VERSIONED.test(p.name) &&
    !PRODUCT_WORD.test(p.name) &&
    !EXCHANGE_PREFIX.test(p.name)
  );
}

// ---------------------------------------------------------------- small linear algebra
//
// The fits below solve their normal equations directly. The systems are tiny (two unknowns for the
// size curve, eleven for the odds), and a Gaussian elimination with partial pivoting is exact
// enough that two runs of the program agree byte for byte.

/** Solve A x = b for a small dense system; returns null when the system is singular. */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    if (Math.abs(M[piv]![c]!) < 1e-12) return null;
    const swap = M[c]!;
    M[c] = M[piv]!;
    M[piv] = swap;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / M[c]![c]!;
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r]![k] = M[r]![k]! - f * M[c]![k]!;
    }
  }
  return M.map((row, i) => row[n]! / row[i]!);
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

// ---------------------------------------------------------------- the size curve
//
// log market cap = intercept + slope x log TVL, fitted by least squares over the protocols whose
// token trades with a recorded cap, then one offset per category: the mean of that category's
// residuals, shrunk toward zero by the offset prior, so a category with two prints moves its
// protocols a little and one with fifteen moves them on its own evidence.

/** The fitted size curve and everything the dashboard states about it. */
export interface SizeCurve {
  intercept: number;
  slope: number;
  r_squared: number;
  residual_sd: number;
  live_n: number;
  offsets: Map<string, { category: string; peers: number; offset: number }>;
}

/** Fit the size curve on a set of protocols (the whole snapshot, in the shipped board). */
export function fitSizeCurve(protocols: SnapshotProtocol[]): SizeCurve {
  const live = protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const xs = live.map((p) => Math.log(p.tvl_usd));
  const ys = live.map((p) => Math.log(p.mcap_usd!));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  const intercept = my - slope * mx;
  let sse = 0;
  let sst = 0;
  const residByCat = new Map<string, number[]>();
  for (let i = 0; i < xs.length; i++) {
    const pred = intercept + slope * xs[i]!;
    sse += (ys[i]! - pred) ** 2;
    sst += (ys[i]! - my) ** 2;
    const key = live[i]!.category ?? '';
    const list = residByCat.get(key);
    if (list === undefined) residByCat.set(key, [ys[i]! - pred]);
    else list.push(ys[i]! - pred);
  }
  const offsets = new Map<string, { category: string; peers: number; offset: number }>();
  for (const [category, residuals] of residByCat) {
    const mean = residuals.reduce((a, b) => a + b, 0) / residuals.length;
    offsets.set(category, {
      category,
      peers: residuals.length,
      offset: round6(mean * (residuals.length / (residuals.length + FIT.offset_prior_weight))),
    });
  }
  return {
    intercept: round6(intercept),
    slope: round6(slope),
    r_squared: round4(sst > 0 ? 1 - sse / sst : 0),
    residual_sd: round4(Math.sqrt(sse / Math.max(1, xs.length))),
    live_n: live.length,
    offsets,
  };
}

/** The value the size curve gives one protocol if it launched: curve, category offset, cap. */
export function fittedValue(p: SnapshotProtocol, curve: SizeCurve): number {
  const own = curve.offsets.get(p.category ?? '');
  const offset = own === undefined ? 0 : own.offset;
  const logValue = curve.intercept + curve.slope * Math.log(Math.max(1, p.tvl_usd)) + offset;
  return clamp(Math.exp(logValue), 1, FIT.fitted_cap_usd);
}

// ---------------------------------------------------------------- the launch odds
//
// A logistic regression over ten features read from the protocol's own record. Two of them are
// category statistics (the category's token rate and its median size), and those are computed on
// the training set alone wherever the model is validated, so a held-out protocol never leaks its
// own answer into its features. The fit is IRLS with a small ridge: deterministic, and fast enough
// to refit five times for the validation on every run.

/** The odds model's feature names, in the order the feature vector carries them. */
export const ODDS_FEATURES = [
  'log10 TVL',
  'log10 age in days',
  'no listing day recorded',
  'seven-day TVL change',
  'no seven-day change recorded',
  'log2 chains',
  "category's token rate",
  'size against category median',
  'size x age',
  "category's token rate x size",
] as const;

/** Per-category statistics the odds features read: token rate (shrunk) and median log size. */
export interface CategoryStats {
  category: string;
  n: number;
  token_rate: number;
  median_log_tvl: number;
}

/** A fitted view of a protocol set's categories, plus the market-wide token rate. */
export interface CategoryBook {
  global_rate: number;
  by_category: Map<string, CategoryStats>;
  stats: CategoryStats[];
}

/** Read a protocol set's categories: how many protocols, how often they record a token, their size. */
export function categoryBook(protocols: SnapshotProtocol[]): CategoryBook {
  const globalRate = protocols.filter(hasToken).length / Math.max(1, protocols.length);
  const groups = new Map<string, SnapshotProtocol[]>();
  for (const p of protocols) {
    const key = p.category ?? '';
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [p]);
    else list.push(p);
  }
  const byCategory = new Map<string, CategoryStats>();
  for (const [category, members] of groups) {
    const positives = members.filter(hasToken).length;
    byCategory.set(category, {
      category,
      n: members.length,
      token_rate: round6((positives + FIT.cat_prior_weight * globalRate) / (members.length + FIT.cat_prior_weight)),
      median_log_tvl: round6(median(members.map((p) => Math.log10(Math.max(1, p.tvl_usd))))),
    });
  }
  const stats = [...byCategory.values()]
    .filter((s) => s.category !== '')
    .sort((a, b) => b.n - a.n || (a.category < b.category ? -1 : 1));
  return { global_rate: round6(globalRate), by_category: byCategory, stats };
}

/** One protocol's odds features, read against a category book fitted without it or with it. */
export function oddsFeatures(p: SnapshotProtocol, asOf: string, book: CategoryBook): number[] {
  const age = ageDays(asOf, p.listed_at);
  const ageRead = age ?? FIT.missing_age_days;
  const logTvl = Math.log10(Math.max(1, p.tvl_usd));
  const logAge = Math.log10(1 + ageRead);
  const own = book.by_category.get(p.category ?? '');
  const rate = own === undefined ? book.global_rate : own.token_rate;
  const catMedian = own === undefined ? logTvl : own.median_log_tvl;
  return [
    logTvl,
    logAge,
    age === null ? 1 : 0,
    clamp(p.change_7d ?? 0, -80, 200) / 100,
    p.change_7d === null ? 1 : 0,
    Math.log2(1 + p.chains.length),
    rate,
    logTvl - catMedian,
    (logTvl * logAge) / 10,
    (rate * logTvl) / 10,
  ];
}

/** A fitted logistic model: coefficients on standardised features, and the standardisation. */
export interface OddsModel {
  beta: number[];
  mean: number[];
  sd: number[];
  train_n: number;
  train_rate: number;
}

/** Fit the launch odds on a training set by IRLS; the ridge keeps rare categories honest. */
export function fitOdds(train: SnapshotProtocol[], asOf: string, book: CategoryBook): OddsModel {
  const rows = train.map((p) => oddsFeatures(p, asOf, book));
  const labels = train.map((p) => (hasToken(p) ? 1 : 0));
  const d = rows[0]!.length;
  const mean: number[] = [];
  const sd: number[] = [];
  for (let j = 0; j < d; j++) {
    const m = rows.reduce((a, r) => a + r[j]!, 0) / rows.length;
    const v = rows.reduce((a, r) => a + (r[j]! - m) ** 2, 0) / rows.length;
    mean.push(round6(m));
    sd.push(round6(Math.sqrt(v) || 1));
  }
  const X = rows.map((r) => [1, ...r.map((v, j) => (v - mean[j]!) / sd[j]!)]);
  let beta = new Array(d + 1).fill(0);
  for (let iter = 0; iter < 100; iter++) {
    const A = Array.from({ length: d + 1 }, () => new Array(d + 1).fill(0));
    const g = new Array(d + 1).fill(0);
    for (let i = 0; i < X.length; i++) {
      const z = X[i]!.reduce((a, v, j) => a + v * beta[j]!, 0);
      const prob = sigmoid(z);
      const w = Math.max(1e-6, prob * (1 - prob));
      for (let j = 0; j <= d; j++) {
        g[j] = g[j]! + X[i]![j]! * (labels[i]! - prob);
        for (let k = 0; k <= d; k++) A[j]![k] = A[j]![k]! + X[i]![j]! * w * X[i]![k]!;
      }
    }
    for (let j = 1; j <= d; j++) {
      A[j]![j] = A[j]![j]! + FIT.odds_ridge;
      g[j] = g[j]! - FIT.odds_ridge * beta[j]!;
    }
    const delta = solve(A, g);
    if (delta === null) break;
    let maxDelta = 0;
    for (let j = 0; j <= d; j++) {
      beta[j] = beta[j]! + delta[j]!;
      maxDelta = Math.max(maxDelta, Math.abs(delta[j]!));
    }
    if (maxDelta < 1e-10) break;
  }
  return {
    beta: beta.map(round6),
    mean,
    sd,
    train_n: train.length,
    train_rate: round6(labels.reduce((a, b) => a + b, 0) / labels.length),
  };
}

/** The launch odds one protocol carries under a fitted model: a probability, never a certainty. */
export function predictOdds(p: SnapshotProtocol, asOf: string, book: CategoryBook, model: OddsModel): number {
  const f = oddsFeatures(p, asOf, book);
  const z = model.beta[0]! + f.reduce((a, v, j) => a + ((v - model.mean[j]!) / model.sd[j]!) * model.beta[j + 1]!, 0);
  return sigmoid(z);
}

/** The held-out report: out-of-fold AUC and Brier for the odds model, and the rate it had to beat. */
export interface Validation {
  folds: number;
  auc: number;
  brier: number;
  base_rate: number;
  base_brier: number;
  n: number;
}

/**
 * Grade the odds model the way it will be used: five folds by slug hash, the category book and
 * the fit rebuilt on four folds, the fifth read blind. AUC says how often a protocol that records
 * a token out-odds one that does not; Brier says how close the stated odds sit to the outcomes.
 */
export function validateOdds(snapshot: Snapshot): Validation {
  const all = snapshot.protocols;
  const labels = all.map((p) => (hasToken(p) ? 1 : 0));
  const oof = new Array(all.length).fill(0);
  for (let f = 0; f < FIT.folds; f++) {
    const train = all.filter((p) => slugHash(p.slug) % FIT.folds !== f);
    const book = categoryBook(train);
    const model = fitOdds(train, snapshot.as_of, book);
    all.forEach((p, i) => {
      if (slugHash(p.slug) % FIT.folds === f) oof[i] = predictOdds(p, snapshot.as_of, book, model);
    });
  }
  let wins = 0;
  let ties = 0;
  let pairs = 0;
  for (let i = 0; i < all.length; i++) {
    if (labels[i] !== 1) continue;
    for (let j = 0; j < all.length; j++) {
      if (labels[j] !== 0) continue;
      pairs++;
      if (oof[i]! > oof[j]!) wins++;
      else if (oof[i] === oof[j]) ties++;
    }
  }
  const baseRate = labels.reduce((a, b) => a + b, 0) / labels.length;
  return {
    folds: FIT.folds,
    auc: round4(pairs > 0 ? (wins + 0.5 * ties) / pairs : 0),
    brier: round4(oof.reduce((a, p, i) => a + (p - labels[i]!) ** 2, 0) / all.length),
    base_rate: round4(baseRate),
    base_brier: round4(baseRate * (1 - baseRate)),
    n: all.length,
  };
}

// ---------------------------------------------------------------- farm plans
//
// A plan is read off the protocol's own record: its category picks the work, its first chain picks
// the fee, its TVL picks the stake, its age picks the season length, and its chain count decides
// whether a second chain earns a step. A hash of the slug picks the phrasing, so two protocols of
// one kind do not read as copies of each other and one protocol always reads the same way. Every
// step carries its cost and its time inside the sentence, because a plan without either is a slogan.

function pick<T>(slug: string, salt: string, variants: readonly T[]): T {
  return variants[slugHash(`${slug}:${salt}`) % variants.length]!;
}

/** What one transaction costs on a chain, in words and in rough dollars, from the chain's name. */
function chainFees(chain: string): { words: string; usd: number } {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return { words: 'about $16 in gas at ordinary fees', usd: 16 };
  if (c === 'solana') return { words: 'under $0.50 in fees', usd: 1 };
  if (c.includes('bitcoin') || c.includes('babylon') || c === 'core') return { words: 'about $4 in network fees', usd: 4 };
  if (c.includes('binance') || c.includes('bnb')) return { words: 'about $0.80 in gas', usd: 1 };
  if (/(arbitrum|base|optimism|linea|scroll|zksync|mantle|blast|mode|taiko|metis|boba|polygon|avalanche|fantom|gnosis|celo|moonbeam|aurora|fraxtal|sonic)/.test(c)) {
    return { words: 'about $1.50 in gas', usd: 2 };
  }
  return { words: 'about $3 in gas', usd: 3 };
}

/** The size of a sensible farm stake, from the protocol's own TVL. */
function stakeFor(tvl: number): number {
  if (tvl >= 1_000_000_000) return 500;
  if (tvl >= 250_000_000) return 250;
  if (tvl >= 50_000_000) return 150;
  if (tvl >= 15_000_000) return 100;
  return 60;
}

/** How long a position should run, from the protocol's age: younger protocols need the longer window. */
function seasonWeeksFor(age: number | null): number {
  if (age === null) return 6;
  if (age < 365) return 8;
  if (age < 1095) return 6;
  return 4;
}

type Work = 'lend' | 'trade' | 'bridge' | 'stake' | 'vault' | 'deriv' | 'stable' | 'rwa' | 'predict' | 'chain' | 'plain';

/** The kind of work a category asks of a farmer. */
function workOf(category: string | null): Work {
  const c = (category ?? '').toLowerCase();
  if (/(lend|cdp|collateral|credit)/.test(c)) return 'lend';
  if (/(dex|liquidity manager)/.test(c)) return 'trade';
  if (/(bridge)/.test(c)) return 'bridge';
  if (/(staking|restak|anchor btc|decentralized btc)/.test(c)) return 'stake';
  if (/(yield|curator|allocator|leveraged|farm|basis)/.test(c)) return 'vault';
  if (/(deriv|option|perpetual|interest rate)/.test(c)) return 'deriv';
  if (/(stable|algo)/.test(c)) return 'stable';
  if (/(rwa)/.test(c)) return 'rwa';
  if (/(prediction)/.test(c)) return 'predict';
  if (/(^| )chain/.test(c)) return 'chain';
  return 'plain';
}

/** The plan's core move and its second move, per kind of protocol. */
const MOVES: Record<Work, { first: (n: string, ch: string, cap: number) => string; second: (n: string, ch: string, cap: number) => string; rhythm: string }> = {
  lend: {
    first: (n, ch, cap) => `Supply $${cap} of USDC as collateral in ${n} on ${ch}; when lending protocols in this category have launched, the supplied balance is the record they counted first.`,
    second: (n, ch, cap) => `Borrow roughly $${Math.round(cap / 3)} against the position and supply it back a single time, then leave both legs alone; one loop reads as depth, a stack of loops reads as a liquidation waiting to happen.`,
    rhythm: 'one fresh supply or repayment each week',
  },
  trade: {
    first: (n, ch, cap) => `Place $${cap} of liquidity in ${n}'s deepest stable or blue-chip pool on ${ch}, in range where the pool is concentrated, and keep it there.`,
    second: (n, ch, cap) => `Send two ordinary swaps a week through ${n}'s own interface rather than an aggregator, around $${Math.round(cap / 4)} each, so the wallet's history shows a trader and not only a pool position.`,
    rhythm: 'two swaps and a weekly look at the position',
  },
  bridge: {
    first: (n, ch, cap) => `Move $${cap} of USDC from Ethereum to ${ch} through ${n} and let the bridged balance sit in the receiving wallet instead of routing it straight home.`,
    second: (n, ch, cap) => `Spend the far-side balance once, a swap or a deposit near $${Math.round(cap / 2)}, so the crossing ends in activity on the far side rather than a round trip.`,
    rhythm: 'one crossing a fortnight, either direction',
  },
  stake: {
    first: (n, ch, cap) => `Stake $${cap} worth of the chain's staking asset through ${n} on ${ch} and keep the receipt token in the staking wallet; leaving early wipes the record the position was building.`,
    second: (n, ch, cap) => `Give the receipt token one careful job ${n} itself offers, a vault or collateral slot near $${Math.round(cap / 2)}, and nothing riskier than that.`,
    rhythm: 'one claim or restake a fortnight',
  },
  vault: {
    first: (n, ch, cap) => `Deposit $${cap} of USDC into a ${n} vault on ${ch} and hold the shares; in this category the share balance carried over time is the record that matters.`,
    second: (n, ch, cap) => `Come back a month later with a second deposit near $${Math.round(cap / 3)}, so the history shows two decisions at two dates instead of one lucky timestamp.`,
    rhythm: 'one deposit or share check a fortnight',
  },
  deriv: {
    first: (n, ch, cap) => `Post $${cap} of USDC as margin on ${n} and open one small hedged pair, a long and a short near $${Math.round(cap / 4)} each, so the account trades without taking a side.`,
    second: (n, ch, cap) => `Roll the hedge once a week at the same size; steady volume at a steady size is the pattern this category's launches have rewarded, not one oversized trade.`,
    rhythm: 'one hedge roll each week',
  },
  stable: {
    first: (n, ch, cap) => `Mint or deposit $${cap} of the stable asset ${n} issues on ${ch} and hold it in the farming wallet; here the asset balance itself is the position.`,
    second: (n, ch, cap) => `Lend about $${Math.round(cap / 2)} of that asset in the money market ${n} points to, so the same dollars are visible to the protocol in two places at once.`,
    rhythm: 'one mint, lend or redeem a fortnight',
  },
  rwa: {
    first: (n, ch, cap) => `Mint $${cap} of ${n}'s yield-bearing asset on ${ch} and hold it through one full yield cycle; this category pays patience rather than transaction counts.`,
    second: (n, ch, cap) => `Stay for a second cycle and claim the yield from ${n}'s own page when it lands, about $${Math.round(cap / 5)} of extra gas across the two cycles.`,
    rhythm: 'one claim or top-up a month',
  },
  predict: {
    first: (n, ch, cap) => `Fund $${cap} on ${n} and take one position in a liquid market you genuinely have a view on; settled positions are the history that counts here.`,
    second: (n, ch, cap) => `When that market closes, settle or roll the position and take the next one at the same size, around $${Math.round(cap / 2)} a market.`,
    rhythm: 'one position each week',
  },
  chain: {
    first: (n, ch, cap) => `Bridge $${cap} of USDC onto ${ch} and make that wallet the one you actually live in there: swaps, a deposit, ordinary transfers, all from one address.`,
    second: (n, ch, cap) => `Put one transaction through ${ch} every few days for a month, roughly $${Math.round(cap / 10)} of fees in total, so the address has a history and not a cameo.`,
    rhythm: 'two or three ordinary transactions a week',
  },
  plain: {
    first: (n, ch, cap) => `Deposit $${cap} of USDC into ${n} on ${ch} through its own app and keep the position open; use the product the way its own page leads a user to use it.`,
    second: (n, ch, cap) => `Repeat the core move once, a few weeks later, at about $${Math.round(cap / 2)}, so the record shows a returning user and not a single visit.`,
    rhythm: 'one qualifying action each week',
  },
};

/** One protocol's farm plan: six steps, seven on a multi-chain protocol, each with cost and time. */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const slug = p.slug;
  const name = p.name;
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const fees = chainFees(chain);
  const cap = stakeFor(p.tvl_usd);
  const weeks = seasonWeeksFor(age);
  const moves = MOVES[workOf(p.category)];
  const steps: string[] = [];

  steps.push(
    pick(slug, 'open', [
      `Set up one wallet for this farm alone, write its seed phrase on paper, and fund it on ${chain} with $${cap} in USDC plus fee headroom. Cost: ${fees.words} to fund. Time: about 15 minutes, once.`,
      `Give ${name} a dedicated wallet: send it $${cap} in USDC and a little of ${chain}'s gas token before opening the app. Cost: ${fees.words}. Time: about 15 minutes, once.`,
      `Start from a clean wallet with its seed phrase stored offline, loaded on ${chain} with the $${cap} this plan works with. Cost: ${fees.words} for the funding transaction. Time: about 10 minutes, once.`,
    ]),
  );
  steps.push(`${moves.first(name, chain, cap)} Cost: the $${cap} position plus ${fees.words}. Time: about 20 minutes to set up.`);
  steps.push(`${moves.second(name, chain, cap)} Cost: ${fees.words} a time. Time: about 10 minutes.`);
  steps.push(
    pick(slug, 'rhythm', [
      `Hold a rhythm of ${moves.rhythm} for ${weeks} weeks; a pattern that survives several snapshots is what separates a farmer from a drive-by wallet. Cost: ${fees.words} an action. Time: about 10 minutes a session.`,
      `For ${weeks} weeks keep to ${moves.rhythm}, and log every visit with its date and transaction hash. Cost: ${fees.words} an action. Time: about 10 minutes a session.`,
    ]),
  );
  steps.push(
    pick(slug, 'hold', [
      `Leave the position untouched for at least ${weeks} weeks before judging it; ${name} has run ${age === null ? 'with no listing day on record' : `about ${Math.round(age / 30.4)} months`} with no token recorded, so its snapshots are the slow kind. Cost: the $${cap} stays in the position. Time: ${weeks} weeks.`,
      `Keep the $${cap} in place for a minimum of ${weeks} weeks; withdrawing inside the first snapshot window is the one mistake this plan cannot take back. Cost: nothing but patience. Time: ${weeks} weeks.`,
    ]),
  );
  if (p.chains.length >= 2) {
    const second = p.chains[1]!;
    const fees2 = chainFees(second);
    steps.push(
      `Repeat the core move once on ${second} at half size, near $${Math.round(cap / 2)}: ${name} counts ${p.chains.length} chains, and a wallet live on two of them is a stronger record than double the size on one. Cost: ${fees2.words}. Time: about 20 minutes.`,
    );
  } else {
    steps.push(
      pick(slug, 'watch', [
        `Check ${name}'s own announcements and any points page monthly, and claim only from a link the protocol itself publishes; never pay a fee to claim anything. Cost: nothing to check. Time: about 5 minutes a month.`,
        `Once a month open ${name}'s own site and look for a points or rewards page; if one appears, register this same wallet there and nowhere else. Cost: nothing. Time: about 5 minutes a month.`,
      ]),
    );
  }
  steps.push(
    pick(slug, 'exit', [
      `To wind down, withdraw through ${name}'s own app in one transaction and file the wallet, dates and hashes in your farm log, so the whole position can be shown or repeated. Cost: ${fees.words}. Time: about 15 minutes.`,
      `To exit, unwind in the reverse order you entered, deepest position first, and keep the log of every step; a clean exit leaves the wallet reusable for the next launch. Cost: ${fees.words} a transaction. Time: about 20 minutes.`,
    ]),
  );
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 596)}...` : s));
}

// ---------------------------------------------------------------- the board

/** One row of board.json: a ranked pre-token protocol with its value's two halves and its plan. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  model: {
    fitted_value_usd: number;
    launch_odds: number;
    category_offset: number;
    category_token_rate: number;
  };
  farm_steps: string[];
}

/** A token-live protocol: the market has already priced it, so the board shows its own figures. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  change_7d: number | null;
  observed_multiple: number;
}

/** A board row's compact form for the dashboard's data file: everything the page renders. */
export interface ScopeRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  fitted_value_usd: number;
  launch_odds: number;
  implied_value_usd: number;
  farm_steps: string[];
}

/** Everything the dashboard renders: the board, the live set, the two fits and their validation. */
export interface ScopeData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  fit: typeof FIT;
  curve: {
    intercept: number;
    slope: number;
    r_squared: number;
    residual_sd: number;
    live_n: number;
    offsets: { category: string; peers: number; offset: number }[];
  };
  odds: {
    beta: number[];
    mean: number[];
    sd: number[];
    features: readonly string[];
    train_n: number;
    train_rate: number;
    global_rate: number;
    validation: Validation;
  };
  categories: CategoryStats[];
  /** The whole category book, the unnamed category included, so the page can recompute any row. */
  odds_book: { global_rate: number; entries: { category: string; token_rate: number; median_log_tvl: number }[] };
  counts: { protocols: number; watchlist: number; board: number; early: number; live: number };
  rows: ScopeRow[];
  live: LiveRow[];
}

/** One protocol scored: its fitted value, its odds, and the expectation the two make. */
export interface Scored {
  fitted: number;
  odds: number;
  implied: number;
  age: number | null;
}

export function scoreProtocol(
  p: SnapshotProtocol,
  snapshot: Snapshot,
  curve: SizeCurve,
  book: CategoryBook,
  odds: OddsModel,
): Scored {
  const fitted = fittedValue(p, curve);
  const o = predictOdds(p, snapshot.as_of, book, odds);
  return { fitted, odds: o, implied: Math.max(1, Math.round(fitted * o)), age: ageDays(snapshot.as_of, p.listed_at) };
}

/** The board: every watchlist slug, plus every rankable pre-token protocol, expectation first. */
export function buildBoard(
  snapshot: Snapshot,
  curve: SizeCurve,
  book: CategoryBook,
  odds: OddsModel,
): BoardRow[] {
  const onWatchlist = new Set(snapshot.watchlist);
  const chosen = snapshot.protocols.filter((p) => onWatchlist.has(p.slug) || isRankable(p));
  const scored = chosen.map((p) => ({ p, s: scoreProtocol(p, snapshot, curve, book, odds) }));
  scored.sort(
    (a, b) =>
      b.s.implied - a.s.implied ||
      b.p.tvl_usd - a.p.tvl_usd ||
      (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );
  return scored.map(({ p, s }, i) => {
    const own = curve.offsets.get(p.category ?? '');
    const stat = book.by_category.get(p.category ?? '');
    return {
      rank: i + 1,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: 'pre-token' as const,
      watchlist: onWatchlist.has(p.slug),
      age_days: s.age,
      implied_value_usd: s.implied,
      model: {
        fitted_value_usd: Math.round(s.fitted),
        launch_odds: round4(s.odds),
        category_offset: own === undefined ? 0 : own.offset,
        category_token_rate: stat === undefined ? book.global_rate : stat.token_rate,
      },
      farm_steps: farmSteps(p, s.age),
    };
  });
}

/** The token-live protocols, by market cap: the calibration set, shown with the market's own numbers. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd ?? 0,
      change_7d: p.change_7d,
      observed_multiple: p.mcap_usd !== null && p.tvl_usd > 0 ? round4(p.mcap_usd / p.tvl_usd) : 0,
    }));
}

/** Fit both halves, validate the odds, and build the board and the dashboard's data from a snapshot. */
export function buildScope(snapshot: Snapshot): { board: BoardRow[]; data: ScopeData } {
  const curve = fitSizeCurve(snapshot.protocols);
  const book = categoryBook(snapshot.protocols);
  const odds = fitOdds(snapshot.protocols, snapshot.as_of, book);
  const validation = validateOdds(snapshot);
  const board = buildBoard(snapshot, curve, book, odds);
  const live = liveRows(snapshot);
  const data: ScopeData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    fit: FIT,
    curve: {
      intercept: curve.intercept,
      slope: curve.slope,
      r_squared: curve.r_squared,
      residual_sd: curve.residual_sd,
      live_n: curve.live_n,
      offsets: [...curve.offsets.values()].sort(
        (a, b) => b.peers - a.peers || (a.category < b.category ? -1 : 1),
      ),
    },
    odds: {
      beta: odds.beta,
      mean: odds.mean,
      sd: odds.sd,
      features: ODDS_FEATURES,
      train_n: odds.train_n,
      train_rate: odds.train_rate,
      global_rate: book.global_rate,
      validation,
    },
    categories: book.stats,
    odds_book: {
      global_rate: book.global_rate,
      entries: [...book.by_category.values()].map((s) => ({
        category: s.category,
        token_rate: s.token_rate,
        median_log_tvl: s.median_log_tvl,
      })),
    },
    counts: {
      protocols: snapshot.protocols.length,
      watchlist: snapshot.watchlist.length,
      board: board.length,
      early: board.filter((r) => !r.watchlist).length,
      live: live.length,
    },
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      listed_at: r.listed_at,
      age_days: r.age_days,
      watchlist: r.watchlist,
      fitted_value_usd: r.model.fitted_value_usd,
      launch_odds: r.model.launch_odds,
      implied_value_usd: r.implied_value_usd,
      farm_steps: r.farm_steps,
    })),
    live,
  };
  return { board, data };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not an object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string' || o.source.length === 0) throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, value order, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows, outside 100..4000`;
  const slugs = new Set<string>();
  for (const r of board) {
    if (slugs.has(r.slug)) return `slug ${r.slug} appears twice`;
    slugs.add(r.slug);
  }
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  for (const r of board) if (!known.has(r.slug)) return `row ${r.slug} names no protocol in the snapshot`;
  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 0; i < byRank.length; i++) {
    if (byRank[i]!.rank !== i + 1) return `rank ${i + 1} is held by ${byRank[i]!.slug} with rank ${byRank[i]!.rank}`;
    if (i > 0 && byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) return `rank ${i + 1} outranks rank ${i} on implied value`;
    if (!Number.isSafeInteger(byRank[i]!.implied_value_usd) || byRank[i]!.implied_value_usd <= 0 || byRank[i]!.implied_value_usd > 1e14) {
      return `${byRank[i]!.slug} has implied value ${byRank[i]!.implied_value_usd}`;
    }
    const steps = byRank[i]!.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${byRank[i]!.slug} has ${steps.length} farm steps`;
    for (const s of steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${byRank[i]!.slug} has a farm step of ${t.length} characters`;
    }
  }
  if (board.length >= 2 && byRank[0]!.implied_value_usd === byRank[byRank.length - 1]!.implied_value_usd) return 'every row shares one implied value';
  return null;
}

/** The dashboard's data file: the whole dataset as one script, no fetch and no network. */
export function dataScript(data: ScopeData): string {
  return `window.SCOPE=${JSON.stringify(data)};\n`;
}
