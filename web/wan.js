"use strict";

const wan = (() => {
  const el = (id) => document.getElementById(id);
  const local = (minute) => new Date(minute * 60000);
  const wallTime = (minute) => {
    const date = local(minute);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
  };
  const display = (minute) =>
    local(minute).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  const state = (value) => (value == null ? "unknown" : value ? "up" : "down");
  const label = (value) =>
    `<span class="${state(value)}">${labels[state(value)]}</span>`;
  const paths = () =>
    Object.entries(topology.probes).flatMap(([site, targets]) =>
      targets.map((target) => [site, target]),
    );
  const name = (site, target) =>
    `${escapeText(topology.routers[site].name)} <span class="arrow">→</span> ${escapeText(topology.gateways[target].name)}`;
  let latest,
    autoTime,
    historical,
    start,
    series,
    selection = null,
    minutes = 60;
  let chartRequest = 0,
    detailRequest = 0,
    chartError = false,
    detailError = false;
  const live = () => selection === null;
  const currentMinute = () => Math.floor(now() / 60);
  const last = () =>
    Math.min(currentMinute(), Math.floor((latest?.time ?? now()) / 60));
  const metric = () => el("metric").value;
  const chosen = () => selection ?? last();

  function transfer(item) {
    if (!item) return "—";
    const bytes =
      item.bytes == null ? "—" : item.bytes.toLocaleString("en-US") + " B";
    const message = item.ok ? item.ms + " ms" : item.error;
    return `<span class="transfer ${state(item.ok)}">${bytes} <small>${escapeText(message)}</small></span>`;
  }

  function render() {
    if (!topology?.probes) return;
    el("reach").hidden = false;
    const valid = live()
      ? recent(latest?.time, 150)
      : historical?.minute === selection;
    const sites = valid ? (live() ? latest : historical).sites : {};
    const noData = !Object.keys(sites).length;
    el("reach-time").textContent = live()
      ? valid
        ? "Tested " + age(latest.time)
        : "Waiting for fresh results"
      : "Historical";
    el("inspect-time").textContent = display(chosen());
    el("live").setAttribute("aria-pressed", live());
    el("later").disabled = live() || start + minutes > currentMinute();
    el("next-minute").disabled = chosen() >= last();
    el("zone").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
    el("wan-error").hidden = !chartError && !detailError;
    el("wan-error").textContent = detailError
      ? "Unable to load the selected minute."
      : "Timeline unavailable. Retry with Refresh.";
    const hint = el("hint");
    if (!el("lanes").matches(":hover")) {
      hint.textContent =
        series?.first != null && chosen() < series.first
          ? "History starts " + display(series.first)
          : noData
            ? "No measurements for this minute"
            : values(sites).some((group) => values(group).some((r) => r.legacy))
              ? "Earlier history covers the exit IP only"
              : "Select a time on any row to inspect all paths";
    }
    el("probes").innerHTML = paths()
      .map(([site, target]) => {
        const row = sites[site]?.[target];
        const transfers = row?.transfers;
        const success = row?.lastSuccess;
        const lastText = success
          ? live()
            ? age(success)
            : display(Math.floor(success / 60))
          : "—";
        const proxy = row?.legacy ? null : row?.ok;
        return `<tr><td>${name(site, target)}</td>
        <td class="${state(row?.tcp)}">${row?.tcp ? row.ms + " ms" : labels[state(row?.tcp)]}</td>
        <td>${row?.healthResult?.error ? `<span class="${state(row.health)}">${escapeText(row.healthResult.error)}</span>` : label(row?.health)}</td>
        <td>${transfers?.direct ? transfer(transfers.direct) : label(row?.https)}</td>
        <td><span class="badge ${state(proxy)}">${labels[state(proxy)]}</span></td>
        <td class="${state(row?.auth)}">${escapeText(row?.exit || row?.echo?.error || labels[state(row?.auth)])}</td>
        <td>${transfers?.reality?.map(transfer).join("") || "—"}</td>
        <td title="${success ? escapeText(new Date(success * 1000).toLocaleString()) : ""}">${lastText}</td></tr>`;
      })
      .join("");
  }

  function indicator() {
    if (!series) return;
    const pos = (chosen() - start + 0.5) / minutes;
    for (const cursor of el("lanes").querySelectorAll(".cursor")) {
      cursor.style.left = pos * 100 + "%";
    }
  }

  function draw() {
    const step = series.step;
    const count = minutes / step;
    const tickText = (i) => {
      const date = local(start + Math.round((i * (minutes - 1)) / 4));
      return date.toLocaleString(
        undefined,
        minutes > 1440
          ? { day: "numeric", month: "short" }
          : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
      );
    };
    el("ticks").innerHTML = [0, 1, 2, 3, 4]
      .map((i) => `<span>${tickText(i)}</span>`)
      .join("");
    el("lanes").replaceChildren();
    for (const [site, target] of paths()) {
      let passed = 0,
        total = 0;
      const buckets = new Array(count);
      for (const [
        source,
        dest,
        index,
        good,
        n,
        failed,
        end,
      ] of series.samples) {
        if (site !== source || target !== dest) continue;
        buckets[index] = { good, n, failed, end };
        passed += good;
        total += n;
      }
      const percent = total ? ((100 * passed) / total).toFixed(1) + "%" : "—";
      const lane = document.createElement("div");
      lane.className = "lane";
      lane.innerHTML = `<span>${name(site, target)}</span>
        <button class="track"><canvas></canvas><i class="cursor"></i></button>
        <span class="score ${total ? (passed === total ? "up" : passed ? "degraded" : "down") : "unknown"}" title="${passed} passed of ${total} measured">${percent}</span>`;
      const track = lane.querySelector("button");
      track.setAttribute(
        "aria-label",
        lane.firstChild.textContent + " · " + percent + " passed",
      );
      const canvas = lane.querySelector("canvas");
      canvas.width = count * 12;
      canvas.height = 32;
      const ctx = canvas.getContext("2d");
      for (let i = 0; i < count; i++) {
        const sample = buckets[i];
        if (!sample) continue;
        ctx.fillStyle =
          sample.good === sample.n
            ? "#49cba1"
            : sample.good
              ? "#f5b963"
              : "#f46c80";
        ctx.fillRect(i * 12, 0, count <= 60 ? 11 : 12, 32);
        if (sample.n < step) {
          ctx.fillStyle = "#151b29";
          ctx.fillRect(i * 12, 24, 12, 8);
        }
      }
      function indexAt(event) {
        const box = track.getBoundingClientRect();
        return Math.min(
          count - 1,
          Math.max(
            0,
            Math.floor((count * (event.clientX - box.left)) / box.width),
          ),
        );
      }
      track.onpointermove = (event) => {
        const i = indexAt(event),
          sample = buckets[i];
        const from = start + i * step;
        const period =
          step === 1
            ? display(from)
            : display(from) + " – " + display(from + step - 1);
        const summary = sample
          ? `${sample.good}/${sample.n} passed · ${step - sample.n} missing`
          : "No data";
        el("hint").textContent = period + " · " + summary;
        for (const cursor of el("lanes").querySelectorAll(".cursor"))
          cursor.style.left = ((i + 0.5) * 100) / count + "%";
      };
      track.onpointerleave = () => {
        indicator();
        el("hint").textContent = "";
      };
      track.onclick = (event) => {
        const i = event.detail
          ? indexAt(event)
          : Math.floor((chosen() - start) / step);
        const sample = buckets[i];
        choose(sample?.failed ?? sample?.end ?? start + i * step);
      };
      el("lanes").append(lane);
    }
    indicator();
  }

  async function chart() {
    const id = ++chartRequest;
    series = null;
    el("lanes").replaceChildren();
    el("ticks").replaceChildren();
    try {
      const data = await read(
        `wan-history?start=${start}&minutes=${minutes}&metric=${metric()}`,
      );
      if (id !== chartRequest) return;
      series = data;
      chartError = false;
      draw();
    } catch {
      if (id === chartRequest) chartError = true;
    }
    render();
  }

  function field() {
    autoTime = wallTime(chosen());
    el("moment").value = autoTime;
    el("moment").max = wallTime(currentMinute());
  }

  async function choose(minute, center = false) {
    const id = ++detailRequest;
    selection = minute === null ? null : Math.min(minute, currentMinute());
    historical = null;
    detailError = false;
    field();
    const previous = start;
    if (live()) start = last() - minutes + 1;
    else if (center || selection < start || selection >= start + minutes)
      start = Math.min(
        currentMinute() - minutes + 1,
        selection - Math.floor(minutes / 2),
      );
    if (start !== previous || !series) chart();
    else indicator();
    render();
    if (live()) return;
    try {
      const data = await read("wan-history?minute=" + selection);
      if (id === detailRequest) historical = data;
    } catch {
      if (id === detailRequest) detailError = true;
    }
    render();
  }

  el("windows").onclick = (e) => {
    if (!e.target.matches("button")) return;
    minutes = Number(e.target.value);
    for (const button of el("windows").children)
      button.setAttribute("aria-pressed", button === e.target);
    start = undefined;
    choose(selection, true);
  };
  el("earlier").onclick = () => {
    start -= minutes;
    series = null;
    choose(start + minutes - 1);
  };
  el("later").onclick = () => {
    if (start + 2 * minutes >= last() + 1) choose(null);
    else {
      start += minutes;
      series = null;
      choose(start + minutes - 1);
    }
  };
  el("metric").onchange = chart;
  el("live").onclick = () => {
    choose(null);
    refresh();
  };
  el("back-minute").onclick = () => choose(chosen() - 1);
  el("next-minute").onclick = () => choose(chosen() + 1);
  el("jump").onclick = () => {
    const input = el("moment");
    input.max = wallTime(currentMinute());
    if (input.reportValidity() && input.value)
      choose(Math.floor(new Date(input.value).getTime() / 60000), true);
  };
  el("moment").onkeydown = (e) => {
    if (e.key === "Enter") el("jump").click();
  };

  function load(data) {
    const changed = latest?.time !== data.time;
    if (
      !latest &&
      !Object.values(data.sites).some((group) =>
        Object.values(group).some((row) => row.transfers?.direct),
      )
    )
      el("metric").value = "auth";
    latest = data;
    if (live() && (changed || chartError)) {
      start = last() - minutes + 1;
      if (
        document.activeElement !== el("moment") &&
        (!el("moment").value || el("moment").value === autoTime)
      )
        field();
      chart();
    } else if (!live() && (detailError || chartError)) choose(selection);
    render();
  }
  return { render, load };
})();
