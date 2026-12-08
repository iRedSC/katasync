import { AlertTriangle } from "lucide-react";
import type { ReactNode } from "react";
import { Card } from "#/components/page";
import { formatCount, formatMoney } from "#/lib/format";
import { cn } from "#/lib/utils";
import { ITEMS_LIMIT } from "#/orders/profit";
import { flow, total } from "./flow";
import { Dot, FlowBar, PART } from "./flow-bar";
import { type Item, margin, percent } from "./item";
import { type Flag, hasFlag } from "./search";

// Totals of what's shown, so a filter answers "how much did these make",
// over a bar of where the sales went. The figures that count trouble (lost
// money, thin, no cost) filter the list to it when clicked. When the range
// holds more items than load, these totals are only the newest ones, and
// the card says so rather than passing for the whole range.
export function Summary({
	items,
	cut,
	flags,
	onFlag,
}: {
	items: Item[];
	cut: boolean;
	// The flags the list is filtered to.
	flags: ReadonlySet<string>;
	onFlag: (flag: Flag) => void;
}) {
	const sum = (list: Item[], f: (i: Item) => number) =>
		list.reduce((t, i) => t + f(i), 0);
	const profit = sum(items, (i) => i.profit);
	const revenue = sum(items, (i) => i.revenue);
	const of = (flag: Flag) => items.filter((i) => hasFlag(i, flag));
	const losses = of("lost money");
	const thin = of("thin");
	const noCost = of("no cost");
	const f = flow(total(items));
	// What trouble there is, and what it's worth. One with nothing to count
	// stays only while the list is filtered to it, so it can be let go.
	const troubles: [Flag, string, string][] = [
		[
			"lost money",
			"Lost money",
			`${formatCount(losses.length)} · ${formatMoney(sum(losses, (i) => i.profit))}`,
		],
		[
			"thin",
			"Thin",
			`${formatCount(thin.length)} · ${formatMoney(sum(thin, (i) => i.profit))}`,
		],
		[
			"no cost",
			"No cost",
			`${formatCount(noCost.length)} · ${formatMoney(sum(noCost, (i) => i.revenue))} sold`,
		],
	];
	return (
		<Card flush>
			{/* Each cell's left border; the row's first is clipped by the card. */}
			<dl className="-ml-px flex flex-wrap">
				<Stat label="Contribution" bad={profit < 0}>
					{formatMoney(profit)}
					{/* Sales with no cost count as all profit. */}
					{noCost.length > 0 && (
						<span className="ml-1 text-warning-text">≈</span>
					)}
				</Stat>
				<Stat label="Margin">{percent(margin({ profit, revenue }))}</Stat>
				<Stat label="Sales">{formatMoney(revenue)}</Stat>
				<Stat label="Items sold">
					{formatCount(sum(items, (i) => i.quantity))}
				</Stat>
				{troubles.map(
					([flag, label, value]) =>
						(of(flag).length > 0 || flags.has(flag)) && (
							<Stat
								key={flag}
								label={label}
								bad={flag !== "thin"}
								pressed={flags.has(flag)}
								onClick={() => onFlag(flag)}
							>
								{value}
							</Stat>
						),
				)}
			</dl>
			{f.parts.length > 0 && (
				<div className="flex flex-col gap-2 border-t px-4 py-3">
					<FlowBar flow={f} />
					<ul className="flex flex-wrap gap-x-5 gap-y-1 text-xs tabular-nums">
						{[
							...f.parts,
							...(f.kept > 0
								? [{ key: "kept" as const, amount: f.taken - f.spent }]
								: []),
						].map((p) => (
							<li key={p.key} className="flex items-center gap-1.5">
								<Dot part={p.key} />
								<span className="text-muted-foreground">
									{PART[p.key].label}
								</span>
								{formatMoney(p.amount)}
								{f.taken > 0 && (
									<span className="text-muted-foreground">
										{Math.round((p.amount / f.taken) * 100)}%
									</span>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
			{cut && (
				<p className="flex items-center gap-2 border-t px-4 py-2 text-warning-text">
					<AlertTriangle className="size-4 shrink-0 text-warning-icon" />
					Totals of the newest {formatCount(ITEMS_LIMIT)} items only. A shorter
					range totals them all; the overview covers every order.
				</p>
			)}
		</Card>
	);
}

// One figure. With onClick it's a button that filters the list, held down
// while the filter is on.
function Stat({
	label,
	bad = false,
	pressed,
	onClick,
	children,
}: {
	label: string;
	bad?: boolean;
	pressed?: boolean;
	onClick?: () => void;
	children: ReactNode;
}) {
	const body = (
		<>
			<dt className="text-muted-foreground">{label}</dt>
			<dd
				className={cn(
					"text-xl font-bold tabular-nums",
					bad ? "text-critical-text" : onClick && "text-warning-text",
				)}
			>
				{children}
			</dd>
		</>
	);
	return (
		<div className="min-w-40 flex-1 border-l">
			{onClick ? (
				<button
					type="button"
					aria-pressed={pressed}
					onClick={onClick}
					className={cn(
						"flex size-full flex-col gap-1 p-4 text-left hover:bg-subtle",
						pressed && "bg-surface shadow-[inset_0_-2px_0_var(--foreground)]",
					)}
				>
					{body}
				</button>
			) : (
				<div className="flex flex-col gap-1 p-4">{body}</div>
			)}
		</div>
	);
}
