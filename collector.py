"""Build a read-only, key-free snapshot from BIRD and AmneziaWG."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}


def command(*args):
    try:
        return subprocess.check_output(args, timeout=3, text=True)
    except (OSError, subprocess.SubprocessError) as error:
        print(error, file=sys.stderr)
        return ""


def parse_bgp(output):
    peers = {}
    current = None
    for line in output.splitlines():
        if line and not line[0].isspace():
            fields = line.split()
            current = None
            if len(fields) >= 2 and fields[1] == "BGP":
                current = peers[fields[0]] = {}
        if current is None:
            continue
        if line.strip().startswith("BGP state:"):
            current["state"] = line.split(":", 1)[1].strip()
        match = re.search(r"(\d+) exported", line)
        if match:
            current["exported"] = int(match[1])
    return peers


def counters(field):
    values = {}
    for line in command(os.getenv("NETVIEW_TOOL", "awg"), "show", "all", field).splitlines():
        interface, key, *numbers = line.split()
        values[interface, key] = [int(n) for n in numbers]
    return values


def snapshot(config, previous):
    bgp = parse_bgp(command("birdc", "-r", "show", "protocols", "all"))
    handshakes = counters("latest-handshakes")
    traffic = counters("transfer")
    now = int(time.time())
    elapsed = now - previous.get("time", 0)
    failover = read_json("/run/egress-failover/status.json")
    probe = read_json("/var/lib/egress-health/status.json")
    links = {}
    for name, peer in config.items():
        key = peer["interface"], peer["publicKey"]
        link = links[name] = {
            "interface": peer["interface"],
            "handshake": handshakes.get(key, [None])[0],
        }
        if peer.get("bgp"):
            link["bgp"] = bgp.get(peer["bgp"], {})
        if peer.get("exit"):
            result = failover.get("uplinks", {}).get(name, {})
            link["exit"] = {"ok": result.get("ok"), "ip": result.get("exit_ip")}
        if key in traffic:
            old = previous.get("links", {}).get(name, {})
            for direction, value in zip(("rx", "tx"), traffic[key]):
                link[direction] = value
                if direction in old and 0 < elapsed <= 60 and value >= old[direction]:
                    link[direction + "Rate"] = round((value - old[direction]) / elapsed)
    return {
        "time": now, "links": links,
        "active": failover.get("active"), "checked": failover.get("checked_at"),
        "probe": {k: probe.get(k) for k in ("ok", "checked_at", "exit_ip", "uplink")},
    }


if __name__ == "__main__":
    path = Path(os.environ["RUNTIME_DIRECTORY"]) / "status.json"
    config = json.loads(Path(sys.argv[1]).read_text())
    data = snapshot(config, read_json(path))
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data) + "\n")
    temp.replace(path)
