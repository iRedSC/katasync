import { Link } from "@tanstack/react-router";
import { Tip } from "#/components/ui/tooltip";
import { formatCount, formatMoney, formatOrderDate } from "#/lib/format";
import { cn } from "#/lib/utils";
import {
	HISTORY_DAYS,
	type LineSale,
	type ProfitLineDetail,
} from "#/orders/profit-line";
import type { Item } from "./item";

// What one unit made on a sale; nothing for a sale of no units.
const perUnit = (s: LineSale) =>
	s.quantity > 0 ? s.profit / s.quantity : null;

export function median(values: number[]) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The bars the strip has room for; the newest are kept.
const BARS = 60;

// How the product has sold lately, so this sale reads as a one-off or as
// the pattern: each sale a bar of what a unit made, up for a gain and down
// for a loss, this one marked, over what a unit usually makes.
export function History({
	item: i,
	detail: d,
	onShowAll,
}: {
	item: Item;
	detail: ProfitLineDetail;
	onShowAll: () => void;
}) {
	// A sale with no cost has a profit that's too high, so it says nothing
	// about what the product usually makes.
	const sure = d.history.filter((s) => s.costKnown);
	const usual = median(
		sure.map(perUnit).filter((n): n is number => n !== null),
	);
	const losses = sure.filter((s) => s.profit < 0).length;
	const units = d.history.reduce((t, s) => t + s.quantity, 0);
	const shown = d.history.slice(-BARS);
	const reach = Math.max(1, ...shown.map((s) => Math.abs(perUnit(s) ?? 0)));
	const mine = i.quantity > 0 && i.costKnown ? i.profit / i.quantity : null;
	return (
		<section className="flex min-w-0 flex-col gap-1">
			<h3 className="mb-1 flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
				<button
					type="button"
					onClick={onShowAll}
					className="font-medium text-link hover:underline"
				>
					{i.sku}, last {HISTORY_DAYS} days
				</button>
				<span>
					{d.historyCut && "newest "}
					{formatCount(d.history.length)}{" "}
					{d.history.length === 1 ? "sale" : "sales"} · {formatCount(units)}{" "}
					sold
				</span>
			</h3>
			<div className="relative flex h-12 items-stretch gap-px">
				<div className="absolute inset-x-0 top-1/2 h-px bg-black/15" />
				{shown.map((s) => {
					const each = perUnit(s) ?? 0;
					const size = `${Math.max(4, (Math.abs(each) / reach) * 50)}%`;
					return (
						<Tip
							key={s.lineId}
							content={`${s.orderName} · ${formatOrderDate(s.placedAt)} · ${formatMoney(each)} each`}
						>
							<Link
								to="/orders/$id"
								params={{ id: String(s.orderId) }}
								className={cn(
									"relative max-w-2.5 min-w-0.5 flex-1 rounded-sm hover:bg-surface-strong",
									s.lineId === i.lineId && "bg-surface-strong",
									!s.costKnown && "opacity-35",
								)}
							>
								<span
									className={cn(
										"absolute inset-x-0 rounded-[1px]",
										each < 0
											? "top-1/2 bg-critical-icon"
											: "bottom-1/2 bg-success-icon",
									)}
									style={{ height: size }}
								/>
							</Link>
						</Tip>
					);
				})}
			</div>
			<dl className="mt-1 flex gap-6 tabular-nums">
				<Figure label="A unit usually makes" value={formatMoney(usual)} />
				{mine !== null && usual !== null && d.history.length > 1 && (
					<Figure
						label="This one"
						value={formatMoney(mine)}
						bad={mine < usual && mine < 0}
					/>
				)}
				{losses > 0 && (
					<Figure
						label="Lost money"
						value={`${formatCount(losses)} of ${formatCount(sure.length)}`}
						bad
					/>
				)}
			</dl>
		</section>
	);
}

function Figure({
	label,
	value,
	bad = false,
}: {
	label: string;
	value: string;
	bad?: boolean;
}) {
	return (
		<div className="flex flex-col">
			<dt className="text-xs text-muted-foreground">{label}</dt>
			<dd className={cn("font-semibold", bad && "text-critical-text")}>
				{value}
			</dd>
		</div>
	);
}
