import { Link } from "@tanstack/react-router";
import { channelName, formatCount, formatMoney } from "#/lib/format";
import { cn } from "#/lib/utils";
import type { ProfitLineDetail } from "#/orders/profit-line";
import type { Item } from "./item";

// The order behind a sale: the items its charges were shared between, with
// this one marked, and each charge as the marketplace worded it.
export function OrderShare({
	item: i,
	detail: d,
}: {
	item: Item;
	detail: ProfitLineDetail;
}) {
	const shared = d.lines.length > 1;
	return (
		<section className="flex min-w-0 flex-col gap-1">
			<h3 className="mb-1 flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
				<Link
					to="/orders/$id"
					params={{ id: String(i.orderId) }}
					className="font-medium text-link hover:underline"
				>
					Order {i.orderName}
				</Link>
				{shared && <span>{formatCount(d.lines.length)} items share it</span>}
			</h3>
			{shared && (
				<ul className="flex flex-col">
					{d.lines.map((l) => (
						<li
							key={l.lineId}
							className={cn(
								"-mx-1.5 flex items-baseline gap-2 rounded px-1.5 py-0.5",
								l.lineId === i.lineId && "bg-surface-strong font-medium",
							)}
						>
							<span className="min-w-0 truncate">
								{formatCount(l.quantity)} × {l.sku ?? l.name}
							</span>
							<span
								className={cn(
									"ml-auto shrink-0 tabular-nums",
									!l.costKnown && "text-muted-foreground italic",
									l.costKnown && l.profit < 0 && "text-critical-text",
								)}
							>
								{formatMoney(l.profit)}
							</span>
						</li>
					))}
					<li className="mt-1 flex justify-between border-t pt-1 font-semibold tabular-nums">
						<span>Order</span>
						<span className={cn(d.order.profit < 0 && "text-critical-text")}>
							{formatMoney(d.order.profit)}
						</span>
					</li>
				</ul>
			)}
			{d.charges.length > 0 && (
				<ul
					className={cn(
						"flex flex-col gap-0.5 text-xs",
						shared && "mt-2 border-t pt-2",
					)}
				>
					{d.charges.map((c, n) => (
						// Charges have no identity of their own on the page.
						// biome-ignore lint/suspicious/noArrayIndexKey: listed in order, never reordered
						<li key={n} className="flex justify-between gap-3">
							<span className="min-w-0 truncate text-muted-foreground">
								{channelName(c.billedBy)}: {c.description}
							</span>
							<span className="shrink-0 tabular-nums">
								{formatMoney(-c.amount)}
							</span>
						</li>
					))}
				</ul>
			)}
			{!shared && d.charges.length === 0 && (
				<p className="text-xs text-muted-foreground">Nothing billed yet</p>
			)}
		</section>
	);
}
