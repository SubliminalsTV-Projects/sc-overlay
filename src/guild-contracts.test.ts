/**
 * Guild Contracts — counting Career Board contracts off a real-shaped Game.log.
 *
 * The fixture (tools/fixtures/guild-game.log) holds five contracts: two Bounty Hunters Guild
 * contracts finished, an Eckhart one abandoned, a Hockrow one still open, and a non-guild one
 * finished. Fed through the SAME parseLine -> parseMissionEvent path the sidecar uses.
 *
 * It also writes tools/fixtures/guild-view.json, the view the widget suite renders, and checks
 * the committed copy matches: the widget is tested on what this log really produces.
 *
 * Run with:  npx tsx src/guild-contracts.test.ts          (--write refreshes guild-view.json)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLine } from "./parser.js";
import { parseMissionEvent } from "./missions-parser.js";
import { GuildContracts, type GuildView } from "./guild-contracts.js";

let failed = 0;
const check = (name: string, cond: boolean, detail = ""): void => {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"}  ${name}${detail && !cond ? "  [" + detail + "]" : ""}`);
};

const root = join(import.meta.dirname, "..");
const dataDir = join(root, "data");
const LOG = join(root, "tools", "fixtures", "guild-game.log");
const VIEW = join(root, "tools", "fixtures", "guild-view.json");
const tmp = mkdtempSync(join(tmpdir(), "guilds-"));
const statePath = join(tmp, "guild-contracts.json");

const feed = (g: GuildContracts): void => {
  for (const line of readFileSync(LOG, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const ev = parseMissionEvent(parseLine(line));
    if (ev) g.apply(ev);
  }
};
const hall = (v: GuildView, name: string) => v.guilds.flatMap((g) => g.halls).find((h) => h.name === name);

try {
  const g = new GuildContracts({ dataDir, statePath });
  const before = g.view();
  // POSITIVE FIRST: every count below is free on an empty list.
  check("the bundled list has the four guilds", before.guilds.map((x) => x.name).join("|") === "Mercenary|Transport|Resource Workers|Science",
    before.guilds.map((x) => x.name).join("|"));
  check("...and 251 contracts", before.guilds.flatMap((x) => x.halls).reduce((n, h) => n + h.contracts.length, 0) === 251);
  check("nothing finished before the log is read", before.guilds.every((x) => x.completed === 0));

  feed(g);
  const v = g.view();
  const bhg = hall(v, "Bounty Hunters Guild")!;
  check("two Bounty Hunters Guild contracts counted", bhg.completed === 2, String(bhg.completed));
  check("the rank is the highest one a finished contract needed", bhg.atLeast?.name === "Guild Member", JSON.stringify(bhg.atLeast));
  check("...with the next rank and its rep from the ladder", bhg.next?.name === "Senior Guild Member" && bhg.next.minRep === 17200, JSON.stringify(bhg.next));
  check("an abandoned contract is not counted", hall(v, "Eckhart Security")!.completed === 0);
  check("...and gives no rank", hall(v, "Eckhart Security")!.atLeast === null);
  check("a non-guild contract is not counted anywhere", v.guilds.reduce((n, x) => n + x.completed, 0) === 2);
  check("the open Hockrow contract is the one being tracked",
    v.active.length === 1 && v.active[0].key === "CB_MG_L_Hockrow_Sabotage_Generators_Single_E", JSON.stringify(v.active.map((a) => a.key)));
  check("...with its real title", v.active[0]?.title === "Generator Demolition Contract", v.active[0]?.title);

  // The sidecar replays the log at every start. A restart must not count anything twice.
  const again = new GuildContracts({ dataDir, statePath });
  feed(again);
  check("a restart that replays the same log counts nothing twice", hall(again.view(), "Bounty Hunters Guild")!.completed === 2,
    String(hall(again.view(), "Bounty Hunters Guild")!.completed));

  const json = JSON.stringify(v, null, 1) + "\n";
  if (process.argv.includes("--write")) writeFileSync(VIEW, json);
  let committed = "";
  try { committed = readFileSync(VIEW, "utf8").replace(/\r\n/g, "\n"); } catch { /* missing */ }
  check("tools/fixtures/guild-view.json is what this log produces (re-run with --write)", committed === json);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\nFAILED (${failed})` : "\nguild-contracts tests passed");
process.exit(failed ? 1 : 0);
