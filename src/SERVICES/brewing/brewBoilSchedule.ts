/** Independent clocks: lauter, physical boil and recipe hop schedule.
 * Unknown/legacy values are treated as manual; only explicitly generated
 * values may be moved automatically. No additional backend reads. */
export const autoBoilKey = (key: string) => "__autoBoil." + key;

export function brewClockPath<T extends { key: string }>(order: readonly T[], key: string): T[] {
  const lauter = (k: string) => /^rinse\d+\.time$/.test(k) || k === "endTransfer.start";
  const hopChain = (k: string) => /^hop\d+\.start$/.test(k) ||
    ["endBoilTime", "wp.start", "wp.end", "outToFermentor.start", "yeastPitchTime", "outToFermentor.end"].includes(k);
  if (key === "boil.start") return order.filter(x => !lauter(x.key) && !hopChain(x.key));
  if (hopChain(key)) return order.filter(x => !lauter(x.key) && x.key !== "boil.start" &&
    !(key === "endBoilTime" && x.key === "wp.start") &&
    !(key === "wp.start" && x.key === "endBoilTime"));
  if (lauter(key)) return order.filter(x => x.key !== "boil.start" && !hopChain(x.key));
  return order.filter(x => x.key !== "boil.start" && !hopChain(x.key));
}

type Fields = Readonly<Record<string, string>>;
type ClockUpdate = { key: string; value: string };

function clockPlus(value: string, offset: number): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match || !Number.isFinite(offset)) return "";
  const minute = ((Number(match[1]) * 60 + Number(match[2]) + Math.round(offset)) % 1440 + 1440) % 1440;
  return String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
}

export function canAutoMoveBoilClock(fields: Fields, key: string): boolean {
  const marker = fields[autoBoilKey(key)];
  const value = fields[key] || "";
  return marker !== "manual" && (!value || marker === value);
}

/** The shared end-boil/WP start Sheet cell must never be split. */
function canMoveEnd(fields: Fields): boolean {
  return canAutoMoveBoilClock(fields, "endBoilTime") && canAutoMoveBoilClock(fields, "wp.start");
}

export function planBoilTransferTimes(fields: Fields, end: string): ClockUpdate[] {
  const changes: ClockUpdate[] = [];
  const wpEnd = clockPlus(end, 20);
  const put = (key: string, value: string) => {
    if (canAutoMoveBoilClock(fields, key) && (value || fields[key])) changes.push({ key, value });
  };
  put("wp.end", wpEnd);
  // A manually reported WP end, not a calculated one, anchors transfer.
  const effectiveWpEnd = canAutoMoveBoilClock(fields, "wp.end") ? wpEnd : fields["wp.end"] || "";
  put("outToFermentor.start", effectiveWpEnd);
  return changes;
}

export function planHopSchedule(fields: Fields, anchor: string, hopMinutes: readonly number[]): ClockUpdate[] {
  if (!hopMinutes.length) return [];
  const first = Math.max(0, Number(hopMinutes[0]) || 0);
  const changes: ClockUpdate[] = [];
  for (let index = 1; index < hopMinutes.length; index++) {
    const key = "hop" + (index + 1) + ".start";
    if (canAutoMoveBoilClock(fields, key) && (anchor || fields[key])) {
      changes.push({ key, value: clockPlus(anchor, Math.max(0, first - (Number(hopMinutes[index]) || 0))) });
    }
  }
  const end = clockPlus(anchor, first);
  if (canMoveEnd(fields)) {
    if (end || fields.endBoilTime || fields["wp.start"]) {
      changes.push({ key: "endBoilTime", value: end }, { key: "wp.start", value: end });
    }
    changes.push(...planBoilTransferTimes(fields, end));
  }
  return changes;
}
