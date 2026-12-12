"""Store per-minute WAN results and serve bounded, read-only timeline queries."""
import json
import os
from pathlib import Path
import socketserver
import sqlite3
from contextlib import closing
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlsplit

WINDOWS = {60: 1, 360: 2, 1440: 5, 10080: 30, 43200: 120}
METRICS = {"tcp", "health", "https", "auth", "reality"}


def insert(db, stamp, site, target, row):
    details = {k: v for k, v in row.items() if k != "history"}
    db.execute(
        """INSERT OR REPLACE INTO samples
           (minute,site,target,stamp,tcp,health,https,auth,reality,details)
           VALUES (?,?,?,?,?,?,?,?,?,?)""",
        (stamp // 60, site, target, stamp, row.get("tcp"), row.get("health"), row.get("https"),
         row.get("auth"), row.get("reality"), json.dumps(details, separators=(",", ":"))),
    )


def save(directory, previous, current, days):
    with closing(sqlite3.connect(directory / "history.sqlite")) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS samples (
            minute INTEGER, site TEXT, target TEXT, stamp INTEGER,
            tcp INTEGER, health INTEGER, https INTEGER, auth INTEGER, reality INTEGER, details TEXT,
            PRIMARY KEY (minute,site,target)
        ) WITHOUT ROWID""")
        db.execute("BEGIN IMMEDIATE")
        if db.execute("PRAGMA user_version").fetchone()[0] == 0:
            for site, targets in previous.get("sites", {}).items():
                for target, row in targets.items():
                    if "transfers" in row:
                        continue
                    for stamp, ok in row.get("history", []):
                        legacy = {"auth": ok, "legacy": True}
                        if stamp == previous["time"]:
                            legacy.update(ms=row.get("ms"), tcp=row.get("tcp"),
                                          health=row.get("https"), exit=row.get("exit"))
                        insert(db, stamp, site, target, legacy)
            db.execute("PRAGMA user_version = 1")
        for site, targets in current["sites"].items():
            for target, row in targets.items():
                insert(db, current["time"], site, target, row)
        db.execute("DELETE FROM samples WHERE minute < ?", (current["time"] // 60 - days * 1440,))


def query(db, params):
    if "minute" in params:
        minute = int(params["minute"])
        samples = db.execute(
            "SELECT site,target,stamp,details FROM samples WHERE minute=?", (minute,))
        sites = {}
        for site, target, stamp, details in samples:
            sites.setdefault(site, {})[target] = dict(json.loads(details), time=stamp)
        return {"minute": minute, "sites": sites}

    start, minutes = int(params["start"]), int(params["minutes"])
    metric = params["metric"]
    if metric not in METRICS or minutes not in WINDOWS:
        raise ValueError("Invalid metric or time window")
    step = WINDOWS[minutes]
    # Only the allowlisted column name is interpolated. Only measured checks
    # count towards availability. Sparse spans retain their sample counts.
    data = db.execute(f"""
        SELECT site,target,(minute - ?) / ? AS bucket,
               SUM({metric}), COUNT({metric}), MIN(CASE WHEN {metric}=0 THEN minute END),
               MAX(minute)
        FROM samples WHERE minute >= ? AND minute < ? AND {metric} IS NOT NULL
        GROUP BY site,target,bucket ORDER BY bucket
    """, (start, step, start, start + minutes))
    return {"start": start, "step": step, "samples": list(data),
            "first": db.execute("SELECT MIN(minute) FROM samples").fetchone()[0]}


class Handler(BaseHTTPRequestHandler):
    def address_string(self):
        return "nginx"

    def log_request(self, *args):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path != "/wan-history":
            return self.send_error(404)
        try:
            params = dict((k, v[0]) for k, v in parse_qs(url.query, max_num_fields=4).items())
            with closing(sqlite3.connect(self.server.database, uri=True)) as db:
                result = query(db, params)
        except (ValueError, KeyError, OverflowError):
            return self.send_error(400)
        except sqlite3.Error:
            return self.send_error(503)
        body = json.dumps(result, separators=(",", ":")).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    path = Path(os.environ["RUNTIME_DIRECTORY"]) / "api.sock"
    path.unlink(missing_ok=True)
    with socketserver.UnixStreamServer(str(path), Handler) as server:
        server.database = "file:/var/lib/netview-probe/history.sqlite?mode=ro"
        server.serve_forever()
