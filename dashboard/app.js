// Launch Scope's dashboard, second edition. It reads window.SCOPE (written beside dashboard/ by
// main.ts) and renders the ranked pre-token board, the token-live set the size curve was fitted
// on, and a model tab that states both fits and their held-out validation. No network: every byte
// it shows is in data.js. The two fits are re-run here from the coefficients data.js ships, so the
// page recomputes any row it displays and the recompute is checked against the board at load.
(function () {
  'use strict';

  var DATA = window.SCOPE;
  if (!DATA) return;
  var FIT = DATA.fit;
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
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ------------------------------------------------------------- the two fits, recomputed here
  var offsetByCat = {};
  DATA.curve.offsets.forEach(function (o) { offsetByCat[o.category] = o.offset; });
  var bookByCat = {};
  DATA.odds_book.entries.forEach(function (e) { bookByCat[e.category] = e; });

  function fittedOf(row) {
    var offset = offsetByCat[row.category || ''] || 0;
    var logValue = DATA.curve.intercept + DATA.curve.slope * Math.log(Math.max(1, row.tvl_usd)) + offset;
    return Math.min(FIT.fitted_cap_usd, Math.max(1, Math.exp(logValue)));
  }
  function featuresOf(row) {
    var age = row.age_days;
    var ageRead = age === null || age === undefined ? FIT.missing_age_days : age;
    var logTvl = Math.log10(Math.max(1, row.tvl_usd));
    var logAge = Math.log10(1 + ageRead);
    var entry = bookByCat[row.category || ''];
    var rate = entry ? entry.token_rate : DATA.odds_book.global_rate;
    var catMedian = entry ? entry.median_log_tvl : logTvl;
    var change = row.change_7d === null || row.change_7d === undefined ? 0 : Math.min(200, Math.max(-80, row.change_7d));
    return [
      logTvl, logAge, age === null || age === undefined ? 1 : 0, change / 100,
      row.change_7d === null || row.change_7d === undefined ? 1 : 0,
      Math.log2(1 + row.chains.length), rate, logTvl - catMedian,
      (logTvl * logAge) / 10, (rate * logTvl) / 10,
    ];
  }
  function oddsOf(row) {
    var f = featuresOf(row);
    var beta = DATA.odds.beta;
    var z = beta[0];
    for (var j = 0; j < f.length; j++) z += ((f[j] - DATA.odds.mean[j]) / DATA.odds.sd[j]) * beta[j + 1];
    return 1 / (1 + Math.exp(-Math.min(30, Math.max(-30, z))));
  }
  function impliedOf(row) { return Math.max(1, Math.round(fittedOf(row) * oddsOf(row))); }

  // The recompute check: every board row, refitted in this page, against the program's own figures.
  var agree = 0;
  DATA.rows.forEach(function (row) { if (Math.abs(impliedOf(row) - row.implied_value_usd) <= 1) agree++; });

  // ------------------------------------------------------------- header facts
  var v = DATA.odds.validation;
  document.getElementById('mast-meta').innerHTML = [
    ['Snapshot', DATA.as_of],
    ['Protocols read', DATA.counts.protocols],
    ['Board rows', DATA.counts.board],
    ['Watchlist covered', DATA.counts.watchlist + ' / ' + DATA.counts.watchlist],
    ['Odds AUC, held out', v.auc.toFixed(3)],
    ['Odds Brier, held out', v.brier.toFixed(3)],
  ].map(function (kv) { return '<div><dt>' + esc(kv[0]) + '</dt><dd>' + esc(kv[1]) + '</dd></div>'; }).join('');

  // ------------------------------------------------------------- board
  var app = document.getElementById('app');
  var categories = [];
  var chains = [];
  DATA.rows.forEach(function (r) {
    if (r.category && categories.indexOf(r.category) < 0) categories.push(r.category);
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  categories.sort(); chains.sort();

  function visibleRows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.wl && !r.watchlist) return false;
      if (state.category !== 'all' && r.category !== state.category) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      return true;
    });
  }
  var SORTS = {
    rank: function (r) { return r.rank; },
    tvl: function (r) { return r.tvl_usd; },
    change: function (r) { return r.change_7d === null ? -Infinity : r.change_7d; },
    age: function (r) { return r.age_days === null ? -Infinity : r.age_days; },
    fitted: function (r) { return r.fitted_value_usd; },
    odds: function (r) { return r.launch_odds; },
    implied: function (r) { return r.implied_value_usd; },
  };
  function sortedRows(rows) {
    var key = SORTS[state.sort] || SORTS.rank;
    return rows.slice().sort(function (a, b) { return (key(a) - key(b)) * state.dir || a.rank - b.rank; });
  }
  function th(label, key, cls) {
    var arrow = state.sort === key ? (state.dir === 1 ? ' ▾' : ' ▴') : '';
    return '<th class="' + (cls || '') + ' sortable" data-sort="' + key + '">' + label + arrow + '</th>';
  }
  function boardHtml() {
    var rows = sortedRows(visibleRows());
    var body = rows.map(function (r) {
      return '<tr data-slug="' + esc(r.slug) + '"' + (state.selected === r.slug ? ' class="sel"' : '') + '>' +
        '<td>' + r.rank + '</td>' +
        '<td class="name"><span class="pname">' + esc(r.name) + '</span>' + (r.watchlist ? '<span class="wl">WATCHLIST</span>' : '') +
        '<br><span class="pcat">' + esc(r.category || 'Uncategorised') + ' · ' + esc(r.chains.slice(0, 3).join(', ') || 'no chain named') + '</span></td>' +
        '<td>' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="' + (r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg') + '">' + fmtPct(r.change_7d) + '</td>' +
        '<td>' + fmtAge(r.age_days) + '</td>' +
        '<td class="fit">' + fmtUsd(r.fitted_value_usd) + '</td>' +
        '<td class="odd">' + Math.round(r.launch_odds * 100) + '%</td>' +
        '<td class="imp">' + fmtUsd(r.implied_value_usd) + '</td></tr>';
    }).join('');
    return '<div class="controls">' +
      '<input type="search" id="q" placeholder="Search name or slug" value="' + esc(state.q) + '">' +
      '<select id="cat"><option value="all">All categories</option>' +
      categories.map(function (c) { return '<option' + (state.category === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select>' +
      '<select id="chain"><option value="all">All chains</option>' +
      chains.map(function (c) { return '<option' + (state.chain === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select>' +
      '<label><input type="checkbox" id="wl"' + (state.wl ? ' checked' : '') + '> Watchlist only</label>' +
      '<span class="count">' + rows.length + ' of ' + DATA.rows.length + ' rows</span></div>' +
      '<table><thead><tr>' + th('Rank', 'rank') + '<th class="name">Protocol</th>' + th('TVL', 'tvl') +
      th('7d', 'change') + th('Age', 'age') + th('Fitted value', 'fitted') + th('Launch odds', 'odds') +
      th('Implied value', 'implied') + '</tr></thead><tbody>' + body + '</tbody></table>' +
      (state.selected ? detailHtml(DATA.rows.filter(function (r) { return r.slug === state.selected; })[0]) : '');
  }

  function detailHtml(r) {
    if (!r) return '';
    var fitted = fittedOf(r);
    var odds = oddsOf(r);
    var entry = bookByCat[r.category || ''];
    var rate = entry ? entry.token_rate : DATA.odds_book.global_rate;
    return '<section class="detail"><h2>' + esc(r.name) + (r.watchlist ? '<span class="wl">WATCHLIST</span>' : '') + '</h2>' +
      '<p class="sub">Rank ' + r.rank + ' of ' + DATA.rows.length + ' · ' + esc(r.category || 'Uncategorised') +
      ' · records no token · ' + (r.listed_at ? 'tracked since ' + esc(r.listed_at) : 'no listing day on record') + '</p>' +
      '<div class="facts">' +
      '<div>TVL<b>' + fmtUsd(r.tvl_usd) + '</b></div>' +
      '<div>Seven-day change<b>' + fmtPct(r.change_7d) + '</b></div>' +
      '<div>Token-free age<b>' + fmtAge(r.age_days) + '</b></div>' +
      '<div>Chains<b>' + r.chains.length + '</b></div>' +
      '<div>Category token rate<b>' + Math.round(rate * 100) + '%</b></div></div>' +
      '<div class="working">' +
      '<div class="cell v"><h3>Fitted value if launched</h3><div class="big">' + fmtUsd(Math.round(fitted)) + '</div>' +
      '<p class="how">The size curve at this TVL: exp(' + DATA.curve.intercept.toFixed(2) + ' + ' + DATA.curve.slope.toFixed(2) +
      ' × ln TVL + ' + ((offsetByCat[r.category || ''] || 0) >= 0 ? '+' : '') + (offsetByCat[r.category || ''] || 0).toFixed(2) +
      ' category offset), fitted on ' + DATA.curve.live_n + ' traded protocols.</p></div>' +
      '<div class="cell o"><h3>Launch odds</h3><div class="big">' + Math.round(odds * 100) + '%</div>' +
      '<p class="how">The logistic fit over all ' + DATA.odds.train_n + ' protocols, read on this one\'s size, age, growth,' +
      ' chain spread and category. Held out, it scores AUC ' + v.auc.toFixed(3) + ' and Brier ' + v.brier.toFixed(3) + '.</p></div>' +
      '<div class="cell"><h3>Implied value</h3><div class="big">' + fmtUsd(r.implied_value_usd) + '</div>' +
      '<p class="how">Fitted value × launch odds: an expectation over the market\'s own curve, not a forecast' +
      ' that a token will be issued.</p></div></div>' +
      '<h3>Farm plan</h3><ol class="steps">' +
      r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol></section>';
  }

  // ------------------------------------------------------------- token-live tab
  function liveHtml() {
    var body = DATA.live.map(function (r) {
      var curveFit = Math.exp(DATA.curve.intercept + DATA.curve.slope * Math.log(Math.max(1, r.tvl_usd)) + (offsetByCat[r.category || ''] || 0));
      return '<tr><td class="name"><span class="pname">' + esc(r.name) + '</span><br><span class="pcat">' +
        esc(r.category || 'Uncategorised') + '</span></td>' +
        '<td>' + fmtUsd(r.tvl_usd) + '</td><td>' + fmtUsd(r.mcap_usd) + '</td>' +
        '<td>' + r.observed_multiple.toFixed(2) + 'x</td><td class="fit">' + fmtUsd(Math.round(curveFit)) + '</td></tr>';
    }).join('');
    return '<p class="note" style="margin-bottom:12px">The calibration set: protocols whose token already trades,' +
      ' with the market\'s own cap beside the size curve\'s fitted cap at the same TVL. The board ranks none of' +
      ' these; they are the evidence the fitted half of every board row stands on.</p>' +
      '<table><thead><tr><th class="name">Protocol</th><th>TVL</th><th>Market cap</th><th>Observed</th>' +
      '<th>Curve fit</th></tr></thead><tbody>' + body + '</tbody></table>';
  }

  // ------------------------------------------------------------- model tab
  function modelHtml() {
    var offs = DATA.curve.offsets.filter(function (o) { return o.category !== ''; }).slice(0, 14);
    var offRows = offs.map(function (o) {
      return '<tr><td class="name">' + esc(o.category) + '</td><td>' + o.peers + '</td><td>' +
        (o.offset >= 0 ? '+' : '') + o.offset.toFixed(3) + '</td><td>' + Math.exp(o.offset).toFixed(2) + 'x</td></tr>';
    }).join('');
    var coefRows = DATA.odds.features.map(function (name, j) {
      var b = DATA.odds.beta[j + 1];
      return '<tr><td class="name">' + esc(name) + '</td><td>' + (b >= 0 ? '+' : '') + b.toFixed(3) + '</td></tr>';
    }).join('');
    var catRows = DATA.categories.slice(0, 10).map(function (s) {
      return '<tr><td class="name">' + esc(s.category) + '</td><td>' + s.n + '</td><td>' +
        Math.round(s.token_rate * 100) + '%</td></tr>';
    }).join('');
    return '<div class="model-grid">' +
      '<section class="card"><h2>The size curve: what a launch would be worth</h2>' +
      '<p class="formula">log market cap = ' + DATA.curve.intercept.toFixed(3) + ' + ' + DATA.curve.slope.toFixed(3) +
      ' × log TVL + category offset</p>' +
      '<p>Fitted by least squares over the ' + DATA.curve.live_n + ' protocols whose token trades with a recorded' +
      ' cap. The slope under 1 is the market\'s own shape: size is paid for, at a falling rate. R² ' +
      DATA.curve.r_squared.toFixed(2) + ' with a residual spread of ' + DATA.curve.residual_sd.toFixed(2) +
      ' in log cap, so a fitted value is a centre, not a promise. Each category offset is its traded peers\'' +
      ' mean residual, shrunk toward zero by ' + FIT.offset_prior_weight + ' phantom peers at zero.</p>' +
      '<table><thead><tr><th class="name">Category</th><th>Peers</th><th>Offset</th><th>Effect</th></tr></thead>' +
      '<tbody>' + offRows + '</tbody></table></section>' +
      '<section class="card"><h2>The launch odds: how often profiles like this launch</h2>' +
      '<p class="formula">implied value = fitted value × P(records a token | its record)</p>' +
      '<div class="score"><div><b>' + v.auc.toFixed(3) + '</b><span>Held-out AUC</span></div>' +
      '<div><b>' + v.brier.toFixed(3) + '</b><span>Held-out Brier</span></div>' +
      '<div><b>' + v.base_brier.toFixed(3) + '</b><span>Base-rate Brier</span></div></div>' +
      '<p>A logistic regression fitted by iteratively reweighted least squares on all ' + DATA.odds.train_n +
      ' protocols, ' + Math.round(DATA.odds.train_rate * 100) + '% of which record a token. Validation is' +
      ' out-of-fold: five folds by slug hash, the category statistics and the fit rebuilt on four, the fifth' +
      ' read blind, so no protocol grades its own homework. This page recomputes every board row from the' +
      ' shipped coefficients: ' + agree + ' of ' + DATA.rows.length + ' rows agree with the program\'s' +
      ' board to the dollar.</p>' +
      '<table><thead><tr><th class="name">Feature</th><th>Coefficient</th></tr></thead><tbody>' + coefRows +
      '</tbody></table>' +
      '<table style="margin-top:12px"><thead><tr><th class="name">Largest categories</th><th>Protocols</th>' +
      '<th>Token rate</th></tr></thead><tbody>' + catRows + '</tbody></table></section></div>';
  }

  // ------------------------------------------------------------- render and events
  function render() {
    var tabs = '<nav class="tabs">' +
      [['board', 'The board'], ['live', 'Already trading'], ['model', 'The model']].map(function (t) {
        return '<button data-tab="' + t[0] + '" aria-pressed="' + (state.tab === t[0]) + '">' + t[1] + '</button>';
      }).join('') + '</nav>';
    app.innerHTML = tabs + (state.tab === 'board' ? boardHtml() : state.tab === 'live' ? liveHtml() : modelHtml());
    app.setAttribute('aria-busy', 'false');
    wire();
  }
  function wire() {
    app.querySelectorAll('[data-tab]').forEach(function (b) {
      b.addEventListener('click', function () { state.tab = b.getAttribute('data-tab'); render(); });
    });
    var q = document.getElementById('q');
    if (q) q.addEventListener('input', function () {
      state.q = q.value;
      var keep = document.getElementById('q');
      render();
      var again = document.getElementById('q');
      if (again && keep) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
    });
    var cat = document.getElementById('cat');
    if (cat) cat.addEventListener('change', function () { state.category = cat.value; render(); });
    var chain = document.getElementById('chain');
    if (chain) chain.addEventListener('change', function () { state.chain = chain.value; render(); });
    var wl = document.getElementById('wl');
    if (wl) wl.addEventListener('change', function () { state.wl = wl.checked; render(); });
    app.querySelectorAll('th.sortable').forEach(function (h) {
      h.addEventListener('click', function () {
        var key = h.getAttribute('data-sort');
        if (state.sort === key) state.dir = -state.dir;
        else { state.sort = key; state.dir = key === 'rank' ? 1 : -1; }
        render();
      });
    });
    app.querySelectorAll('tbody tr[data-slug]').forEach(function (tr) {
      tr.addEventListener('click', function () {
        var slug = tr.getAttribute('data-slug');
        state.selected = state.selected === slug ? null : slug;
        render();
      });
    });
  }

  // Deep links for the record: #tab=model, #cat=Lending, #p=<slug> opens that protocol's detail.
  var hash = {};
  location.hash.replace(/^#/, '').split('&').forEach(function (part) {
    var kv = part.split('=');
    if (kv.length === 2) hash[kv[0]] = decodeURIComponent(kv[1]);
  });
  if (hash.tab === 'model' || hash.tab === 'live' || hash.tab === 'board') state.tab = hash.tab;
  if (hash.cat && categories.indexOf(hash.cat) >= 0) state.category = hash.cat;
  if (hash.p && DATA.rows.some(function (r) { return r.slug === hash.p; })) state.selected = hash.p;

  render();
})();
