import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
export const entrySchema = z.object({
  seq: z.number().int().positive(),
  t_ms: z.number().nonnegative(),
  dir: z.enum(["in", "out", "internal"]),
  event: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type Entry = z.infer<typeof entrySchema>;
export class History {
  readonly entries: Entry[] = [];
  constructor(private now: () => number) {}
  add(
    event: string,
    data: Record<string, unknown> = {},
    dir: Entry["dir"] = "internal",
  ): Entry {
    const entry = {
      seq: this.entries.length + 1,
      t_ms: this.now(),
      dir,
      event,
      data: structuredClone(data),
    };
    this.entries.push(entry);
    return entry;
  }
  async save(path: string): Promise<void> {
    await writeFile(
      path,
      this.entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
  }
}
export async function readHistory(path: string): Promise<Entry[]> {
  const entries = (await readFile(path, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => entrySchema.parse(JSON.parse(line)));
  entries.forEach((entry, i) => {
    if (entry.seq !== i + 1 || (i && entry.t_ms < entries[i - 1]!.t_ms))
      throw new Error("History sequence or clock is invalid");
  });
  return entries;
}
