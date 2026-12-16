/**
 * A local HTML page for false alarm review (produced by review-runs, false-alarms.ts).
 *
 * A single file that loads nothing from outside and connects nowhere: it contains (masked) run data from
 * customer sites and is only opened locally. Cards come from traces; for each run the reviewer picks a
 * decision (real bug / false alarm / not sure) and, for a false alarm, a category and a note.
 * Progress stays in the browser (localStorage), and "Download" saves review.json.
 *
 * Security: data is embedded in the page as JSON with "<" escaped ("</script>" in the data can't break
 * the page); everything is written to the screen with textContent, never interpreted as HTML.
 */
import { createHash } from "node:crypto";
import {
  CATEGORY_TEXT,
  FALSE_ALARM_CATEGORIES,
  type ReviewCard,
  type ReviewFile,
} from "./false-alarms";

export interface ReviewPageOptions {
  /** If set, a link on each card to the run page in the dashboard (screenshots, video). */
  webOrigin?: string;
  generatedAt?: string;
}

/** Embedded JSON: "<" and line separators are escaped (can't escape the script tag). */
// The backslash by character code: no escape sequence in the source that could be interpreted
const unicodeEscape = (code: number) =>
  `${String.fromCharCode(92)}u${code.toString(16).padStart(4, "0")}`;
const embed = (value: unknown) =>
  JSON.stringify(value)
    .split("<")
    .join(unicodeEscape(0x3c))
    .split(String.fromCharCode(0x2028))
    .join(unicodeEscape(0x2028))
    .split(String.fromCharCode(0x2029))
    .join(unicodeEscape(0x2029));

export function renderReviewPage(
  cards: ReviewCard[],
  initial: ReviewFile = { version: 1, reviews: {} },
  options: ReviewPageOptions = {},
): string {
  // The same set of runs uses the same record (progress isn't lost when the page is regenerated)
  const datasetId = createHash("sha256")
    .update(
      cards
        .map((c) => c.runId)
        .sort()
        .join(","),
    )
    .digest("hex")
    .slice(0, 12);
  const data = {
    datasetId,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    webOrigin: options.webOrigin?.replace(/\/$/, "") ?? "",
    categories: FALSE_ALARM_CATEGORIES.map((id) => ({ id, text: CATEGORY_TEXT[id] })),
    cards,
    initial: initial.reviews,
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<title>False alarm review</title>
<style>${CSS}</style>
</head>
<body>
<header class="top">
  <div class="top__row">
    <h1>False alarm review</h1>
    <div class="top__actions">
      <label class="btn btn--ghost">Load file<input id="import" type="file" accept="application/json" hidden></label>
      <button id="download" class="btn">Download (review.json)</button>
    </div>
  </div>
  <div class="top__row top__row--meta">
    <p id="meta" class="muted"></p>
    <label class="filter">Show
      <select id="filter">
        <option value="all">All</option>
        <option value="todo">Not reviewed</option>
        <option value="false_alarm">False alarm</option>
        <option value="real_bug">Real bug</option>
        <option value="unsure">Not sure</option>
      </select>
    </label>
  </div>
  <div class="progress"><div id="bar" class="progress__bar"></div></div>
</header>
<main id="cards"></main>
<p id="empty" class="muted empty" hidden>No runs for this filter.</p>
<script id="data" type="application/json">${embed(data)}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

const CSS = `
:root{--bg:#f6f7fb;--card:#fff;--ink:#14172e;--muted:#5d6385;--line:#e2e4ef;--accent:#4f5cf0;
--on-accent:#fff;--bug:#c4383d;--bug-bg:#fdecec;--fa:#a15c07;--fa-bg:#fdf1dc;--ok:#17805b;--ok-bg:#e3f6ee;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#0f1120;--card:#171a2e;--ink:#e8eaff;--muted:#9aa0c7;--line:#2a2e4a;--accent:#8d95ff;
--on-accent:#0f1120;--bug:#ff7b80;--bug-bg:#3a1c20;--fa:#f0a640;--fa-bg:#33270f;--ok:#4fd6a2;--ok-bg:#12302a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.top{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--line);padding:14px 16px 0}
.top__row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;max-width:960px;margin:0 auto}
.top__row--meta{margin-top:6px}
h1{font-size:18px;margin:0}
.top__actions{display:flex;gap:8px}
.btn{border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);border-radius:8px;padding:7px 12px;font:inherit;cursor:pointer}
.btn--ghost{background:transparent;color:var(--accent)}
.muted{color:var(--muted);margin:0}
.filter{display:flex;gap:6px;align-items:center;color:var(--muted)}
select,textarea{font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 8px}
.progress{max-width:960px;margin:10px auto 0;height:4px;background:var(--line);border-radius:4px;overflow:hidden}
.progress__bar{height:100%;width:0;background:var(--accent);transition:width .2s}
main{max-width:960px;margin:0 auto;padding:16px;display:grid;gap:14px}
.card{min-width:0;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;display:grid;gap:10px}
.card>*{min-width:0}
.card[data-verdict="false_alarm"]{border-left:4px solid var(--fa)}
.card[data-verdict="real_bug"]{border-left:4px solid var(--bug)}
.card[data-verdict="unsure"]{border-left:4px solid var(--muted)}
.card__head{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:baseline;color:var(--muted);font-size:13px}
.card__site{color:var(--ink);font-weight:600;font-size:15px}
.card__id{font-family:var(--mono);font-size:12px;overflow-wrap:anywhere}
.card__pr{margin:0;font-weight:500}
.summary{margin:0;padding:10px 12px;border-radius:8px;background:var(--bg);white-space:pre-wrap;overflow-wrap:anywhere}
.label{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:0 0 4px}
.steps{margin:0;padding:0;list-style:none;display:grid;gap:6px}
.steps li{border:1px solid var(--line);border-radius:8px;padding:8px 10px;overflow-wrap:anywhere}
.mono{font-family:var(--mono);font-size:12px}
.err{color:var(--bug);white-space:pre-wrap}
.badges{display:flex;flex-wrap:wrap;gap:6px}
.badge{font-size:12px;border-radius:999px;padding:2px 9px;background:var(--bg);border:1px solid var(--line)}
.badge--fa{background:var(--fa-bg);color:var(--fa);border-color:transparent}
.badge--bug{background:var(--bug-bg);color:var(--bug);border-color:transparent}
.badge--ok{background:var(--ok-bg);color:var(--ok);border-color:transparent}
details summary{cursor:pointer;color:var(--muted)}
.decide{display:grid;gap:8px;border-top:1px solid var(--line);padding-top:10px}
.choices{display:flex;flex-wrap:wrap;gap:6px}
.choice{border:1px solid var(--line);background:transparent;color:var(--ink);border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer}
.choice[aria-pressed="true"][data-v="real_bug"]{background:var(--bug-bg);color:var(--bug);border-color:var(--bug)}
.choice[aria-pressed="true"][data-v="false_alarm"]{background:var(--fa-bg);color:var(--fa);border-color:var(--fa)}
.choice[aria-pressed="true"][data-v="unsure"]{background:var(--bg);border-color:var(--muted)}
textarea{width:100%;min-height:56px;resize:vertical}
.decide select{width:100%;max-width:100%}
a{color:var(--accent)}
.empty{text-align:center;padding:40px}
`;

// Runs in the browser. Data is only written with textContent.
const SCRIPT = `
(function(){
  var D = JSON.parse(document.getElementById("data").textContent);
  var KEY = "dl-review:" + D.datasetId;
  var state = {};
  Object.keys(D.initial || {}).forEach(function(k){ state[k] = D.initial[k]; });
  try { var saved = JSON.parse(localStorage.getItem(KEY) || "{}"); Object.keys(saved).forEach(function(k){ state[k] = saved[k]; }); } catch (e) {}
  function persist(){ try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} render(); }
  var VERDICTS = [["real_bug","Real bug"],["false_alarm","False alarm"],["unsure","Not sure"]];
  function el(tag, cls, text){ var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function section(title, body){ var w = el("div"); w.appendChild(el("p","label",title)); w.appendChild(body); return w; }

  function card(c){
    var r = state[c.runId] || {};
    var root = el("article","card"); root.dataset.run = c.runId; if (r.verdict) root.dataset.verdict = r.verdict;
    var head = el("div","card__head");
    head.appendChild(el("span","card__site", c.repo || c.site));
    if (c.repo) head.appendChild(el("span", null, c.site));
    head.appendChild(el("span", null, c.device || "desktop"));
    head.appendChild(el("span", null, c.capturedAt.slice(0,16).replace("T"," ")));
    head.appendChild(el("span","card__id", c.runId));
    if (D.webOrigin) { var a = el("a", null, "Open in dashboard"); a.href = D.webOrigin + "/dashboard/runs/" + encodeURIComponent(c.runId); a.target = "_blank"; a.rel = "noopener noreferrer"; head.appendChild(a); }
    root.appendChild(head);
    if (c.prTitle) root.appendChild(el("p","card__pr","PR: " + c.prTitle));
    var flow = el("details"); flow.appendChild(el("summary", null, "Flow: " + c.flow)); flow.appendChild(el("p","summary", c.instructions)); root.appendChild(flow);
    root.appendChild(section("Agent summary", el("p","summary", c.summary)));
    if (c.failedSteps.length) {
      var ul = el("ul","steps");
      c.failedSteps.forEach(function(s){ var li = el("li"); li.appendChild(el("div","mono",(s.step != null ? "#" + s.step + " " : "") + s.action + " " + s.input)); li.appendChild(el("div","err mono", s.error)); ul.appendChild(li); });
      root.appendChild(section("Failed steps (" + c.failedSteps.length + ")", ul));
    }
    if (c.findings.length) { var fl = el("ul","steps"); c.findings.forEach(function(f){ fl.appendChild(el("li","mono", f)); }); root.appendChild(section("Measured findings", fl)); }
    var badges = el("div","badges");
    if (c.reproduction) badges.appendChild(el("span","badge " + (c.reproduction.indexOf("not_reproduced") === 0 ? "badge--fa" : c.reproduction.indexOf("reproduced") === 0 ? "badge--bug" : ""), "Reproduction: " + c.reproduction));
    if (c.autoLabel) badges.appendChild(el("span","badge " + (c.autoLabel === "false_alarm" ? "badge--fa" : "badge--ok"), "Automatic label: " + (c.autoLabel === "false_alarm" ? "false alarm" : "real bug")));
    badges.appendChild(el("span","badge mono","prompt " + c.promptVersion.slice(0,15)));
    root.appendChild(badges);
    if (c.judge) {
      var j = c.judge;
      var SUG = { real_bug: "real bug", false_alarm: "false alarm", unsure: "not sure" };
      var VER = { correct: "result correct", incorrect: "result wrong", unclear: "unclear" };
      var jb = el("div","badges");
      if (j.suggestion) jb.appendChild(el("span","badge " + (j.suggestion === "false_alarm" ? "badge--fa" : j.suggestion === "real_bug" ? "badge--bug" : ""), "Judge suggestion: " + (SUG[j.suggestion] || j.suggestion)));
      jb.appendChild(el("span","badge", (VER[j.verdict] || j.verdict) + " · confidence " + j.confidence));
      if (j.promptInjection) jb.appendChild(el("span","badge badge--fa","prompt injection"));
      if (j.blocked && j.blocked !== "none") jb.appendChild(el("span","badge badge--fa","blocked: " + j.blocked));
      var jw = section("Judge model suggestion (" + j.model + ", your call)", el("p","summary", j.reason));
      jw.appendChild(jb);
      root.appendChild(jw);
    }

    var decide = el("div","decide");
    var choices = el("div","choices"); choices.setAttribute("role","group"); choices.setAttribute("aria-label","Decision");
    VERDICTS.forEach(function(v){
      var b = el("button","choice", v[1]); b.type = "button"; b.dataset.v = v[0]; b.setAttribute("aria-pressed", String(r.verdict === v[0]));
      b.addEventListener("click", function(){ var cur = state[c.runId] || {}; state[c.runId] = { verdict: v[0], category: v[0] === "false_alarm" ? cur.category : undefined, note: cur.note, reviewedAt: new Date().toISOString() }; persist(); });
      choices.appendChild(b);
    });
    decide.appendChild(choices);
    if (r.verdict === "false_alarm") {
      var sel = el("select"); sel.setAttribute("aria-label","Category");
      var none = el("option", null, "Pick a category…"); none.value = ""; sel.appendChild(none);
      D.categories.forEach(function(cat){ var o = el("option", null, cat.id + ": " + cat.text); o.value = cat.id; if (r.category === cat.id) o.selected = true; sel.appendChild(o); });
      sel.addEventListener("change", function(){ state[c.runId].category = sel.value || undefined; state[c.runId].reviewedAt = new Date().toISOString(); persist(); });
      decide.appendChild(sel);
    }
    var note = el("textarea"); note.placeholder = "Note (optional): why?"; note.value = r.note || ""; note.setAttribute("aria-label","Note");
    note.addEventListener("change", function(){ var cur = state[c.runId] || { verdict: "unsure" }; cur.note = note.value.trim() || undefined; cur.reviewedAt = new Date().toISOString(); state[c.runId] = cur; persist(); });
    decide.appendChild(note);
    root.appendChild(decide);
    return root;
  }

  function render(){
    var f = document.getElementById("filter").value;
    var list = document.getElementById("cards"); var y = window.scrollY;
    list.textContent = "";
    var shown = 0;
    D.cards.forEach(function(c){
      var v = (state[c.runId] || {}).verdict;
      if (f === "todo" ? v : f !== "all" && v !== f) return;
      list.appendChild(card(c)); shown++;
    });
    document.getElementById("empty").hidden = shown > 0;
    var done = D.cards.filter(function(c){ return state[c.runId] && state[c.runId].verdict; });
    var fa = done.filter(function(c){ return state[c.runId].verdict === "false_alarm"; }).length;
    var bug = done.filter(function(c){ return state[c.runId].verdict === "real_bug"; }).length;
    document.getElementById("meta").textContent = D.cards.length + " failed runs · " + done.length + " reviewed · " + bug + " real bugs · " + fa + " false alarms · " + (done.length - fa - bug) + " not sure";
    document.getElementById("bar").style.width = (D.cards.length ? done.length / D.cards.length * 100 : 0) + "%";
    window.scrollTo(0, y);
  }

  document.getElementById("filter").addEventListener("change", render);
  document.getElementById("download").addEventListener("click", function(){
    var reviews = {};
    Object.keys(state).forEach(function(k){ var r = state[k]; if (!r || !r.verdict) return; var o = { verdict: r.verdict }; if (r.verdict === "false_alarm" && r.category) o.category = r.category; if (r.note) o.note = r.note; if (r.reviewedAt) o.reviewedAt = r.reviewedAt; reviews[k] = o; });
    var blob = new Blob([JSON.stringify({ version: 1, reviews: reviews }, null, 2)], { type: "application/json" });
    var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "review.json"; document.body.appendChild(a); a.click(); a.remove();
  });
  document.getElementById("import").addEventListener("change", function(e){
    var file = e.target.files && e.target.files[0]; if (!file) return;
    file.text().then(function(t){ var j = JSON.parse(t); if (j.version !== 1 || !j.reviews) throw new Error("bad"); Object.keys(j.reviews).forEach(function(k){ state[k] = j.reviews[k]; }); persist(); })
      .catch(function(){ alert("This isn't a review.json file."); });
  });
  render();
})();
`;
