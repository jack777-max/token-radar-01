// Launch Scope's model: one sealed snapshot in, one ranked pre-token board out.
//
// The house starter values every protocol at one flat share of its TVL. This model instead calibrates
// from the snapshot's own market: for each category it takes the protocols whose token already trades,
// reads the multiple the market pays for their TVL (market cap / TVL, winsorised so one absurd print
// cannot bend a category), and shrinks that median toward the market-wide median by the number of
// traded peers, so a category with two prints borrows strength from the whole market and one with
// fifteen stands mostly on its own. A pre-token protocol is then valued as its category's traded peers
// are valued:
//
//   implied = tvl_usd x category_multiple x momentum(change_7d) x longevity(age)
//
// momentum is a saturating curve over the seven-day TVL change (a +200% week lifts value by about
// 43%, it does not triple it), and longevity rises with the log of the days the protocol has run with
// no token recorded, flattening after about seven years: a long token-free record is evidence of a
// product people use without a token to farm, worth a premium, not a multiplier without end. No
// protocol's name is ever read by the model: the same arithmetic scores every row.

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

/** The model's constants, stated in the dashboard so a reader can re-run the arithmetic. */
export interface ScopeConstants {
  ratio_floor: number;
  ratio_cap: number;
  prior_weight: number;
  multiple_min: number;
  multiple_max: number;
  growth_floor: number;
  growth_cap: number;
  momentum_weight: number;
  momentum_scale: number;
  age_base: number;
  age_span: number;
}

export const SCOPE: ScopeConstants = {
  ratio_floor: 0.005,
  ratio_cap: 4,
  prior_weight: 5,
  multiple_min: 0.02,
  multiple_max: 2.5,
  growth_floor: -80,
  growth_cap: 200,
  momentum_weight: 0.55,
  momentum_scale: 160,
  age_base: 0.74,
  age_span: 0.42,
};

/** The model's version label, named in the dashboard and the data file. */
export const MODEL_VERSION = 'scope-1';

/** How many token-live protocols the dashboard's Already trading view carries, by market cap. */
export const LIVE_ROWS = 40;

const DAY_MS = 86_400_000;
const LOG_AGE_NORM = Math.log(8); // ln(1 + 2555 / 365): the age factor tops out near seven token-free years.

/** Why a snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The median of a non-empty list, on a sorted copy so the caller's order survives. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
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
 * that already trades — the watchlist's own line, drawn without its size floor. WBTC, USDT0 and
 * Binance staked ETH record no token of their own in the snapshot, and this rule is what keeps them
 * off the board: each is a traded token in another wrapper, not a launch still to come.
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

/** One category's calibration: how many traded peers it has and the multiple the model gives it. */
export interface CategoryMultiple {
  category: string;
  peers: number;
  raw_median: number;
  multiple: number;
}

/** The market the model calibrated from: the market-wide multiple and one row per category. */
export interface Calibration {
  global_multiple: number;
  live_protocols: number;
  by_category: Map<string, CategoryMultiple>;
  categories: CategoryMultiple[];
}

/**
 * Read the traded half of the snapshot: winsorised market-cap-to-TVL ratios, their median per
 * category, each shrunk toward the market-wide median by its peer count and clamped to a sane band.
 */
export function calibrate(snapshot: Snapshot): Calibration {
  const live = snapshot.protocols.filter((p) => p.mcap_usd !== null && p.tvl_usd > 0);
  const ratioOf = (p: SnapshotProtocol): number => clamp(p.mcap_usd! / p.tvl_usd, SCOPE.ratio_floor, SCOPE.ratio_cap);
  const globalRaw = median(live.map(ratioOf));
  const globalMultiple = clamp(globalRaw, SCOPE.multiple_min, SCOPE.multiple_max);
  const groups = new Map<string, number[]>();
  for (const p of live) {
    const key = p.category ?? '';
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [ratioOf(p)]);
    else list.push(ratioOf(p));
  }
  const byCategory = new Map<string, CategoryMultiple>();
  for (const [category, ratios] of groups) {
    const raw = median(ratios);
    const shrunk = (ratios.length * raw + SCOPE.prior_weight * globalRaw) / (ratios.length + SCOPE.prior_weight);
    byCategory.set(category, {
      category,
      peers: ratios.length,
      raw_median: round4(raw),
      multiple: round4(clamp(shrunk, SCOPE.multiple_min, SCOPE.multiple_max)),
    });
  }
  const categories = [...byCategory.values()]
    .filter((c) => c.category !== '')
    .sort((a, b) => b.multiple - a.multiple || (a.category < b.category ? -1 : 1));
  return { global_multiple: round4(globalMultiple), live_protocols: live.length, by_category: byCategory, categories };
}

/** The multiple one protocol is valued at: its category's, or the market-wide one when it has no traded peers. */
export function multipleFor(p: SnapshotProtocol, calib: Calibration): CategoryMultiple {
  const own = p.category === null ? undefined : calib.by_category.get(p.category);
  if (own !== undefined) return own;
  return { category: p.category ?? '', peers: 0, raw_median: calib.global_multiple, multiple: calib.global_multiple };
}

/** The seven-day momentum factor: a saturating curve, so a vertical week cannot mint a valuation. */
export function momentumOf(change7d: number | null): number {
  const g = clamp(change7d ?? 0, SCOPE.growth_floor, SCOPE.growth_cap);
  return 1 + SCOPE.momentum_weight * (g / 100) / (1 + Math.abs(g) / SCOPE.momentum_scale);
}

/** The longevity factor: rising with the log of token-free days, flat after about seven years. */
export function longevityOf(age: number): number {
  const t = clamp(Math.log(1 + Math.max(0, age) / 365) / LOG_AGE_NORM, 0, 1);
  return SCOPE.age_base + SCOPE.age_span * t;
}

/** The median age of the snapshot's pre-token protocols that name a listing day: the model's stand-in age. */
export function medianPreTokenAge(snapshot: Snapshot): number {
  const ages = snapshot.protocols
    .filter(isPreToken)
    .map((p) => ageDays(snapshot.as_of, p.listed_at))
    .filter((a): a is number => a !== null);
  return ages.length === 0 ? 365 : Math.round(median(ages));
}

/** A protocol's implied value and the three factors that produced it. */
export interface Scored {
  implied: number;
  multiple: number;
  category_peers: number;
  momentum: number;
  longevity: number;
  age: number | null;
}

export function impliedValue(p: SnapshotProtocol, asOf: string, calib: Calibration, standInAge: number): Scored {
  const age = ageDays(asOf, p.listed_at);
  const mult = multipleFor(p, calib);
  const momentum = momentumOf(p.change_7d);
  const longevity = longevityOf(age ?? standInAge);
  const implied = Math.max(1, Math.round(p.tvl_usd * mult.multiple * momentum * longevity));
  return { implied, multiple: mult.multiple, category_peers: mult.peers, momentum, longevity, age };
}

// ---------------------------------------------------------------- farm plans
//
// A plan is derived from the protocol's own record only: its category picks the kind of work, its
// first chain picks the fee level, its TVL picks the size of a sensible position, its age picks how
// long to hold, and its chain count decides whether a second-chain step earns its place. A hash of
// the slug picks among phrasings, so two protocols of one category do not read as photocopies, and
// the same slug always reads the same way.

/** A small stable hash of a slug, so phrasing choices are the protocol's own and never change. */
export function slugHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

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

/** The size of a sensible farm position, from the protocol's own TVL. */
function capitalFor(tvl: number): number {
  if (tvl >= 1_000_000_000) return 500;
  if (tvl >= 250_000_000) return 250;
  if (tvl >= 50_000_000) return 150;
  if (tvl >= 15_000_000) return 100;
  return 60;
}

/** How long a position should run, from the protocol's age: younger protocols need the longer window. */
function holdWeeksFor(age: number | null): number {
  if (age === null) return 6;
  if (age < 365) return 8;
  if (age < 1095) return 6;
  return 4;
}

type Archetype = 'lend' | 'dex' | 'bridge' | 'stake' | 'vault' | 'deriv' | 'stable' | 'rwa' | 'predict' | 'chain' | 'generic';

/** The kind of work a category asks of a farmer. */
function archetypeOf(category: string | null): Archetype {
  const c = (category ?? '').toLowerCase();
  if (/(lend|cdp|collateral|credit)/.test(c)) return 'lend';
  if (/(dex|liquidity manager)/.test(c)) return 'dex';
  if (/(bridge)/.test(c)) return 'bridge';
  if (/(staking|restak|anchor btc|decentralized btc)/.test(c)) return 'stake';
  if (/(yield|curator|allocator|leveraged|farm|basis)/.test(c)) return 'vault';
  if (/(deriv|option|perpetual|interest rate)/.test(c)) return 'deriv';
  if (/(stable|algo)/.test(c)) return 'stable';
  if (/(rwa)/.test(c)) return 'rwa';
  if (/(prediction)/.test(c)) return 'predict';
  if (/(^| )chain/.test(c)) return 'chain';
  return 'generic';
}

/** The plan's core action and its deepening step, per kind of protocol. */
const CORE: Record<Archetype, { act: (n: string, ch: string, cap: number) => string; deepen: (n: string, ch: string, cap: number) => string; cadence: string }> = {
  lend: {
    act: (n, ch, cap) => `Supply $${cap} of USDC as collateral in ${n} on ${ch}; a supplied balance is the position every lending launch in this category has counted first.`,
    deepen: (n, ch, cap) => `Borrow about $${Math.round(cap / 3)} against that collateral and supply it back once, then leave both legs untouched; one loop is depth, five loops is a liquidation story.`,
    cadence: 'one fresh supply or repay a week',
  },
  dex: {
    act: (n, ch, cap) => `Add $${cap} of liquidity to ${n}'s busiest stable or blue-chip pool on ${ch}, in range if the pool is concentrated, and leave the position open.`,
    deepen: (n, ch, cap) => `Route two ordinary swaps a week through ${n} itself rather than an aggregator, about $${Math.round(cap / 4)} each, so the wallet reads as a trader and not only a pool.`,
    cadence: 'two swaps and one liquidity check a week',
  },
  bridge: {
    act: (n, ch, cap) => `Bridge $${cap} of USDC from Ethereum to ${ch} through ${n}, then hold the bridged balance in the destination wallet instead of sending it straight back.`,
    deepen: (n, ch, cap) => `Use the bridged funds once on the far side, a swap or a deposit of about $${Math.round(cap / 2)}, so the trip ends in activity and not in a round trip.`,
    cadence: 'one crossing a fortnight, in either direction',
  },
  stake: {
    act: (n, ch, cap) => `Stake $${cap} worth of ${ch}'s staking asset through ${n} and keep the receipt token in the same wallet; unstaking early erases the record the position builds.`,
    deepen: (n, ch, cap) => `Put the receipt token to one conservative use ${n} itself offers, a vault or a collateral slot of about $${Math.round(cap / 2)}, and no further.`,
    cadence: 'one claim or restake a fortnight',
  },
  vault: {
    act: (n, ch, cap) => `Deposit $${cap} of USDC into a ${n} vault on ${ch} and hold the vault shares; in this category the share balance over time is the record that matters.`,
    deepen: (n, ch, cap) => `Add a second, smaller deposit of about $${Math.round(cap / 3)} a month later, so the history shows two separate decisions and not one lucky timestamp.`,
    cadence: 'one deposit or share check a fortnight',
  },
  deriv: {
    act: (n, ch, cap) => `Deposit $${cap} of USDC as margin on ${n} and open one small hedged position, a long and a short of about $${Math.round(cap / 4)} each, so the account trades without betting.`,
    deepen: (n, ch, cap) => `Close and reopen the hedge once a week at the same size; volume at a steady size is the pattern this category's launches have rewarded, not one large trade.`,
    cadence: 'one hedge roll a week',
  },
  stable: {
    act: (n, ch, cap) => `Mint or deposit $${cap} of the stable asset ${n} issues on ${ch} and hold it in the farming wallet; holding the asset itself is the position here.`,
    deepen: (n, ch, cap) => `Lend about $${Math.round(cap / 2)} of that stable asset in the money market ${n} points to, so the balance works in two places the protocol can see.`,
    cadence: 'one mint, lend or redeem action a fortnight',
  },
  rwa: {
    act: (n, ch, cap) => `Mint $${cap} of ${n}'s yield-bearing asset on ${ch} and hold it past one full yield cycle; this category pays patience, not transactions.`,
    deepen: (n, ch, cap) => `Hold through a second cycle and claim the yield from ${n}'s own page when it lands, about $${Math.round(cap / 5)} of extra gas across both cycles.`,
    cadence: 'one claim or top-up a month',
  },
  predict: {
    act: (n, ch, cap) => `Fund $${cap} on ${n} and take one position in a liquid market you actually have a view on; settled positions are the history that counts.`,
    deepen: (n, ch, cap) => `Settle or roll that position when its market closes and take the next one at the same size, about $${Math.round(cap / 2)} a market.`,
    cadence: 'one position a week',
  },
  chain: {
    act: (n, ch, cap) => `Bridge $${cap} of USDC onto ${ch} and make it the wallet you actually use there: swaps, one deposit, ordinary transfers, all from the same address.`,
    deepen: (n, ch, cap) => `Run one transaction on ${ch} every few days for a month, about $${Math.round(cap / 10)} of fees in all, so the address has a history and not a cameo.`,
    cadence: 'two or three ordinary transactions a week',
  },
  generic: {
    act: (n, ch, cap) => `Deposit $${cap} of USDC into ${n} on ${ch} through its own app and keep the position open; use the product the way its own page leads you to.`,
    deepen: (n, ch, cap) => `Repeat the core action once at about $${Math.round(cap / 2)} a few weeks later, so the record shows returning use and not a single visit.`,
    cadence: 'one qualifying action a week',
  },
};

/** One protocol's farm plan: six or seven steps, each with its cost and its time inside the sentence. */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const slug = p.slug;
  const name = p.name;
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const fees = chainFees(chain);
  const cap = capitalFor(p.tvl_usd);
  const weeks = holdWeeksFor(age);
  const kind = archetypeOf(p.category);
  const core = CORE[kind];
  const steps: string[] = [];

  steps.push(
    pick(slug, 'setup', [
      `Start with a fresh wallet used for nothing else, fund it on ${chain} with $${cap} in USDC plus ${fees.words} of headroom, and keep its seed phrase on paper. Cost: ${fees.words} to fund. Time: about 15 minutes.`,
      `Use one dedicated wallet for ${name}: send it $${cap} in USDC and a little of ${chain}'s gas token before you touch the app. Cost: ${fees.words}. Time: about 15 minutes, once.`,
      `Open a clean wallet, write its seed phrase down offline, and load it on ${chain} with the $${cap} this plan works with. Cost: ${fees.words} for the funding transaction. Time: about 10 minutes.`,
    ]),
  );
  steps.push(`${core.act(name, chain, cap)} Cost: the $${cap} position plus ${fees.words}. Time: about 20 minutes to set up.`);
  steps.push(`${core.deepen(name, chain, cap)} Cost: ${fees.words} a time. Time: about 10 minutes.`);
  steps.push(
    pick(slug, 'cadence', [
      `Keep a rhythm of ${core.cadence} for ${weeks} weeks; a steady pattern across snapshots is what separates a farmer from a drive-by. Cost: ${fees.words} an action. Time: about 10 minutes a session.`,
      `For ${weeks} weeks, come back for ${core.cadence}; write each visit in a log with its date and transaction. Cost: ${fees.words} an action. Time: about 10 minutes a session.`,
    ]),
  );
  steps.push(
    pick(slug, 'hold', [
      `Hold the position for at least ${weeks} weeks before you judge it; ${name} has run ${age === null ? 'with no listing day on record' : `about ${Math.round(age / 30.4)} months`} with no token recorded, so its snapshots are the long kind. Cost: the $${cap} stays in the position. Time: ${weeks} weeks.`,
      `Leave the $${cap} in place for ${weeks} weeks at a minimum; withdrawing inside the first snapshot window is the one mistake this plan cannot undo. Cost: nothing but patience. Time: ${weeks} weeks.`,
    ]),
  );
  if (p.chains.length >= 2) {
    const second = p.chains[1]!;
    const fees2 = chainFees(second);
    steps.push(
      `Repeat the core action once on ${second} at half size, about $${Math.round(cap / 2)}: ${name} counts ${p.chains.length} chains, and a wallet on two of them is a stronger record than twice the size on one. Cost: ${fees2.words}. Time: about 20 minutes.`,
    );
  } else {
    steps.push(
      pick(slug, 'watch', [
        `Watch ${name}'s own announcements and points page monthly, and claim only from a link the protocol itself publishes; never pay a fee to claim anything. Cost: nothing to check. Time: about 5 minutes a month.`,
        `Once a month, open ${name}'s own site and check for a points or rewards page; if one appears, register the same wallet there and nowhere else. Cost: nothing. Time: about 5 minutes a month.`,
      ]),
    );
  }
  steps.push(
    pick(slug, 'exit', [
      `When you wind down, withdraw through ${name}'s own app in one transaction and record the wallet, dates and hashes in your farm log, so the whole position can be shown or repeated. Cost: ${fees.words}. Time: about 15 minutes.`,
      `To exit, unwind in the reverse order you entered, deepest position first, and keep the log of every step; a clean exit keeps the wallet reusable for the next launch. Cost: ${fees.words} a transaction. Time: about 20 minutes.`,
    ]),
  );
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 596)}...` : s));
}

// ---------------------------------------------------------------- the board

/** One row of board.json: a ranked pre-token protocol with its value's working and its farm plan. */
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
    category_multiple: number;
    category_peers: number;
    momentum_multiplier: number;
    longevity_multiplier: number;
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
  implied_value_usd: number;
  multiple: number;
  peers: number;
  momentum: number;
  longevity: number;
}

/** Everything the dashboard renders: the board, the live set, the calibration and the model. */
export interface ScopeData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  constants: ScopeConstants;
  global_multiple: number;
  stand_in_age_days: number;
  multiples: CategoryMultiple[];
  counts: { protocols: number; watchlist: number; board: number; early: number; live: number };
  rows: ScopeRow[];
  live: LiveRow[];
}

/** The board: every watchlist slug, plus every rankable pre-token protocol, strongest value first. */
export function buildBoard(snapshot: Snapshot, calib: Calibration, standInAge: number): BoardRow[] {
  const onWatchlist = new Set(snapshot.watchlist);
  const chosen = snapshot.protocols.filter((p) => onWatchlist.has(p.slug) || isRankable(p));
  const scored = chosen.map((p) => ({ p, s: impliedValue(p, snapshot.as_of, calib, standInAge) }));
  scored.sort(
    (a, b) =>
      b.s.implied - a.s.implied ||
      b.p.tvl_usd - a.p.tvl_usd ||
      (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );
  return scored.map(({ p, s }, i) => ({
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
      category_multiple: s.multiple,
      category_peers: s.category_peers,
      momentum_multiplier: round4(s.momentum),
      longevity_multiplier: round4(s.longevity),
    },
    farm_steps: farmSteps(p, s.age),
  }));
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

/** Build the board and the dashboard's data from one snapshot, calibrating first. */
export function buildScope(snapshot: Snapshot): { board: BoardRow[]; data: ScopeData } {
  const calib = calibrate(snapshot);
  const standInAge = medianPreTokenAge(snapshot);
  const board = buildBoard(snapshot, calib, standInAge);
  const live = liveRows(snapshot);
  const data: ScopeData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    constants: SCOPE,
    global_multiple: calib.global_multiple,
    stand_in_age_days: standInAge,
    multiples: calib.categories,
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
      implied_value_usd: r.implied_value_usd,
      multiple: r.model.category_multiple,
      peers: r.model.category_peers,
      momentum: r.model.momentum_multiplier,
      longevity: r.model.longevity_multiplier,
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
