import { ArrowRight, Check } from "lucide-react";
import type { ReactNode } from "react";
import { Badge, type Tone } from "#/components/page";
import { Tip } from "#/components/ui/tooltip";
import { formatCount, formatMoney } from "#/lib/format";
import { cn } from "#/lib/utils";
import type { PriceListPlan, RowPlan } from "#/purchasing/price-list-plan";

// What a price list would change, grouped by what happens to each row:
// changes first (each can be left out), then what needs a look, then what
// it can't use. Color says which way a price moves.

type Row = PriceListPlan["rows"][number];
type Of<K extends RowPlan["kind"]> = Extract<Row, { kind: K }>;

const key = (s: string) => s.trim().toLowerCase();

export function PlanView({
	plan,
	skip,
	accepted,
	onSkip,
	onAccept,
}: {
	plan: PriceListPlan | null;
	skip: Set<string>;
	accepted: Map<string, string>;
	onSkip: (skip: Set<string>) => void;
	onAccept: (accepted: Map<string, string>) => void;
}) {
	if (!plan)
		return (
			<div className="flex h-40 items-center justify-center text-muted-foreground">
				Checking…
			</div>
		);
	const of = <K extends RowPlan["kind"]>(...kinds: K[]) =>
		plan.rows.filter((r): r is Of<K> => (kinds as string[]).includes(r.kind));
	const changes = of("change");
	const mismatches = of("mismatch");
	const toggle = (sku: string) => {
		const next = new Set(skip);
		if (next.has(key(sku))) next.delete(key(sku));
		else next.add(key(sku));
		onSkip(next);
	};
	const accept = (rows: Of<"mismatch">[]) => {
		const next = new Map(accepted);
		for (const r of rows) next.set(key(r.row.supplierSku), r.product.sku);
		onAccept(next);
	};
	return (
		<div className="flex flex-col gap-4 text-sm">
			<Group title="Price changes" count={changes.length}>
				{changes.map((r) => (
					<ChangeRow
						key={r.index}
						r={r}
						on={!skip.has(key(r.row.supplierSku))}
						toggle={() => toggle(r.row.supplierSku)}
					/>
				))}
			</Group>
			<Group
				title="Part numbers that don't match"
				count={mismatches.length}
				tone="warning"
				aside={plan.patterns.map((p) => (
					<button
						key={p.pattern}
						type="button"
						onClick={() =>
							accept(mismatches.filter((m) => m.pattern === p.pattern))
						}
						className="rounded-md bg-warning-fill px-2 py-0.5 text-xs text-warning-text hover:brightness-95"
					>
						{p.pattern} · use all {p.rows}
					</button>
				))}
			>
				{mismatches.map((r) => (
					<Line key={r.index} sku={r.row.supplierSku} note={mismatchNote(r)}>
						<span className="font-medium">{r.product.sku}</span>
						{r.why === "pattern" && (
							<button
								type="button"
								onClick={() => accept([r])}
								className="ml-auto text-link hover:underline"
							>
								It's {r.product.sku}
							</button>
						)}
					</Line>
				))}
			</Group>
			<Group title="Pack size differs" count={of("unit").length} tone="warning">
				{of("unit").map((r) => (
					<Line
						key={r.index}
						sku={r.row.supplierSku}
						note={`Theirs holds ${r.theirs}, ours ${r.ours}; set the unit first`}
					>
						{r.product.sku}
					</Line>
				))}
			</Group>
			<Group
				title="Not on the list, likely discontinued"
				count={plan.missing.length}
				tone="critical"
			>
				{plan.missing.map((m) => (
					<Line key={m.productId} sku={m.supplierSku ?? "none"}>
						{m.sku}
						<span className="truncate text-muted-foreground">{m.name}</span>
					</Line>
				))}
			</Group>
			<Group title="Not sold by this supplier" count={of("not_sold").length}>
				{of("not_sold").map((r) => (
					<Line key={r.index} sku={r.row.supplierSku} note={r.why}>
						{r.product.sku}
					</Line>
				))}
			</Group>
			<Group title="Not in our catalog" count={of("unknown").length}>
				{of("unknown").map((r) => (
					<Line
						key={r.index}
						sku={r.row.supplierSku}
						note={
							r.candidates.length > 0
								? `Could be ${r.candidates.join(", ")}`
								: undefined
						}
					>
						<span className="truncate text-muted-foreground">
							{r.row.description}
						</span>
					</Line>
				))}
			</Group>
			<Group
				title="Can't use"
				count={of("duplicate", "invalid").length}
				tone="critical"
			>
				{of("duplicate", "invalid").map((r) => (
					<Line key={r.index} sku={r.row.supplierSku || `Row ${r.index + 1}`}>
						{r.why}
					</Line>
				))}
			</Group>
			{of("same").length > 0 && (
				<p className="text-muted-foreground">
					<Check className="mr-1 inline size-4 text-success-text" />
					{formatCount(of("same").length)} already as listed
				</p>
			)}
		</div>
	);
}

function mismatchNote(r: Of<"mismatch">) {
	if (r.why === "recorded") return `We have part number ${r.ours} for it`;
	if (r.why === "taken") return `${r.ours} already has this part number`;
	return r.pattern ?? undefined;
}

function Group({
	title,
	count,
	tone,
	aside,
	children,
}: {
	title: string;
	count: number;
	tone?: Tone;
	aside?: ReactNode;
	children: ReactNode;
}) {
	if (count === 0) return null;
	return (
		<section className="flex flex-col gap-1 animate-in fade-in">
			<div className="flex flex-wrap items-center gap-2">
				<h3 className="font-medium">{title}</h3>
				<Badge tone={tone}>{formatCount(count)}</Badge>
				<div className="ml-auto flex flex-wrap gap-1">{aside}</div>
			</div>
			<div className="max-h-72 overflow-y-auto rounded-lg border">
				{children}
			</div>
		</section>
	);
}

function Line({
	sku,
	note,
	children,
}: {
	sku: string;
	note?: string;
	children: ReactNode;
}) {
	return (
		<div className="flex items-center gap-3 border-t px-3 py-1.5 first:border-t-0">
			<span className="w-32 shrink-0 truncate font-mono text-xs">{sku}</span>
			<span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
			{note && (
				<span className="shrink-0 text-xs text-muted-foreground">{note}</span>
			)}
		</div>
	);
}

function ChangeRow({
	r,
	on,
	toggle,
}: {
	r: Of<"change">;
	on: boolean;
	toggle: () => void;
}) {
	const tone: Tone | undefined =
		r.percent === null
			? "info"
			: r.percent > 0
				? "warning"
				: r.percent < 0
					? "success"
					: undefined;
	const skuMoves = r.before.supplierSku !== r.after.supplierSku;
	return (
		<label
			className={cn(
				"flex cursor-pointer items-center gap-3 border-t px-3 py-1.5 transition-opacity first:border-t-0 hover:bg-subtle",
				!on && "opacity-40",
			)}
		>
			<input type="checkbox" checked={on} onChange={toggle} />
			<span className="w-32 shrink-0 truncate font-medium">
				{r.product.sku}
			</span>
			<span className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-xs text-muted-foreground">
				{skuMoves && (
					<>
						<span className="font-mono">{r.before.supplierSku ?? "none"}</span>
						<ArrowRight className="size-3" />
						<span className="font-mono text-foreground">
							{r.after.supplierSku}
						</span>
					</>
				)}
			</span>
			{r.warnings.length > 0 && (
				<Tip content={r.warnings.join("; ")}>
					<span>
						<Badge tone="warning">Bulk</Badge>
					</span>
				</Tip>
			)}
			<span className="w-36 shrink-0 text-right tabular-nums">
				{r.before.cost !== r.after.cost && (
					<span className="text-muted-foreground line-through">
						{formatMoney(r.before.cost)}
					</span>
				)}{" "}
				{formatMoney(r.after.cost)}
			</span>
			<span className="w-16 shrink-0 text-right">
				{r.before.cost !== r.after.cost && (
					<Badge tone={tone}>
						{r.percent === null
							? "New"
							: `${r.percent > 0 ? "+" : ""}${r.percent}%`}
					</Badge>
				)}
			</span>
		</label>
	);
}
