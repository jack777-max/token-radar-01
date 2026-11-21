// Launch Scope's dashboard. It reads window.SCOPE (written beside dashboard/ by main.ts) and renders
// the ranked pre-token board, the token-live set the model calibrated from, a filterable and sortable
// table, and an inspector with each protocol's value working and farm plan. No network: every byte it
// shows is in data.js, and the model below is the same arithmetic lib/model.ts runs, so the page can
// recompute any row it displays and the two agree.
(function () {
  'use strict';

  var DATA = window.SCOPE;
  if (!DATA) return;
  var C = DATA.constants;
  var state = { q: '', category: 'all', chain: 'all', wl: false, tab: 'board', sort: 'rank', dir: 1, selected: null };

  // ------------------------------------------------------------- formatting
  var usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd0.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'no listing day';
    if (days >= 730) return (days / 365.25).toFixed(1) + ' yrs';
    if (days >= 60) return Math.round(days / 30.44) + ' mo';
    return days + ' d';
  }
  function fmtMult(n) { return n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '.0') + 'x'; }

  // ------------------------------------------------------------- the model, recomputed in the page
  var multByCategory = {};
  DATA.multiples.forEach(function (m) { multByCategory[m.category] = m; });
  function multipleFor(row) {
    if (row.category !== null && row.category !== undefined && multByCategory[row.category]) return multByCategory[row.category];
    return { category: row.category || '', peers: 0, multiple: DATA.global_multiple };
  }
  function momentumOf(change7d) {
    var g = Math.min(C.growth_cap, Math.max(C.growth_floor, change7d === null || change7d === undefined ? 0 : change7d));
    return 1 + C.momentum_weight * (g / 100) / (1 + Math.abs(g) / C.momentum_scale);
  }
  var LOG_AGE_NORM = Math.log(8);
  function longevityOf(age) {
    var t = Math.min(1, Math.max(0, Math.log(1 + Math.max(0, age) / 365) / LOG_AGE_NORM));
    return C.age_base + C.age_span * t;
  }
  function impliedOf(row) {
    var mult = multipleFor(row).multiple;
    var age = row.age_days === null || row.age_days === undefined ? DATA.stand_in_age_days : row.age_days;
    return Math.max(1, Math.round(row.tvl_usd * mult * momentumOf(row.change_7d) * longevityOf(age)));
  }

  // ------------------------------------------------------------- farm plans, the program's derivation
  function slugHash(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function pick(slug, salt, variants) { return variants[slugHash(slug + ':' + salt) % variants.length]; }
  function chainFees(chain) {
    var c = chain.toLowerCase();
    if (c === 'ethereum') return { words: 'about $16 in gas at ordinary fees', usd: 16 };
    if (c === 'solana') return { words: 'under $0.50 in fees', usd: 1 };
    if (c.indexOf('bitcoin') >= 0 || c.indexOf('babylon') >= 0 || c === 'core') return { words: 'about $4 in network fees', usd: 4 };
    if (c.indexOf('binance') >= 0 || c.indexOf('bnb') >= 0) return { words: 'about $0.80 in gas', usd: 1 };
    if (/(arbitrum|base|optimism|linea|scroll|zksync|mantle|blast|mode|taiko|metis|boba|polygon|avalanche|fantom|gnosis|celo|moonbeam|aurora|fraxtal|sonic)/.test(c)) return { words: 'about $1.50 in gas', usd: 2 };
    return { words: 'about $3 in gas', usd: 3 };
  }
  function capitalFor(tvl) {
    if (tvl >= 1e9) return 500;
    if (tvl >= 2.5e8) return 250;
    if (tvl >= 5e7) return 150;
    if (tvl >= 1.5e7) return 100;
    return 60;
  }
  function holdWeeksFor(age) {
    if (age === null || age === undefined) return 6;
    if (age < 365) return 8;
    if (age < 1095) return 6;
    return 4;
  }
  function archetypeOf(category) {
    var c = (category || '').toLowerCase();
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
  var CORE = {
    lend: {
      act: function (n, ch, cap) { return 'Supply $' + cap + ' of USDC as collateral in ' + n + ' on ' + ch + '; a supplied balance is the position every lending launch in this category has counted first.'; },
      deepen: function (n, ch, cap) { return 'Borrow about $' + Math.round(cap / 3) + ' against that collateral and supply it back once, then leave both legs untouched; one loop is depth, five loops is a liquidation story.'; },
      cadence: 'one fresh supply or repay a week',
    },
    dex: {
      act: function (n, ch, cap) { return 'Add $' + cap + ' of liquidity to ' + n + "'s busiest stable or blue-chip pool on " + ch + ', in range if the pool is concentrated, and leave the position open.'; },
      deepen: function (n, ch, cap) { return 'Route two ordinary swaps a week through ' + n + ' itself rather than an aggregator, about $' + Math.round(cap / 4) + ' each, so the wallet reads as a trader and not only a pool.'; },
      cadence: 'two swaps and one liquidity check a week',
    },
    bridge: {
      act: function (n, ch, cap) { return 'Bridge $' + cap + ' of USDC from Ethereum to ' + ch + ' through ' + n + ', then hold the bridged balance in the destination wallet instead of sending it straight back.'; },
      deepen: function (n, ch, cap) { return 'Use the bridged funds once on the far side, a swap or a deposit of about $' + Math.round(cap / 2) + ', so the trip ends in activity and not in a round trip.'; },
      cadence: 'one crossing a fortnight, in either direction',
    },
    stake: {
      act: function (n, ch, cap) { return 'Stake $' + cap + ' worth of ' + ch + "'s staking asset through " + n + ' and keep the receipt token in the same wallet; unstaking early erases the record the position builds.'; },
      deepen: function (n, ch, cap) { return 'Put the receipt token to one conservative use ' + n + ' itself offers, a vault or a collateral slot of about $' + Math.round(cap / 2) + ', and no further.'; },
      cadence: 'one claim or restake a fortnight',
    },
    vault: {
      act: function (n, ch, cap) { return 'Deposit $' + cap + ' of USDC into a ' + n + ' vault on ' + ch + ' and hold the vault shares; in this category the share balance over time is the record that matters.'; },
      deepen: function (n, ch, cap) { return 'Add a second, smaller deposit of about $' + Math.round(cap / 3) + ' a month later, so the history shows two separate decisions and not one lucky timestamp.'; },
      cadence: 'one deposit or share check a fortnight',
    },
    deriv: {
      act: function (n, ch, cap) { return 'Deposit $' + cap + ' of USDC as margin on ' + n + ' and open one small hedged position, a long and a short of about $' + Math.round(cap / 4) + ' each, so the account trades without betting.'; },
      deepen: function (n, ch, cap) { return 'Close and reopen the hedge once a week at the same size; volume at a steady size is the pattern this category\'s launches have rewarded, not one large trade.'; },
      cadence: 'one hedge roll a week',
    },
    stable: {
      act: function (n, ch, cap) { return 'Mint or deposit $' + cap + ' of the stable asset ' + n + ' issues on ' + ch + ' and hold it in the farming wallet; holding the asset itself is the position here.'; },
      deepen: function (n, ch, cap) { return 'Lend about $' + Math.round(cap / 2) + ' of that stable asset in the money market ' + n + ' points to, so the balance works in two places the protocol can see.'; },
      cadence: 'one mint, lend or redeem action a fortnight',
    },
    rwa: {
      act: function (n, ch, cap) { return 'Mint $' + cap + ' of ' + n + "'s yield-bearing asset on " + ch + ' and hold it past one full yield cycle; this category pays patience, not transactions.'; },
      deepen: function (n, ch, cap) { return 'Hold through a second cycle and claim the yield from ' + n + "'s own page when it lands, about $" + Math.round(cap / 5) + ' of extra gas across both cycles.'; },
      cadence: 'one claim or top-up a month',
    },
    predict: {
      act: function (n, ch, cap) { return 'Fund $' + cap + ' on ' + n + ' and take one position in a liquid market you actually have a view on; settled positions are the history that counts.'; },
      deepen: function (n, ch, cap) { return 'Settle or roll that position when its market closes and take the next one at the same size, about $' + Math.round(cap / 2) + ' a market.'; },
      cadence: 'one position a week',
    },
    chain: {
      act: function (n, ch, cap) { return 'Bridge $' + cap + ' of USDC onto ' + ch + ' and make it the wallet you actually use there: swaps, one deposit, ordinary transfers, all from the same address.'; },
      deepen: function (n, ch, cap) { return 'Run one transaction on ' + ch + ' every few days for a month, about $' + Math.round(cap / 10) + ' of fees in all, so the address has a history and not a cameo.'; },
      cadence: 'two or three ordinary transactions a week',
    },
    generic: {
      act: function (n, ch, cap) { return 'Deposit $' + cap + ' of USDC into ' + n + ' on ' + ch + ' through its own app and keep the position open; use the product the way its own page leads you to.'; },
      deepen: function (n, ch, cap) { return 'Repeat the core action once at about $' + Math.round(cap / 2) + ' a few weeks later, so the record shows returning use and not a single visit.'; },
      cadence: 'one qualifying action a week',
    },
  };
  function farmSteps(p) {
    var slug = p.slug, name = p.name;
    var chain = p.chains && p.chains.length > 0 ? p.chains[0] : 'its main chain';
    var fees = chainFees(chain);
    var cap = capitalFor(p.tvl_usd);
    var age = p.age_days === undefined ? null : p.age_days;
    var weeks = holdWeeksFor(age);
    var core = CORE[archetypeOf(p.category)];
    var steps = [];
    steps.push(pick(slug, 'setup', [
      'Start with a fresh wallet used for nothing else, fund it on ' + chain + ' with $' + cap + ' in USDC plus ' + fees.words + ' of headroom, and keep its seed phrase on paper. Cost: ' + fees.words + ' to fund. Time: about 15 minutes.',
      'Use one dedicated wallet for ' + name + ': send it $' + cap + ' in USDC and a little of ' + chain + "'s gas token before you touch the app. Cost: " + fees.words + '. Time: about 15 minutes, once.',
      'Open a clean wallet, write its seed phrase down offline, and load it on ' + chain + ' with the $' + cap + ' this plan works with. Cost: ' + fees.words + ' for the funding transaction. Time: about 10 minutes.',
    ]));
    steps.push(core.act(name, chain, cap) + ' Cost: the $' + cap + ' position plus ' + fees.words + '. Time: about 20 minutes to set up.');
    steps.push(core.deepen(name, chain, cap) + ' Cost: ' + fees.words + ' a time. Time: about 10 minutes.');
    steps.push(pick(slug, 'cadence', [
      'Keep a rhythm of ' + core.cadence + ' for ' + weeks + ' weeks; a steady pattern across snapshots is what separates a farmer from a drive-by. Cost: ' + fees.words + ' an action. Time: about 10 minutes a session.',
      'For ' + weeks + ' weeks, come back for ' + core.cadence + '; write each visit in a log with its date and transaction. Cost: ' + fees.words + ' an action. Time: about 10 minutes a session.',
    ]));
    steps.push(pick(slug, 'hold', [
      'Hold the position for at least ' + weeks + ' weeks before you judge it; ' + name + ' has run ' + (age === null ? 'with no listing day on record' : 'about ' + Math.round(age / 30.4) + ' months') + ' with no token recorded, so its snapshots are the long kind. Cost: the $' + cap + ' stays in the position. Time: ' + weeks + ' weeks.',
      'Leave the $' + cap + ' in place for ' + weeks + ' weeks at a minimum; withdrawing inside the first snapshot window is the one mistake this plan cannot undo. Cost: nothing but patience. Time: ' + weeks + ' weeks.',
    ]));
    if (p.chains && p.chains.length >= 2) {
      var second = p.chains[1];
      var fees2 = chainFees(second);
      steps.push('Repeat the core action once on ' + second + ' at half size, about $' + Math.round(cap / 2) + ': ' + name + ' counts ' + p.chains.length + ' chains, and a wallet on two of them is a stronger record than twice the size on one. Cost: ' + fees2.words + '. Time: about 20 minutes.');
    } else {
      steps.push(pick(slug, 'watch', [
        'Watch ' + name + "'s own announcements and points page monthly, and claim only from a link the protocol itself publishes; never pay a fee to claim anything. Cost: nothing to check. Time: about 5 minutes a month.",
        'Once a month, open ' + name + "'s own site and check for a points or rewards page; if one appears, register the same wallet there and nowhere else. Cost: nothing. Time: about 5 minutes a month.",
      ]));
    }
    steps.push(pick(slug, 'exit', [
      'When you wind down, withdraw through ' + name + "'s own app in one transaction and record the wallet, dates and hashes in your farm log, so the whole position can be shown or repeated. Cost: " + fees.words + '. Time: about 15 minutes.',
      'To exit, unwind in the reverse order you entered, deepest position first, and keep the log of every step; a clean exit keeps the wallet reusable for the next launch. Cost: ' + fees.words + ' a transaction. Time: about 20 minutes.',
    ]));
    return steps.map(function (s) { return s.length > 600 ? s.slice(0, 596) + '...' : s; });
  }

  // ------------------------------------------------------------- dom helpers
  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'class') node.className = attrs[k];
      else if (k === 'text') node.textContent = attrs[k];
      else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
    });
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  // ------------------------------------------------------------- state and hash
  function readHash() {
    var params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    if (params.get('q')) state.q = params.get('q');
    if (params.get('category')) state.category = params.get('category');
    if (params.get('chain')) state.chain = params.get('chain');
    if (params.get('tab')) state.tab = params.get('tab');
    if (params.get('p')) { state.selected = params.get('p'); state.fromHashP = true; }
    if (params.get('wl')) state.wl = params.get('wl') === '1';
  }
  function writeHash() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('category', state.category);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.tab !== 'board') params.set('tab', state.tab);
    if (state.wl) params.set('wl', '1');
    if (state.selected) params.set('p', state.selected);
    history.replaceState(null, '', '#' + params.toString());
  }

  var boardBySlug = {};
  DATA.rows.forEach(function (r) { boardBySlug[r.slug] = r; });
  var liveBySlug = {};
  DATA.live.forEach(function (r) { liveBySlug[r.slug] = r; });

  function filteredRows() {
    var rows = state.tab === 'board' ? DATA.rows : DATA.live;
    var out = rows.filter(function (r) {
      if (state.category !== 'all' && (r.category || '') !== state.category) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
      if (state.wl && !r.watchlist) return false;
      if (state.q) {
        var q = state.q.toLowerCase();
        if (r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      }
      return true;
    });
    var key = state.sort;
    var dir = state.dir;
    var val = function (r) {
      if (key === 'tvl') return r.tvl_usd;
      if (key === 'change') return r.change_7d === null || r.change_7d === undefined ? -1e9 : r.change_7d;
      if (key === 'age') return r.age_days === null || r.age_days === undefined ? -1 : r.age_days;
      if (key === 'multiple') return state.tab === 'board' ? r.multiple : r.observed_multiple;
      if (key === 'value') return state.tab === 'board' ? r.implied_value_usd : r.mcap_usd;
      return r.rank || 0;
    };
    out.sort(function (a, b) { return (val(a) - val(b)) * dir || (a.slug < b.slug ? -1 : 1); });
    return out;
  }

  // ------------------------------------------------------------- rendering
  var app = document.getElementById('app');
  var mastMeta = document.getElementById('mast-meta');
  [['Snapshot', DATA.as_of], ['Watchlist floor', fmtUsd(DATA.floor_usd)], ['Model', 'scope-1, calibrated'], ['Source', 'DefiLlama, sealed']].forEach(function (pair) {
    mastMeta.appendChild(el('div', null, el('dt', { text: pair[0] }), el('dd', { text: pair[1] })));
  });

  function statCard(value, label) { return el('div', { class: 'stat' }, el('b', { text: value }), el('span', { text: label })); }

  var refs = {};
  function build() {
    app.innerHTML = '';
    var stats = el('section', { class: 'stats' },
      statCard(String(DATA.counts.protocols), 'protocols in the snapshot'),
      statCard(String(DATA.counts.watchlist), 'on the house watchlist'),
      statCard(String(DATA.counts.board), 'pre-token protocols ranked'),
      statCard(String(DATA.counts.live), 'already trading, set aside'),
      statCard(fmtMult(DATA.global_multiple), 'market-wide mcap / TVL'));
    var toolbar = el('div', { class: 'toolbar' });
    var tabs = el('div', { class: 'tabs' });
    [['board', 'Pre-token board'], ['live', 'Already trading']].forEach(function (t) {
      var b = el('button', { text: t[1], 'aria-pressed': state.tab === t[0] ? 'true' : 'false', onclick: function () { state.tab = t[0]; state.sort = t[0] === 'board' ? 'rank' : 'value'; state.dir = t[0] === 'board' ? 1 : -1; state.selected = null; sync(); } });
      tabs.appendChild(b);
    });
    toolbar.appendChild(tabs);
    var search = el('input', { type: 'search', value: state.q, placeholder: 'Name or slug', 'aria-label': 'Search protocols' });
    search.addEventListener('input', function () { state.q = search.value; sync(false); });
    toolbar.appendChild(el('div', { class: 'field' }, el('label', { text: 'Search' }), search));
    var catSel = el('select', { 'aria-label': 'Category' });
    var cats = {};
    DATA.rows.concat(DATA.live).forEach(function (r) { if (r.category) cats[r.category] = true; });
    ['all'].concat(Object.keys(cats).sort()).forEach(function (c) {
      var o = el('option', { value: c, text: c === 'all' ? 'All categories' : c });
      if (state.category === c) o.setAttribute('selected', '');
      catSel.appendChild(o);
    });
    catSel.addEventListener('change', function () { state.category = catSel.value; sync(false); });
    toolbar.appendChild(el('div', { class: 'field' }, el('label', { text: 'Category' }), catSel));
    var chainSel = el('select', { 'aria-label': 'Chain' });
    var chains = {};
    DATA.rows.concat(DATA.live).forEach(function (r) { r.chains.forEach(function (c) { chains[c] = true; }); });
    ['all'].concat(Object.keys(chains).sort()).forEach(function (c) {
      var o = el('option', { value: c, text: c === 'all' ? 'All chains' : c });
      if (state.chain === c) o.setAttribute('selected', '');
      chainSel.appendChild(o);
    });
    chainSel.addEventListener('change', function () { state.chain = chainSel.value; sync(false); });
    toolbar.appendChild(el('div', { class: 'field' }, el('label', { text: 'Chain' }), chainSel));
    var wlBox = el('input', { type: 'checkbox' });
    if (state.wl) wlBox.setAttribute('checked', '');
    wlBox.addEventListener('change', function () { state.wl = wlBox.checked; sync(false); });
    toolbar.appendChild(el('label', { class: 'check' }, wlBox, 'Watchlist only'));
    refs.count = el('span', { class: 'count' });
    toolbar.appendChild(refs.count);
    var layout = el('div', { class: 'layout' });
    refs.tablePanel = el('section', { class: 'panel' });
    refs.inspector = el('aside', { class: 'panel inspector' });
    layout.appendChild(refs.tablePanel);
    layout.appendChild(refs.inspector);
    app.appendChild(stats);
    app.appendChild(toolbar);
    app.appendChild(layout);
    app.appendChild(modelSection());
    app.removeAttribute('aria-busy');
  }

  function sortHead(label, key) {
    var arrow = state.sort === key ? (state.dir === 1 ? ' \u25B2' : ' \u25BC') : '';
    return el('th', null, el('button', {
      text: label + arrow,
      onclick: function () {
        if (state.sort === key) state.dir = -state.dir;
        else { state.sort = key; state.dir = key === 'rank' ? 1 : -1; }
        sync(false);
      },
    }));
  }

  function renderTable() {
    var rows = filteredRows();
    refs.count.textContent = rows.length + (state.tab === 'board' ? ' ranked' : ' trading');
    refs.tablePanel.innerHTML = '';
    if (rows.length === 0) {
      refs.tablePanel.appendChild(el('div', { class: 'empty' },
        el('p', { text: 'No protocol matches this filter.' }),
        el('button', { class: 'button', text: 'Clear the filters', onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; state.wl = false; build(); sync(false); } })));
      return;
    }
    var table = el('table');
    var head = el('tr');
    if (state.tab === 'board') {
      head.appendChild(sortHead('#', 'rank'));
      head.appendChild(el('th', { text: 'Protocol' }));
      head.appendChild(sortHead('TVL', 'tvl'));
      head.appendChild(sortHead('7d', 'change'));
      head.appendChild(sortHead('Age', 'age'));
      head.appendChild(sortHead('Mult', 'multiple'));
      head.appendChild(sortHead('Implied value', 'value'));
    } else {
      head.appendChild(el('th', { text: 'Protocol' }));
      head.appendChild(el('th', { text: 'Category' }));
      head.appendChild(sortHead('TVL', 'tvl'));
      head.appendChild(sortHead('Market cap', 'value'));
      head.appendChild(sortHead('Observed', 'multiple'));
      head.appendChild(sortHead('7d', 'change'));
    }
    table.appendChild(el('thead', null, head));
    var body = el('tbody');
    var maxVal = rows.reduce(function (m, r) { return Math.max(m, state.tab === 'board' ? r.implied_value_usd : r.mcap_usd); }, 1);
    rows.forEach(function (r) {
      var tr = el('tr', { 'data-selected': state.selected === r.slug ? 'true' : 'false', onclick: function () { state.selected = r.slug; sync(false); } });
      if (state.tab === 'board') {
        tr.appendChild(el('td', { class: 'rank', text: String(r.rank) }));
        var nameCell = el('td', null, el('span', { class: 'pname' },
          el('span', null, el('b', { text: r.name }), r.watchlist ? el('span', { class: 'wl', text: 'WATCHLIST' }) : null),
          el('span', { class: 'sub', text: (r.category || 'Uncategorised') + ' · ' + (r.chains[0] || 'no chain') + (r.chains.length > 1 ? ' +' + (r.chains.length - 1) : '') })));
        tr.appendChild(nameCell);
        tr.appendChild(el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }));
        tr.appendChild(el('td', { class: 'num ' + (r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) }));
        tr.appendChild(el('td', { class: 'num', text: fmtAge(r.age_days) }));
        tr.appendChild(el('td', { class: 'num', text: fmtMult(r.multiple) }));
        var val = el('td', null,
          el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) }),
          el('span', { class: 'bar' }, el('i', { style: 'width:' + Math.max(2, Math.round((r.implied_value_usd / maxVal) * 100)) + '%' })));
        tr.appendChild(val);
      } else {
        tr.appendChild(el('td', null, el('span', { class: 'pname' }, el('b', { text: r.name }), el('span', { class: 'sub', text: r.slug }))));
        tr.appendChild(el('td', { text: r.category || 'Uncategorised' }));
        tr.appendChild(el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }));
        tr.appendChild(el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }));
        tr.appendChild(el('td', { class: 'num', text: fmtMult(r.observed_multiple) }));
        tr.appendChild(el('td', { class: 'num ' + (r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) }));
      }
      body.appendChild(tr);
    });
    table.appendChild(body);
    refs.tablePanel.appendChild(el('div', { class: 'table-wrap' }, table));
  }

  function fact(label, value) { return el('div', { class: 'fact' }, el('span', { text: label }), el('b', { text: value })); }
  function eqRow(label, value) { return el('div', null, el('span', { text: label }), el('b', { text: value })); }

  function renderInspector() {
    var box = refs.inspector;
    box.innerHTML = '';
    var slug = state.selected;
    var row = slug ? (state.tab === 'board' ? boardBySlug[slug] : liveBySlug[slug]) : null;
    if (!row) {
      var first = filteredRows()[0];
      if (first) { row = first; slug = first.slug; state.selected = slug; }
    }
    if (!row) { box.appendChild(el('div', { class: 'insp-in' }, el('p', { class: 'sub', text: 'Select a protocol to see its detail.' }))); return; }
    var inner = el('div', { class: 'insp-in' });
    if (state.tab === 'live' || !row.implied_value_usd) {
      inner.appendChild(el('p', { class: 'insp-kicker', text: 'ALREADY TRADING' }));
      inner.appendChild(el('h2', { text: row.name }));
      inner.appendChild(el('p', { class: 'insp-sub', text: (row.category || 'Uncategorised') + ' · ' + row.slug }));
      inner.appendChild(el('div', { class: 'chips' }, row.chains.map(function (c) { return el('span', { class: 'chip', text: c }); })));
      var lf = el('div', { class: 'facts' });
      lf.appendChild(fact('TVL', fmtUsd(row.tvl_usd)));
      lf.appendChild(fact('Market cap', fmtUsd(row.mcap_usd)));
      lf.appendChild(fact('Observed mcap / TVL', fmtMult(row.observed_multiple)));
      lf.appendChild(fact('TVL change, 7d', fmtPct(row.change_7d)));
      inner.appendChild(lf);
      var note = el('div', { class: 'eq' });
      note.appendChild(el('h3', { text: 'Why it is on this page' }));
      note.appendChild(el('p', { class: 'sub', text: 'Its token already trades, so it is never ranked: the market has priced it. It stands here because the radar\u2019s multiples are read off protocols like this one — its observed multiple is one of the prints its category\u2019s calibration is built from.' }));
      inner.appendChild(note);
      box.appendChild(inner);
      return;
    }
    var mult = multipleFor(row);
    inner.appendChild(el('p', { class: 'insp-kicker', text: 'RANK ' + row.rank + ' · PRE-TOKEN' + (row.watchlist ? ' · WATCHLIST' : '') }));
    inner.appendChild(el('h2', { text: row.name }));
    inner.appendChild(el('p', { class: 'insp-sub', text: (row.category || 'Uncategorised') + ' · ' + row.slug }));
    inner.appendChild(el('div', { class: 'chips' }, row.chains.map(function (c) { return el('span', { class: 'chip', text: c }); })));
    var facts = el('div', { class: 'facts' });
    facts.appendChild(fact('TVL', fmtUsd(row.tvl_usd)));
    facts.appendChild(fact('TVL change, 7d', fmtPct(row.change_7d)));
    facts.appendChild(fact('Token-free age', fmtAge(row.age_days)));
    facts.appendChild(fact('Tracking since', row.listed_at || 'not recorded'));
    inner.appendChild(facts);
    var eq = el('div', { class: 'eq' });
    eq.appendChild(el('h3', { text: 'The value, worked' }));
    eq.appendChild(eqRow('TVL', fmtUsd(row.tvl_usd)));
    eq.appendChild(eqRow('x category multiple (' + mult.peers + ' traded peers)', fmtMult(row.multiple)));
    eq.appendChild(eqRow('x momentum, 7d ' + fmtPct(row.change_7d), row.momentum.toFixed(3) + 'x'));
    eq.appendChild(eqRow('x longevity, token-free', row.longevity.toFixed(3) + 'x'));
    var total = eqRow('Implied value', fmtUsd(row.implied_value_usd));
    total.className = 'total';
    eq.appendChild(total);
    inner.appendChild(eq);
    var plan = el('div', { class: 'plan' });
    plan.appendChild(el('h3', { text: 'Farm plan' }));
    var ol = el('ol');
    farmSteps(row).forEach(function (s) { ol.appendChild(el('li', { text: s })); });
    plan.appendChild(ol);
    inner.appendChild(plan);
    box.appendChild(inner);
  }

  function modelSection() {
    var sec = el('section', { class: 'panel model-sec' });
    sec.appendChild(el('h2', { text: 'How the value is worked out' }));
    var cols = el('div', { class: 'cols' });
    var left = el('div');
    left.appendChild(el('p', { text: 'The starter question — what would this protocol\u2019s token be worth if its record stayed as it is — has no answer in the snapshot, so the model borrows one from the market. Every protocol whose token already trades prints a multiple, its market cap over its TVL. Within a category those prints are winsorised to [0.005, 4], their median is taken, and the median is shrunk toward the market-wide median (' + fmtMult(DATA.global_multiple) + ') by the number of prints, so a category with one wild print cannot mint a valuation and one with fifteen stands on its own.' }));
    left.appendChild(el('p', { text: 'A pre-token protocol is then priced as its category\u2019s traded peers are priced, adjusted twice. Momentum bends with the seven-day TVL change on a saturating curve, so a vertical week lifts value by at most about 43% instead of multiplying it. Longevity rises with the log of the days run with no token recorded, flattening near seven years: a long token-free record is evidence of a product used for itself. A protocol whose listing day is not recorded is scored at the board\u2019s median age, ' + DATA.stand_in_age_days + ' days. No name is ever read by the model.' }));
    left.appendChild(el('div', { class: 'formula', text: 'implied = TVL x category multiple x momentum(7d change) x longevity(token-free days)' }));
    left.appendChild(el('p', { text: 'The board ranks only protocols that record no token and are not a wrapped, staked or bridged product of one that trades — the watchlist\u2019s line, without its $50M floor — and covers all ' + DATA.counts.watchlist + ' watchlist protocols. The ' + DATA.counts.live + ' largest trading protocols stand in the Already trading view with the market\u2019s own figures, never mixed into the ranking.' }));
    cols.appendChild(left);
    var right = el('div');
    right.appendChild(el('p', { text: 'The calibration, category by category. Peers are the traded protocols the median was read from; the multiple shown is the shrunk one the board uses.' }));
    var mtable = el('table', { class: 'mult-table' });
    mtable.appendChild(el('thead', null, el('tr', null,
      el('th', { text: 'Category' }), el('th', { text: 'Peers' }), el('th', { text: 'Raw median' }), el('th', { text: 'Multiple used' }))));
    var mbody = el('tbody');
    DATA.multiples.forEach(function (m) {
      mbody.appendChild(el('tr', null,
        el('td', { text: m.category }),
        el('td', { class: 'num', text: String(m.peers) }),
        el('td', { class: 'num', text: fmtMult(m.raw_median) }),
        el('td', { class: 'num', text: fmtMult(m.multiple) })));
    });
    mtable.appendChild(mbody);
    right.appendChild(el('div', { class: 'mult-wrap' }, mtable));
    cols.appendChild(right);
    sec.appendChild(cols);
    return sec;
  }

  function sync(rebuild) {
    if (rebuild !== false) build();
    renderTable();
    renderInspector();
    writeHash();
  }

  readHash();
  if (state.selected && !boardBySlug[state.selected] && !liveBySlug[state.selected]) state.selected = null;
  build();
  sync(false);
  if (state.fromHashP) {
    var sel = document.querySelector('tr[data-selected="true"]');
    if (sel) sel.scrollIntoView({ block: 'center' });
  }

  // The page's own derivations, exposed so a reader (or a test) can check the page against the board.
  window.ScopeApp = { farmStepsFor: farmSteps, impliedOf: impliedOf, multipleFor: multipleFor };
})();
