import { Tip } from "#/components/ui/tooltip";
import { formatMoney } from "#/lib/format";
import { cn } from "#/lib/utils";
import type { Flow, Spent } from "./flow";

// What each stretch of the bar is called and its color, shared by the bar
// and whatever lists the same parts beside it.
export const PART: Record<Spent | "kept", { label: string; fill: string }> = {
	cost: { label: "Cost", fill: "bg-faint" },
	fees: { label: "Fees", fill: "bg-info-icon" },
	labels: { label: "Label", fill: "bg-warning-icon" },
	postageAdjustments: { label: "Re-billed", fill: "bg-warning-border" },
	refunds: { label: "Refunds", fill: "bg-critical-icon" },
	adjustments: { label: "Adjustments", fill: "bg-critical-border" },
	kept: { label: "Contribution", fill: "bg-success-icon" },
};

export function Dot({ part }: { part: Spent | "kept" }) {
	return (
		<span className={cn("size-2 shrink-0 rounded-full", PART[part].fill)} />
	);
}

// Where the money went, as one bar: each cost, then what was kept in green.
// On a loss the costs run past a mark where the money taken ran out.
export function FlowBar({
	flow: f,
	className,
}: {
	flow: Flow;
	className?: string;
}) {
	const lost = f.mark < 1;
	const parts = [
		...f.parts,
		...(f.kept > 0
			? [{ key: "kept" as const, amount: f.taken - f.spent, share: f.kept }]
			: []),
	];
	return (
		<div
			role="img"
			aria-label={
				lost
					? `Spent ${formatMoney(f.spent)} of ${formatMoney(f.taken)} taken`
					: `Kept ${formatMoney(f.taken - f.spent)} of ${formatMoney(f.taken)}`
			}
			className={cn("relative h-2.5", className)}
		>
			<div className="flex h-full gap-px overflow-hidden rounded-full bg-black/8">
				{parts.map((p) => (
					<Tip
						key={p.key}
						content={`${PART[p.key].label} ${formatMoney(p.amount)}`}
					>
						<div
							className={cn(
								"h-full min-w-0.5 transition-[width] duration-300",
								PART[p.key].fill,
							)}
							style={{ width: `${p.share * 100}%` }}
						/>
					</Tip>
				))}
			</div>
			{lost && (
				<Tip content={`Only ${formatMoney(f.taken)} came in`}>
					<div
						className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
						style={{ left: `${f.mark * 100}%` }}
					/>
				</Tip>
			)}
		</div>
	);
}
