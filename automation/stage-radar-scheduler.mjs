const WORKFLOWS_URL =
  "https://api.github.com/repos/wonbosong-arch/global-stage-radar/actions/workflows";
const NEW_YORK = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

// NYSE/Nasdaq full holidays and 13:00 early closes, by their standing rules. A test compares these with
// the exchange calendar the collectors use, which also rejects a slot on an unannounced closure.
function usCalendar(year) {
  const date = (month, day) => new Date(Date.UTC(year, month - 1, day));
  const shift = (value, days) => new Date(value.getTime() + days * 86400000);
  const nth = (month, weekday, n) => date(month, 1 + ((weekday - date(month, 1).getUTCDay() + 7) % 7) + 7 * (n - 1));
  const observed = value => shift(value, value.getUTCDay() === 6 ? -1 : value.getUTCDay() === 0 ? 1 : 0);
  // Easter Sunday (anonymous Gregorian algorithm); Good Friday is two days earlier.
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easter = date(Math.floor((h + l - 7 * m + 114) / 31), ((h + l - 7 * m + 114) % 31) + 1);
  const thanksgiving = nth(11, 4, 4);
  const memorial = shift(date(5, 31), -((date(5, 31).getUTCDay() + 6) % 7));
  const key = value => value.toISOString().slice(0, 10);
  const holidays = [
    // A Saturday New Year's Day is not observed on the preceding Friday.
    date(1, 1).getUTCDay() === 6 ? date(1, 1) : observed(date(1, 1)),
    nth(1, 1, 3), nth(2, 1, 3), shift(easter, -2), memorial, observed(date(6, 19)),
    observed(date(7, 4)), nth(9, 1, 1), thanksgiving, observed(date(12, 25)),
  ].map(key);
  const early = [date(7, 3), shift(thanksgiving, 1), date(12, 24)]
    .filter(value => value.getUTCDay() % 6 !== 0).map(key).filter(value => !holidays.includes(value));
  return { holidays: new Set(holidays), early: new Set(early) };
}

// True when this instant is 30 minutes after the official close of a US session.
export function isUsCollectionTime(time) {
  const parts = Object.fromEntries(NEW_YORK.formatToParts(time).map(part => [part.type, part.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  if (new Date(`${day}T00:00:00Z`).getUTCDay() % 6 === 0) return false;
  const { holidays, early } = usCalendar(Number(parts.year));
  if (holidays.has(day)) return false;
  return `${parts.hour}:${parts.minute}` === (early.has(day) ? "13:30" : "16:30");
}

function scheduledWorkflow(time) {
  const day = time.getUTCDay();
  const slot = time.toISOString().slice(11, 16);
  if (isUsCollectionTime(time)) return "daily_prices.yml";
  if (slot === "00:15") return "crypto_prices.yml";
  // Sunday 22:00 UTC (Monday 07:00 KST) runs the weekly discovery and market caps, without US prices.
  if (slot === "22:00" && day === 0) return "daily_prices.yml";
  if (slot === "00:30" && day === 0) return "market_caps.yml";
  if (day === 0 || day === 6) return undefined;
  if (slot === "07:30") return "korea_prices.yml";
  if (slot === "08:30") return "japan_candidate_prices.yml";
  if (slot === "09:30") return "china_candidate_prices.yml";
}

async function dispatch(workflow, inputs, token, scheduledAt) {
  const response = await fetch(`${WORKFLOWS_URL}/${workflow}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "stage-radar-scheduler",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ ref: "data-validation-mvp", inputs }),
  });

  if (!response.ok) {
    throw new Error(`Dispatch of ${workflow} failed: ${response.status}`);
  }

  console.log("%s requested for %s", workflow, scheduledAt);
}

export default {
  async fetch() {
    return new Response("Stage Radar Scheduler");
  },

  async scheduled(controller, env) {
    controller.noRetry();

    const time = new Date(controller.scheduledTime);
    const workflow = scheduledWorkflow(time);
    if (!workflow) {
      console.log("Skipped: outside approved schedule");
      return;
    }
    if (!env.GITHUB_TOKEN) {
      throw new Error("GITHUB_TOKEN missing");
    }
    const scheduledAt = time.toISOString();
    await dispatch(workflow, { scheduled_at: scheduledAt }, env.GITHUB_TOKEN, scheduledAt);
  },
};
