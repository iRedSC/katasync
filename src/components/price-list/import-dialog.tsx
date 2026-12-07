import { FileUp } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { shake } from "#/components/shake";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { optimism } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import {
	describeKept,
	type PriceListPlan,
	type PriceListRow,
} from "#/purchasing/price-list-plan";
import {
	importSupplierPriceList,
	previewSupplierPriceList,
	undoSupplierPriceList,
} from "#/server/purchasing";
import {
	FIELDS,
	type Field,
	guessMapping,
	type Mapping,
	REQUIRED,
	readSheet,
	rowsOf,
	type Sheet,
} from "./columns";
import { PlanView } from "./plan-view";

// Imports a supplier's price list from its page: paste it or pick a CSV,
// say which column is which (guessed from the headers), then see what it
// changes before anything is written. Applying is one batch, with Undo.

const box =
	"h-8 w-full rounded-lg border border-input bg-white px-2 outline-none transition-colors focus:border-ring";

type Step =
	| { kind: "source" }
	| { kind: "map"; sheet: Sheet; mapping: Mapping }
	| {
			kind: "preview";
			sheet: Sheet;
			mapping: Mapping;
			rows: PriceListRow[];
			plan: PriceListPlan | null;
			// Part numbers (lowercased) to leave out, and lookalikes accepted
			// as one of our SKUs.
			skip: Set<string>;
			accepted: Map<string, string>;
			applying: boolean;
	  };

const key = (s: string) => s.trim().toLowerCase();

export function PriceListDialog({
	supplier,
	open,
	onOpenChange,
	onApplied,
}: {
	supplier: { id: number; name: string };
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onApplied: (importId: number) => void;
}) {
	const [step, setStep] = useState<Step>({ kind: "source" });
	const [tier, setTier] = useState("");
	const [source, setSource] = useState<string | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const content = useRef<HTMLDivElement>(null);
	const file = useRef<HTMLInputElement>(null);

	function reset(next: boolean) {
		if (!next) {
			setStep({ kind: "source" });
			setProblem(null);
			setSource(null);
		}
		onOpenChange(next);
	}

	function refuse(why: string) {
		setProblem(why);
		shake(content.current);
	}

	function read(text: string, name: string | null) {
		const sheet = readSheet(text);
		if (!sheet) return refuse("Needs a header row and at least one row");
		setProblem(null);
		setSource(name);
		setStep({ kind: "map", sheet, mapping: guessMapping(sheet.headers) });
	}

	async function preview(
		sheet: Sheet,
		mapping: Mapping,
		accepted = new Map<string, string>(),
		skip = new Set<string>(),
	) {
		const rows = rowsOf(sheet, mapping).map((r) => ({
			...r,
			sku: accepted.get(key(r.supplierSku)) ?? r.sku,
		}));
		if (rows.length === 0) return refuse("No row has a part number");
		setProblem(null);
		setStep({
			kind: "preview",
			sheet,
			mapping,
			rows,
			plan: null,
			skip,
			accepted,
			applying: false,
		});
		try {
			const plan = await previewSupplierPriceList({
				data: { supplierId: supplier.id, rows, skip: [] },
			});
			setStep((s) =>
				s.kind === "preview" && s.rows === rows ? { ...s, plan } : s,
			);
		} catch (err) {
			refuse(err instanceof Error ? err.message : String(err));
		}
	}

	async function apply(s: Extract<Step, { kind: "preview" }>) {
		setStep({ ...s, applying: true });
		const r = await optimism.change({
			send: () =>
				importSupplierPriceList({
					data: {
						supplierId: supplier.id,
						rows: s.rows,
						skip: [...s.skip],
						tier: tier.trim() || null,
						source,
					},
				}),
		});
		if (!r) return setStep({ ...s, applying: false });
		const { importId, changed, draftLines, draftLinesKept } = r.value;
		if (importId === null) {
			setStep({ ...s, applying: false });
			return refuse("Nothing left to change");
		}
		reset(false);
		onApplied(importId);
		const list = tier.trim() ? `the ${tier.trim()} list` : "the list";
		const held = draftLinesKept.length;
		offerUndo(
			`${changed} ${changed === 1 ? "price" : "prices"} from ${list}${draftLines > 0 ? `, ${draftLines} draft ${draftLines === 1 ? "line" : "lines"} moved` : ""}${held > 0 ? `, ${held} kept` : ""}`,
			{
				tone: held > 0 ? "warning" : "success",
				...(held > 0 ? { description: describeKept(draftLinesKept) } : {}),
				undo: async () => {
					const back = await optimism.change({
						send: () =>
							undoSupplierPriceList({ data: { importId, undone: true } }),
					});
					if (!back) return null;
					const { kept, draftLinesKept: stayed } = back.value;
					if (stayed.length > 0) {
						toast.warning(
							`Put back; ${stayed.length} draft ${stayed.length === 1 ? "line" : "lines"} kept`,
							{ description: describeKept(stayed) },
						);
						return null;
					}
					return kept.length > 0
						? `Put back; ${kept.length} changed since kept`
						: "Put back";
				},
			},
		);
	}

	return (
		<Dialog open={open} onOpenChange={reset}>
			<DialogContent
				ref={content}
				className={cn(
					"max-h-[90vh] overflow-y-auto",
					step.kind === "preview" && "sm:max-w-4xl",
				)}
			>
				<DialogHeader>
					<DialogTitle>Price list from {supplier.name}</DialogTitle>
				</DialogHeader>
				{step.kind === "source" && (
					<div className="flex flex-col gap-3">
						<textarea
							autoFocus
							placeholder="Paste the list here, headers first, or pick a CSV"
							className={cn(box, "h-40 py-1.5 font-mono text-xs")}
							onPaste={(e) => {
								e.preventDefault();
								read(e.clipboardData.getData("text"), null);
							}}
						/>
						<input
							ref={file}
							type="file"
							accept=".csv,.tsv,.txt,text/csv"
							className="hidden"
							onChange={async (e) => {
								const f = e.target.files?.[0];
								e.target.value = "";
								if (f) read(await f.text(), f.name);
							}}
						/>
						<div className="flex justify-end">
							<Button variant="outline" onClick={() => file.current?.click()}>
								<FileUp />
								Pick a CSV
							</Button>
						</div>
					</div>
				)}
				{step.kind === "map" && (
					<MapStep
						sheet={step.sheet}
						mapping={step.mapping}
						onChange={(mapping) => setStep({ ...step, mapping })}
						onBack={() => setStep({ kind: "source" })}
						onNext={() => preview(step.sheet, step.mapping)}
					/>
				)}
				{step.kind === "preview" && (
					<div className="flex flex-col gap-3">
						<PlanView
							plan={step.plan}
							skip={step.skip}
							accepted={step.accepted}
							onSkip={(skip) => setStep({ ...step, skip })}
							onAccept={(accepted) =>
								preview(step.sheet, step.mapping, accepted, step.skip)
							}
						/>
						<div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
							<input
								value={tier}
								onChange={(e) => setTier(e.target.value)}
								placeholder="Tier, e.g. Gold"
								aria-label="Which list this is"
								className={cn(box, "mr-auto w-44")}
							/>
							<Button
								variant="ghost"
								onClick={() =>
									setStep({
										kind: "map",
										sheet: step.sheet,
										mapping: step.mapping,
									})
								}
							>
								Columns
							</Button>
							<ApplyButton step={step} onApply={() => apply(step)} />
						</div>
					</div>
				)}
				{problem && (
					<p className="text-sm text-critical-text animate-in fade-in">
						{problem}
					</p>
				)}
			</DialogContent>
		</Dialog>
	);
}

function ApplyButton({
	step,
	onApply,
}: {
	step: Extract<Step, { kind: "preview" }>;
	onApply: () => void;
}) {
	const n =
		step.plan?.rows.filter(
			(r) => r.kind === "change" && !step.skip.has(key(r.row.supplierSku)),
		).length ?? 0;
	return (
		<Button disabled={!step.plan || n === 0 || step.applying} onClick={onApply}>
			{step.applying
				? "Applying…"
				: n === 0
					? "Nothing to apply"
					: `Apply ${n} ${n === 1 ? "change" : "changes"}`}
		</Button>
	);
}

// One picker per field, each showing what the first rows hold in the column
// picked, so a wrong pick shows before it's used.
function MapStep({
	sheet,
	mapping,
	onChange,
	onBack,
	onNext,
}: {
	sheet: Sheet;
	mapping: Mapping;
	onChange: (m: Mapping) => void;
	onBack: () => void;
	onNext: () => void;
}) {
	const missing = REQUIRED.filter((f) => mapping[f] === null);
	return (
		<div className="flex flex-col gap-3">
			<div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
				{(Object.keys(FIELDS) as Field[]).map((f) => {
					const at = mapping[f];
					const sample =
						at === null ? [] : sheet.rows.slice(0, 3).map((r) => r[at]);
					return (
						<label key={f} className="flex flex-col gap-0.5 text-sm">
							<span
								className={cn(
									"text-xs text-muted-foreground",
									missing.includes(f) && "text-critical-text",
								)}
							>
								{FIELDS[f]}
							</span>
							<select
								value={at ?? ""}
								onChange={(e) =>
									onChange({
										...mapping,
										[f]: e.target.value === "" ? null : Number(e.target.value),
									})
								}
								aria-invalid={missing.includes(f)}
								className={cn(box, "aria-invalid:border-critical-text")}
							>
								<option value="">None</option>
								{sheet.headers.map((h, i) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
									<option key={i} value={i}>
										{h || `Column ${i + 1}`}
									</option>
								))}
							</select>
							<span className="h-4 truncate text-xs text-muted-foreground">
								{sample.filter(Boolean).join(" · ")}
							</span>
						</label>
					);
				})}
			</div>
			<div className="flex items-center justify-end gap-2 border-t pt-3">
				<span className="mr-auto text-xs text-muted-foreground">
					{sheet.rows.length} rows
				</span>
				<Button variant="ghost" onClick={onBack}>
					Back
				</Button>
				<Button disabled={missing.length > 0} onClick={onNext}>
					Check it
				</Button>
			</div>
		</div>
	);
}
