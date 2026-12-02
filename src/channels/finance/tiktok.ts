import { type } from "arktype";
import type { ReportedCharge } from "#/orders/charges";
import {
	type ChargeFetcher,
	eachOrder,
	type FetchedCharges,
} from "#/orders/cost-refresh";
import { shopCipher, tiktokApi } from "../tiktok";

// What TikTok charged on an order, from its settlement statement: fees and
// taxes on fees, the label TikTok bought for the order, and refunds. Values
// come signed from TikTok's side, negative being what it kept from us, and
// every breakdown has a total; whatever the named entries don't cover is kept
// as one "other" line, so the charges always add up to TikTok's own totals.
// TikTok only writes a statement once the order settles, a week or more
// after delivery. Until then its unsettled list estimates the fees and
// refunds, but not the label, so an estimate leaves labels pending and
// katasync's own label figures stand in (the order_profit view).

const amount = "string.numeric.parse";
const feeTaxBreakdown = type({
	"fee?": "Record<string, string>",
	"tax?": "Record<string, string>",
});
const sku = type({
	fee_tax_amount: amount,
	"fee_tax_breakdown?": feeTaxBreakdown,
	"shipping_cost_amount?": amount,
	"shipping_cost_breakdown?": "Record<string, unknown>",
	"revenue_breakdown?": "Record<string, string>",
});
const statement = type({ "sku_transactions?": sku.array() });
const estimate = type({
	order_id: "string",
	est_fee_tax_amount: amount,
	"fee_tax_breakdown?": feeTaxBreakdown,
	"revenue_breakdown?": "Record<string, string>",
});
const unsettledPage = type({
	"transactions?": estimate.array(),
	"next_page_token?": "string",
});

export type TiktokSkuTransaction = typeof sku.infer;
export type TiktokEstimate = typeof estimate.infer;

// The buyer's side of shipping, already on the order as shipping charged.
const BUYER_SHIPPING = "customer_paid_shipping_fee_amount";
// Repeats of other entries: commission before income tax was withheld, and
// money TikTok holds then releases.
const REPEATS = new Set([
	"affiliate_commission_amount_before_pit",
	"affiliate_commission_deposit",
	"affiliate_commission_release",
	// Sales tax the buyer paid and TikTok paid over to the state, which only
	// estimates list. It nets to nothing and was never ours.
	"sales_tax_amount",
	"sales_tax_payment_amount",
	"sales_tax_refund_amount",
]);

// Seller Center's own names, where TikTok's keys read badly as words.
const NAMES: Record<string, string> = {
	smart_promotion_fee_amount: "Smart Promotion fee",
	smart_promotion_fee_tax_amount: "Smart Promotion fee tax",
	campaign_period_fee_sp_amount: "Smart Promotion campaign period fee",
	campaign_period_fee_sp_tax_amount: "Smart Promotion campaign period fee tax",
	campaign_period_fee_cfp_amount: "Co-funded Promotion campaign period fee",
	campaign_period_fee_cfp_tax_amount:
		"Co-funded Promotion campaign period fee tax",
	cofunded_promotion_service_fee_amount: "Co-funded Promotion service fee",
	tiktok_shop_shipping_incentive_amount: "TikTok Shop shipping incentive",
};

// "referral_fee_amount" → "Referral fee".
function words(key: string) {
	const name = NAMES[key];
	if (name) return name;
	const text = key.replace(/_amount$/, "").replaceAll("_", " ");
	return text.charAt(0).toUpperCase() + text.slice(1);
}

// An amount TikTok sent that isn't a number fails the order rather than
// counting as nothing.
function money(key: string, value: string) {
	const n = Number(value);
	if (value.trim() === "" || !Number.isFinite(n)) {
		throw new Error(`TikTok sent ${key} as ${JSON.stringify(value)}`);
	}
	return n;
}

function named(
	entries: Record<string, unknown>,
	skip: (key: string) => boolean,
): [string, number][] {
	return Object.entries(entries)
		.filter(([key, value]) => typeof value === "string" && !skip(key))
		.map(
			([key, value]) => [key, money(key, value as string)] as [string, number],
		)
		.filter(([, value]) => value !== 0);
}

function lines(
	kind: ReportedCharge["kind"],
	entries: [string, number][],
	total: number,
	other: string,
): ReportedCharge[] {
	const charges = entries.map(([key, value]) => ({
		kind,
		description: words(key),
		amount: -value,
	}));
	const rest = total - entries.reduce((sum, [, value]) => sum + value, 0);
	if (Math.abs(rest) >= 0.005)
		charges.push({ kind, description: other, amount: -rest });
	return charges;
}

export function tiktokCharges(rows: TiktokSkuTransaction[]): ReportedCharge[] {
	return rows.flatMap((row) => {
		const breakdown = row.fee_tax_breakdown ?? {};
		const fees = lines(
			"fee",
			named({ ...breakdown.fee, ...breakdown.tax }, (k) => REPEATS.has(k)),
			row.fee_tax_amount,
			"Other TikTok fees",
		);
		const shipping = row.shipping_cost_breakdown ?? {};
		const buyerShipping = shipping[BUYER_SHIPPING];
		const buyerPaid =
			typeof buyerShipping === "string"
				? money(BUYER_SHIPPING, buyerShipping)
				: 0;
		const labels = lines(
			"label",
			named(shipping, (k) => k === BUYER_SHIPPING),
			(row.shipping_cost_amount ?? 0) - buyerPaid,
			"Other TikTok shipping",
		);
		const refunds = named(
			row.revenue_breakdown ?? {},
			(k) => !k.includes("refund"),
		).map(
			([key, value]): ReportedCharge => ({
				kind: "refund",
				description: words(key),
				// Refunded amounts are negative revenue.
				amount: -value,
			}),
		);
		return [...fees, ...labels, ...refunds];
	});
}

// What TikTok estimates on an order it hasn't settled: its fees and refunds,
// totalled as a statement's are. Labels are left to the statement.
export function tiktokEstimateCharges(
	rows: TiktokEstimate[],
): ReportedCharge[] {
	return tiktokCharges(
		rows.map((r) => ({
			fee_tax_amount: r.est_fee_tax_amount,
			fee_tax_breakdown: r.fee_tax_breakdown,
			revenue_breakdown: r.revenue_breakdown,
		})),
	);
}

const settledFigures = eachOrder(async (order) => {
	const data = statement.assert(
		await tiktokApi(
			`/finance/202501/orders/${order.marketplaceId}/statement_transactions`,
			{ shop_cipher: await shopCipher() },
		),
	);
	const rows = data.sku_transactions ?? [];
	if (rows.length === 0) return null;
	return { settled: true, charges: tiktokCharges(rows) };
});

// Every order TikTok hasn't settled, by its ID. The list can't be filtered
// by order, and it's short (orders in their last week or two), so it's read
// whole, a hundred at a time.
async function unsettledEstimates(): Promise<Map<string, TiktokEstimate[]>> {
	const byOrder = new Map<string, TiktokEstimate[]>();
	const cipher = await shopCipher();
	let token: string | undefined;
	do {
		const page = unsettledPage.assert(
			await tiktokApi("/finance/202507/orders/unsettled", {
				shop_cipher: cipher,
				sort_field: "order_create_time",
				page_size: "100",
				...(token ? { page_token: token } : {}),
			}),
		);
		const rows = page.transactions ?? [];
		for (const row of rows) {
			byOrder.set(row.order_id, [...(byOrder.get(row.order_id) ?? []), row]);
		}
		token = rows.length > 0 ? page.next_page_token || undefined : undefined;
	} while (token);
	return byOrder;
}

// The settlement where TikTok has one, otherwise its estimate.
export const fetchTiktokCharges: ChargeFetcher = async (due) => {
	const results = await settledFigures(due);
	const waiting = new Set(
		results.flatMap((r) =>
			"report" in r && r.report === null ? [r.orderId] : [],
		),
	);
	if (waiting.size === 0) return results;
	let estimates: Map<string, TiktokEstimate[]>;
	try {
		estimates = await unsettledEstimates();
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		return results.map((r) =>
			waiting.has(r.orderId) ? { orderId: r.orderId, error } : r,
		);
	}
	const idOf = new Map(due.map((o) => [o.orderId, o.marketplaceId]));
	return results.map((r): FetchedCharges => {
		if (!waiting.has(r.orderId)) return r;
		const rows = estimates.get(idOf.get(r.orderId) ?? "");
		try {
			return {
				orderId: r.orderId,
				report: rows
					? {
							settled: false,
							labelsPending: true,
							charges: tiktokEstimateCharges(rows),
						}
					: null,
			};
		} catch (e) {
			return {
				orderId: r.orderId,
				error: e instanceof Error ? e.message : String(e),
			};
		}
	});
};
