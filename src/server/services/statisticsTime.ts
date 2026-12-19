import { HttpError } from "@/src/server/http/errors";

export function statisticsZone(zone?: string | null) {
  try {
    // Older clients did not send tz. Never inherit the host's time zone.
    return new Intl.DateTimeFormat("en", { timeZone: zone || "UTC" }).resolvedOptions().timeZone;
  } catch {
    throw new HttpError(400, "invalid_time_zone", "Unknown time zone");
  }
}

export function calendarDate(timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" }).format;
}

// Search actual instants, not reconstructed offsets: midnight itself can be
// skipped or repeated. All current IANA zones align with UTC quarter hours.
export function startOfDay(date: string, dateAt: (instant: number) => string) {
  const quarter = 900_000;
  const wall = Date.parse(`${date}T00:00Z`) / quarter;
  let lo = wall - 64, hi = wall + 64;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dateAt(mid * quarter) < date) lo = mid + 1;
    else hi = mid;
  }
  return lo * quarter;
}
