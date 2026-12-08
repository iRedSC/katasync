import type { Db } from "#/db/client";
import { type AbcResult, abcClasses, recentAbcClasses } from "#/inventory/abc";
import {
	type DemandWindow,
	demandWindow,
	type Forecast,
	forecasts,
	type LeadTime,
	leadTimes,
	NO_FORECAST,
	recentForecasts,
} from "#/purchasing/forecast";

// Everything reorder reads besides stock: each product's forecast, each
// supplier's lead time, and the classes that say what orders itself. Load it
// once and pass it around when several things need it. Without `now` it plans
// on recent forecasts and classes (src/lib/recent.ts); with one, on fresh ones.
export type Plan = {
	// The days the forecasts were read over. Sales read beside a plan read
	// this window, never one of their own, so they cover the same days.
	window: DemandWindow;
	forecasts: Map<number, Forecast>;
	leadTimes: Map<number, LeadTime>;
	abc: AbcResult;
};

export async function loadPlan(
	db: Db,
	now?: Date,
	abc?: AbcResult | Promise<AbcResult>,
): Promise<Plan> {
	const [f, l, a] = await Promise.all([
		now
			? forecasts(db, now).then((f) => ({
					window: demandWindow(now),
					forecasts: f,
				}))
			: recentForecasts(db),
		leadTimes(db),
		abc ?? (now ? abcClasses(db, now) : recentAbcClasses(db)),
	]);
	return { ...f, leadTimes: l, abc: a };
}

// A product's demand and lead time under a plan. Without a supplier it
// plans on the suppliers table's defaults.
export function planFor(
	plan: Plan,
	productId: number,
	supplierId: number | null,
) {
	const forecast = plan.forecasts.get(productId) ?? NO_FORECAST;
	const leadTimeDays =
		(supplierId === null ? undefined : plan.leadTimes.get(supplierId)?.days) ??
		DEFAULT_LEAD_TIME_DAYS;
	return {
		dailyDemand: forecast.dailyDemand,
		leadTimeDays,
	};
}

// What products without a supplier forecast with: the suppliers table's own
// defaults.
export const DEFAULT_LEAD_TIME_DAYS = 14;
export const DEFAULT_COVER_DAYS = 30;
