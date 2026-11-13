import type { Fault } from "../scenario.js";
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export class Scheduler {
  private states: {
    fault: Fault;
    index: number;
    random: () => number;
    fired: number;
  }[];
  enabled = true;
  constructor(seed: number, faults: Fault[]) {
    this.states = faults.map((fault, i) => {
      const index = fault.index ?? i;
      return {
        fault,
        index,
        random: rng((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0),
        fired: 0,
      };
    });
  }
  request(number: number): { fault: Fault; index: number } | undefined {
    if (!this.enabled) return;
    for (const state of this.states) {
      const f = state.fault;
      if (!("every" in f)) continue;
      if (
        number % f.every === 0 &&
        state.fired < f.limit &&
        state.random() < f.probability
      ) {
        state.fired++;
        return { fault: f, index: state.index };
      }
    }
  }
  streams(intent: number): { fault: Fault; index: number }[] {
    if (!this.enabled) return [];
    return this.states
      .filter(
        (s) =>
          "after_intent" in s.fault &&
          s.fault.after_intent === intent &&
          s.fired++ === 0,
      )
      .map((s) => ({ fault: s.fault, index: s.index }));
  }
}
