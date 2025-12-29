const state = {
  vsCurrency: 'usd',
  perPage: 50,
  markets: [],
  watchlist: new Set(),
  drawerCoin: null,
  chart: null,
  chartRange: '1',
  resizedObserver: null,
  projections: new Map(),
  infoCache: new Map(),
  newsCache: new Map(),
  enriched: new Set(),
  cardObserver: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function formatCurrency(value, vsCurrency) {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: vsCurrency.toUpperCase() }).format(value);
  } catch {
    return `$${Number(value).toLocaleString()}`;
  }
}

function formatPercent(p) {
  const num = Number(p);
  if (!isFinite(num)) return '—';
  const sign = num >= 0 ? '+' : '';
  return `${sign}${num.toFixed(2)}%`;
}

async function fetchJSON(url, { retries = 3, backoffMs = 600 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { credentials: 'include' });
    if (res.ok) return res.json();
    // If rate limited or server error, wait and retry
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const wait = backoffMs * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    throw new Error(`HTTP ${res.status}`);
  }
}

// Lightweight rate limiter: run at most 2 tasks/sec
const limiter = (() => {
  const queue = [];
  let running = false;
  const intervalMs = 500; // 2/sec
  async function loop() {
    if (running) return;
    running = true;
    while (queue.length) {
      const task = queue.shift();
      try { await task(); } catch (e) {}
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    running = false;
  }
  return {
    schedule(task) { queue.push(task); loop(); },
    clear() { queue.length = 0; },
  };
})();

async function loadMarkets() {
  const url = `/api/markets?vs_currency=${encodeURIComponent(state.vsCurrency)}&per_page=${state.perPage}`;
  const data = await fetchJSON(url);
  state.markets = data;
  renderCards();
}

function renderCards() {
  const cards = $('#cards');
  cards.innerHTML = '';
  state.markets.forEach((coin) => {
    const el = document.createElement('div');
    el.className = 'cm-card';
    el.dataset.coinId = coin.id;
    el.innerHTML = `
      <div class="cm-card__header">
        <span class="cm-card__title">${coin.name} <span class="pill">${coin.symbol.toUpperCase()}</span></span>
        <button class="watch ${state.watchlist.has(coin.id) ? 'active' : ''}" aria-label="Toggle watch">${state.watchlist.has(coin.id) ? '★' : '☆'}</button>
      </div>
      <div class="cm-price">${formatCurrency(coin.current_price, state.vsCurrency)}</div>
      <div class="cm-sub">MCap: ${formatCurrency(coin.market_cap, state.vsCurrency)} · Vol: ${formatCurrency(coin.total_volume, state.vsCurrency)}</div>
      <div class="cm-sub">
        <span class="cm-chip ${coin.price_change_percentage_24h >= 0 ? 'cm-chip--up' : 'cm-chip--down'}">24h ${formatPercent(coin.price_change_percentage_24h)}</span>
        <span class="cm-chip ${coin.price_change_percentage_7d_in_currency >= 0 ? 'cm-chip--up' : 'cm-chip--down'}">7d ${formatPercent(coin.price_change_percentage_7d_in_currency)}</span>
      </div>
      <div class="cm-predictions" data-coin-id="${coin.id}">
        <div class="cm-prediction"><span class="pill">Proj A</span><span class="muted">Loading…</span></div>
        <div class="cm-prediction"><span class="pill">Proj B</span><span class="muted">Loading…</span></div>
        <div class="cm-prediction"><span class="pill">Proj C</span><span class="muted">Loading…</span></div>
      </div>
      <div class="cm-links" data-coin-id="${coin.id}"></div>
    `;
    el.addEventListener('click', (e) => {
      if (e.target.closest('button.watch')) return; // handled below
      openDrawer(coin);
    });
    el.querySelector('button.watch').addEventListener('click', async (e) => {
      e.stopPropagation();
      await toggleWatch(coin.id);
    });
    cards.appendChild(el);
  });
  setupCardObserver();
}

async function enrichCard(coin) {
  if (state.enriched.has(coin.id)) return;
  state.enriched.add(coin.id);
  try {
    // Fetch links/news
    let info = state.infoCache.get(coin.id);
    if (!info) {
      // Stagger calls slightly to avoid burst
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 400)));
      const links = await fetchJSON(`/api/coins/${coin.id}/info`, { retries: 2, backoffMs: 800 }).catch(() => ({ homepage: [], official_forum_url: [] }));
      info = { links };
      state.infoCache.set(coin.id, info);
    }
    // News cache separate due to faster churn
    let news = state.newsCache.get(coin.id);
    if (!news) {
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 400)));
      news = await fetchJSON(`/api/coins/${coin.id}/status_updates?per_page=3`, { retries: 2, backoffMs: 800 }).catch(() => ({ updates: [] }));
      state.newsCache.set(coin.id, news);
    }
    const linksEl = document.querySelector(`.cm-links[data-coin-id="${coin.id}"]`);
    if (linksEl) {
      const anchors = [];
      const homepage = (info.links.homepage || []).filter(Boolean).slice(0, 3);
      homepage.forEach((u) => anchors.push(`<a href="${u}" target="_blank" rel="noopener">Homepage</a>`));
      const forum = (info.links.official_forum_url || []).filter(Boolean).slice(0, 2);
      forum.forEach((u) => anchors.push(`<a href="${u}" target="_blank" rel="noopener">Forum</a>`));
      const updates = (news.updates || []).slice(0, 3);
      updates.forEach((u) => anchors.push(`<a href="${u.url || '#'}" target="_blank" rel="noopener">${u.title}</a>`));
      linksEl.innerHTML = anchors.slice(0, 3).join('');
    }

    // Compute naive projections and render
    const predsEl = document.querySelector(`.cm-predictions[data-coin-id="${coin.id}"]`);
    if (predsEl) {
      const now = coin.current_price;
      const p24 = Number(coin.price_change_percentage_24h) || 0;
      const p7 = Number(coin.price_change_percentage_7d_in_currency) || 0;
      const p1h = Number(coin.price_change_percentage_1h_in_currency || 0);
      // Simple scenarios: conservative (half of 24h trend), baseline (mix), aggressive (24h + 1h boost)
      const projA = now * (1 + (p24 / 2) / 100);
      const projB = now * (1 + (0.6 * p24 + 0.4 * p7) / 100);
      const projC = now * (1 + (p24 + Math.max(p1h, 0)) / 100);
      const items = predsEl.querySelectorAll('.cm-prediction .muted');
      const fmt = (v) => formatCurrency(v, state.vsCurrency);
      if (items[0]) items[0].textContent = `${fmt(projA)} (conservative)`;
      if (items[1]) items[1].textContent = `${fmt(projB)} (baseline)`;
      if (items[2]) items[2].textContent = `${fmt(projC)} (aggressive)`;
      state.projections.set(coin.id, [projA, projB, projC]);
    }
  } catch (e) {
    // Fail silently; leave placeholders
  }
}

function setupCardObserver() {
  if (state.cardObserver) state.cardObserver.disconnect();
  const obs = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        const el = entry.target;
        const coinId = el.dataset.coinId;
        const coin = state.markets.find((c) => c.id === coinId);
        if (coin) limiter.schedule(() => enrichCard(coin));
        obs.unobserve(el);
      }
    }
  }, { root: null, rootMargin: '0px', threshold: 0.2 });
  $$('#cards .cm-card').forEach((el) => obs.observe(el));
  state.cardObserver = obs;
}

async function openDrawer(coin) {
  state.drawerCoin = coin;
  $('#drawer-title').textContent = `${coin.name} (${coin.symbol.toUpperCase()})`;
  $('#drawer').classList.remove('hidden');
  // Ensure enrichment for selected coin (priority)
  await enrichCard(coin);
  await loadChart();
}

async function loadChart() {
  if (!state.drawerCoin) return;
  const vs = state.vsCurrency;
  const days = state.chartRange;
  const url = `/api/coins/${encodeURIComponent(state.drawerCoin.id)}/market_chart?vs_currency=${vs}&days=${days}`;
  let data;
  try {
    data = await fetchJSON(url);
  } catch (e) {
    // No chart; silently keep canvas empty
    return;
  }
  const points = (data.prices || []).slice(-1000);
  const labels = points.map(([ts]) => new Date(ts));
  const prices = points.map(([, price]) => price);
  const canvas = $('#price-chart');
  const ctx = canvas.getContext('2d');
  const container = $('#chart-container');
  canvas.width = container.clientWidth;
  canvas.height = Math.max(200, Math.min(container.clientHeight || 360, 600));

  if (state.chart) {
    state.chart.data.labels = labels;
    state.chart.data.datasets[0].data = prices;
    // Update projection datasets if present
    const proj = state.projections.get(state.drawerCoin.id);
    if (proj) {
      const [projA, projB, projC] = proj;
      const lastTs = labels[labels.length - 1] || new Date();
      const lastPrice = prices[prices.length - 1];
      const ts1 = new Date(lastTs.getTime() + 60 * 60 * 1000);
      const ts2 = new Date(lastTs.getTime() + 2 * 60 * 60 * 1000);
      const ts3 = new Date(lastTs.getTime() + 3 * 60 * 60 * 1000);
      const projLines = [
        [
          { x: lastTs, y: lastPrice },
          { x: ts1, y: projA },
          { x: ts2, y: projA * 1.01 },
          { x: ts3, y: projA * 1.02 },
        ],
        [
          { x: lastTs, y: lastPrice },
          { x: ts1, y: projB },
          { x: ts2, y: projB * 1.01 },
          { x: ts3, y: projB * 1.02 },
        ],
        [
          { x: lastTs, y: lastPrice },
          { x: ts1, y: projC },
          { x: ts2, y: projC * 1.01 },
          { x: ts3, y: projC * 1.02 },
        ],
      ];

      const baseStyle = {
        fill: false,
        pointRadius: 0,
        tension: 0.25,
        borderDash: [6, 6],
      };

      const ensureDataset = (label, color, data) => {
        let ds = state.chart.data.datasets.find((d) => d.label === label);
        if (!ds) {
          ds = { label, data, borderColor: color, ...baseStyle };
          state.chart.data.datasets.push(ds);
        } else {
          ds.data = data;
        }
      };

      ensureDataset('Proj A', 'rgba(58,214,179,0.9)', projLines[0]);
      ensureDataset('Proj B', 'rgba(58,160,230,0.9)', projLines[1]);
      ensureDataset('Proj C', 'rgba(255,93,122,0.9)', projLines[2]);
    }
    state.chart.update('none');
  } else {
    state.chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [{
          label: 'Price',
          data: prices,
          borderColor: 'rgba(160,122,209,0.9)',
          backgroundColor: 'rgba(160,122,209,0.08)',
          fill: true,
          tension: 0.25,
          pointRadius: 0,
        }],
      },
      options: {
        responsive: false,
        maintainAspectRatio: false,
        scales: {
          x: { ticks: { color: '#cfc7f3' }, grid: { color: 'rgba(255,255,255,.06)' }, type: 'time', time: { tooltipFormat: 'MMM d, HH:mm' } },
          y: { ticks: { color: '#cfc7f3' }, grid: { color: 'rgba(255,255,255,.06)' } },
        },
        plugins: {
          legend: { display: false },
          tooltip: { mode: 'index', intersect: false },
        },
      },
    });
  }

  // Populate drawer legends and links/news
  const projLegend = $('#proj-legend');
  const proj = state.projections.get(state.drawerCoin.id);
  if (projLegend) {
    const [a, b, c] = proj || [];
    const fmt = (v) => (v ? formatCurrency(v, state.vsCurrency) : '—');
    projLegend.innerHTML = `
      <span class="key"><span class="dot dot--a"></span>Conservative: <strong>${fmt(a)}</strong></span>
      <span class="key"><span class="dot dot--b"></span>Baseline: <strong>${fmt(b)}</strong></span>
      <span class="key"><span class="dot dot--c"></span>Aggressive: <strong>${fmt(c)}</strong></span>
    `;
  }

  // Drawer links/news use same caches
  const info = state.infoCache.get(state.drawerCoin.id) || { links: { homepage: [], official_forum_url: [] } };
  const news = state.newsCache.get(state.drawerCoin.id) || { updates: [] };
  const dl = $('#drawer-links');
  const dn = $('#drawer-news');
  if (dl) {
    const anchors = [];
    (info.links.homepage || []).slice(0, 3).forEach((u) => anchors.push(`<a href="${u}" target="_blank" rel="noopener">Homepage</a>`));
    (info.links.official_forum_url || []).slice(0, 2).forEach((u) => anchors.push(`<a href="${u}" target="_blank" rel="noopener">Forum</a>`));
    dl.innerHTML = anchors.join('');
  }
  if (dn) {
    const anchors = (news.updates || []).slice(0, 3).map((u) => `<a href="${u.url || '#'}" target="_blank" rel="noopener">${u.title}</a>`);
    dn.innerHTML = anchors.join('');
  }
}

function closeDrawer() {
  $('#drawer').classList.add('hidden');
  state.drawerCoin = null;
}

function toggleMinimize() {
  const drawer = $('#drawer');
  drawer.classList.toggle('minimized');
  if (!drawer.classList.contains('minimized') && state.chart) {
    setTimeout(() => loadChart(), 0);
  }
}

async function loadWatchlist() {
  const { watchlist } = await fetchJSON('/api/watchlist');
  state.watchlist = new Set(watchlist);
  renderWatchlist();
}

function renderWatchlist() {
  const ul = $('#watchlist');
  ul.innerHTML = '';
  if (!state.watchlist.size) {
    const li = document.createElement('li');
    li.textContent = 'No watched coins yet.';
    ul.appendChild(li);
    return;
  }
  state.watchlist.forEach((coinId) => {
    const li = document.createElement('li');
    li.innerHTML = `<span>${coinId}</span> <button class="remove" aria-label="Remove">✕</button>`;
    li.querySelector('button.remove').addEventListener('click', async () => {
      await removeFromWatchlist(coinId);
    });
    ul.appendChild(li);
  });
  // Update card stars
  $$('#cards .cm-card').forEach((el, idx) => {
    const coin = state.markets[idx];
    const btn = el.querySelector('button.watch');
    if (!coin || !btn) return;
    const watched = state.watchlist.has(coin.id);
    btn.textContent = watched ? '★' : '☆';
    btn.classList.toggle('active', watched);
  });
}

async function toggleWatch(coinId) {
  if (state.watchlist.has(coinId)) {
    await removeFromWatchlist(coinId);
  } else {
    await addToWatchlist(coinId);
  }
}

async function addToWatchlist(coinId) {
  await fetch('/api/watchlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ coin_id: coinId }), credentials: 'include' });
  await loadWatchlist();
}

async function removeFromWatchlist(coinId) {
  await fetch(`/api/watchlist/${encodeURIComponent(coinId)}`, { method: 'DELETE', credentials: 'include' });
  await loadWatchlist();
}

async function handleSearch() {
  const q = $('#search-input').value.trim();
  if (!q) return;
  const res = await fetchJSON(`/api/search?q=${encodeURIComponent(q)}`);
  const first = (res.coins || [])[0];
  if (!first) return;
  // Try to find in markets list first
  const coin = state.markets.find((c) => c.id === first.id) || { id: first.id, name: first.name, symbol: first.symbol };
  openDrawer(coin);
}

async function init() {
  $('#year').textContent = new Date().getFullYear();
  $('#search-btn').addEventListener('click', handleSearch);
  $('#search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleSearch(); });
  $('#vs-currency').addEventListener('change', async (e) => { state.vsCurrency = e.target.value; await loadMarkets(); if (state.drawerCoin) await loadChart(); });
  $('#per-page').addEventListener('change', async (e) => { state.perPage = Number(e.target.value); await loadMarkets(); });
  $('#drawer-close').addEventListener('click', closeDrawer);
  $('#drawer-minimize').addEventListener('click', toggleMinimize);
  $('#range-select').addEventListener('change', async (e) => { state.chartRange = e.target.value; await loadChart(); });

  await loadWatchlist();
  await loadMarkets();
  // Poll every 30s
  setInterval(async () => { try { await loadMarkets(); if (state.drawerCoin && !$('#drawer').classList.contains('minimized')) await loadChart(); } catch (e) {} }, 30000);

  const ro = new ResizeObserver(() => { if (state.drawerCoin && !$('#drawer').classList.contains('minimized')) loadChart(); });
  ro.observe($('#chart-container'));
  state.resizedObserver = ro;
}

document.addEventListener('DOMContentLoaded', init);


