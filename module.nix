{
  config,
  lib,
  pkgs,
  ...
}: let
  inherit (lib) mkOption types;
  cfg = config.services.netview;
  src = cfg.collector;
  web = cfg.dashboard;
  timer = {
    wantedBy = ["timers.target"];
    timerConfig = {
      OnBootSec = "5s";
      OnUnitActiveSec = "15s";
      AccuracySec = "1s";
    };
  };
  sandbox = {
    Type = "oneshot";
    NoNewPrivileges = true;
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateTmp = true;
    UMask = "0027";
    TimeoutStartSec = "14s";
    RuntimeDirectoryPreserve = "yes";
    RuntimeDirectoryMode = "0750";
  };
  paths = pkgs.writeText "topology.json" (builtins.toJSON web.topology);
  sources =
    if web.enable
    then web.topology.gateways
    else {};
  perGateway = f:
    lib.mapAttrs' (id: node:
      lib.nameValuePair "netview-${id}" (f id node))
    sources;
in {
  options.services.netview = {
    package = mkOption {
      type = types.package;
      default = pkgs.callPackage ./package.nix {};
    };
    collector = {
      enable = lib.mkEnableOption "Netview read-only snapshot collection";
      tool = mkOption {
        type = types.enum ["awg" "wg"];
        default = "awg";
      };
      readerKey = mkOption {type = types.str;};
      peers = mkOption {type = types.attrsOf types.attrs;};
    };
    dashboard = {
      enable = lib.mkEnableOption "Netview topology dashboard";
      hostName = mkOption {
        type = types.str;
        default = "localhost";
      };
      identityFile = mkOption {type = types.str;};
      probeFile = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Runtime path to the secret REALITY site profiles and probe targets.";
      };
      transferTests = mkOption {
        type = types.attrs;
        default = {};
        description = "Direct and REALITY HTTPS targets with expected lengths and SHA-256 digests.";
      };
      retentionDays = mkOption {
        type = types.ints.positive;
        default = 180;
      };
      topology = mkOption {type = types.attrs;};
      allowedNetworks = mkOption {
        type = types.listOf types.str;
        default = ["127.0.0.1" "::1"];
      };
    };
  };
  config = lib.mkMerge [
    (lib.mkIf src.enable {
      users.groups.netview-reader = {};
      users.users.netview-reader = {
        group = "netview-reader";
        isSystemUser = true;
        shell = pkgs.bash;
        openssh.authorizedKeys.keys = [
          ''restrict,command="${pkgs.coreutils}/bin/cat /run/netview/status.json" ${lib.trim src.readerKey}''
        ];
      };
      systemd.timers.netview-collect = timer;
      systemd.services.netview-collect = {
        description = "Snapshot network links and BGP sessions";
        environment.NETVIEW_TOOL = src.tool;
        path = [
          pkgs.bird2
          (
            if src.tool == "awg"
            then pkgs.amneziawg-tools
            else pkgs.wireguard-tools
          )
        ];
        serviceConfig =
          sandbox
          // {
            ExecStart = "${cfg.package}/bin/netview-collect ${pkgs.writeText "peers.json" (builtins.toJSON src.peers)}";
            RuntimeDirectory = "netview";
            Group = "netview-reader";
            SupplementaryGroups = lib.optional config.services.bird.enable "bird";
            CapabilityBoundingSet = ["CAP_NET_ADMIN" "CAP_DAC_READ_SEARCH"];
            RestrictAddressFamilies = ["AF_UNIX" "AF_NETLINK" "AF_INET" "AF_INET6"];
          };
      };
    })
    (lib.mkIf (web.enable && web.probeFile != null) {
      users.groups.netview-probe = {};
      users.users.netview-probe = {
        isSystemUser = true;
        group = "netview-probe";
      };
      systemd.timers.netview-probe = {
        wantedBy = ["timers.target"];
        timerConfig = {
          OnCalendar = "*-*-* *:*:00";
          AccuracySec = "1s";
        };
      };
      systemd.services.netview-probe = {
        description = "Verify gateway reachability through each WAN";
        after = ["network-online.target"];
        wants = ["network-online.target"];
        path = [pkgs.curl pkgs.mihomo];
        environment.RETENTION_DAYS = toString web.retentionDays;
        serviceConfig =
          sandbox
          // {
            ExecStart = "${pkgs.python3}/bin/python3 ${cfg.package}/lib/netview/probe.py %d/probes ${pkgs.writeText "transfer-tests.json" (builtins.toJSON web.transferTests)}";
            LoadCredential = "probes:${web.probeFile}";
            User = "netview-probe";
            Group = config.services.nginx.group;
            StateDirectory = "netview-probe";
            StateDirectoryMode = "0750";
            TimeoutStartSec = "50s";
          };
      };
      services.nginx.virtualHosts.${web.hostName}.locations."= /reachability.json".alias = "/var/lib/netview-probe/reachability.json";
      systemd.services.netview-history = {
        description = "Read-only Netview WAN history";
        wantedBy = ["multi-user.target"];
        serviceConfig = {
          ExecStart = "${pkgs.python3}/bin/python3 ${cfg.package}/lib/netview/history.py";
          User = "netview-fetch";
          Group = config.services.nginx.group;
          RuntimeDirectory = "netview-history";
          RuntimeDirectoryMode = "0750";
          UMask = "0007";
          NoNewPrivileges = true;
          ProtectHome = true;
          ProtectSystem = "strict";
          PrivateTmp = true;
          RestrictAddressFamilies = ["AF_UNIX"];
          Restart = "on-failure";
        };
      };
      services.nginx.virtualHosts.${web.hostName}.locations."= /wan-history".proxyPass = "http://unix:/run/netview-history/api.sock";
    })
    (lib.mkIf web.enable {
      assertions = [
        {
          assertion = lib.all (id: builtins.match "[a-zA-Z0-9_-]+" id != null) (builtins.attrNames sources);
          message = "Use simple gateway IDs in Netview.";
        }
      ];
      users.groups.netview-fetch = {};
      users.users.netview-fetch = {
        isSystemUser = true;
        group = "netview-fetch";
      };
      systemd.timers = perGateway (_: _: timer);
      systemd.services = perGateway (id: node: {
        description = "Fetch ${id} network snapshot";
        after = ["network-online.target"];
        wants = ["network-online.target"];
        path = [pkgs.openssh pkgs.coreutils pkgs.jq];
        serviceConfig =
          sandbox
          // {
            RuntimeDirectory = "netview-data-${id}";
            User = "netview-fetch";
            Group = config.services.nginx.group;
            LoadCredential = "identity:${web.identityFile}";
          };
        script = ''
          cd "$RUNTIME_DIRECTORY"
          ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=6 \
            -o IdentitiesOnly=yes -o HostKeyAlias=${lib.escapeShellArg id} \
            -i "$CREDENTIALS_DIRECTORY/identity" \
            ${lib.escapeShellArg "netview-reader@${node.address}"} > snapshot.tmp
          jq -e '(.time | type == "number") and (.links | type == "object")' snapshot.tmp >/dev/null
          mv snapshot.tmp status.json
        '';
      });
      services.nginx.enable = true;
      services.nginx.virtualHosts.${web.hostName} = {
        root = "${cfg.package}/share/netview";
        extraConfig = ''
          ${lib.concatMapStringsSep "\n" (network: "allow ${network};") web.allowedNetworks}
          deny all;
          add_header Cache-Control "no-store" always;
          add_header Content-Security-Policy "default-src 'self'; frame-ancestors 'none'; base-uri 'none'" always;
        '';
        locations =
          {
            "= /topology.json".alias = "${paths}";
          }
          // lib.mapAttrs' (id: _:
            lib.nameValuePair "= /${id}.json" {
              alias = "/run/netview-data-${id}/status.json";
            })
          sources;
      };
    })
  ];
}
