import os
import sqlite3
import uuid
from datetime import datetime, timedelta
from typing import List, Tuple, Dict, Any

import requests
from flask import (
    Flask,
    jsonify,
    request,
    make_response,
    render_template,
    send_from_directory,
)


APP_NAME = "Crypto-Mancer"
DATABASE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "crypto_mancer.db")
COINGECKO_BASE_URL = "https://api.coingecko.com/api/v3"
USER_COOKIE_NAME = "cm_user"
HTTP_TIMEOUT_SECS = 15

# Simple in-memory cache for upstream responses to soften rate limits
UPSTREAM_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}


def _cache_key(path: str, params: Dict[str, Any]) -> str:
    ordered = "&".join(f"{k}={params[k]}" for k in sorted(params)) if params else ""
    return f"{path}?{ordered}"


def _get_cached_json(key: str, ttl_seconds: int) -> Dict[str, Any]:
    now = datetime.utcnow().timestamp()
    entry = UPSTREAM_CACHE.get(key)
    if entry:
        ts, data = entry
        if now - ts <= ttl_seconds:
            return data
    return None


def _set_cache(key: str, data: Dict[str, Any]):
    UPSTREAM_CACHE[key] = (datetime.utcnow().timestamp(), data)


def _fetch_upstream_json(path: str, params: Dict[str, Any], ttl_seconds: int) -> Tuple[Dict[str, Any], int]:
    key = _cache_key(path, params)
    cached = _get_cached_json(key, ttl_seconds)
    if cached is not None:
        return cached, 200

    headers = {"Accept": "application/json", "User-Agent": "cryptomancer/1.0 (+https://localhost)"}
    url = f"{COINGECKO_BASE_URL}{path}"
    try:
        r = requests.get(url, params=params, timeout=HTTP_TIMEOUT_SECS, headers=headers)
        if r.status_code == 200:
            data = r.json()
            _set_cache(key, data)
            return data, 200
        else:
            # On non-200, try to return stale cache if any; else bubble status
            stale = UPSTREAM_CACHE.get(key)
            if stale:
                return stale[1], 200
            return {"error": "upstream_error", "status": r.status_code}, r.status_code
    except requests.RequestException as exc:
        stale = UPSTREAM_CACHE.get(key)
        if stale:
            return stale[1], 200
        return {"error": "network_error", "details": str(exc)}, 502


def create_app() -> Flask:
    app = Flask(__name__, static_folder="static", template_folder="templates")
    app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", "dev-secret-change-me")

    ensure_database()

    @app.before_request
    def ensure_user_cookie() -> None:
        # For API routes, ensure the user has a stable anonymous ID cookie
        if request.path.startswith("/api/"):
            user_id = request.cookies.get(USER_COOKIE_NAME)
            if not user_id:
                # Set a provisional attribute so after_request can persist it
                request.environ["_set_new_user_cookie"] = str(uuid.uuid4())

    @app.after_request
    def set_cookies(response):
        new_user_id = request.environ.get("_set_new_user_cookie")
        if new_user_id:
            # 180 days expiry
            max_age = 60 * 60 * 24 * 180
            response.set_cookie(USER_COOKIE_NAME, new_user_id, max_age=max_age, httponly=False, samesite="Lax")
        # Light caching for GETs to reduce upstream load
        if request.method == "GET" and request.path.startswith("/api/"):
            response.headers["Cache-Control"] = "public, max-age=15"
        return response

    # ---------- UI routes ----------
    @app.route("/")
    def index():
        return render_template("index.html", app_name=APP_NAME)

    @app.route("/favicon.ico")
    def favicon():
        return send_from_directory(os.path.join(app.root_path, "static"), "favicon.ico", mimetype="image/vnd.microsoft.icon")

    # ---------- API: Markets ----------
    @app.route("/api/markets")
    def markets():
        vs_currency = request.args.get("vs_currency", "usd")
        per_page = int(request.args.get("per_page", 50))
        page = int(request.args.get("page", 1))
        params = {
            "vs_currency": vs_currency,
            "order": "market_cap_desc",
            "per_page": per_page,
            "page": page,
            "sparkline": "false",
            "price_change_percentage": "1h,24h,7d",
            "locale": "en",
        }
        data, status = _fetch_upstream_json("/coins/markets", params, ttl_seconds=15)
        return jsonify(data), (200 if status == 200 else status)

    # ---------- API: Market Chart for a coin ----------
    @app.route("/api/coins/<coin_id>/market_chart")
    def market_chart(coin_id: str):
        vs_currency = request.args.get("vs_currency", "usd")
        days = request.args.get("days", "1")  # 1,7,30,90,365,max
        interval = request.args.get("interval")  # optional, e.g., hourly, daily
        params = {"vs_currency": vs_currency, "days": days}
        if interval:
            params["interval"] = interval
        ttl = 20 if str(days) in ("1", "7") else 120
        data, status = _fetch_upstream_json(f"/coins/{coin_id}/market_chart", params, ttl_seconds=ttl)
        return jsonify(data), (200 if status == 200 else status)

    # ---------- API: Coin info (links, socials) ----------
    @app.route("/api/coins/<coin_id>/info")
    def coin_info(coin_id: str):
        params = {
            "localization": "false",
            "tickers": "false",
            "market_data": "false",
            "community_data": "true",
            "developer_data": "false",
            "sparkline": "false",
        }
        data, status = _fetch_upstream_json(f"/coins/{coin_id}", params, ttl_seconds=3600)
        if status != 200:
            return jsonify(data), status
        links = (data or {}).get("links", {})
        result = {
            "homepage": [u for u in (links.get("homepage") or []) if u][:3],
            "subreddit_url": links.get("subreddit_url"),
            "twitter_screen_name": links.get("twitter_screen_name"),
            "facebook_username": links.get("facebook_username"),
            "official_forum_url": [u for u in (links.get("official_forum_url") or []) if u][:3],
            "repos_url": links.get("repos_url", {}),
        }
        return jsonify(result)

    # ---------- API: Coin status updates (news-like) ----------
    @app.route("/api/coins/<coin_id>/status_updates")
    def coin_status_updates(coin_id: str):
        per_page = int(request.args.get("per_page", 3))
        page = int(request.args.get("page", 1))
        params = {"per_page": per_page, "page": page}
        data, status = _fetch_upstream_json(f"/coins/{coin_id}/status_updates", params, ttl_seconds=300)
        if status != 200:
            return jsonify(data), status
        updates = (data or {}).get("status_updates", [])[:per_page]
        trimmed = [
            {
                "title": (u.get("project") or {}).get("name") or u.get("category") or "Update",
                "description": (u.get("description") or "")[:240],
                "created_at": u.get("created_at"),
                "url": u.get("article_url") or (u.get("user") if isinstance(u.get("user"), str) else None),
            }
            for u in updates
        ]
        return jsonify({"updates": trimmed})

    # ---------- API: Search coins ----------
    @app.route("/api/search")
    def search():
        query = request.args.get("q", "").strip()
        if not query:
            return jsonify({"coins": []})
        try:
            r = requests.get(f"{COINGECKO_BASE_URL}/search", params={"query": query}, timeout=HTTP_TIMEOUT_SECS)
            r.raise_for_status()
            data = r.json()
            return jsonify({"coins": data.get("coins", [])})
        except requests.RequestException as exc:
            return jsonify({"error": "Failed to search", "details": str(exc)}), 502

    # ---------- API: Watchlist ----------
    @app.route("/api/watchlist", methods=["GET"]) 
    def get_watchlist():
        user_id = _get_user_id()
        items = fetch_watchlist(user_id)
        return jsonify({"watchlist": items})

    @app.route("/api/watchlist", methods=["POST"]) 
    def add_to_watchlist():
        user_id = _get_user_id()
        body = request.get_json(silent=True) or {}
        coin_id = body.get("coin_id")
        if not coin_id:
            return jsonify({"error": "coin_id required"}), 400
        try:
            insert_watchlist_item(user_id, coin_id)
            return jsonify({"ok": True})
        except sqlite3.IntegrityError:
            # Already exists; idempotent success
            return jsonify({"ok": True})

    @app.route("/api/watchlist/<coin_id>", methods=["DELETE"]) 
    def remove_from_watchlist(coin_id: str):
        user_id = _get_user_id()
        delete_watchlist_item(user_id, coin_id)
        return jsonify({"ok": True})

    return app


def ensure_database() -> None:
    db_dir = os.path.dirname(DATABASE_PATH)
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    conn = sqlite3.connect(DATABASE_PATH)
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS watchlist (
                user_id TEXT NOT NULL,
                coin_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_id, coin_id)
            )
            """
        )
        conn.commit()
    finally:
        conn.close()


def _get_user_id() -> str:
    # Prefer existing cookie; otherwise use provisional ID set during before_request
    return request.cookies.get(USER_COOKIE_NAME) or request.environ.get("_set_new_user_cookie") or ""


def fetch_watchlist(user_id: str) -> List[str]:
    if not user_id:
        return []
    conn = sqlite3.connect(DATABASE_PATH)
    try:
        cursor = conn.execute("SELECT coin_id FROM watchlist WHERE user_id = ? ORDER BY created_at DESC", (user_id,))
        return [row[0] for row in cursor.fetchall()]
    finally:
        conn.close()


def insert_watchlist_item(user_id: str, coin_id: str) -> None:
    if not user_id or not coin_id:
        return
    conn = sqlite3.connect(DATABASE_PATH)
    try:
        conn.execute(
            "INSERT INTO watchlist (user_id, coin_id, created_at) VALUES (?, ?, ?)",
            (user_id, coin_id, datetime.utcnow().isoformat() + "Z"),
        )
        conn.commit()
    finally:
        conn.close()


def delete_watchlist_item(user_id: str, coin_id: str) -> None:
    if not user_id or not coin_id:
        return
    conn = sqlite3.connect(DATABASE_PATH)
    try:
        conn.execute("DELETE FROM watchlist WHERE user_id = ? AND coin_id = ?", (user_id, coin_id))
        conn.commit()
    finally:
        conn.close()


if __name__ == "__main__":
    app = create_app()
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=True)


