"""Measure TCP and authenticated REALITY egress independently of tunnel health."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit


def https_probe(client, url):
    host = urlsplit(url).hostname
    address = f"{host}:443:{client['server']}:{client['port']}"
    result = subprocess.run(
        ["curl", "-q", "--noproxy", "*", "--connect-to", address,
         "--max-time", "8", "--silent", "--fail", "--output", "/dev/null", url],
        timeout=10,
    )
    return result.returncode == 0


def tcp_probe(host, port):
    start = time.monotonic()
    try:
        with socket.create_connection((host, port), timeout=4):
            return round((time.monotonic() - start) * 1000)
    except OSError:
        return None


def proxy_probe(client, directory, url):
    """Run a fresh client so old multiplexed sessions cannot hide a failure."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    password = secrets.token_hex(18)
    config = {
        "mode": "rule", "log-level": "silent",
        "mixed-port": port, "bind-address": "127.0.0.1", "allow-lan": False,
        "authentication": ["probe:" + password],
        "proxies": [dict(client, name="target")],
        "rules": ["MATCH,target"],
    }
    path = directory / "config.yaml"
    path.write_text(json.dumps(config))
    proc = subprocess.Popen(
        ["mihomo", "-d", str(directory), "-f", str(path)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(40):
            if proc.poll() is not None:
                raise RuntimeError("Mihomo startup failed")
            if tcp_probe("127.0.0.1", port) is not None:
                break
            time.sleep(0.05)
        else:
            raise RuntimeError("Mihomo listener unavailable")
        response = subprocess.run(
            ["curl", "-q", "--proxy", f"socks5h://127.0.0.1:{port}",
             "--noproxy", "", "--config", "-", "--max-time", "10",
             "--silent", "--fail", "--max-filesize", "32768", url],
            input=f'proxy-user = "probe:{password}"\n', capture_output=True, text=True,
            timeout=12,
        )
        if response.returncode:
            return None
        try:
            return json.loads(response.stdout)["ip"]
        except (ValueError, KeyError, TypeError):
            return None
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def measure(args):
    site, target, client, config = args
    ms = tcp_probe(client["server"], client["port"])
    result = {"tcp": ms is not None, "ms": ms, "https": None, "ok": None, "exit": None}
    try:
        result["https"] = https_probe(client, config["health"])
        with tempfile.TemporaryDirectory() as work:
            observed = proxy_probe(client, Path(work), config["echo"])
        result.update(ok=observed in config["exits"], exit=observed)
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        print(f"Client unavailable for {site}/{target}", file=sys.stderr)
    return site, target, result


def update(previous, results, now):
    sites = {}
    for site, target, row in results:
        old = previous.get("sites", {}).get(site, {}).get(target, {})
        row["lastSuccess"] = now if row["ok"] else old.get("lastSuccess")
        row["history"] = old.get("history", [])[-59:] + [[now, row["ok"]]]
        sites.setdefault(site, {})[target] = row
    return {"time": now, "sites": sites}


def main():
    config = json.loads(Path(sys.argv[1]).read_text())
    path = Path(os.environ["STATE_DIRECTORY"]) / "reachability.json"
    previous = json.loads(path.read_text()) if path.exists() else {}
    jobs = [(site, target, client, config)
            for site, targets in config["sites"].items()
            for target, client in targets.items()]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(measure, jobs))
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(update(previous, results, int(time.time()))) + "\n")
    temp.replace(path)


if __name__ == "__main__":
    main()
