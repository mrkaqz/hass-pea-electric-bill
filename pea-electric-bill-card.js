/* PEA Electric Bill Card
 * Version: 1.3.0
 * A Lovelace card that estimates a Provincial Electricity Authority (PEA, Thailand)
 * residential electric bill from cumulative energy sensors (e.g. exposed by a battery /
 * energy-monitoring integration), supporting both the "Normal" (tiered/bucket) tariff
 * and the "TOU" (Time of Use) tariff split by voltage level, with a user-configurable
 * billing cycle cutoff day, an optional Ft sensor for auto-updating fuel adjustment,
 * Thai holiday-aware TOU billing, and PEA solar buy-back (export) revenue.
 */

// PEA residential tiered ("Normal") energy rates.
//
// These changed from the September 2569 (2026) bill onward, per the ERC
// resolution of 5 Aug 2569 (PEA announcement 14 Aug 2569): public
// street-lighting cost (0.0634 B/unit) was removed from the residential base
// tariff, and the first 200 units were capped at 3 B/unit. Monthly service
// charges were NOT changed, and the TOU tariff was NOT affected at all - the
// restructure covers only the progressive/tiered residential types (PEA
// 1.1.1 and 1.1.2, i.e. MEA's 1.1 and 1.2).
//
// Both tables are kept so that periods predating the change still bill at
// the rates that actually applied then - see normalRatesFor().
const NORMAL_RATES_BEFORE_SEP_2026 = {
  "1.1.1": {
    label: "Type 1.1.1 (≤150 units/month)",
    serviceCharge: 8.19,
    tiers: [
      { upTo: 15, rate: 2.3488 },
      { upTo: 25, rate: 2.9882 },
      { upTo: 35, rate: 3.2405 },
      { upTo: 100, rate: 3.6237 },
      { upTo: 150, rate: 3.7171 },
      // The official table lists 151-200 and 201-400 separately, but both
      // were 4.2218, so they collapse into one tier here.
      { upTo: 400, rate: 4.2218 },
      { upTo: Infinity, rate: 4.4217 },
    ],
  },
  "1.1.2": {
    label: "Type 1.1.2 (>150 units/month)",
    serviceCharge: 24.62,
    tiers: [
      { upTo: 150, rate: 3.2484 },
      { upTo: 400, rate: 4.2218 },
      { upTo: Infinity, rate: 4.4217 },
    ],
  },
};

const NORMAL_RATES_FROM_SEP_2026 = {
  "1.1.1": {
    label: "Type 1.1.1 (≤150 units/month)",
    serviceCharge: 8.19,
    tiers: [
      // The two lowest tiers were already below the new 3 B/unit cap, so
      // they carry over unchanged; everything from 26-200 collapses to 3.
      { upTo: 15, rate: 2.3488 },
      { upTo: 25, rate: 2.9882 },
      { upTo: 200, rate: 3.0 },
      { upTo: 400, rate: 4.1584 },
      { upTo: Infinity, rate: 4.3583 },
    ],
  },
  "1.1.2": {
    label: "Type 1.1.2 (>150 units/month)",
    serviceCharge: 24.62,
    tiers: [
      { upTo: 200, rate: 3.0 },
      { upTo: 400, rate: 4.1584 },
      { upTo: Infinity, rate: 4.3583 },
    ],
  },
};

// First bill month that uses the new rates: September 2569 (2026).
const NEW_NORMAL_RATES_FROM = new Date(2026, 8, 1, 0, 0, 0, 0);

// Picks the tiered rate table for a billing period by when it ENDS, since
// that's what determines which monthly bill the usage lands on: a cycle
// running 22 Aug - 21 Sep is billed as the September bill and so uses the
// new rates, even though it started in August. A cycle that straddles the
// changeover is billed at a single rate table either way - PEA does not
// split it - so this matches how the bill is actually issued.
function normalRatesFor(periodEnd) {
  // Duck-typed rather than `instanceof Date`, which silently fails for a Date
  // originating from another realm (iframe, test sandbox) and would then
  // quietly fall back to "now" instead of the period actually asked about.
  const raw = periodEnd && typeof periodEnd.getTime === "function" ? periodEnd.getTime() : NaN;
  const when = Number.isNaN(raw) ? Date.now() : raw;
  return when >= NEW_NORMAL_RATES_FROM.getTime()
    ? NORMAL_RATES_FROM_SEP_2026
    : NORMAL_RATES_BEFORE_SEP_2026;
}

const DEFAULT_RATES = {
  // The visual editor edits whichever tiered table is current as of now;
  // _calcBill() picks independently by period end, so a past period still
  // bills at the rates that applied to it.
  normal: normalRatesFor(new Date()),
  // PEA's TOU tariff (No. 1.2) is split by voltage level, unlike MEA's flat TOU rate.
  // Virtually every residential customer is on 1.2.2 (below 22 kV).
  tou: {
    "1.2.1": {
      label: "1.2.1 - 22-33 kV",
      serviceCharge: 312.24,
      onPeakRate: 5.1135,
      offPeakRate: 2.6037,
    },
    "1.2.2": {
      label: "1.2.2 - below 22 kV",
      serviceCharge: 24.62,
      onPeakRate: 5.7982,
      offPeakRate: 2.6369,
    },
  },
};

const VAT_DEFAULT = 7;
// Current Ft (May-Aug 2569) published at https://www.pea.co.th/our-services/tariff/ft
const FT_DEFAULT = 0.1623;
// PEA "Solar Phak Prachachon" residential rooftop buy-back rate, 2569 round.
const EXPORT_RATE_DEFAULT = 2.2;
// Withholding tax PEA deducts from the buy-back, as a percentage of the
// pre-VAT energy amount (ภาษีหัก ณ ที่จ่าย on a real PEA invoice).
const EXPORT_WITHHOLDING_PCT_DEFAULT = 1;

// Keyword sets used to classify calendar-sourced holiday events for TOU billing.
// PEA bills two categories of "holiday" as on-peak rather than off-peak (see
// isOnPeak below): the Royal Ploughing Ceremony Day, and compensatory holidays.
const DEFAULT_HOLIDAY_KEYWORDS = {
  ploughing: ["พืชมงคล", "Ploughing"],
  compensatory: ["ชดเชย", "Compensatory"],
};

// PEA prints each line of an invoice to the satang and then adds those
// rounded figures up, so rounding per component is what reproduces the
// printed total: 70.40 energy + 4.93 VAT - 0.70 withholding = 74.63, where
// summing the unrounded 4.928 and 0.704 would give 74.62 instead.
function roundSatang(value) {
  return Math.round(value * 100) / 100;
}

function tieredEnergyCharge(units, tiers) {
  let remaining = Math.max(0, units);
  let prevLimit = 0;
  let total = 0;
  for (const tier of tiers) {
    const blockSize = Math.min(remaining, tier.upTo - prevLimit);
    if (blockSize > 0) {
      total += blockSize * tier.rate;
      remaining -= blockSize;
    }
    prevLimit = tier.upTo;
    if (remaining <= 0) break;
  }
  return total;
}

function getCycleStart(cutoffDay, now) {
  let start = new Date(now.getFullYear(), now.getMonth(), cutoffDay, 0, 0, 0, 0);
  if (start > now) {
    start = new Date(now.getFullYear(), now.getMonth() - 1, cutoffDay, 0, 0, 0, 0);
  }
  return start;
}

// Derives the previous billing cycle's [start, end) range for comparison
// against the current one. Reuses getCycleStart() on the instant just before
// the current cycle start, so both boundaries come from exactly one rule
// rather than a second, possibly-diverging month-arithmetic implementation.
//
// getCycleStart() builds dates as `new Date(y, m, cutoffDay)`, which rolls
// over for a cutoff_day of 29-31 in a short month (e.g. Feb 31 -> Mar 3) and
// only ever steps back one calendar month - so for that degenerate case it
// can return a "previous" start that isn't actually before the instant asked
// about. Return null rather than a zero-length or inverted range; the caller
// should hide the comparison entirely.
function getPreviousCycleRange(cutoffDay, now) {
  const currentStart = getCycleStart(cutoffDay, now);
  const prevStart = getCycleStart(cutoffDay, new Date(currentStart.getTime() - 1));
  if (!(prevStart < currentStart)) return null;
  return { start: prevStart, end: currentStart };
}

const PERIODS = {
  day: { label: "Day" },
  week: { label: "Week" },
  month: { label: "Month" },
  cycle: { label: "Bill cycle" },
};

function getPeriodStart(period, cutoffDay, now) {
  if (period === "day") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  }
  if (period === "week") {
    const diffToMonday = (now.getDay() + 6) % 7; // Mon=0 ... Sun=6
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diffToMonday, 0, 0, 0, 0);
    return start;
  }
  if (period === "month") {
    return new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  }
  return getCycleStart(cutoffDay, now);
}

function dateKeyOf(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Fixed "22 Jun" style formatting, used for every date the card renders -
// both the "Since ..." header and the previous-cycle range - so the two are
// never shown in different styles side by side. Compact and locale-
// independent; a "start - end" range in particular reads badly when its two
// ends are formatted differently.
function formatShortDate(date) {
  return `${date.getDate()} ${MONTH_ABBR[date.getMonth()]}`;
}

// PEA residential TOU schedule (Mon-Fri 09:00-22:00 = on-peak) plus PEA's actual
// holiday rules, which are easy to get wrong: most public holidays ARE off-peak,
// but the Royal Ploughing Ceremony Day and compensatory holidays (วันหยุดชดเชย)
// are billed as ordinary on-peak weekdays. `holidays` is a Map of "YYYY-MM-DD" ->
// "ploughing" | "compensatory" | "other", built by fetchHolidays(); pass null/undefined
// to fall back to plain weekday/weekend classification (used when scheme is Normal,
// where the peak split is computed but never billed).
function isOnPeak(date, holidays) {
  const day = date.getDay(); // 0 = Sunday, 6 = Saturday
  const holidayType = holidays ? holidays.get(dateKeyOf(date)) : null;
  const hour = date.getHours();
  const isWeekdayHours = hour >= 9 && hour < 22;

  if (holidayType === "ploughing") {
    // Still a holiday: off-peak if it happens to fall on a weekend, otherwise
    // billed like a normal weekday.
    if (day === 0 || day === 6) return false;
    return isWeekdayHours;
  }
  if (holidayType === "compensatory") {
    // Treated as an ordinary working day regardless of the underlying weekday.
    return isWeekdayHours;
  }
  if (holidayType === "other") return false; // any other public holiday -> off-peak all day

  if (day === 0 || day === 6) return false;
  return isWeekdayHours;
}

async function fetchSeries(hass, entityId, start, end) {
  if (!entityId) return [];
  const path = `history/period/${start.toISOString()}?filter_entity_id=${entityId}&end_time=${end.toISOString()}&minimal_response`;
  let series;
  try {
    series = await hass.callApi("GET", path);
  } catch (err) {
    return [];
  }
  if (!series || !series[0]) return [];
  return series[0]
    .map((p) => ({
      time: new Date(p.last_changed),
      value: parseFloat(p.state),
    }))
    .filter((p) => !Number.isNaN(p.value))
    .sort((a, b) => a.time - b.time);
}

// Long-term statistics (recorder/statistics_during_period) are retained
// indefinitely at hourly resolution, unlike raw history which is typically
// purged after ~10 days. The "sum" stat already compensates for meter
// resets, so it's the more robust source whenever it's available.
//
// Each hourly row's "sum" is only valid AS OF THE END of that hour, not the
// start - e.g. the row covering 09:00-10:00 reports the cumulative value at
// 10:00. Two things follow from that:
//  1. We request one extra hour before `start` so the first returned row's
//     end lands exactly on `start`, giving a real baseline reading at the
//     true period start instead of silently starting the count an hour late
//     (getPeriodStart() always returns a local midnight, i.e. an hour
//     boundary, so this always lines up).
//  2. Each point is timestamped with `p.end`, not `p.start`. splitUsageByPeak
//     classifies a delta by the timestamp of the point BEFORE it, i.e. the
//     true start of the hour that delta represents - labelling with `p.start`
//     instead puts every classification a full hour too early (e.g. usage
//     genuinely drawn during 09:00-10:00, on-peak, would be classified using
//     08:00 and counted as off-peak).
async function fetchStatPoints(hass, entityId, start, end) {
  if (!entityId) return [];
  const queryStart = new Date(start.getTime() - 60 * 60 * 1000);
  let result;
  try {
    result = await hass.callWS({
      type: "recorder/statistics_during_period",
      start_time: queryStart.toISOString(),
      end_time: end.toISOString(),
      statistic_ids: [entityId],
      period: "hour",
      types: ["sum"],
    });
  } catch (err) {
    return [];
  }
  const series = (result && result[entityId]) || [];
  const points = series
    .filter((p) => p.sum != null)
    .map((p) => ({ time: new Date(p.end), value: p.sum }))
    // The API filters rows by bucket START against end_time, so a bucket
    // whose start is just before `end` but whose end (and thus the true
    // "as of" time of its value) falls after `end` can still come back.
    // Drop those explicitly - every point this function returns must be
    // valid-as-of at or before `end`.
    .filter((p) => p.time.getTime() <= end.getTime())
    .sort((a, b) => a.time - b.time);

  // The most recent hour's statistic can lag behind real time: if the
  // recorder hasn't finished computing it yet, the API returns a stale
  // duplicate of the prior hour's sum instead of omitting the row. Trim
  // trailing points with no change from the one before them so that time
  // gets covered by the raw-history tail in fetchUsageSegments instead,
  // which is always current. Safe even for a genuinely flat sensor: the
  // raw-history tail computes the same zero delta either way.
  while (points.length > 1 && points[points.length - 1].value === points[points.length - 2].value) {
    points.pop();
  }
  return points;
}

// Long-term statistics' "sum" and raw history's "state" are NOT on the same
// numeric scale (the recorder tracks "sum" as an independently accumulated
// growth value, not the raw entity reading), so they must never be spliced
// into a single delta series - mixing them creates one huge fake delta at
// the seam. Instead, fetch each source for its own non-overlapping time
// range and compute usage within each source independently; the two partial
// totals are summed afterward (see totalUsageMulti / splitUsageByPeakMulti).
// Each returned segment is labelled with its source so that two different
// sensors (e.g. PV total and export total, see splitSelfConsumedByExport)
// can be paired stats-with-stats and history-with-history rather than ever
// being compared across the scale boundary.
//
// Long-term statistics for the last few hours can't be trusted: if the
// recorder hasn't finished computing an hour yet, the API can return a
// stale duplicate of the prior hour's value instead of omitting the row -
// and once a newer (correctly-computed) row appears after it, that stale
// row is no longer at the trailing edge, so a simple "drop trailing
// duplicates" check stops catching it. Rather than trying to detect
// staleness after the fact, never ask statistics for anything within this
// margin of `now` - that window always comes from raw history instead,
// which is authoritative for anything within HA's recorder retention
// (typically ~10 days).
const STATS_SAFETY_MARGIN_MS = 3 * 60 * 60 * 1000; // 3 hours

async function fetchUsageSegments(hass, entityId, start, end) {
  if (!entityId) return [];
  // The margin is relative to `now`, not to `end`: a period ending well in
  // the past (e.g. last month's billing cycle) should get full statistics
  // coverage right up to its own end, not have its final 3 hours carved out
  // and handed to raw history, which is purged after ~10 days and would
  // silently return nothing for them (see STATS_SAFETY_MARGIN_MS above).
  const safeStatsEnd = new Date(
    Math.max(start.getTime(), Math.min(end.getTime(), Date.now() - STATS_SAFETY_MARGIN_MS))
  );
  const statPoints =
    safeStatsEnd.getTime() > start.getTime() ? await fetchStatPoints(hass, entityId, start, safeStatsEnd) : [];
  const tailStart = statPoints.length ? statPoints[statPoints.length - 1].time : start;
  const tailPoints = await fetchSeries(hass, entityId, tailStart, end);
  const segments = [];
  if (statPoints.length) segments.push({ source: "stats", points: statPoints });
  if (tailPoints.length) segments.push({ source: "history", points: tailPoints });
  return segments;
}

// Slices already-fetched labelled segments (see fetchUsageSegments) down to
// a cutoff timestamp, without re-fetching anything. Used to derive the
// previous cycle's "pace" figure - its subtotal at the same elapsed offset
// as the current, still-in-progress cycle - from data already fetched for
// the full previous cycle. Filters each segment's own points only; never
// merges, reorders, or otherwise touches the stats/history source labelling
// that keeps the two numeric scales apart (see the big comment above
// fetchUsageSegments).
function sliceSegments(segments, cutoff) {
  if (!cutoff) return segments;
  return segments.map((seg) => ({
    source: seg.source,
    points: seg.points.filter((p) => p.time <= cutoff),
  }));
}

function totalUsageMulti(segments) {
  return segments.reduce((sum, seg) => sum + totalUsage(seg.points), 0);
}

function splitUsageByPeakMulti(segments, holidays) {
  return segments.reduce(
    (acc, seg) => {
      const split = splitUsageByPeak(seg.points, holidays);
      return { onPeak: acc.onPeak + split.onPeak, offPeak: acc.offPeak + split.offPeak };
    },
    { onPeak: 0, offPeak: 0 }
  );
}

// Ratio below which a drop in a cumulative meter counts as a genuine reset
// rather than noise. Matches Home Assistant's own recorder heuristic for
// total_increasing sensors: a reading at or above 90% of the previous one is
// a "dip" to be ignored, anything lower is treated as a real reset.
const METER_RESET_RATIO = 0.9;

// Usage between two readings of a cumulative meter.
//
// Cumulative meters occasionally tick DOWN by a hair - cloud-backed sensors
// round, so 73.10 can be followed by 73.09 - and that is noise, not a reset.
// Treating every decrease as a reset is expensive: counting the meter's whole
// current reading as usage for that one interval turned a real 29.41 units
// into 102.50 (29.41 + the entire 73.09 reading) off a single 0.01 dip. Only
// a drop past METER_RESET_RATIO is a real reset.
function usageDelta(previousValue, currentValue) {
  const delta = currentValue - previousValue;
  if (delta >= 0) return delta;
  // Genuine reset: the meter restarted, so everything it has accumulated
  // since then was used inside this interval.
  if (currentValue < previousValue * METER_RESET_RATIO) return currentValue;
  // Rounding dip: no usage, and never a negative contribution.
  return 0;
}

function totalUsage(points) {
  if (!points.length) return 0;
  return usageDelta(points[0].value, points[points.length - 1].value);
}

// Splits a single cumulative-energy series into on-peak / off-peak totals by
// classifying each delta between consecutive readings using the timestamp of
// the start of that interval.
function splitUsageByPeak(points, holidays) {
  let onPeak = 0;
  let offPeak = 0;
  for (let i = 1; i < points.length; i++) {
    const delta = usageDelta(points[i - 1].value, points[i].value);
    if (isOnPeak(points[i - 1].time, holidays)) {
      onPeak += delta;
    } else {
      offPeak += delta;
    }
  }
  return { onPeak, offPeak };
}

// Finds the most recent value in `points` at or before `time` (used to look
// up a self-consumption-rate % sensor, or an export-total sensor, at the
// timestamp of a PV energy delta).
function valueAt(points, time) {
  if (!points.length) return null;
  let result = points[0].value;
  for (const p of points) {
    if (p.time > time) break;
    result = p.value;
  }
  return result;
}

// Computes self-consumed PV energy (PV production that directly offset grid
// import, as opposed to being exported) split by on-peak/off-peak, using
// PV Energy Total deltas weighted by the self-consumption rate (%) sensor
// sampled at the start of each interval. This is the fallback method for
// inverters that only expose a percentage rather than a cumulative export
// total - see splitSelfConsumedByExport for the preferred method.
function splitSelfConsumedByPeak(pvPoints, ratePoints, holidays) {
  let onPeak = 0;
  let offPeak = 0;
  for (let i = 1; i < pvPoints.length; i++) {
    const delta = usageDelta(pvPoints[i - 1].value, pvPoints[i].value);
    const rate = valueAt(ratePoints, pvPoints[i - 1].time);
    const selfConsumed = delta * ((rate == null ? 100 : rate) / 100);
    if (isOnPeak(pvPoints[i - 1].time, holidays)) {
      onPeak += selfConsumed;
    } else {
      offPeak += selfConsumed;
    }
  }
  return { onPeak, offPeak };
}

function splitSelfConsumedByPeakMulti(pvSegments, ratePoints, holidays) {
  return pvSegments.reduce(
    (acc, seg) => {
      const split = splitSelfConsumedByPeak(seg.points, ratePoints, holidays);
      return { onPeak: acc.onPeak + split.onPeak, offPeak: acc.offPeak + split.offPeak };
    },
    { onPeak: 0, offPeak: 0 }
  );
}

// Computes self-consumed PV energy directly: PV Energy Total delta minus the
// matching Electricity Sold (export) delta for the same interval, clamped at
// >= 0. This is the preferred method whenever a cumulative export sensor is
// available (e.g. Atmoce's "Electricity Sold Total") - it is a direct
// measurement rather than an interpolated percentage, and (being
// TOTAL_INCREASING/ENERGY) it survives in long-term statistics the way the
// self-consumption-rate % sensor typically does not.
//
// Note: with a battery in the system, PV - export also counts energy that
// went into charging the battery as "self-consumed" at that moment's TOU
// rate, even though it may actually displace grid import later (often at a
// different peak/off-peak rate). The result is therefore an approximation
// for battery systems, not an exact figure.
function splitSelfConsumedByExport(pvPoints, exportPoints, holidays) {
  let onPeak = 0;
  let offPeak = 0;
  for (let i = 1; i < pvPoints.length; i++) {
    const pvDelta = usageDelta(pvPoints[i - 1].value, pvPoints[i].value);

    const exportStart = valueAt(exportPoints, pvPoints[i - 1].time);
    const exportEnd = valueAt(exportPoints, pvPoints[i].time);
    const exportDelta =
      exportStart == null || exportEnd == null ? 0 : usageDelta(exportStart, exportEnd);

    // A discharging battery can push export above PV production within a
    // single interval; self-consumed can never be negative.
    const selfConsumed = Math.max(0, pvDelta - exportDelta);
    if (isOnPeak(pvPoints[i - 1].time, holidays)) {
      onPeak += selfConsumed;
    } else {
      offPeak += selfConsumed;
    }
  }
  return { onPeak, offPeak };
}

// Pairs two labelled segment lists (see fetchUsageSegments) by source, so
// that deltas are only ever compared within the same numeric scale (stats
// with stats, history with history). Segments whose source has no match on
// the other side are dropped rather than guessed at.
function pairSegmentsBySource(aSegments, bSegments) {
  const bBySource = new Map(bSegments.map((s) => [s.source, s.points]));
  return aSegments
    .filter((s) => bBySource.has(s.source))
    .map((s) => ({ source: s.source, aPoints: s.points, bPoints: bBySource.get(s.source) }));
}

function splitSelfConsumedByExportMulti(pvSegments, exportSegments, holidays) {
  const paired = pairSegmentsBySource(pvSegments, exportSegments);
  return paired.reduce(
    (acc, { aPoints, bPoints }) => {
      const split = splitSelfConsumedByExport(aPoints, bPoints, holidays);
      return { onPeak: acc.onPeak + split.onPeak, offPeak: acc.offPeak + split.offPeak };
    },
    { onPeak: 0, offPeak: 0 }
  );
}

function toArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v.filter(Boolean) : [v];
}

// Classifies a holiday calendar event's summary text against configurable
// keyword lists (see DEFAULT_HOLIDAY_KEYWORDS) so isOnPeak() can apply PEA's
// on-peak exceptions for the Royal Ploughing Ceremony and compensatory days.
function classifyHolidayEvent(summary, keywords) {
  const text = summary || "";
  const kw = keywords || DEFAULT_HOLIDAY_KEYWORDS;
  if ((kw.ploughing || []).some((k) => text.includes(k))) return "ploughing";
  if ((kw.compensatory || []).some((k) => text.includes(k))) return "compensatory";
  return "other";
}

// Parses a "YYYY-MM-DD" all-day date string as a LOCAL date. new Date("YYYY-MM-DD")
// parses as UTC midnight, which for Thailand (UTC+7) usually lands on the same
// local day but for locations west of UTC can land a day early - splitting and
// constructing with the (y, m, d) constructor always uses local time and avoids
// that trap entirely.
function parseLocalDateOnly(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d);
}

// Expands a calendar event's start/end into a list of "YYYY-MM-DD" date keys.
// All-day calendar events conventionally use an exclusive end date; guard the
// case where a feed sends an inclusive/same-day end instead.
function expandAllDayRange(startObj, endObj) {
  const dates = [];
  if (!startObj) return dates;
  const startStr = startObj.date || (startObj.dateTime ? startObj.dateTime.slice(0, 10) : null);
  if (!startStr) return dates;
  const endStr = (endObj && (endObj.date || (endObj.dateTime ? endObj.dateTime.slice(0, 10) : null))) || startStr;

  let cur = parseLocalDateOnly(startStr);
  const end = parseLocalDateOnly(endStr);
  if (end <= cur) {
    dates.push(dateKeyOf(cur));
    return dates;
  }
  while (cur < end) {
    dates.push(dateKeyOf(cur));
    cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
  }
  return dates;
}

async function fetchCalendarEvents(hass, entityId, start, end) {
  if (!entityId) return [];
  const path = `calendars/${entityId}?start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(
    end.toISOString()
  )}`;
  let events;
  try {
    events = await hass.callApi("GET", path);
  } catch (err) {
    return [];
  }
  return Array.isArray(events) ? events : [];
}

// Builds the holiday Map consumed by isOnPeak(): static holiday_dates are
// classified as "other" (plain off-peak); calendar events are classified via
// classifyHolidayEvent so the Royal Ploughing Ceremony / compensatory-holiday
// on-peak exceptions apply. Errors degrade to an empty map (today's plain
// weekday/weekend behaviour) rather than breaking the card.
async function fetchHolidays(hass, cfg, start, end) {
  const holidays = new Map();
  for (const d of cfg.holiday_dates || []) {
    if (d) holidays.set(d, "other");
  }
  if (cfg.holiday_calendar) {
    const events = await fetchCalendarEvents(hass, cfg.holiday_calendar, start, end);
    for (const ev of events) {
      const type = classifyHolidayEvent(ev.summary, cfg.holiday_onpeak_keywords);
      for (const d of expandAllDayRange(ev.start, ev.end)) {
        holidays.set(d, type);
      }
    }
  }
  return holidays;
}

class PeaElectricBillCard extends HTMLElement {
  static getConfigElement() {
    return document.createElement("pea-electric-bill-card-editor");
  }

  static getStubConfig() {
    return {
      type: "custom:pea-electric-bill-card",
      name: "Electric Bill",
      scheme: "normal",
      tariff_class: "1.1.2",
      tou_voltage_level: "1.2.2",
      cutoff_day: 1,
      ft_baht: FT_DEFAULT,
      vat: VAT_DEFAULT,
      default_period: "cycle",
      entities: {},
      export_rate: EXPORT_RATE_DEFAULT,
      export_withholding_pct: EXPORT_WITHHOLDING_PCT_DEFAULT,
      show_export: false,
      show_previous_cycle: true,
    };
  }

  setConfig(config) {
    if (!config) throw new Error("Invalid configuration");
    const scheme = config.scheme || "normal";
    if (scheme !== "normal" && scheme !== "tou") {
      throw new Error('scheme must be "normal" or "tou"');
    }
    const entities = config.entities || {};
    if (!toArray(entities.total).length) {
      throw new Error("entities.total (at least one cumulative energy sensor) is required");
    }
    const cutoffDay = Number(config.cutoff_day || 1);
    if (cutoffDay < 1 || cutoffDay > 31) {
      throw new Error("cutoff_day must be between 1 and 31");
    }
    const defaultPeriod = PERIODS[config.default_period] ? config.default_period : "cycle";

    // Legacy MEA-fork tariff_class values ("1.1"/"1.2") map onto PEA's naming
    // so an existing dashboard config doesn't break on upgrade.
    let tariffClass = config.tariff_class;
    if (tariffClass === "1.1") tariffClass = "1.1.1";
    if (tariffClass === "1.2") tariffClass = "1.1.2";
    tariffClass = tariffClass === "1.1.1" ? "1.1.1" : "1.1.2";

    const touVoltageLevel = config.tou_voltage_level === "1.2.1" ? "1.2.1" : "1.2.2";

    // ft_baht (baht/unit) is the only supported unit going forward, matching
    // what PEA publishes and what the scrape sensor in the README produces.
    // A config still carrying the old MEA-fork ft_satang key (satang/unit) is
    // converted once here so an old dashboard doesn't silently produce a
    // 100x-wrong Ft charge; nothing writes satang back out.
    const ftBaht =
      config.ft_baht != null
        ? Number(config.ft_baht)
        : config.ft_satang != null
        ? Number(config.ft_satang) / 100
        : FT_DEFAULT;

    this._config = {
      name: config.name || "Electric Bill",
      scheme,
      tariff_class: tariffClass,
      tou_voltage_level: touVoltageLevel,
      cutoff_day: cutoffDay,
      ft_baht: ftBaht,
      ft_entity: config.ft_entity || "",
      vat: Number(config.vat ?? VAT_DEFAULT),
      entities,
      rates: config.rates || {},
      holiday_calendar: config.holiday_calendar || "",
      holiday_dates: Array.isArray(config.holiday_dates) ? config.holiday_dates.filter(Boolean) : [],
      holiday_onpeak_keywords: config.holiday_onpeak_keywords || DEFAULT_HOLIDAY_KEYWORDS,
      export_rate: Number(config.export_rate ?? EXPORT_RATE_DEFAULT),
      export_withholding_pct: Number(config.export_withholding_pct ?? EXPORT_WITHHOLDING_PCT_DEFAULT),
      show_export: Boolean(config.show_export),
      show_previous_cycle: Boolean(config.show_previous_cycle ?? true),
    };
    if (!this._period) this._period = defaultPeriod;
    this._lastFetch = 0;
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    const now = Date.now();
    // Refresh usage at most once a minute to avoid hammering the history API.
    if (now - (this._lastFetch || 0) > 60000) {
      this._lastFetch = now;
      this._updateUsage();
    } else {
      this._render();
    }
  }

  getCardSize() {
    return 4;
  }

  _setPeriod(period) {
    if (this._period === period) return;
    this._period = period;
    this._lastFetch = 0;
    this._updateUsage();
  }

  // Pure I/O: fetches everything needed to derive a bill for [start, end),
  // with no derivation performed here. Split out from _updateUsage() so the
  // same fetch can be issued for both the current and (on the Bill cycle
  // tab) the previous billing cycle. Holidays are fetched per range (TOU
  // only) since the applicable dates differ between the two periods.
  async _fetchPeriodRaw(start, end) {
    const cfg = this._config;
    const holidays = cfg.scheme === "tou" ? await fetchHolidays(this._hass, cfg, start, end) : null;

    const totalEntities = toArray(cfg.entities.total);
    const segmentsPerEntity = await Promise.all(
      totalEntities.map((id) => fetchUsageSegments(this._hass, id, start, end))
    );

    // Export total is fetched once and used for both the self-consumption
    // calc (preferred method, see splitSelfConsumedByExport) and the export
    // revenue line - it's needed independently of pv_total.
    const exportSegments = cfg.entities.pv_export_total
      ? await fetchUsageSegments(this._hass, cfg.entities.pv_export_total, start, end)
      : null;

    let pvSegments = null;
    let ratePoints = null;
    if (cfg.entities.pv_total) {
      pvSegments = await fetchUsageSegments(this._hass, cfg.entities.pv_total, start, end);
      if (!exportSegments) {
        ratePoints = await fetchSeries(this._hass, cfg.entities.pv_self_consumption_rate, start, end);
      }
    }

    return { segmentsPerEntity, exportSegments, pvSegments, ratePoints, holidays };
  }

  // Pure derivation: turns raw fetched data into { usage, selfConsumed,
  // exportUnits }, with no I/O. When `cutoff` is given, every segment is
  // sliced to it first (see sliceSegments) - this is what produces the
  // "pace" figure (previous cycle up to the same elapsed offset as the
  // current, in-progress cycle) with NO extra API calls, by re-deriving from
  // data already fetched for the full previous cycle.
  _derivePeriod(raw, cutoff) {
    const cfg = this._config;
    const segmentsPerEntity = raw.segmentsPerEntity.map((segs) => sliceSegments(segs, cutoff));

    let usage;
    if (cfg.scheme === "normal") {
      usage = { units: segmentsPerEntity.reduce((sum, segs) => sum + totalUsageMulti(segs), 0) };
    } else {
      usage = segmentsPerEntity.reduce(
        (acc, segs) => {
          const split = splitUsageByPeakMulti(segs, raw.holidays);
          return { onPeak: acc.onPeak + split.onPeak, offPeak: acc.offPeak + split.offPeak };
        },
        { onPeak: 0, offPeak: 0 }
      );
    }

    const exportSegments = raw.exportSegments ? sliceSegments(raw.exportSegments, cutoff) : null;
    const exportUnits = exportSegments ? totalUsageMulti(exportSegments) : null;

    let selfConsumed = null;
    if (raw.pvSegments) {
      const pvSegments = sliceSegments(raw.pvSegments, cutoff);
      if (exportSegments) {
        selfConsumed = splitSelfConsumedByExportMulti(pvSegments, exportSegments, raw.holidays);
      } else {
        // ratePoints is a plain point series, not a labelled segment list -
        // no slicing needed. valueAt() only ever looks up a rate at or
        // before a pv point's own timestamp, and pvSegments above is already
        // sliced to cutoff, so lookups never reach past it anyway.
        selfConsumed = splitSelfConsumedByPeakMulti(pvSegments, raw.ratePoints, raw.holidays);
      }
    }

    return { usage, selfConsumed, exportUnits };
  }

  async _updateUsage() {
    if (!this._hass || !this._config) return;
    const cfg = this._config;
    const now = new Date();
    const period = this._period || "cycle";
    const start = getPeriodStart(period, cfg.cutoff_day, now);

    // Previous-cycle comparison only applies to the Bill cycle tab; Day /
    // Week / Month keep their existing single-fetch load.
    const showPrev = period === "cycle" && cfg.show_previous_cycle;
    const prevRange = showPrev ? getPreviousCycleRange(cfg.cutoff_day, now) : null;

    const [curRaw, prevRaw] = await Promise.all([
      this._fetchPeriodRaw(start, now),
      prevRange ? this._fetchPeriodRaw(prevRange.start, prevRange.end) : Promise.resolve(null),
    ]);

    this._current = this._derivePeriod(curRaw);
    // Used by normalRatesFor() to bill a period at the rates in force for
    // the month it lands on.
    this._current.periodEnd = now;
    this._cycleStart = start;

    if (prevRaw && prevRange) {
      this._previous = this._derivePeriod(prevRaw);
      this._previous.periodEnd = prevRange.end;
      this._previousRange = prevRange;

      // Pace: current cycle vs. the previous cycle AT THE SAME ELAPSED
      // OFFSET, so the percentage is like-for-like even though the current
      // cycle is almost always only partly elapsed. Slicing already-fetched
      // previous-cycle data at this offset issues no extra API calls. The
      // partial figure still belongs to the previous cycle's bill, so it
      // uses the same rate era (periodEnd) as the full previous total, not
      // the offset itself.
      const elapsedMs = now.getTime() - start.getTime();
      this._paceDay = Math.floor(elapsedMs / (24 * 60 * 60 * 1000)) + 1;
      const paceCutoff = new Date(prevRange.start.getTime() + elapsedMs);
      this._previousAtPace = this._derivePeriod(prevRaw, paceCutoff);
      this._previousAtPace.periodEnd = prevRange.end;
    } else {
      this._previous = null;
      this._previousAtPace = null;
      this._previousRange = null;
      this._paceDay = null;
    }

    this._render();
  }

  // Resolves the Ft (fuel adjustment) rate in baht/unit: prefers a live
  // sensor (see README for the `scrape:` setup that reads PEA's published
  // page) when it's present and holds a valid number, otherwise falls back
  // to the manually configured ft_baht.
  _resolveFt() {
    const cfg = this._config;
    if (cfg.ft_entity && this._hass) {
      const state = this._hass.states[cfg.ft_entity];
      if (state && state.state != null) {
        const val = parseFloat(state.state);
        if (!Number.isNaN(val)) return val;
      }
    }
    return cfg.ft_baht;
  }

  // Takes its data as an argument (rather than reading instance fields
  // directly) so the same calculation can be run for the current period, the
  // full previous cycle, and the previous cycle sliced to the pace cutoff.
  // `data` is { usage, selfConsumed, exportUnits, periodEnd } as produced by
  // _derivePeriod() (plus periodEnd attached by the caller); it's undefined
  // on first paint, before any fetch has resolved, hence the null-guards
  // throughout - same behaviour as before the split.
  _calcBill(data) {
    const cfg = this._config;
    const vat = cfg.vat;
    const ft = this._resolveFt(); // baht per unit
    const usage = data && data.usage;
    const selfConsumed = data && data.selfConsumed;
    const exportUnits = data && data.exportUnits;
    const periodEnd = data && data.periodEnd;
    let units;
    let energyCharge;
    let serviceCharge;
    let savingsEnergy = 0; // baht of energy charge avoided by self-consumed PV
    let selfConsumedUnits = 0;
    const lines = [];

    if (cfg.scheme === "normal") {
      const rateSet =
        (cfg.rates.normal && cfg.rates.normal[cfg.tariff_class]) || normalRatesFor(periodEnd)[cfg.tariff_class];
      units = usage && usage.units != null ? usage.units : 0;
      energyCharge = tieredEnergyCharge(units, rateSet.tiers);
      serviceCharge = rateSet.serviceCharge;
      lines.push([`Energy (${units.toFixed(2)} units, tiered)`, energyCharge]);

      if (selfConsumed) {
        selfConsumedUnits = selfConsumed.onPeak + selfConsumed.offPeak;
        // Value the avoided units at their marginal (top-of-stack) rate: the
        // extra cost it would have taken to buy them from the grid on top of
        // what was actually billed.
        savingsEnergy = tieredEnergyCharge(units + selfConsumedUnits, rateSet.tiers) - energyCharge;
      }
    } else {
      const rateSet =
        (cfg.rates.tou && cfg.rates.tou[cfg.tou_voltage_level]) || DEFAULT_RATES.tou[cfg.tou_voltage_level];
      const onPeak = (usage && usage.onPeak) || 0;
      const offPeak = (usage && usage.offPeak) || 0;
      units = onPeak + offPeak;
      const onPeakCharge = onPeak * rateSet.onPeakRate;
      const offPeakCharge = offPeak * rateSet.offPeakRate;
      energyCharge = onPeakCharge + offPeakCharge;
      serviceCharge = rateSet.serviceCharge;
      lines.push([`On-peak (${onPeak.toFixed(2)} units)`, onPeakCharge]);
      lines.push([`Off-peak (${offPeak.toFixed(2)} units)`, offPeakCharge]);

      if (selfConsumed) {
        selfConsumedUnits = selfConsumed.onPeak + selfConsumed.offPeak;
        savingsEnergy = selfConsumed.onPeak * rateSet.onPeakRate + selfConsumed.offPeak * rateSet.offPeakRate;
      }
    }

    const ftCharge = units * ft;
    lines.push(["Service charge", serviceCharge]);
    lines.push([`Ft adjustment (${ft.toFixed(4)} ฿/unit)`, ftCharge]);
    const subtotal = energyCharge + serviceCharge + ftCharge;
    const vatAmount = subtotal * (vat / 100);
    lines.push([`VAT (${vat}%)`, vatAmount]);
    const total = subtotal + vatAmount;

    let savings = null;
    if (selfConsumed) {
      const savingsFt = selfConsumedUnits * ft;
      const savingsSubtotal = savingsEnergy + savingsFt;
      const savingsVat = savingsSubtotal * (vat / 100);
      savings = {
        units: selfConsumedUnits,
        total: savingsSubtotal + savingsVat,
      };
    }

    // Export (feed-in) revenue. Flat-rate, not TOU-split, and never netted
    // into "Estimated total", which stays exactly what PEA bills you for the
    // electricity you bought. Only shown when the user has explicitly opted
    // in via show_export, since the buy-back only pays registered participants.
    //
    // PEA settles the buy-back as a sale BY the household, so a real invoice
    // adds 7% VAT and then deducts 1% withholding tax - and the withholding
    // is taken on the PRE-VAT energy amount, not on the VAT-inclusive figure.
    // Worked from an actual 11/2569 invoice: 32 units x 2.20 = 70.40 energy,
    // + 4.93 VAT, - 0.70 withholding = 74.63 paid out. Earlier versions paid
    // out the bare 70.40, understating it by about 6%.
    let exportRevenue = null;
    if (cfg.show_export && exportUnits != null) {
      const energy = roundSatang(exportUnits * cfg.export_rate);
      const exportVat = roundSatang(energy * (vat / 100));
      const withholding = roundSatang(energy * (cfg.export_withholding_pct / 100));
      exportRevenue = {
        units: exportUnits,
        energy,
        vat: exportVat,
        withholding,
        total: energy + exportVat - withholding,
      };
    }
    const netCost = exportRevenue != null ? total - exportRevenue.total : null;

    return { units, lines, total, savings, exportRevenue, netCost };
  }

  _render() {
    if (!this._config) return;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });

    const bill = this._calcBill(this._current);
    const period = this._period || "cycle";
    const cycleLabel = this._cycleStart
      ? `Since ${formatShortDate(this._cycleStart)}`
      : "Loading usage…";

    const tabs = Object.entries(PERIODS)
      .map(
        ([key, def]) =>
          `<button class="tab${key === period ? " active" : ""}" data-period="${key}">${def.label}</button>`
      )
      .join("");

    const rows = bill.lines
      .map(
        ([label, value]) =>
          `<tr><td>${label}</td><td class="num">${value.toFixed(2)}</td></tr>`
      )
      .join("");

    const savingsBlock = bill.savings
      ? `<div class="savings">
          <span>☀ Solar self-consumption (${bill.savings.units.toFixed(2)} units)</span>
          <span class="num">-${bill.savings.total.toFixed(2)} ฿</span>
        </div>`
      : "";

    // The headline is what PEA actually pays out. The breakdown underneath
    // makes that figure reconcilable against the invoice, which itemises the
    // energy, the VAT added to it and the withholding tax deducted from it.
    const exportBlock = bill.exportRevenue
      ? `<div class="export">
          <div class="export-row">
            <span>⚡ Exported to grid (${bill.exportRevenue.units.toFixed(2)} units)</span>
            <span class="num">+${bill.exportRevenue.total.toFixed(2)} ฿</span>
          </div>
          <div class="export-row sub">
            <span>${bill.exportRevenue.energy.toFixed(2)} + VAT ${bill.exportRevenue.vat.toFixed(
          2
        )} − WHT ${bill.exportRevenue.withholding.toFixed(2)}</span>
          </div>
        </div>`
      : "";

    const netCostRow =
      bill.netCost != null
        ? `<div class="net-cost">
            <span>Net cost (after export)</span>
            <span class="num">${bill.netCost.toFixed(2)} ฿</span>
          </div>`
        : "";

    // Previous billing cycle comparison - Bill cycle tab only, opt-out via
    // show_previous_cycle, and only when there's actually a previous cycle
    // to compare against (see getPreviousCycleRange()'s null guard and the
    // "no fetch" branch in _updateUsage()).
    let previousCycleBlock = "";
    if (period === "cycle" && this._config.show_previous_cycle && this._previous && this._previousRange) {
      const prevBill = this._calcBill(this._previous);
      // Mirror whichever bottom line the current view shows (net-of-export
      // when export is on, else the plain total) so the two figures are
      // directly comparable.
      const prevHeadline = prevBill.netCost != null ? prevBill.netCost : prevBill.total;

      if (prevHeadline != null && Number.isFinite(prevHeadline)) {
        const rangeLabel = `${formatShortDate(this._previousRange.start)} – ${formatShortDate(
          new Date(this._previousRange.end.getTime() - 1)
        )}`;

        // Pace line is deliberately labelled as a comparison against last
        // cycle's SAME-OFFSET subtotal, not against the headline above -
        // sitting bare beside the date range would read as a delta off the
        // complete-cycle figure, which it is not. Suppressed entirely when
        // the same-offset previous figure is 0 or unavailable, to avoid a
        // divide-by-zero or a meaningless "∞%".
        let paceLine = "";
        if (this._previousAtPace) {
          const paceBill = this._calcBill(this._previousAtPace);
          const prevAtOffset = paceBill.netCost != null ? paceBill.netCost : paceBill.total;
          const currentHeadline = bill.netCost != null ? bill.netCost : bill.total;
          if (prevAtOffset && Number.isFinite(prevAtOffset) && Number.isFinite(currentHeadline)) {
            const pct = ((currentHeadline - prevAtOffset) / prevAtOffset) * 100;
            if (Number.isFinite(pct)) {
              const lower = pct <= 0;
              paceLine = `<div class="pace ${lower ? "pace-down" : "pace-up"}">
                  <span>Day ${this._paceDay} pace vs last cycle</span>
                  <span class="num">${lower ? "▼" : "▲"} ${Math.abs(pct).toFixed(1)}%</span>
                </div>`;
            }
          }
        }

        previousCycleBlock = `<div class="previous-cycle">
            <div class="headline">
              <span>Previous cycle (${rangeLabel})</span>
              <span class="num">${prevHeadline.toFixed(2)} ฿</span>
            </div>
            ${paceLine}
          </div>`;
      }
    }

    this.shadowRoot.innerHTML = `
      <style>
        ha-card { padding: 16px; }
        .header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 8px; }
        .cycle { font-size: 0.85em; color: var(--secondary-text-color); }
        table { width: 100%; border-collapse: collapse; font-size: 0.95em; }
        td { padding: 4px 0; }
        td.num { text-align: right; }
        .total-row td { font-weight: bold; border-top: 1px solid var(--divider-color); padding-top: 8px; }
        .scheme-badge {
          font-size: 0.75em;
          background: var(--primary-color);
          color: var(--text-primary-color, #fff);
          border-radius: 8px;
          padding: 2px 8px;
        }
        .savings {
          display: flex;
          justify-content: space-between;
          margin-top: 8px;
          padding-top: 8px;
          border-top: 1px dashed var(--divider-color);
          font-size: 0.9em;
          color: var(--success-color, #4caf50);
        }
        .export {
          margin-top: 8px;
          padding-top: 8px;
          border-top: 1px dashed var(--divider-color);
          font-size: 0.9em;
          color: var(--info-color, #2196f3);
        }
        .export-row { display: flex; justify-content: space-between; }
        .export-row.sub {
          font-size: 0.85em;
          color: var(--secondary-text-color);
          margin-top: 2px;
        }
        .net-cost {
          display: flex;
          justify-content: space-between;
          margin-top: 8px;
          padding-top: 8px;
          border-top: 1px solid var(--divider-color);
          font-size: 0.95em;
          font-weight: bold;
        }
        .previous-cycle {
          margin-top: 8px;
          padding-top: 8px;
          border-top: 1px dashed var(--divider-color);
          font-size: 0.9em;
          color: var(--secondary-text-color);
        }
        .previous-cycle .headline,
        .previous-cycle .pace {
          display: flex;
          justify-content: space-between;
        }
        .previous-cycle .pace { margin-top: 4px; }
        .previous-cycle .pace-down .num { color: var(--success-color, #4caf50); }
        .previous-cycle .pace-up .num { color: var(--error-color, #db4437); }
        .tabs { display: flex; gap: 4px; margin-bottom: 12px; }
        .tab {
          flex: 1;
          padding: 6px 0;
          border: none;
          border-radius: 6px;
          background: var(--secondary-background-color, #eee);
          color: var(--primary-text-color);
          font-size: 0.85em;
          cursor: pointer;
        }
        .tab.active {
          background: var(--primary-color);
          color: var(--text-primary-color, #fff);
        }
      </style>
      <ha-card>
        <div class="header">
          <div>
            <div>${this._config.name}</div>
            <div class="cycle">${cycleLabel}</div>
          </div>
          <span class="scheme-badge">${this._config.scheme === "tou" ? "TOU" : "Normal"}</span>
        </div>
        <div class="tabs">${tabs}</div>
        <table>
          ${rows}
          <tr class="total-row"><td>Estimated total</td><td class="num">${bill.total.toFixed(2)} ฿</td></tr>
        </table>
        ${savingsBlock}
        ${exportBlock}
        ${netCostRow}
        ${previousCycleBlock}
      </ha-card>
    `;

    this.shadowRoot.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => this._setPeriod(btn.dataset.period));
    });
  }
}

class PeaElectricBillCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...PeaElectricBillCard.getStubConfig(), ...config };
    this._rates = structuredClone(DEFAULT_RATES);
    this._mergeRates(config.rates);
    this._render();
  }

  set hass(hass) {
    // Only re-render on the first hass assignment: hass updates fire
    // continuously (every state change in the system), and rebuilding the
    // form's innerHTML on each one would wipe out in-progress typing/focus.
    const firstHass = !this._hass;
    this._hass = hass;
    if (this._config && firstHass) this._render();
  }

  _mergeRates(rates) {
    if (!rates) return;
    if (rates.normal) {
      for (const cls of Object.keys(rates.normal)) {
        if (!this._rates.normal[cls]) continue;
        Object.assign(this._rates.normal[cls], rates.normal[cls]);
        if (rates.normal[cls].tiers) {
          this._rates.normal[cls].tiers = rates.normal[cls].tiers.map((t) => ({ ...t }));
        }
      }
    }
    if (rates.tou) {
      for (const level of Object.keys(rates.tou)) {
        if (!this._rates.tou[level]) continue;
        Object.assign(this._rates.tou[level], rates.tou[level]);
      }
    }
  }

  _emit() {
    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config: this._config },
        bubbles: true,
        composed: true,
      })
    );
  }

  _valueChanged(path, value) {
    const cfg = { ...this._config };
    if (path[0] === "entities") {
      cfg.entities = { ...cfg.entities, [path[1]]: value };
    } else {
      cfg[path[0]] = value;
    }
    this._config = cfg;
    this._emit();
    this._render();
  }

  _rateChanged(path, value) {
    let obj = this._rates;
    for (let i = 0; i < path.length - 1; i++) obj = obj[path[i]];
    obj[path[path.length - 1]] = value;
    this._config = { ...this._config, rates: structuredClone(this._rates) };
    this._emit();
    this._render();
  }

  _render() {
    if (!this._config) return;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    const cfg = this._config;
    const isTou = cfg.scheme === "tou";
    const normalRates = this._rates.normal[cfg.tariff_class];
    const touRates = this._rates.tou[cfg.tou_voltage_level];

    const ratesSection = !isTou
      ? `
        <div class="rates-box">
          <div class="rates-title">Energy charge rates (${normalRates.label})</div>
          <div class="two-col">
            <div class="row">
              <label>Service charge (฿/month)</label>
              <input id="normal_service_charge" type="number" step="0.01" value="${normalRates.serviceCharge}" />
            </div>
          </div>
          ${normalRates.tiers
            .map((tier, i) => {
              const prevLimit = i === 0 ? 0 : normalRates.tiers[i - 1].upTo;
              const label = tier.upTo === Infinity ? `Over ${prevLimit} units` : `${prevLimit + 1}-${tier.upTo} units`;
              return `<div class="row tier-row">
                <label>${label} (฿/unit)</label>
                <input class="tier-rate" data-idx="${i}" type="number" step="0.0001" value="${tier.rate}" />
              </div>`;
            })
            .join("")}
        </div>`
      : `
        <div class="rates-box">
          <div class="rates-title">TOU rates (${touRates.label})</div>
          <div class="two-col">
            <div class="row">
              <label>Service charge (฿/month)</label>
              <input id="tou_service_charge" type="number" step="0.01" value="${touRates.serviceCharge}" />
            </div>
          </div>
          <div class="two-col">
            <div class="row">
              <label>On-peak rate (฿/unit)</label>
              <input id="tou_on_peak_rate" type="number" step="0.0001" value="${touRates.onPeakRate}" />
            </div>
            <div class="row">
              <label>Off-peak rate (฿/unit)</label>
              <input id="tou_off_peak_rate" type="number" step="0.0001" value="${touRates.offPeakRate}" />
            </div>
          </div>
        </div>`;

    this.shadowRoot.innerHTML = `
      <style>
        .row { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; }
        label { font-size: 0.85em; color: var(--secondary-text-color); }
        input, select { padding: 6px; border-radius: 4px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color); }
        .two-col { display: flex; gap: 12px; }
        .two-col .row { flex: 1; }
        .row.hint { font-size: 0.8em; color: var(--secondary-text-color); margin-top: -4px; }
        .row.checkbox-row { flex-direction: row; align-items: center; gap: 8px; }
        .row.checkbox-row label { font-size: 0.9em; color: var(--primary-text-color); }
        .entity-row { display: flex; gap: 6px; margin-bottom: 6px; }
        .entity-row input { flex: 1; }
        .remove-total {
          border: 1px solid var(--divider-color);
          background: var(--card-background-color);
          color: var(--primary-text-color);
          border-radius: 4px;
          cursor: pointer;
          padding: 0 10px;
        }
        .add-total {
          align-self: flex-start;
          border: 1px dashed var(--divider-color);
          background: none;
          color: var(--primary-color);
          border-radius: 4px;
          cursor: pointer;
          padding: 6px 10px;
          margin-bottom: 4px;
        }
        .rates-box { border: 1px solid var(--divider-color); border-radius: 8px; padding: 12px; margin: 8px 0 12px; }
        .rates-title { font-weight: 500; margin-bottom: 8px; }
        .tier-row input { max-width: 140px; }
      </style>
      <div class="row">
        <label>Name</label>
        <input id="name" type="text" value="${cfg.name}" />
      </div>
      <div class="two-col">
        <div class="row">
          <label>Scheme</label>
          <select id="scheme">
            <option value="normal" ${!isTou ? "selected" : ""}>Normal (tiered / bucket rate)</option>
            <option value="tou" ${isTou ? "selected" : ""}>TOU (Time of Use)</option>
          </select>
        </div>
        <div class="row">
          <label>Bill cutoff day (1-31)</label>
          <input id="cutoff_day" type="number" min="1" max="31" value="${cfg.cutoff_day}" />
        </div>
      </div>
      <div class="row">
        <label>Default view</label>
        <select id="default_period">
          ${Object.entries(PERIODS)
            .map(
              ([key, def]) =>
                `<option value="${key}" ${cfg.default_period === key ? "selected" : ""}>${def.label}</option>`
            )
            .join("")}
        </select>
      </div>
      ${
        !isTou
          ? `<div class="row">
              <label>Tariff class</label>
              <select id="tariff_class">
                <option value="1.1.1" ${cfg.tariff_class === "1.1.1" ? "selected" : ""}>1.1.1 - ≤150 units/month</option>
                <option value="1.1.2" ${cfg.tariff_class === "1.1.2" ? "selected" : ""}>1.1.2 - &gt;150 units/month</option>
              </select>
            </div>`
          : `<div class="row">
              <label>TOU voltage level</label>
              <select id="tou_voltage_level">
                <option value="1.2.2" ${cfg.tou_voltage_level === "1.2.2" ? "selected" : ""}>1.2.2 - below 22 kV (most households)</option>
                <option value="1.2.1" ${cfg.tou_voltage_level === "1.2.1" ? "selected" : ""}>1.2.1 - 22-33 kV</option>
              </select>
            </div>`
      }
      <div class="row">
        <label>Total energy sensor(s) (cumulative kWh)</label>
        ${this._totalEntities()
          .map(
            (id, i) => `
          <div class="entity-row">
            <input class="entity-total" data-idx="${i}" type="text" list="sensor-options" value="${id}" placeholder="sensor.your_grid_energy_total" />
            <button class="remove-total" data-idx="${i}" title="Remove">✕</button>
          </div>`
          )
          .join("")}
        <button class="add-total" type="button">+ Add another sensor</button>
        <div class="row hint">Add more than one if you have multiple grid meters; their usage is summed together.</div>
      </div>
      ${
        isTou
          ? `<div class="row hint">On-peak/off-peak usage is split automatically from this single sensor based on time of day and day of week (Mon-Fri 09:00-22:00 = on-peak). Set a holiday calendar below for accurate off-peak billing on Thai public holidays.</div>`
          : ""
      }
      ${
        isTou
          ? `<div class="row">
              <label>Holiday calendar (optional, calendar.* entity)</label>
              <input id="holiday_calendar" type="text" list="calendar-options" value="${cfg.holiday_calendar || ""}" placeholder="calendar.thailand_holidays" />
            </div>
            <div class="row">
              <label>Extra off-peak dates (optional, comma-separated YYYY-MM-DD)</label>
              <input id="holiday_dates" type="text" value="${(cfg.holiday_dates || []).join(", ")}" placeholder="2026-04-13, 2026-04-14" />
            </div>`
          : ""
      }
      <div class="row">
        <label>PV energy total sensor (optional, cumulative kWh)</label>
        <input id="entity_pv_total" type="text" list="sensor-options" value="${cfg.entities.pv_total || ""}" placeholder="sensor.your_pv_energy_total" />
      </div>
      <div class="row">
        <label>PV export/sold sensor (optional, cumulative kWh - preferred over the % rate below)</label>
        <input id="entity_pv_export_total" type="text" list="sensor-options" value="${cfg.entities.pv_export_total || ""}" placeholder="sensor.your_electricity_sold_total" />
      </div>
      <div class="row">
        <label>PV self consumption rate sensor (optional, %, fallback if no export sensor is set)</label>
        <input id="entity_pv_self_consumption_rate" type="text" list="sensor-options" value="${cfg.entities.pv_self_consumption_rate || ""}" placeholder="sensor.your_pv_self_consumption_rate" />
      </div>
      <datalist id="sensor-options">
        ${this._sensorOptions()}
      </datalist>
      <datalist id="calendar-options">
        ${this._calendarOptions()}
      </datalist>
      <div class="row hint">If a PV sensor is set, the card shows how much self-consumed solar saved you, valued at the on/off-peak time it was generated.</div>
      ${
        cfg.entities.pv_export_total
          ? `<div class="two-col">
              <div class="row">
                <label>Export buy-back rate (฿/unit)</label>
                <input id="export_rate" type="number" step="0.01" value="${cfg.export_rate}" />
              </div>
              <div class="row">
                <label>Withholding tax on export (%)</label>
                <input id="export_withholding_pct" type="number" step="0.01" value="${cfg.export_withholding_pct}" />
              </div>
            </div>
            <div class="row checkbox-row">
              <input id="show_export" type="checkbox" ${cfg.show_export ? "checked" : ""} />
              <label for="show_export">Show export revenue</label>
            </div>
            <div class="row hint">Only enable this if you are registered in PEA's solar buy-back programme with an approved export meter - otherwise this shows income you don't actually receive. PEA adds VAT to the buy-back and deducts withholding tax from the pre-VAT amount, so the figure shown is what they actually pay out.</div>`
          : ""
      }
      <div class="row checkbox-row">
        <input id="show_previous_cycle" type="checkbox" ${cfg.show_previous_cycle ? "checked" : ""} />
        <label for="show_previous_cycle">Show previous billing cycle comparison (Bill cycle tab only)</label>
      </div>
      <div class="two-col">
        <div class="row">
          <label>Ft adjustment (฿/unit)</label>
          <input id="ft_baht" type="number" step="0.0001" value="${cfg.ft_baht}" />
        </div>
        <div class="row">
          <label>VAT (%)</label>
          <input id="vat" type="number" step="0.1" value="${cfg.vat}" />
        </div>
      </div>
      <div class="row">
        <label>Ft sensor (optional, ฿/unit - overrides the manual value above when available)</label>
        <input id="entity_ft" type="text" list="sensor-options" value="${cfg.ft_entity || ""}" placeholder="sensor.pea_ft_rate" />
      </div>
      ${ratesSection}
    `;

    const $ = (id) => this.shadowRoot.getElementById(id);

    $("name").addEventListener("change", (e) => this._valueChanged(["name"], e.target.value));
    $("scheme").addEventListener("change", (e) => this._valueChanged(["scheme"], e.target.value));
    $("cutoff_day").addEventListener("change", (e) =>
      this._valueChanged(["cutoff_day"], Number(e.target.value))
    );
    $("default_period").addEventListener("change", (e) =>
      this._valueChanged(["default_period"], e.target.value)
    );
    $("show_previous_cycle").addEventListener("change", (e) =>
      this._valueChanged(["show_previous_cycle"], e.target.checked)
    );
    $("ft_baht").addEventListener("change", (e) =>
      this._valueChanged(["ft_baht"], Number(e.target.value))
    );
    $("vat").addEventListener("change", (e) => this._valueChanged(["vat"], Number(e.target.value)));

    if (!isTou) {
      $("tariff_class").addEventListener("change", (e) =>
        this._valueChanged(["tariff_class"], e.target.value)
      );
      $("normal_service_charge").addEventListener("change", (e) =>
        this._rateChanged(["normal", cfg.tariff_class, "serviceCharge"], Number(e.target.value))
      );
      this.shadowRoot.querySelectorAll(".tier-rate").forEach((input) => {
        input.addEventListener("change", (e) =>
          this._rateChanged(
            ["normal", cfg.tariff_class, "tiers", Number(e.target.dataset.idx), "rate"],
            Number(e.target.value)
          )
        );
      });
    } else {
      $("tou_voltage_level").addEventListener("change", (e) =>
        this._valueChanged(["tou_voltage_level"], e.target.value)
      );
      $("tou_service_charge").addEventListener("change", (e) =>
        this._rateChanged(["tou", cfg.tou_voltage_level, "serviceCharge"], Number(e.target.value))
      );
      $("tou_on_peak_rate").addEventListener("change", (e) =>
        this._rateChanged(["tou", cfg.tou_voltage_level, "onPeakRate"], Number(e.target.value))
      );
      $("tou_off_peak_rate").addEventListener("change", (e) =>
        this._rateChanged(["tou", cfg.tou_voltage_level, "offPeakRate"], Number(e.target.value))
      );
      const holidayCalField = $("holiday_calendar");
      if (holidayCalField) {
        holidayCalField.addEventListener("change", (e) =>
          this._valueChanged(["holiday_calendar"], e.target.value)
        );
      }
      const holidayDatesField = $("holiday_dates");
      if (holidayDatesField) {
        holidayDatesField.addEventListener("change", (e) => {
          const list = e.target.value
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          this._valueChanged(["holiday_dates"], list);
        });
      }
    }

    const entityFT = $("entity_ft");
    if (entityFT) {
      entityFT.addEventListener("change", (e) => this._valueChanged(["ft_entity"], e.target.value));
    }
    const exportRateField = $("export_rate");
    if (exportRateField) {
      exportRateField.addEventListener("change", (e) =>
        this._valueChanged(["export_rate"], Number(e.target.value))
      );
    }
    const exportWhtField = $("export_withholding_pct");
    if (exportWhtField) {
      exportWhtField.addEventListener("change", (e) =>
        this._valueChanged(["export_withholding_pct"], Number(e.target.value))
      );
    }
    const showExportField = $("show_export");
    if (showExportField) {
      showExportField.addEventListener("change", (e) => this._valueChanged(["show_export"], e.target.checked));
    }

    const entityFields = [
      ["entity_pv_total", "pv_total"],
      ["entity_pv_export_total", "pv_export_total"],
      ["entity_pv_self_consumption_rate", "pv_self_consumption_rate"],
    ];
    for (const [elemId, key] of entityFields) {
      const field = $(elemId);
      if (!field) continue;
      field.addEventListener("change", (e) => this._valueChanged(["entities", key], e.target.value));
    }

    this.shadowRoot.querySelectorAll(".entity-total").forEach((input) => {
      input.addEventListener("change", (e) => {
        const list = this._totalEntities();
        list[Number(e.target.dataset.idx)] = e.target.value;
        this._setTotalEntities(list);
      });
    });
    this.shadowRoot.querySelectorAll(".remove-total").forEach((btn) => {
      btn.addEventListener("click", () => {
        const list = this._totalEntities();
        list.splice(Number(btn.dataset.idx), 1);
        this._setTotalEntities(list.length ? list : [""]);
      });
    });
    const addBtn = this.shadowRoot.querySelector(".add-total");
    if (addBtn) {
      addBtn.addEventListener("click", () => {
        this._setTotalEntities([...this._totalEntities(), ""]);
      });
    }
  }

  _totalEntities() {
    const list = toArray(this._config.entities.total);
    return list.length ? [...list] : [""];
  }

  _setTotalEntities(list) {
    const cfg = { ...this._config, entities: { ...this._config.entities, total: list } };
    this._config = cfg;
    this._emit();
    this._render();
  }

  _sensorOptions() {
    if (!this._hass) return "";
    return Object.keys(this._hass.states)
      .filter((id) => id.startsWith("sensor."))
      .sort()
      .map((id) => `<option value="${id}"></option>`)
      .join("");
  }

  _calendarOptions() {
    if (!this._hass) return "";
    return Object.keys(this._hass.states)
      .filter((id) => id.startsWith("calendar."))
      .sort()
      .map((id) => `<option value="${id}"></option>`)
      .join("");
  }
}

customElements.define("pea-electric-bill-card", PeaElectricBillCard);
customElements.define("pea-electric-bill-card-editor", PeaElectricBillCardEditor);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "pea-electric-bill-card",
  name: "PEA Electric Bill Card",
  description:
    "Estimate your PEA (Provincial Electricity Authority) electric bill from energy sensors, supporting Normal (tiered) and TOU (voltage-level-split) rate schemes, a custom billing cutoff day, an auto-updating Ft sensor, Thai holiday-aware TOU billing, and solar export revenue.",
});
