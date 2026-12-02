import { Check, Plus, X } from "lucide-react";
import { useRef, useState } from "react";
import { Card } from "#/components/page";
import { shake } from "#/components/shake";
import { Button } from "#/components/ui/button";
import { Tip } from "#/components/ui/tooltip";
import { formatMoney } from "#/lib/format";
import { optimism } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import { PERIOD_MONTHS, type TierPeriod } from "#/purchasing/tier-spend";
import { type SupplierDetail, setSupplierTiers } from "#/server/purchasing";

// Spend with a supplier toward its tiers (e.g. Gold at $80,000 a year): one
// bar of what came, what's on order and what's in draft, with each tier
// marked on it and where this pace ends the period. Tiers are edited in
// place; saving has Undo.

const money = (cents: number) => formatMoney(cents / 100);
const short = (cents: number) =>
	cents >= 100_000_00
		? `$${Math.round(cents / 100_000)}k`
		: cents >= 1_000_00
			? `$${(cents / 100_000).toFixed(1).replace(/\.0$/, "")}k`
			: money(cents);

type Spend = SupplierDetail["tiers"];

const periodName = (p: Spend["period"]) =>
	p.kind === "rolling"
		? "Last 12 months"
		: p.startMonth === 1
			? p.from.slice(0, 4)
			: `Year from ${PERIOD_MONTHS[p.startMonth - 1]}`;

export function TierProgress({ d }: { d: SupplierDetail }) {
	const s = d.tiers;
	const [editing, setEditing] = useState(false);
	return (
		<Card
			title="Tiers"
			aside={
				<span className="flex items-center gap-3">
					<span className="text-xs text-muted-foreground">
						{periodName(s.period)}
					</span>
					{!editing && (
						<button
							type="button"
							onClick={() => setEditing(true)}
							className="text-link hover:underline"
						>
							{s.tiers.length === 0 ? "Add" : "Edit"}
						</button>
					)}
				</span>
			}
		>
			{editing ? (
				<TierEditor
					supplierId={d.supplier.id}
					spend={s}
					onDone={() => setEditing(false)}
				/>
			) : (
				<Progress s={s} />
			)}
		</Card>
	);
}

function Progress({ s }: { s: Spend }) {
	const { received, onOrder, drafts, notCounted } = s.cents;
	const top = Math.max(
		...s.tiers.map((t) => t.cents),
		received + onOrder + drafts,
		s.pace ?? 0,
		1,
	);
	const pct = (c: number) => `${Math.max(0, (c / top) * 100)}%`;
	return (
		<div className="flex flex-col gap-3">
			<div className="relative mt-1 h-3 rounded-full bg-surface-strong">
				<div className="absolute inset-0 flex overflow-hidden rounded-full">
					<Segment
						width={pct(received)}
						className="bg-primary"
						tip={`Received ${money(received)}`}
					/>
					<Segment
						width={pct(onOrder)}
						className="bg-primary/45"
						tip={`On order ${money(onOrder)}`}
					/>
					<Segment
						width={pct(drafts)}
						className="bg-[repeating-linear-gradient(135deg,var(--color-primary)_0_2px,transparent_2px_6px)] opacity-40"
						tip={`In drafts ${money(drafts)}`}
					/>
				</div>
				{s.pace !== null && (
					<Tip content={`This pace ends the period near ${money(s.pace)}`}>
						<div
							className="absolute -top-1 h-5 w-0.5 rounded bg-foreground/40"
							style={{ left: pct(s.pace) }}
						/>
					</Tip>
				)}
				{s.tiers.map((t) => (
					<div
						key={t.name}
						className={cn(
							"absolute -top-1 h-5 w-0.5 rounded",
							t.reached ? "bg-success-text" : "bg-foreground",
						)}
						style={{ left: `calc(${pct(t.cents)} - 1px)` }}
					/>
				))}
			</div>
			<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
				<span>
					<span className="font-semibold text-foreground">
						{money(received + onOrder)}
					</span>{" "}
					spent
				</span>
				{onOrder > 0 && <span>{money(onOrder)} still coming</span>}
				{drafts > 0 && <span>{money(drafts)} in drafts</span>}
				{s.unpriced > 0 && (
					<Tip content="No price yet, so counted as $0">
						<span className="text-warning-text underline decoration-dotted">
							{s.unpriced} {s.unpriced === 1 ? "line" : "lines"} unpriced
						</span>
					</Tip>
				)}
				{notCounted > 0 && (
					<Tip content="Freight, duty and fees don't count toward a tier">
						<span className="underline decoration-dotted">
							{money(notCounted)} freight left out
						</span>
					</Tip>
				)}
			</div>
			{s.tiers.length > 0 && (
				<ul className="flex flex-col gap-1">
					{s.tiers.map((t) => (
						<li key={t.name} className="flex items-center gap-2 tabular-nums">
							<span className="font-medium">{t.name}</span>
							<span className="text-muted-foreground">{short(t.cents)}</span>
							<span className="ml-auto">
								{t.reached ? (
									<span className="inline-flex items-center gap-1 text-success-text">
										<Check className="size-4" />
										Reached
									</span>
								) : (
									<Tip
										content={
											t.toGoWithDrafts < t.toGo
												? `${money(t.toGoWithDrafts)} once drafts are sent`
												: undefined
										}
									>
										<span
											className={cn(
												t.onPace === false && "text-warning-text",
												t.onPace === true && "text-success-text",
											)}
										>
											{money(t.toGo)} to go
										</span>
									</Tip>
								)}
							</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function Segment({
	width,
	className,
	tip,
}: {
	width: string;
	className: string;
	tip: string;
}) {
	return (
		<Tip content={tip}>
			<div
				className={cn("h-full transition-[width] duration-500", className)}
				style={{ width }}
			/>
		</Tip>
	);
}

const box =
	"h-8 rounded-lg border border-input bg-white px-2 outline-none transition-colors focus:border-ring aria-invalid:border-critical-text";

type Draft = { name: string; amount: string };

function TierEditor({
	supplierId,
	spend,
	onDone,
}: {
	supplierId: number;
	spend: Spend;
	onDone: () => void;
}) {
	const form = useRef<HTMLDivElement>(null);
	const [period, setPeriod] = useState<TierPeriod>(
		spend.period.kind === "rolling"
			? { kind: "rolling" }
			: { kind: "year", startMonth: spend.period.startMonth },
	);
	const [rows, setRows] = useState<Draft[]>(
		spend.tiers.length > 0
			? spend.tiers.map((t) => ({ name: t.name, amount: String(t.amount) }))
			: [{ name: "", amount: "" }],
	);
	const [problem, setProblem] = useState<string | null>(null);
	const amountOf = (r: Draft) => Number(r.amount.replace(/[$,\s]/g, ""));
	const bad = (r: Draft) =>
		r.name.trim() === "" || !(amountOf(r) > 0) || !Number.isFinite(amountOf(r));

	async function save() {
		const filled = rows.filter((r) => r.name.trim() !== "" || r.amount !== "");
		if (filled.some(bad)) {
			setProblem("Each tier needs a name and an amount");
			return shake(form.current);
		}
		const tiers = filled.map((r) => ({
			name: r.name.trim(),
			amount: amountOf(r),
		}));
		onDone();
		const send = (p: TierPeriod, t: typeof tiers) =>
			optimism.change({
				send: () =>
					setSupplierTiers({ data: { supplierId, period: p, tiers: t } }),
			});
		const r = await send(period, tiers);
		if (!r) return;
		const was = r.value;
		offerUndo("Tiers saved", {
			tone: "success",
			undo: async () =>
				(await send(was.period, was.tiers)) ? "Put back" : null,
		});
	}

	return (
		<div ref={form} className="flex flex-col gap-2 text-sm">
			<select
				aria-label="Counted over"
				value={period.kind === "rolling" ? "rolling" : period.startMonth}
				onChange={(e) =>
					setPeriod(
						e.target.value === "rolling"
							? { kind: "rolling" }
							: { kind: "year", startMonth: Number(e.target.value) },
					)
				}
				className={box}
			>
				{PERIOD_MONTHS.map((m, i) => (
					<option key={m} value={i + 1}>
						{i === 0 ? "Calendar year" : `Year from ${m} 1`}
					</option>
				))}
				<option value="rolling">Last 12 months, rolling</option>
			</select>
			{rows.map((r, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place
				<div key={i} className="flex items-center gap-1.5">
					<input
						value={r.name}
						placeholder="Gold"
						aria-label="Tier name"
						onChange={(e) =>
							setRows(
								rows.map((x, j) =>
									j === i ? { ...x, name: e.target.value } : x,
								),
							)
						}
						className={cn(box, "min-w-0 flex-1")}
					/>
					<input
						value={r.amount}
						placeholder="80000"
						inputMode="decimal"
						aria-label="Spend to reach it, USD"
						onChange={(e) =>
							setRows(
								rows.map((x, j) =>
									j === i ? { ...x, amount: e.target.value } : x,
								),
							)
						}
						className={cn(box, "w-28 text-right tabular-nums")}
					/>
					<button
						type="button"
						aria-label="Remove tier"
						onClick={() => setRows(rows.filter((_, j) => j !== i))}
						className="text-muted-foreground hover:text-foreground"
					>
						<X className="size-4" />
					</button>
				</div>
			))}
			<div className="flex items-center gap-2">
				<button
					type="button"
					onClick={() => setRows([...rows, { name: "", amount: "" }])}
					className="mr-auto inline-flex items-center gap-1 text-link hover:underline"
				>
					<Plus className="size-4" />
					Tier
				</button>
				<Button size="sm" variant="ghost" onClick={onDone}>
					Cancel
				</Button>
				<Button size="sm" onClick={save}>
					Save
				</Button>
			</div>
			{problem && (
				<p className="text-xs text-critical-text animate-in fade-in">
					{problem}
				</p>
			)}
		</div>
	);
}
