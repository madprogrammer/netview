"use strict";

const $ = (id) => document.getElementById(id);
const symbols = {
  refresh: "M20 5v6h-6 M20 11a8 8 0 1 0-1.6 6",
  router: "M5 14V6m14 8V6M3 14h18v6H3z M6 17h1m3 0h1 M9 9q3-3 6 0m-4 2h2",
  gateway: "M3 4h18v6H3zM3 14h18v6H3z M6 7h1m-1 10h1m4-10h6m-6 10h6",
  exit: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M2 12h20M12 2q-9 10 0 20 9-10 0-20",
  bgp: "M8 5h8l-3-3m3 3-3 3 M16 19H8l3 3m-3-3 3-3 M4 8v8m16-8v8",
  tunnel:
    "M9 15l6-6 M10 7l2-2a5 5 0 0 1 7 7l-2 2 M14 17l-2 2a5 5 0 0 1-7-7l2-2",
  activity: "M2 12h5l3-9 4 18 3-9h5",
};
function icon(key) {
  return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${symbols[key]}"/></svg>`;
}
const escapeText = (value) =>
  String(value ?? "—")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const entries = (obj) => Object.entries(obj);
const values = (obj) => Object.values(obj);
const sum = (nums) =>
  nums.every(Number.isFinite) ? nums.reduce((a, b) => a + b, 0) : null;
const now = () => Math.floor(Date.now() / 1000);
const recent = (stamp, limit) =>
  stamp > 0 && now() - stamp <= limit && stamp <= now() + 10;
const labels = {
  up: "Up",
  down: "Down",
  degraded: "Degraded",
  unknown: "Unknown",
};
let topology,
  links = [],
  filter = "All",
  selected = "",
  auto = true,
  busy = false;
let snapshots = {},
  lastRefresh = 0,
  failed = [],
  renderedAt = 0;

function age(stamp) {
  if (stamp === 0) return "Never";
  if (!stamp) return "—";
  const seconds = Math.max(0, now() - stamp);
  if (seconds < 60) return seconds + "s ago";
  if (seconds < 3600)
    return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s ago";
  return Math.floor(seconds / 3600) + "h ago";
}

function quantity(value, units) {
  if (!Number.isFinite(value)) return "—";
  let i = 0;
  while (value >= 1000 && i < units.length - 1) {
    value /= 1000;
    i++;
  }
  return (
    value.toFixed(!i || value >= 100 ? 0 : value >= 10 ? 1 : 2) + " " + units[i]
  );
}

const volume = (bytes) => quantity(bytes, ["B", "kB", "MB", "GB", "TB", "PB"]);
const rate = (bytes) =>
  quantity(Number.isFinite(bytes) ? bytes * 8 : null, [
    "b/s",
    "kb/s",
    "Mb/s",
    "Gb/s",
    "Tb/s",
  ]);
const exact = (bytes) =>
  Number.isFinite(bytes) ? bytes.toLocaleString("en-US") + " B" : "—";

function traffic(peer) {
  const bytes = sum([peer?.rx, peer?.tx]);
  return {
    total: volume(bytes),
    rx: rate(peer?.rxRate),
    tx: rate(peer?.txRate),
    detail: `RX ${exact(peer?.rx)} · TX ${exact(peer?.tx)} · Total ${exact(bytes)}`,
  };
}

function linkFor(gateway, id, node, exit) {
  const snapshot = snapshots[gateway];
  const fresh = recent(snapshot?.time, 60);
  const peer = fresh ? snapshot.links[id] : null;
  const handshake = peer?.handshake;
  const tunnel =
    handshake == null ? "unknown" : recent(handshake, 180) ? "up" : "down";
  const bgp = peer?.bgp;
  const checked = fresh && recent(snapshot.checked, 45);
  const probe =
    checked && exit && peer?.exit?.ok != null
      ? peer.exit.ok && peer.exit.ip === node.address
      : null;
  const active = exit && checked && snapshot.active === id;
  let state = tunnel;
  if (exit && probe === false) state = "down";
  else if (tunnel === "up") {
    if ((node.bgp && !bgp?.state) || (exit && probe == null)) state = "unknown";
    else if (node.bgp && bgp.state !== "Established") state = "degraded";
  }
  return {
    gateway,
    id,
    node,
    exit,
    peer,
    traffic: traffic(peer),
    tunnel,
    bgp,
    probe,
    active,
    state,
  };
}

function groupState(group) {
  const states = new Set(group.map((l) => l.state));
  return states.size === 1 ? group[0].state : "degraded";
}

function metric(symbol, title, value, note, state) {
  return `<div class="metric"><div class="caption">${icon(symbol)}${title}</div>
    <div class="value">${value}<span class="${state}">${note}</span></div></div>`;
}

function renderMetrics() {
  const sessions = links.filter((l) => l.node.bgp);
  const established = sessions.filter(
    (l) => l.bgp?.state === "Established",
  ).length;
  const tunnels = links.filter((l) => l.tunnel === "up").length;
  const active = links.filter((l) => l.active);
  const names = new Set(active.map((l) => l.node.name));
  const gateways = values(topology.gateways).length;
  const verified =
    active.length === gateways &&
    active.every((l) => l.state === "up" && gatewayState(l.gateway) === "up");
  const ingress = links.filter((l) => !l.exit);
  const counts = (n, total) => `${n}<small> / ${total}</small>`;
  $("metrics").innerHTML =
    metric(
      "bgp",
      "BGP sessions",
      counts(established, sessions.length),
      "Established",
      established === sessions.length ? "up" : "degraded",
    ) +
    metric(
      "tunnel",
      "WireGuard tunnels",
      counts(tunnels, links.length),
      "Recent",
      tunnels === links.length ? "up" : "degraded",
    ) +
    metric(
      "exit",
      "Selected exit",
      escapeText([...names].join(", ") || "—"),
      verified ? "Verified" : "Check paths",
      verified ? "up" : "degraded",
    ) +
    metric(
      "activity",
      "Router traffic",
      `<b class="rx">↓ ${rate(sum(ingress.map((l) => l.peer?.rxRate)))}</b>
      <b class="tx">↑ ${rate(sum(ingress.map((l) => l.peer?.txRate)))}</b>`,
      "",
      "",
    );
}

function card(id, node, type, state, badge, detail, note, connections = []) {
  const mobile = connections
    .map(
      ({ gateway, traffic: t }) => `<span class="mobile-traffic">
  <span>${escapeText(topology.gateways[gateway].name)}</span>
  <b>${t.total}</b><span class="rx">↓ ${t.rx}</span><span class="tx">↑ ${t.tx}</span></span>`,
    )
    .join("");
  return `<button class="node ${type} ${state}" data-id="${escapeText(id)}" aria-pressed="${selected === id}">
    <span class="glyph">${icon(type)}</span>
    <span class="identity"><strong>${escapeText(node.name)}</strong><code>${escapeText(node.address)}</code></span>
    <span class="badge ${state}">${escapeText(badge)}</span>
    <span class="detail">${detail}<span>${escapeText(note)}</span></span>${mobile}</button>`;
}

function gatewayState(id) {
  const snapshot = snapshots[id],
    test = snapshot?.probe;
  if (!recent(snapshot?.time, 60) || !recent(test?.checked_at, 420))
    return "unknown";
  if (!test.ok) return "down";
  const active = links.find((l) => l.gateway === id && l.active);
  return active?.state === "up" && test.uplink === active.id
    ? "up"
    : "degraded";
}

function renderNodes(exitsInOrder) {
  const routerCards = links
    .filter((l) => !l.exit)
    .map((l) => {
      const status = l.node.bgp
        ? `BGP ${l.bgp?.state ?? "unknown"}`
        : "WireGuard";
      return card(
        l.id,
        l.node,
        "router",
        l.state,
        labels[l.state],
        `<code>${escapeText(l.peer?.interface)}</code>`,
        status,
        [l],
      );
    });
  const gateways = entries(topology.gateways).map(([id, node]) => {
    const group = links.filter((l) => l.gateway === id);
    const active = group.find((l) => l.active);
    const data = snapshots[id],
      test = data?.probe;
    const valid = recent(data?.time, 60) && recent(test?.checked_at, 420);
    const state = gatewayState(id);
    return card(
      id,
      node,
      "gateway",
      state,
      state === "up" ? "Healthy" : labels[state],
      `<span>Exit · ${escapeText(active?.node.name ?? "—")}</span>`,
      valid
        ? `${test.ok ? "Passed" : "Failed"} ${age(test.checked_at)}`
        : "Probe stale",
    );
  });
  const exits = exitsInOrder.map(([id, node]) => {
    const group = links.filter((l) => l.exit && l.id === id);
    const state = groupState(group);
    const active = group.filter((l) => l.active).length;
    const badge =
      state === "up" ? (active ? "Active" : "Standby") : labels[state];
    const passing = group.filter((l) => l.probe === true).length;
    return card(
      id,
      node,
      "exit",
      state,
      badge,
      `<span>${passing}/${group.length} probes passed</span>`,
      active ? `${active} selected` : state === "down" ? "Unavailable" : "",
      group,
    );
  });
  const columns = [
    ["Routers", routerCards],
    ["Gateways", gateways],
    ["Egress exits", exits],
  ];
  // Reserve one label row for every gateway-to-exit connection.
  $("nodes").style.setProperty(
    "--exit-height",
    gateways.length * exits.length * 74 + "px",
  );
  const focus = document.activeElement?.dataset.id;
  $("nodes").innerHTML = columns
    .map(
      ([title, cards]) =>
        `<div class="column"><h3>${title}</h3><div class="stack">${cards.join("")}</div></div>`,
    )
    .join("");
  if (focus) nodeElement(focus)?.focus({ preventScroll: true });
  drawPaths();
}

function nodeElement(id) {
  return document.querySelector(`[data-id="${CSS.escape(id)}"]`);
}
function drawPaths() {
  const canvas = $("paths").getBoundingClientRect();
  if (!canvas.width || !links.length) return;
  const boxes = (id) => nodeElement(id).getBoundingClientRect();
  const egress = links.filter((l) => l.exit);
  const stack = $("nodes").querySelector(".stack").getBoundingClientRect();
  const ordered = [...links].sort(
    (a, b) => Number(a.state === "up") - Number(b.state === "up"),
  );
  $("paths").innerHTML = ordered
    .map((link) => {
      const a = boxes(link.exit ? link.gateway : link.id);
      const b = boxes(link.exit ? link.id : link.gateway);
      const x = a.right - canvas.left,
        end = b.left - canvas.left;
      const offset = (matches, getPeer) => {
        const connected = links
          .filter(matches)
          .sort((a, b) => boxes(getPeer(a)).top - boxes(getPeer(b)).top);
        return (
          (connected.indexOf(link) - (connected.length - 1) / 2) *
          Math.min(20, 64 / connected.length)
        );
      };
      const y =
        a.top +
        a.height / 2 -
        canvas.top +
        (link.exit
          ? offset(
              (l) => l.exit && l.gateway === link.gateway,
              (l) => l.id,
            )
          : 0);
      const dest =
        b.top +
        b.height / 2 -
        canvas.top +
        (link.exit
          ? offset(
              (l) => l.id === link.id,
              (l) => l.gateway,
            )
          : offset(
              (l) => !l.exit && l.gateway === link.gateway,
              (l) => l.id,
            ));
      // Give crossing links separate labels and route through each label.
      const midY = link.exit
        ? stack.top -
          canvas.top +
          ((egress.indexOf(link) + 0.5) * stack.height) / egress.length
        : y;
      const midX = x + (end - x) * (link.exit ? 0.43 : 0.54);
      const curve = (x1, y1, x2, y2) => {
        const half = (x1 + x2) / 2;
        return `M${x1} ${y1} C${half} ${y1} ${half} ${y2} ${x2} ${y2}`;
      };
      const path =
        curve(x, y, midX - 54, midY) + curve(midX + 54, midY, end, dest);
      const dim = selected && ![link.gateway, link.id].includes(selected);
      const t = link.traffic;
      const title = `${topology.gateways[link.gateway].name} ↔ ${link.node.name}\n${t.detail}`;
      return `<g class="connection ${link.state} ${dim ? "dim" : ""}">
      <title>${escapeText(title)}</title>
      <path class="outline" d="${path}"/>
      <path class="line" d="${path}"/><circle cx="${x}" cy="${y}" r="3.5"/>
      <circle cx="${end}" cy="${dest}" r="3.5"/>
      <g class="meter" transform="translate(${midX} ${midY})">
        <rect x="-54" y="-29" width="108" height="58" rx="8"/>
        <text y="-12">${t.total} total</text>
        <text class="rx" y="4">↓ ${t.rx}</text>
        <text class="tx" y="20">↑ ${t.tx}</text>
      </g></g>`;
    })
    .join("");
}

function renderTable() {
  const rows = links.filter((l) => {
    if (selected && ![l.id, l.gateway].includes(selected)) return false;
    switch (filter) {
      case "BGP":
        return l.node.bgp;
      case "Routers":
        return !l.exit;
      case "Egress":
        return l.exit;
      case "Issues":
        return l.state !== "up";
      default:
        return true;
    }
  });
  $("count").textContent = rows.length;
  $("empty").hidden = !!rows.length;
  $("clear").hidden = !selected;
  if (selected)
    $("clear").textContent =
      nodeElement(selected).querySelector("strong").textContent + "  ×";
  $("rows").innerHTML = rows
    .map(
      (l) => `<tr>
    <td>${escapeText(topology.gateways[l.gateway].name)}</td>
    <td>${escapeText(l.node.name)}</td><td><code>${escapeText(l.peer?.interface)}</code></td>
    <td class="${l.tunnel === "down" ? "down" : ""}">${age(l.peer?.handshake)}</td>
    <td class="${l.bgp?.state === "Established" ? "up" : ""}">${escapeText(l.bgp?.state)}</td>
    <td>${l.bgp?.exported?.toLocaleString("en-US") ?? "—"}</td>
    <td class="rx" title="${exact(l.peer?.rx)}">${l.traffic.rx}<small>${volume(l.peer?.rx)}</small></td>
    <td class="tx" title="${exact(l.peer?.tx)}">${l.traffic.tx}<small>${volume(l.peer?.tx)}</small></td>
    <td title="${l.traffic.detail}">${l.traffic.total}</td>
    <td>${l.probe == null ? "—" : l.probe ? "Passed" : "Failed"}</td>
    <td><span class="badge ${l.state}">${labels[l.state]}</span></td></tr>`,
    )
    .join("");
}

function render() {
  if (!topology) return;
  const routers = entries(topology.routers).sort((a, b) =>
    a[1].gateway.localeCompare(b[1].gateway),
  );
  const exits = entries(topology.exits).sort(([a], [b]) => {
    const weight = (id) =>
      values(snapshots).filter((s) => s.active === id).length;
    return weight(b) - weight(a);
  });
  links = routers.map(([id, n]) => linkFor(n.gateway, id, n, false));
  for (const gateway of Object.keys(topology.gateways)) {
    for (const [id, node] of exits)
      links.push(linkFor(gateway, id, node, true));
  }
  const stale = Object.keys(topology.gateways).filter(
    (id) => !recent(snapshots[id]?.time, 60),
  );
  $("warning").hidden = !stale.length && !failed.length;
  $("warning").textContent = stale.length
    ? "Missing or stale snapshots · " + stale.join(", ")
    : "Using last snapshot · refresh failed for " + failed.join(", ");
  renderMetrics();
  renderNodes(exits);
  wan.render();
  renderTable();
  renderedAt = now();
}

async function read(path) {
  const response = await fetch(path, {
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(response.status);
  return response.json();
}
async function refresh() {
  if (busy) return;
  busy = true;
  $("refresh").disabled = true;
  try {
    topology ??= await read("topology.json");
    failed = [];
    await Promise.all(
      Object.keys(topology.gateways).map(async (id) => {
        try {
          const data = await read(encodeURIComponent(id) + ".json");
          if (!data.time || !data.links) throw new Error("Missing snapshot");
          snapshots[id] = data;
        } catch {
          failed.push(id);
        }
      }),
    );
    if (topology.probes) {
      try {
        wan.load(await read("reachability.json"));
      } catch {
        failed.push("WAN probes");
      }
    }
    lastRefresh = now();
    render();
  } catch (error) {
    $("warning").hidden = false;
    $("warning").textContent = "Unable to load topology. Retrying on refresh.";
    console.error(error);
  } finally {
    busy = false;
    $("refresh").disabled = false;
  }
}
function select(id) {
  selected = id === selected ? "" : id;
  render();
}
$("map").onclick = (e) => select(e.target.closest(".node")?.dataset.id ?? "");
$("clear").onclick = () => select("");
$("filters").onclick = (e) => {
  if (!e.target.matches("button")) return;
  filter = e.target.textContent;
  for (const button of $("filters").children)
    button.setAttribute("aria-pressed", button === e.target);
  renderTable();
};
$("refresh").innerHTML = icon("refresh");
$("refresh").onclick = refresh;
$("auto").onclick = () => {
  auto = !auto;
  $("auto").setAttribute("aria-pressed", auto);
  if (auto) refresh();
};
new ResizeObserver(drawPaths).observe($("nodes"));
setInterval(() => {
  $("updated").textContent = lastRefresh
    ? "Fetched " + age(lastRefresh)
    : "Waiting for data";
  if (now() - renderedAt >= 5) render();
}, 1000);
setInterval(() => {
  if (auto) refresh();
}, 15000);
refresh();
