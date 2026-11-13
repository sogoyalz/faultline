import type { Fault, Scenario } from "../scenario.js";
import { repeated, type BotName, type Run } from "../runner/index.js";
/** Deletion-minimal under the supplied predicate, not globally minimum cardinality. */
export async function minimize<T>(
  items: T[],
  fails: (candidate: T[]) => Promise<boolean>,
): Promise<T[]> {
  let current = [...items];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < current.length; i++) {
      const candidate = current.filter((_, j) => i !== j);
      if (await fails(candidate)) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }
  return current;
}
export async function shrink(
  scenario: Scenario,
  bot: BotName,
  repeat: number,
): Promise<{ scenario: Scenario; runs: Run[]; target: string }> {
  const initial = await repeated(scenario, bot, repeat);
  const target = scenario.check.find(
    (rule) =>
      initial.filter((r) =>
        r.result.verdicts.some((v) => v.rule === rule && !v.pass),
      ).length >
      repeat / 2,
  );
  if (!target)
    throw new Error("No rule failed in a majority of baseline reruns");
  const indexed = scenario.faults.map((f, i) => ({
    ...f,
    index: f.index ?? i,
  }));
  const faults = await minimize<Fault>(indexed, async (candidate) => {
    const runs = await repeated(
      { ...scenario, faults: candidate },
      bot,
      repeat,
    );
    return (
      runs.filter((r) =>
        r.result.verdicts.some((v) => v.rule === target && !v.pass),
      ).length >
      repeat / 2
    );
  });
  const reduced = { ...scenario, faults };
  const runs = await repeated(reduced, bot, repeat);
  if (
    runs.filter((r) =>
      r.result.verdicts.some((v) => v.rule === target && !v.pass),
    ).length <=
    repeat / 2
  )
    throw new Error("Reduced failure did not reproduce in final validation");
  return { scenario: reduced, runs, target };
}
