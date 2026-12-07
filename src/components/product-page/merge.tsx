import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { ArrowRight, Loader2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "#/components/page";
import { shake } from "#/components/shake";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { Tip } from "#/components/ui/tooltip";
import { formatCount, formatMoney } from "#/lib/format";
import { invalidateProductIndex } from "#/lib/product-index";
import { offerUndo } from "#/lib/undo";
import type { MergeResult } from "#/products/merge/merge";
import type { ProductDetail } from "#/server/catalog";
import {
	applyMerge,
	previewMerge,
	undoProductMerge,
} from "#/server/catalog/product-merge";
import { type IndexedProduct, ProductSearch } from "./product-search";

// Merging this product into another: pick the one that stays, see exactly
// what moves (the server's own dry run), merge. The preview is the
// confirmation, and Undo follows, so nothing asks twice.

type Step =
	| { kind: "picking" }
	| { kind: "previewing"; target: IndexedProduct }
	| { kind: "refused"; target: IndexedProduct; why: string }
	| { kind: "ready"; target: IndexedProduct; preview: MergeResult }
	| { kind: "merging"; target: IndexedProduct; preview: MergeResult };

const kindName = { simple: "Simple", kit: "Kit", bundle: "Tool set" };

const message = (err: unknown) =>
	(err instanceof Error ? err.message : String(err)).replace(
		/^Can't merge \S+ into \S+: /,
		"",
	);

export function MergeButton({ d }: { d: ProductDetail }) {
	const p = d.product;
	const [step, setStep] = useState<Step | null>(null);
	const box = useRef<HTMLDivElement>(null);
	const navigate = useNavigate();
	const router = useRouter();
	const queryClient = useQueryClient();

	async function pick(target: IndexedProduct) {
		setStep({ kind: "previewing", target });
		try {
			const preview = await previewMerge({
				data: { source: p.sku, target: target.sku },
			});
			setStep({ kind: "ready", target, preview });
		} catch (err) {
			setStep({ kind: "refused", target, why: message(err) });
			shake(box.current);
		}
	}

	async function merge() {
		if (step?.kind !== "ready") return;
		const { target, preview } = step;
		setStep({ kind: "merging", target, preview });
		let done: MergeResult;
		try {
			done = await applyMerge({ data: { source: p.sku, target: target.sku } });
		} catch (err) {
			setStep({ kind: "refused", target, why: message(err) });
			shake(box.current);
			return;
		}
		setStep(null);
		invalidateProductIndex(queryClient);
		// The result is the target's page, now holding what the source had.
		await navigate({ to: "/products/$sku", params: { sku: target.sku } });
		const { mergeId } = done;
		if (mergeId === null) return;
		offerUndo(`${p.sku} merged into ${target.sku}`, {
			tone: "success",
			undo: async () => {
				let undone: Awaited<ReturnType<typeof undoProductMerge>>;
				try {
					undone = await undoProductMerge({ data: { mergeId } });
				} catch (err) {
					toast.error(message(err));
					return null;
				}
				invalidateProductIndex(queryClient);
				await navigate({ to: "/products/$sku", params: { sku: undone.sku } });
				await router.invalidate();
				return ["Merge undone", ...undone.problems].join("; ");
			},
		});
	}

	const busy = step?.kind === "previewing" || step?.kind === "merging";
	return (
		<>
			<Tip content="A duplicate of another product: move everything to it">
				<Button variant="ghost" onClick={() => setStep({ kind: "picking" })}>
					Merge into…
				</Button>
			</Tip>
			<Dialog
				open={step !== null}
				onOpenChange={(open) => !open && !busy && setStep(null)}
			>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle className="flex items-center gap-2">
							{p.sku}
							<ArrowRight className="size-4 text-muted-foreground" />
							{step && step.kind !== "picking" ? step.target.sku : "…"}
						</DialogTitle>
					</DialogHeader>
					<div ref={box} className="flex flex-col gap-4">
						<ProductSearch
							placeholder="The product that stays"
							autoFocus
							busy={busy}
							refuse={(c) =>
								c.id === p.id
									? "This one"
									: c.kind !== p.kind
										? kindName[c.kind]
										: c.wholeSet
											? "Whole sets"
											: null
							}
							onPick={pick}
							className="rounded-lg border"
						/>
						{step?.kind === "refused" && (
							<p className="text-critical-text">{step.why}</p>
						)}
						{(step?.kind === "ready" || step?.kind === "merging") && (
							<Preview preview={step.preview} />
						)}
					</div>
					{(step?.kind === "ready" || step?.kind === "merging") && (
						<DialogFooter>
							<Button onClick={merge} disabled={step.kind === "merging"}>
								{step.kind === "merging" && (
									<Loader2 className="animate-spin" />
								)}
								Merge into {step.target.sku}
							</Button>
						</DialogFooter>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}

// What the merge moves and decides, as the dry run reported it.
function Preview({ preview: m }: { preview: MergeResult }) {
	const costChanges = m.cost.after !== m.cost.target;
	return (
		<div className="flex max-h-96 flex-col gap-3 overflow-y-auto">
			{m.moved.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{m.moved.map((x) => (
						<Badge key={x.what} tone="info">
							{formatCount(x.count)} {x.what}
						</Badge>
					))}
				</div>
			)}
			{m.stock.length > 0 && (
				<table className="w-full tabular-nums">
					<tbody>
						{m.stock.map((s) => (
							<tr key={s.location}>
								<td className="py-0.5">{s.location}</td>
								<td className="text-right text-muted-foreground">
									{formatCount(s.target)} + {formatCount(s.source)}
								</td>
								<td className="w-16 text-right font-medium">
									{formatCount(s.after)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{costChanges && (
				<p className="tabular-nums">
					Average cost {formatMoney(m.cost.target)}
					<ArrowRight className="mx-1 inline size-3" />
					{formatMoney(m.cost.after)}
				</p>
			)}
			{m.cost.sold !== 0 && (
				<p className="tabular-nums">
					{formatMoney(m.cost.sold)}
					<span className="text-muted-foreground">
						{" "}
						on goods sold from oversold shelves
					</span>
				</p>
			)}
			{m.filled.length > 0 && (
				<p>
					<span className="text-muted-foreground">Fills in </span>
					{m.filled.map((f) => `${f.field} ${f.value}`).join(", ")}
				</p>
			)}
			{m.conflicts.length > 0 && (
				<ul className="flex flex-col gap-1 text-warning-text">
					{m.conflicts.map((c) => (
						<li key={c}>{c}</li>
					))}
				</ul>
			)}
			<ul className="flex flex-col gap-1 text-xs text-muted-foreground">
				<li>
					{m.source.sku} is archived and becomes an alias of {m.target.sku}
				</li>
				{m.kept.map((k) => (
					<li key={k}>{k}</li>
				))}
			</ul>
		</div>
	);
}

// On a merged product's page: where it went, and the way back.
export function MergedBadge({
	merged,
}: {
	merged: NonNullable<ProductDetail["merged"]>;
}) {
	return (
		<Link to="/products/$sku" params={{ sku: merged.into }}>
			<Badge tone="warning">Merged into {merged.into}</Badge>
		</Link>
	);
}

export function UnmergeButton({
	merged,
}: {
	merged: NonNullable<ProductDetail["merged"]>;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState(false);
	async function unmerge() {
		setBusy(true);
		try {
			const undone = await undoProductMerge({ data: { mergeId: merged.id } });
			invalidateProductIndex(queryClient);
			await navigate({ to: "/products/$sku", params: { sku: undone.sku } });
			if (undone.problems.length > 0)
				toast.warning(`Unmerged; ${undone.problems.join("; ")}`);
		} catch (err) {
			toast.error(message(err));
		} finally {
			setBusy(false);
		}
	}
	return (
		<Button variant="outline" onClick={unmerge} disabled={busy}>
			{busy && <Loader2 className="animate-spin" />}
			Unmerge
		</Button>
	);
}
