"""Measure TCP and authenticated REALITY egress independently of tunnel health."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import ipaddress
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

import history


def download(spec, client=None, proxy=None):
    try:
        return fetch(spec, client, proxy)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return {"ok": None, "bytes": None, "error": "Probe error"}, b""


def fetch(spec, client, proxy):
    """Count partial bytes even when curl times out or rejects the transfer."""
    url = spec["url"]
    if urlsplit(url).scheme != "https":
        raise ValueError("WAN probes require HTTPS")
    size = spec.get("bytes")
    args = ["curl", "-q", "--noproxy", "" if proxy else "*",
            "--connect-timeout", "8", "--max-time", "14",
            "--silent", "--header", "Accept-Encoding: identity",
            "--max-filesize", str(max(size or 0, 262144)),
            "--write-out", "%{http_code} %{time_connect} %{time_appconnect} %{time_total}"]
    auth = ""
    if proxy:
        port, password = proxy
        args += ["--proxy", f"socks5h://127.0.0.1:{port}", "--config", "-"]
        auth = f'proxy-user = "probe:{password}"\n'
    else:
        host = urlsplit(url).hostname
        args += ["--connect-to", f"{host}:443:{client['server']}:{client['port']}"]
    with tempfile.NamedTemporaryFile() as body:
        completed = subprocess.run(args + ["--output", body.name, url], input=auth,
                                   capture_output=True, text=True, timeout=16)
        data = body.read()
    status, connected, tls, total = completed.stdout.split()
    error = None
    if completed.returncode:
        if data:
            error = "Partial transfer"
        elif completed.returncode == 28:
            error = "Response timeout" if float(tls) else "TLS timeout" if float(connected) else "Connect timeout"
        elif completed.returncode in (35, 60):
            error = "TLS failed"
        else:
            error = f"curl {completed.returncode}"
    elif status != "200":
        error = "HTTP " + status
    elif size and len(data) != size:
        error = "Size changed"
    elif spec.get("sha256") and hashlib.sha256(data).hexdigest() != spec["sha256"]:
        error = "Hash mismatch"
    elif not data:
        error = "Empty response"
    return {"ok": not error, "bytes": len(data), "ms": round(float(total) * 1000),
            "status": int(status), "error": error}, data


def tcp_probe(host, port):
    start = time.monotonic()
    try:
        with socket.create_connection((host, port), timeout=4):
            return round((time.monotonic() - start) * 1000)
    except OSError:
        return None


@contextmanager
def proxy_client(client, directory):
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
        yield port, password
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def measure(args):
    site, target, client, config = args
    tests = config["tests"]
    ms = tcp_probe(client["server"], client["port"])
    result = {"tcp": ms is not None, "ms": ms, "https": None, "auth": None,
              "reality": None, "exit": None, "transfers": {}}
    with ThreadPoolExecutor(max_workers=5) as pool:
        direct = pool.submit(download, {"url": config["health"]}, client=client)
        plain = pool.submit(download, tests["direct"], client=client) if tests else direct
        try:
            with tempfile.TemporaryDirectory() as work, proxy_client(client, Path(work)) as proxy:
                echo = pool.submit(download, {"url": config["echo"]}, proxy=proxy)
                transfers = [pool.submit(download, spec, proxy=proxy)
                             for spec in tests.get("reality", [])]
                check, body = echo.result()
                try:
                    observed = json.loads(body)["ip"] if check["ok"] else None
                    if observed:
                        result["exit"] = str(ipaddress.ip_address(observed))
                except (ValueError, KeyError, TypeError):
                    pass
                result["echo"] = check
                if check["ok"] is not None:
                    result["auth"] = result["exit"] in config["exits"]
                results = [job.result()[0] for job in transfers]
                if results:
                    result["transfers"]["reality"] = results
                    checks = [result["auth"]] + [r["ok"] for r in results]
                    if False in checks or None not in checks:
                        result["reality"] = all(checks)
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            print(f"Client unavailable for {site}/{target}", file=sys.stderr)
        result["healthResult"] = direct.result()[0]
        result["health"] = result["healthResult"]["ok"]
        plain_result = plain.result()[0]
        if tests:
            result["transfers"]["direct"] = plain_result
        result["https"] = plain_result["ok"]
        result["ok"] = result["reality"] if tests else result["auth"]
    return site, target, result


def update(previous, results, now):
    sites = {}
    for site, target, row in results:
        old = previous.get("sites", {}).get(site, {}).get(target, {})
        if ("direct" in old.get("transfers", {})) != ("direct" in row["transfers"]):
            old = {}
        row["lastSuccess"] = now if row["ok"] else old.get("lastSuccess")
        row["history"] = old.get("history", [])[-59:] + [[now, row["ok"]]]
        sites.setdefault(site, {})[target] = row
    return {"time": now, "sites": sites}


def main():
    config = json.loads(Path(sys.argv[1]).read_text())
    config["tests"] = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else {}
    stamp = int(time.time())
    path = Path(os.environ["STATE_DIRECTORY"]) / "reachability.json"
    previous = json.loads(path.read_text()) if path.exists() else {}
    jobs = [(site, target, client, config)
            for site, targets in config["sites"].items()
            for target, client in targets.items()]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(measure, jobs))
    current = update(previous, results, stamp)
    history.save(path.parent, previous, current, int(os.getenv("RETENTION_DAYS", "180")))
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(current) + "\n")
    temp.replace(path)


if __name__ == "__main__":
    main()
