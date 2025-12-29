Crypto‑Mancer
==============

Arcane, wizardry‑inspired crypto tracker. Flask backend + SPA frontend. Dark theme in purples, blues, and shades of black. Watchlist support stored locally in SQLite. Live market cards and a real‑time price chart per coin.

Features
--------
- Markets list (top coins) with live prices, 24h and 7d change
- Watchlist (anonymous, cookie‑scoped) with add/remove
- Coin detail drawer with live price chart
- Dark arcane theme

Tech
----
- Flask (Python) for API and static hosting
- CoinGecko API for market data
- Chart.js + date‑fns adapter for charts
- SQLite for watchlist

Dev setup
---------
```bash
# From project root
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Run the server
python app.py
# or
# FLASK_APP=app.py FLASK_ENV=development flask run --host 0.0.0.0 --port 5000
```

Then open `http://localhost:5000`.

Environment
-----------
- Optional: `SECRET_KEY` to override development secret

Notes
-----
- API provider is public CoinGecko; rate limits apply. Cards auto‑refresh every ~20s.
- Watchlist is cookie‑keyed and stored in `crypto_mancer.db` locally.


