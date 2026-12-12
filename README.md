# Netview

A private, read-only NixOS dashboard for BIRD 2, WireGuard or AmneziaWG, and egress probes. Select a node to filter its links. Traffic rates use successive transfer counters as seen from each gateway. A handshake is recent for 180 seconds. Snapshots older than 60 seconds become unknown, including when browser refresh is paused.

## Link traffic

Each connection shows the total bytes transferred and the latest receive and transmit rates at the gateway. Rates use decimal bits per second averaged over the last collector interval (normally 15 seconds). Totals use decimal bytes and sum both directions since the WireGuard peer counters were last reset. Recreating a peer or restarting its gateway can reset the totals. Each tunnel is measured separately, so a forwarded packet can contribute to multiple links.

Hover a connection to see both endpoints and the exact byte counts. The Links table separates received and transmitted volumes. Missing or stale measurements appear as a dash. After a counter drops the affected rate stays unavailable until a new interval has been measured.

## Installation

Build with `nix build` on x86_64-linux or aarch64-linux. Add the flake as `inputs.netview` and import `inputs.netview.nixosModules.default` on the gateways and dashboard host.

On each gateway, enable OpenSSH and configure the collector. Set `tool` to `"awg"` for AmneziaWG. Each peer key identifies a configured tunnel.

```nix
services.netview.collector = {
  enable = true;
  tool = "wg";
  readerKey = builtins.readFile ./reader.pub;
  peers = {
    branch = { interface = "wg0"; publicKey = "<branch public key>"; bgp = "branch_bgp"; };
    west = { interface = "wg1"; publicKey = "<exit public key>"; exit = true; };
  };
};
```

On the dashboard host, pin each gateway's SSH host key under its gateway ID. Provision a dedicated SSH private key outside the Nix store. The matching public key is restricted to reading the gateway's JSON snapshot. The dashboard host polls each gateway independently every 15 seconds. Nginx serves the UI and last snapshots even during an outage.

```nix
programs.ssh.knownHosts.edge.publicKeyFile = ./edge.pub;
services.netview.dashboard = {
  enable = true;
  hostName = "network.example.org";
  identityFile = "/run/secrets/reader";
  allowedNetworks = [ "127.0.0.1" "192.0.2.0/24" ];
  topology = {
    gateways.edge = { name = "Edge"; address = "192.0.2.1"; };
    routers.branch = { name = "Branch"; address = "192.0.2.2"; gateway = "edge"; bgp = true; };
    exits.west = { name = "West"; address = "198.51.100.1"; };
  };
};
```

Configure TLS on the same nginx virtual host. The default allowlist is loopback only. Use distinct node IDs. Every gateway is expected to monitor each configured exit. The exit address is the expected public source IP.

## Egress data

The collector reads local JSON produced by an existing failover controller and a separate end-to-end probe. Times are Unix seconds. Missing or expired input produces unknown status. The controller sample expires after 45 seconds and the end-to-end sample after 420 seconds.

- `/run/egress-failover/status.json` contains `{"checked_at":1700000000,"active":"west","uplinks":{"west":{"ok":true,"exit_ip":"198.51.100.1"}}}`.
- `/var/lib/egress-health/status.json` contains `{"checked_at":1700000000,"ok":true,"uplink":"west","exit_ip":"198.51.100.1"}`.

Inspect `netview-collect.service` on the gateways and `netview-<gateway ID>.service` on the dashboard host with `journalctl -u`.

## Optional WAN checks

Set `services.netview.dashboard.topology.probes.branch = [ "edge" ];` for a router and gateway from your topology, and set `services.netview.dashboard.probeFile` to a runtime secret with this JSON shape.

```json
{
  "health": "https://health.example.org/health",
  "echo": "https://echo.example.org/json",
  "exits": ["198.51.100.1"],
  "sites": {
    "branch": {
      "edge": {
        "type": "vless", "server": "192.0.2.2", "port": 44001,
        "uuid": "<client UUID>", "network": "tcp", "tls": true,
        "flow": "xtls-rprx-vision", "client-fingerprint": "firefox",
        "servername": "edge.example.org",
        "reality-opts": {"public-key": "<server public key>", "short-id": "<short ID>"}
      }
    }
  }
}
```

Each server and port must route to the intended gateway's TCP/443 through that site's WAN. A private, source-restricted forward can provide this path. Verify the source address from the destination before interpreting results. TCP timing includes the path to the site. Loss of the private path can affect every check at that site.

Once a minute the dashboard host checks TCP, requests the health URL with normal TLS verification, and launches an isolated Mihomo client for a fresh REALITY session. The exit check requires the HTTPS echo service to return a JSON `ip` in the configured exit list. Live readings expire after 150 seconds.

To catch connections that stall after a small response, configure stable, non-secret HTTPS files larger than the suspected cutoff. Use the exact lengths and lowercase SHA-256 digests of the uncompressed bodies. These URLs enter the Nix store. Keep client credentials in `probeFile`.

```nix
services.netview.dashboard = {
  retentionDays = 180;
  transferTests = {
    direct = {
      url = "https://health.example.org/test.bin";
      bytes = 32768;
      sha256 = "<hex digest>";
    };
    reality = [
      { url = "https://downloads.example.org/test.bin"; bytes = 65536; sha256 = "<hex digest>"; }
    ];
  };
};
```

Direct HTTPS connects through the site's forward while preserving the original hostname and certificate checks. Without transfer tests it uses the health response. A full REALITY pass requires the expected exit and every proxy download. Transfers require HTTP 200, the expected byte count and a matching digest. A changed file or an upstream outage can fail a check even on a working WAN. Update the digest and length when the file changes.

## WAN history

Select a metric and a window from one hour to 30 days. Hover for counts or select a time to inspect all paths. A mixed interval opens at its first failure. Enter a date and minute in the browser's local time zone and use **Go** for an exact sample. **Live** resumes tracking. Only measured samples count towards the pass percentage. Stripes indicate missing data.

The probe keeps 180 days by default in `/var/lib/netview-probe/history.sqlite`. On upgrade it imports the previous rolling results as exit-IP checks. Transfer measurements start with the first new probe. Nginx serves the read-only history API under the dashboard allowlist. The database and client profiles stay outside the web root.
