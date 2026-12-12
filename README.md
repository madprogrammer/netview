# Netview

A private, read-only NixOS dashboard for BIRD 2, WireGuard or AmneziaWG, and egress probes. Select a node to filter its links. Traffic rates use successive transfer counters as seen from each gateway. A handshake is recent for 180 seconds. Snapshots older than 60 seconds become unknown, including when browser refresh is paused.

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

Once a minute the dashboard host opens a TCP connection, requests the health URL with normal TLS verification over the same path, then launches an isolated Mihomo client for a fresh REALITY session. The last check passes only if the HTTPS echo service returns a JSON `ip` in the configured exit list. An outage at the echo service or exit can also cause that check to fail. The latest 60 results and last successful REALITY time persist under `/var/lib/netview-probe`. The UI marks results older than 150 seconds unknown.
