// from: shop@053885fd:app/src/components/RangePicker/RangePicker.tsx
// The store dashboard's period: the shared date range dropdown over the dashboard's own presets. It reads whole local
// days, so the instants the dashboard works with become dates here and dates become instants again.

import { DateRangeDropdown, type DateRange } from "@dcl/one-ui";
import { rangeLabel } from "@dcl/one-ui/apps/shop/store";
import { t } from "@shop/discovery/intl";
import { RANGE_KEYS, resolveRange, type StoreRange } from "@shop/market/storeRange";

/** Before the first sale any store can have, so a stray pick decades back cannot ask for thousands of points. */
const EARLIEST = "2020-01-01";
const LOCALE = "en-US";

const pad = (value: number) => String(value).padStart(2, "0");

/** The local calendar day an instant falls on. */
function dayOf(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The instant a local calendar day starts. */
function startOf(day: string): number {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(year, month - 1, date).getTime();
}

/** The days a period covers; all time starts on the first day that can be picked. */
function daysOf(range: StoreRange, now: number): DateRange {
  const { from, to } = resolveRange(range, now);
  return { start: from == null ? EARLIEST : dayOf(from), end: dayOf(to) };
}

export default function StoreRangePicker({ range, onChange }: { range: StoreRange; onChange: (range: StoreRange) => void }) {
  const now = Date.now();
  const value = daysOf(range, now);
  const presets = RANGE_KEYS.filter((key) => key !== "custom").map((key) => ({ key, id: key, label: t(`myStore.period${key}`), range: daysOf({ key }, now) }));
  return (
    <div role="group" aria-label={t("myStore.period")}>
      <DateRangeDropdown
        variant="shop"
        monthSelect
        triggerLabel={range.key === "custom" ? rangeLabel(startOf(value.start), startOf(value.end)) : t(`myStore.period${range.key}`)}
        value={value}
        min={EARLIEST}
        max={dayOf(now)}
        presets={presets}
        locale={LOCALE}
        labels={{
          previousMonth: t("myStore.rangePrevMonth"),
          nextMonth: t("myStore.rangeNextMonth"),
          month: t("myStore.rangeMonth"),
          year: t("myStore.rangeYear"),
          custom: t("myStore.periodcustom"),
          apply: t("myStore.rangeApply"),
          cancel: t("myStore.rangeCancel"),
        }}
        onApply={({ start, end }) => {
          // Days that match a preset are that preset, so it keeps moving with today and the figures name it.
          const preset = presets.find((option) => option.range.start === start && option.range.end === end);
          onChange(preset ? { key: preset.key } : { key: "custom", from: startOf(start), to: startOf(end) });
        }}
        onCancel={() => undefined}
      />
    </div>
  );
}
