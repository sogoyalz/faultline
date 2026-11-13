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
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Faultline · ${escape(result.scenario)}</title><style>body{font:16px system-ui;background:#101725;color:#e2e8f0;max-width:1000px;margin:50px auto;padding:0 24px}h1{font-size:40px}article{background:#1e293b;padding:20px;margin:16px 0;border-radius:10px}.pass{color:#86efac}.fail{color:#fca5a5}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px monospace}a{color:#93c5fd}small{color:#94a3b8}</style><h1>Faultline</h1><p>${escape(result.scenario)} · ${escape(result.bot)} · seed ${result.seed}</p><p>${result.faults_fired} faults fired · Failure reproduction ${escape(result.reproduced)}</p>${result.verdicts.map((v) => `<article><h2 class="${v.pass ? "pass" : "fail"}">${v.pass ? "PASS" : "FAIL"} · ${escape(v.rule)}</h2><p>${escape(v.note ?? "")}</p>${v.evidence.map((seq) => `<a href="#seq-${seq}">#${seq}</a> `).join("")}</article>`).join("")}<h2>Intent outcomes</h2><p>${result.intent_errors.length} rejected or unresolved intents. Passing safety checks does not mean every intent completed.</p>${result.intent_errors.map((e) => `<p>${escape(e.id)}: ${escape(e.message)}</p>`).join("")}<h2>History</h2>${history.map((e) => `<details id="seq-${e.seq}"><summary>#${e.seq} · ${e.t_ms} ms · ${escape(e.event)}</summary><pre>${escape(JSON.stringify(e.data, null, 2))}</pre></details>`).join("")}<p><small>Local synthetic exchange. Reproduction is measured over completed runs; exchange scheduling is deterministic, bot timing is not.</small></p></html>`;
}
export function junit(results: Result[]): string {
  const verdicts = results.flatMap((r, i) =>
    r.verdicts.map((v) => ({ r, i, v })),
  );
  return `<?xml version="1.0" encoding="UTF-8"?><testsuite name="Faultline" tests="${verdicts.length}" failures="${verdicts.filter((x) => !x.v.pass).length}">${verdicts.map(({ r, i, v }) => `<testcase classname="${escape(r.scenario)}.${escape(r.bot)}.${i + 1}" name="${escape(v.rule)}">${v.pass ? "" : `<failure message="${escape(v.note ?? v.rule)}">Evidence: ${v.evidence.join(", ")}</failure>`}</testcase>`).join("")}</testsuite>`;
}
