// Detectline Status: reads the data and draws the page. Texts are written with textContent.
// Data comes from the Worker's /api/status (src/render.ts). Fake data (mock.js) can only be shown
// locally with ?scenario=..., so nobody can show a fake outage on the live page.

const REFRESH_MS = 60_000;
const LOCAL = location.hostname === "localhost" || location.hostname === "127.0.0.1";
const WINDOW = 90;

const HEADLINE = {
  operational: "All systems operational",
  degraded: "Some systems are degraded",
  outage: "Some systems are down",
  maintenance: "Scheduled maintenance in progress",
};

const DAY_TEXT = {
  none: "No data",
  operational: "No incidents",
  degraded: "degraded performance",
  outage: "outage",
  maintenance: "maintenance",
};

// Fixed SVGs (written by us); data never goes in here
const SVG = {
  check:
    '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M3.5 8.3l2.8 2.8 6.2-6.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  alert:
    '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M8 4v5M8 11.8v.2" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  cross:
    '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M5 5l6 6M11 5l-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  wrench:
    '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M9.8 3.2a3 3 0 0 0-3.6 3.6L3 10l3 3 3.2-3.2a3 3 0 0 0 3.6-3.6L11 8 8.9 7.1 8 5z" fill="currentColor"/></svg>',
  info: '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 9v5M10 6.3v.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  chevron:
    '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M6 3.5l4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
const DOT_ICON = {
  operational: "check",
  degraded: "alert",
  outage: "cross",
  maintenance: "wrench",
};

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, text) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  if (text != null) e.textContent = text;
  return e;
}

/** An element with a fixed SVG (only called with the SVG constants). */
function withIcon(tag, attrs, svgKey) {
  const e = el(tag, attrs);
  e.innerHTML = SVG[svgKey];
  return e;
}

const dot = (status) =>
  withIcon("span", { class: "dot", "data-tone": status }, DOT_ICON[status] ?? "check");

const fmtMonth = new Intl.DateTimeFormat("en", { month: "short", year: "numeric" });
const fmtDay = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const fmtTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** Uptime in the window, rounded down (a component that had problems never shows "100%"). */
function uptimeText(days) {
  const known = days.filter((d) => d.status !== "none");
  if (!known.length) return "No data yet";
  // Outage minutes count fully, degraded half, maintenance not at all (same as src/daily.ts)
  const lost = known.reduce((m, d) => m + (d.down ?? 0) + (d.slow ?? 0) / 2, 0);
  const p = Math.floor(Math.max(0, 100 - (lost / (known.length * 1440)) * 100) * 100) / 100;
  return `${p === 100 ? "100" : p.toFixed(2)}% uptime`;
}

function dayLabel(d) {
  if (d.status === "none") return DAY_TEXT.none;
  const parts = [
    d.down ? `${d.down} min ${DAY_TEXT.outage}` : "",
    d.slow ? `${d.slow} min ${DAY_TEXT.degraded}` : "",
    d.maint ? `${d.maint} min ${DAY_TEXT.maintenance}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : DAY_TEXT.operational;
}

// ---------- Overall status ----------
function renderOverall(data) {
  const box = $("overall");
  box.textContent = "";
  const band = el("div", { class: "overall__band", "data-tone": data.overall });
  band.append(dot(data.overall), el("h1", {}, data.incident?.title ?? HEADLINE[data.overall]));
  const body = el("div", { class: "overall__body" });
  if (data.incident) {
    const list = el("div", { class: "overall__incident" });
    for (const u of data.incident.updates) {
      const item = el("div", { class: "update" });
      const meta = el("p", { class: "update__meta" });
      meta.append(
        el("strong", {}, u.label),
        document.createTextNode(` · ${fmtTime.format(new Date(u.at))}`),
      );
      item.append(meta, el("p", {}, u.body));
      list.appendChild(item);
    }
    body.appendChild(list);
  } else {
    body.appendChild(el("p", {}, data.summary));
  }
  box.append(band, body);
}

// ---------- Services ----------
let page = 0; // 0: the latest 90 days
const open = new Set();

function windowOf(days) {
  const end = days.length - page * WINDOW;
  return days.slice(Math.max(0, end - WINDOW), end);
}

function bars(days) {
  const wrap = el("div", { class: "bars", role: "list" });
  for (const d of days) {
    const b = el("button", {
      class: "bar",
      type: "button",
      role: "listitem",
      "data-s": d.status,
    });
    const date = fmtDay.format(new Date(`${d.date}T12:00:00Z`));
    b.setAttribute("aria-label", `${date}: ${dayLabel(d)}`);
    b.dataset.tipTitle = date;
    b.dataset.tip = dayLabel(d);
    wrap.appendChild(b);
  }
  return wrap;
}

function row(item, { sub = false, toggle = null } = {}) {
  const wrap = el(sub ? "li" : "div", { class: sub ? "sub" : "svc" });
  const r = el("div", { class: "svc__row" });
  const name = el("div", { class: "svc__name" });
  name.append(dot(item.status), el("span", { class: "svc__title" }, item.name));
  const info = withIcon(
    "button",
    { class: "info", type: "button", "aria-label": `About ${item.name}` },
    "info",
  );
  info.dataset.tip = item.description;
  name.appendChild(info);
  if (toggle) name.appendChild(toggle);
  const days = windowOf(item.days);
  r.append(name, el("span", { class: "uptime" }, uptimeText(days)));
  wrap.append(r, bars(days));
  return wrap;
}

function renderServices(data) {
  const box = $("services");
  box.textContent = "";
  for (const s of data.services) {
    const isOpen = open.has(s.id);
    const toggle = el("button", { class: "more", type: "button", "aria-expanded": String(isOpen) });
    toggle.append(document.createTextNode(`${s.components.length} components`));
    toggle.insertAdjacentHTML("beforeend", SVG.chevron);
    toggle.addEventListener("click", () => {
      if (open.has(s.id)) open.delete(s.id);
      else open.add(s.id);
      renderServices(data);
    });
    const svc = row(s, { toggle });
    if (isOpen) {
      const list = el("ul", { class: "subs", "aria-label": `${s.name} components` });
      for (const c of s.components) list.appendChild(row(c, { sub: true }));
      svc.appendChild(list);
    }
    box.appendChild(svc);
  }
  renderRange(data);
}

function renderRange(data) {
  const days = data.services[0].days;
  const shown = windowOf(days);
  const from = new Date(`${shown[0].date}T12:00:00Z`);
  const to = new Date(`${shown.at(-1).date}T12:00:00Z`);
  $("range").textContent = `${fmtMonth.format(from)} - ${fmtMonth.format(to)}`;
  $("prev").disabled = (page + 1) * WINDOW >= days.length;
  $("next").disabled = page === 0;
}

// ---------- Outage history ----------
const KIND_TEXT = { outage: "went offline", degraded: "was slow" };
const fmtWhen = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** Duration: at least "1m", since measurements are per minute. */
function duration(from, to) {
  const min = Math.max(1, Math.round((to - from) / 60_000));
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

function renderHistory(data) {
  const list = $("history");
  list.textContent = "";
  const items = data.history ?? [];
  if (!items.length) {
    list.appendChild(el("li", { class: "history__empty" }, "No incidents in the last 90 days."));
    return;
  }
  for (const h of items) {
    const live = h.endedAt === null;
    const li = el("li", { class: "history__item", "data-tone": h.kind });
    if (live) li.setAttribute("data-live", "");
    const text = el("p", { class: "history__text" });
    text.append(
      el("strong", {}, h.name),
      document.createTextNode(` ${KIND_TEXT[h.kind] ?? "had a problem"}`),
    );
    const start = new Date(h.startedAt);
    const when = el("p", { class: "history__when" });
    when.append(
      document.createTextNode(`${fmtWhen.format(start)} · `),
      el("span", {}, live ? "ongoing" : duration(start, new Date(h.endedAt))),
    );
    li.append(el("span", { class: "history__mark", "aria-hidden": "true" }), text, when);
    list.appendChild(li);
  }
}

// ---------- İpucu ----------
function setupTooltip() {
  const tip = $("tip");
  const target = (e) => e.target.closest?.("[data-tip]");
  const show = (t) => {
    tip.textContent = "";
    if (t.dataset.tipTitle) tip.appendChild(el("strong", {}, t.dataset.tipTitle));
    tip.appendChild(document.createTextNode(t.dataset.tip));
    tip.hidden = false;
    const r = t.getBoundingClientRect();
    const w = tip.offsetWidth;
    tip.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2))}px`;
    const above = r.top - tip.offsetHeight - 8;
    tip.style.top = `${above > 8 ? above : r.bottom + 8}px`;
  };
  const hide = () => (tip.hidden = true);
  document.addEventListener("mouseover", (e) => (target(e) ? show(target(e)) : null));
  document.addEventListener("mouseout", (e) => (target(e) ? hide() : null));
  document.addEventListener("focusin", (e) => (target(e) ? show(target(e)) : hide()));
  window.addEventListener("scroll", hide, { passive: true });
}

// ---------- Data ----------
let data;

async function load() {
  const scenario = new URLSearchParams(location.search).get("scenario");
  if (LOCAL && scenario) {
    const { mockStatus } = await import("./mock.js");
    return mockStatus(scenario);
  }
  const res = await fetch("/api/status", { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
}

/** Data couldn't be loaded: previous data stays if there is any, otherwise an explanatory card. */
function renderUnavailable() {
  const box = $("overall");
  box.textContent = "";
  const band = el("div", { class: "overall__band", "data-tone": "maintenance" });
  band.append(dot("maintenance"), el("h1", {}, "Status is temporarily unavailable"));
  const body = el("div", { class: "overall__body" });
  body.appendChild(
    el("p", {}, "We couldn't load the latest status. This page will retry automatically."),
  );
  box.append(band, body);
}

async function refresh() {
  try {
    data = await load();
  } catch {
    if (!data) {
      renderUnavailable();
      document.documentElement.classList.add("is-ready");
    }
    return;
  }
  renderOverall(data);
  renderServices(data);
  renderHistory(data);
  document.title =
    data.overall === "operational"
      ? "Status · Detectline"
      : `${HEADLINE[data.overall]} · Detectline`;
  document.documentElement.classList.add("is-ready");
}

$("prev").addEventListener("click", () => {
  page += 1;
  renderServices(data);
});
$("next").addEventListener("click", () => {
  page = Math.max(0, page - 1);
  renderServices(data);
});
$("year").textContent = String(new Date().getFullYear());
setupTooltip();
await refresh();
setInterval(refresh, REFRESH_MS);
