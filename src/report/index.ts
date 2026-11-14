import type { Entry } from "../history/index.js";
import type { Verdict } from "../checkers/index.js";
export interface Result {
  scenario: string;
  seed: number;
  bot: string;
  faults_fired: number;
  verdicts: Verdict[];
  reproduced: string;
  intent_errors: { id: string; message: string }[];
}
const escape = (value: unknown): string =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
export function html(result: Result, history: Entry[]): string {
  const autonomous = history.some(
    (e) => e.event === "workload_started" && e.data.mode === "autonomous",
  );
  const issued = history.filter((e) => e.event === "intent").length;
  const completed = history.filter(
    (e) => e.event === "intent_completed",
  ).length;
  const executed = new Set(
    history.filter((e) => e.event === "fill").map((e) => e.data.order_id),
  ).size;
  const evidence = new Set(result.verdicts.flatMap((v) => v.evidence));
  const final = history.findLast((e) => e.event === "final_state");
  const safe = result.verdicts.every((v) => v.pass);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Faultline · ${escape(result.scenario)}</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}body{font:16px/1.6 system-ui;background:#0b1220;color:#e2e8f0;max-width:1100px;margin:40px auto;padding:0 24px}h1{font-size:40px;margin-bottom:0}h2{font-size:21px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px}article,.panel{background:#172338;padding:20px;border:1px solid #2b3b53;border-radius:12px;margin:16px 0}.pass{color:#86efac}.fail{color:#fca5a5}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 monospace}a{color:#93c5fd}small,.muted{color:#a5b4ca}details{border-bottom:1px solid #2b3b53;padding:10px}details:target{outline:2px solid #fbbf24}summary{cursor:pointer}nav{display:flex;gap:20px;flex-wrap:wrap}.metric{font-size:28px;font-weight:700}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:10px;border-bottom:1px solid #2b3b53;overflow-wrap:anywhere}button{font:inherit;color:#e2e8f0;background:#223552;border:1px solid #64748b;padding:8px 14px;border-radius:6px;cursor:pointer}button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid #fbbf24}
</style></head><body><header><p class="muted">EXCHANGE FAILURE TESTING</p><h1>Faultline</h1><p>${escape(result.scenario)} · ${escape(result.bot)} · seed ${result.seed}</p><h2 class="${safe ? "pass" : "fail"}">${safe ? "Safety checks passed" : "Correctness failure detected"}</h2><p>${result.faults_fired} faults fired · ${escape(result.reproduced)} runs failed <span class="muted">(failures / attempts)</span></p>${autonomous ? `<p class="muted">Autonomous workload: duplicate verdicts are control-run comparisons, not proof of intent-level uniqueness. <a href="control/report.html">Fault-free control report</a></p>` : ""}<nav><a href="#verdicts">Verdicts</a><a href="#outcomes">Outcomes</a><a href="#history">Evidence &amp; history</a><a href="result.json">Result JSON</a><a href="history.jsonl">Raw history</a></nav></header>
<section class="grid" aria-label="Workload summary"><article><div class="metric">${autonomous ? "—" : issued}</div>Intents issued</article><article><div class="metric">${autonomous ? "—" : completed}</div>Intents acknowledged as complete</article><article><div class="metric">${executed}</div>Orders with executions</article></section>
<section id="verdicts" class="grid">${result.verdicts.map((v) => `<article><h2 class="${v.pass ? "pass" : "fail"}">${v.pass ? "PASS" : "FAIL"} · ${escape(v.rule)}</h2><p>${escape(v.note ?? "")}</p>${v.recovery_ms !== undefined ? `<p>Observed settlement recovery: ${v.recovery_ms === null ? "not recovered" : `${v.recovery_ms} ms`}</p>` : ""}${v.longest_divergence_ms !== undefined ? `<p>Longest observed divergence: ${v.longest_divergence_ms} ms</p>` : ""}${v.evidence.map((seq) => `<a href="#seq-${seq}">Evidence #${seq}</a> `).join("")}</article>`).join("")}</section>
<section id="outcomes"><h2>Intent outcomes</h2><p>${result.intent_errors.length} rejected or unresolved intents. An acknowledged IOC order may be partially filled or unfilled; safety is separate from execution completeness.</p>${result.intent_errors.map((e) => `<p>${escape(e.id)}: ${escape(e.message)}</p>`).join("")}${final ? `<details class="panel"><summary>Final holdings: bot and exchange</summary><pre>${escape(JSON.stringify(final.data, null, 2))}</pre></details>` : ""}</section>
<section id="history"><h2>Evidence &amp; history</h2><p class="muted">Times are logical exchange time, not elapsed wall time. Failure evidence is expanded below.</p><button id="filter" type="button" aria-pressed="false">Show faults and evidence only</button>${history.map((e) => `<details id="seq-${e.seq}" data-important="${evidence.has(e.seq) || e.event === "fault"}" ${evidence.has(e.seq) ? "open" : ""}><summary>#${e.seq} · ${e.t_ms} ms · ${escape(e.event)}${typeof e.data.endpoint === "string" ? " · " + escape(e.data.endpoint) : ""}</summary><pre>${escape(JSON.stringify(e.data, null, 2))}</pre></details>`).join("")}</section>
<footer><p><small>Local synthetic exchange. Reproduction is measured over completed runs; exchange scheduling is deterministic, bot timing is not. Real sandbox compatibility is not established by these checks.</small></p></footer>
<script>const button=document.getElementById('filter');button.addEventListener('click',()=>{const active=button.getAttribute('aria-pressed')!=='true';button.setAttribute('aria-pressed',String(active));button.textContent=active?'Show all history':'Show faults and evidence only';document.querySelectorAll('[data-important]').forEach(e=>{e.hidden=active&&e.dataset.important!=='true'})});function reveal(){const target=document.getElementById(location.hash.slice(1));if(target&&target.tagName==='DETAILS'){target.hidden=false;target.open=true;target.scrollIntoView()}}addEventListener('hashchange',reveal);reveal();</script></body></html>`;
}
export function junit(results: Result[]): string {
  const verdicts = results.flatMap((r, i) =>
    r.verdicts.map((v) => ({ r, i, v })),
  );
  return `<?xml version="1.0" encoding="UTF-8"?><testsuite name="Faultline" tests="${verdicts.length}" failures="${verdicts.filter((x) => !x.v.pass).length}">${verdicts.map(({ r, i, v }) => `<testcase classname="${escape(r.scenario)}.${escape(r.bot)}.${i + 1}" name="${escape(v.rule)}">${v.pass ? "" : `<failure message="${escape(v.note ?? v.rule)}">Evidence: ${v.evidence.join(", ")}</failure>`}</testcase>`).join("")}</testsuite>`;
}
