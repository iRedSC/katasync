import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { RebillReasons } from "#/components/rebill-reasons";
import { formatCount, formatMoney } from "#/lib/format";
import { cn } from "#/lib/utils";
import { getProfitLine } from "#/server/profit";
import { History } from "./detail-history";
import { OrderShare } from "./detail-order";
import { flow, type Spent } from "./flow";
import { Dot, FlowBar, PART } from "./flow-bar";
import { type Item, margin, percent } from "./item";
import { unsure } from "./unsure";
import { VERDICT, verdict } from "./verdict";

// What opens under a row: where this sale's money went, the order it shared
// its charges with, and how the product has sold lately. The sale's own
// figures are the row's, so they show at once; the rest loads behind them.
export function Detail({
	item: i,
	onShowProduct,
}: {
	item: Item;
	onShowProduct: (sku: string) => void;
}) {
	const more = useQuery({
		queryKey: ["profit-line", i.lineId],
		queryFn: () => getProfitLine({ data: { lineId: i.lineId } }),
		staleTime: 60_000,
	});
	const counted = i.quantity - i.restocked - i.returning;
	const v = verdict(i);
	const notes = unsure(i);
	const each = (n: number, of: number) =>
		of > 0 ? `${formatCount(of)} × ${formatMoney(n / of)}` : undefined;
	return (
		<div className="grid animate-in gap-x-10 gap-y-5 border-t bg-subtle px-4 py-4 whitespace-normal duration-200 fade-in slide-in-from-top-1 lg:grid-cols-3 lg:pl-11">
			<section className="flex flex-col gap-1">
				<FlowBar flow={flow(i)} className="mb-2" />
				<Entry label="Sold" sub={each(i.revenue, i.quantity)}>
					{formatMoney(i.revenue)}
				</Entry>
				{i.shippingCharged !== 0 && (
					<Entry label="Buyer paid shipping">
						{formatMoney(i.shippingCharged)}
					</Entry>
				)}
				<Entry
					part="cost"
					sub={
						[
							i.costKnown && counted > 0 ? each(i.cost ?? 0, counted) : null,
							i.restocked > 0 &&
								`${formatCount(i.restocked)} back on the shelf`,
							i.returning > 0 && `${formatCount(i.returning)} coming back`,
						]
							.filter(Boolean)
							.join(" · ") || undefined
					}
				>
					{i.costKnown ? (
						formatMoney(-(i.cost ?? 0))
					) : (
						<span className="font-semibold text-critical-text">?</span>
					)}
				</Entry>
				<Entry part="fees" unsure={i.feesStatus === "estimated"}>
					{formatMoney(-i.fees)}
				</Entry>
				<Entry
					part="labels"
					unsure={i.labelsStatus !== "known" && i.labelsStatus !== "not_needed"}
				>
					{formatMoney(-i.labels)}
				</Entry>
				{i.postageAdjusted && (
					<>
						<Entry part="postageAdjustments">
							<span className="text-critical-text">
								{formatMoney(-i.postageAdjustments)}
							</span>
						</Entry>
						<RebillReasons
							rebills={more.data?.rebills ?? []}
							className="mb-1 ml-4"
						/>
					</>
				)}
				{i.refunds !== 0 && (
					<Entry part="refunds">{formatMoney(-i.refunds)}</Entry>
				)}
				{i.adjustments !== 0 && (
					<Entry part="adjustments">{formatMoney(-i.adjustments)}</Entry>
				)}
				<div className="mt-1 border-t pt-1.5">
					<Entry
						label="Contribution"
						strong
						sub={
							[
								percent(margin(i)),
								i.quantity > 1 && `${formatMoney(i.profit / i.quantity)} each`,
							]
								.filter(Boolean)
								.join(" · ") || undefined
						}
					>
						<span
							className={
								i.costKnown ? (v ? VERDICT[v].text : undefined) : "italic"
							}
						>
							{formatMoney(i.profit)}
						</span>
					</Entry>
				</div>
				{notes.length > 0 && (
					<ul className="mt-1 flex flex-col gap-0.5 text-xs text-warning-text">
						{notes.map((n) => (
							<li key={n}>≈ {n}</li>
						))}
					</ul>
				)}
			</section>
			{more.data ? (
				<>
					<OrderShare item={i} detail={more.data} />
					{i.productId !== null && i.sku && (
						<History
							item={i}
							detail={more.data}
							onShowAll={() => onShowProduct(i.sku ?? "")}
						/>
					)}
				</>
			) : more.isError ? (
				<p className="text-critical-text lg:col-span-2">
					Couldn't load the rest: {more.error.message}
				</p>
			) : (
				<Loading />
			)}
		</div>
	);
}

// One figure of the breakdown. `part` gives it the bar's color and name; a
// figure still to be confirmed is italic with an ≈.
export function Entry({
	part,
	label,
	sub,
	strong = false,
	unsure = false,
	children,
}: {
	part?: Spent;
	label?: string;
	sub?: string;
	strong?: boolean;
	unsure?: boolean;
	children: ReactNode;
}) {
	return (
		<div className="flex items-baseline gap-2">
			<span className="flex w-2 shrink-0 self-center">
				{part && <Dot part={part} />}
			</span>
			<span className={strong ? "font-semibold" : "text-muted-foreground"}>
				{label ?? (part && PART[part].label)}
			</span>
			{sub && (
				<span className="min-w-0 truncate text-xs text-muted-foreground">
					{sub}
				</span>
			)}
			<span
				className={cn(
					"ml-auto shrink-0 tabular-nums",
					strong && "font-semibold",
					unsure && "italic",
				)}
			>
				{children}
				{unsure && <span className="ml-1 text-warning-text">≈</span>}
			</span>
		</div>
	);
}

function Loading() {
	return (
		<>
			{[0, 1].map((n) => (
				<div key={n} className="flex animate-pulse flex-col gap-2">
					<div className="h-2.5 w-24 rounded-full bg-surface-strong" />
					<div className="h-2.5 rounded-full bg-surface-strong" />
					<div className="h-2.5 w-2/3 rounded-full bg-surface-strong" />
				</div>
			))}
		</>
	);
}
