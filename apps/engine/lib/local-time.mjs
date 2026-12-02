let zone = null;

const valid = (tz) => {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return true; } catch { return false; }
};

export function useTimeZone(tz) { zone = valid(tz) ? tz : null; return zone; }

let hour12 = false;
export function useClock(twelve) { hour12 = Boolean(twelve); return hour12; }

export function timeZone() { return zone; }

const parts = (at, options) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: zone ?? "UTC", hourCycle: "h23", ...options }).formatToParts(new Date(at)).map((part) => [part.type, part.value]));
const day = (at) => { const p = parts(at, { year: "numeric", month: "2-digit", day: "2-digit" }); return `${p.year}-${p.month}-${p.day}`; };

export function clock(at, now = Date.now()) {
  const hm = `${time(at)}${zone ? "" : " UTC"}`;
  if (day(at) === day(now)) return hm;
  if (day(at) === day(Number(now) + 86_400_000)) return `tomorrow ${hm}`;
  const d = parts(at, { weekday: "short", day: "numeric", month: "short" });
  return `${d.weekday} ${d.day} ${d.month} ${hm}`;
}

function time(at) {
  if (!hour12) { const p = parts(at, { hour: "2-digit", minute: "2-digit" }); return `${p.hour}:${p.minute}`; }
  return new Intl.DateTimeFormat("en-US", { timeZone: zone ?? "UTC", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(at));
}

export const localDate = (at = Date.now()) => day(at);

function offset(at) {
  const p = parts(at, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(new Date(at).getTime() / 1000) * 1000;
}

export function dayEdge(date, { end = false } = {}) {
  const wall = Date.parse(`${date}T${end ? "23:59:59" : "00:00:00"}.000Z`);
  if (Number.isNaN(wall)) return null;
  return new Date(wall - offset(wall - offset(wall))).toISOString();
}

export function nowLine(now = new Date()) {
  const date = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: zone ?? "UTC" }).format(now);
  const p = parts(now, { hour: "2-digit", minute: "2-digit" });
  return zone
    ? `Today is ${date}; the time is ${p.hour}:${p.minute} where the person is (${zone}).`
    : `Today is ${date}; the time is ${p.hour}:${p.minute} UTC (the person's time zone is not known yet).`;
}

export function stamp(at) { const p = parts(at, { hour: "2-digit", minute: "2-digit" }); return `${day(at)} ${p.hour}:${p.minute}`; }
