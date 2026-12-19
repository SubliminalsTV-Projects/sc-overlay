// Which ship the player is in, when the log and telemetry can both say.
//
// 🔑 TELEMETRY ONLY EVER ANSWERS "WHAT ARE YOU FLYING". Its vehicle frame exists only while the player
// controls a vehicle, so a passenger or someone walking around inside their ship has none. That is
// "not controlling", not "on foot", and the log (with its revert-on-foot option) keeps answering it.
import type { TeleShip } from "./state.js";

export interface ShipAnswer {
  /** Manufacturer key as the theme code uses it ("aegis", "consolidated outland"), or null. */
  manufacturer: string | null;
  /** Display name ("Aegis Gladius Valiant"), or null. */
  name: string | null;
  /** The game's class id ("AEGS_Gladius_Valiant"), which ships.json is keyed by. Telemetry only. */
  className: string | null;
  source: "telemetry" | "log";
}

/**
 * @param tele     the telemetry ship, or null when telemetry is not live or the player controls none
 * @param log      what the log last said
 * @param sharing  the answer is about to leave this PC
 * @param mayShare the player allows telemetry readings in shared features (config.telemetryShare)
 * @param mfrOf    entity-code -> manufacturer key ("AEGS" -> "aegis"), then display-name fallback
 */
export function chooseShip(
  tele: TeleShip | null,
  log: { manufacturer: string | null; name: string | null },
  sharing: boolean,
  mayShare: boolean,
  mfrOf: (code: string, displayName: string) => string | null,
): ShipAnswer {
  if (tele && (!sharing || mayShare)) {
    const mfr = mfrOf(tele.className.split("_")[0].toUpperCase(), tele.manufacturer || tele.name);
    if (mfr) return { manufacturer: mfr, name: tele.name || log.name, className: tele.className, source: "telemetry" };
  }
  return { manufacturer: log.manufacturer, name: log.name, className: null, source: "log" };
}
