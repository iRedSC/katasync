import { FileSpreadsheet, Redo2, Undo2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Card } from "#/components/page";
import { PriceListDialog } from "#/components/price-list/import-dialog";
import { Tip } from "#/components/ui/tooltip";
import { formatCount, formatDay } from "#/lib/format";
import { optimism } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import { describeKept } from "#/purchasing/price-list-plan";
import {
	type SupplierDetail,
	undoSupplierPriceList,
} from "#/server/purchasing";

// A supplier's price lists: importing one, and the ones imported, each with
// its tier and how many products still cost what it set.

export function PriceListsCard({ d }: { d: SupplierDetail }) {
	const [open, setOpen] = useState(false);
	const [fresh, setFresh] = useState<number | null>(null);
	const [undoing, setUndoing] = useState<number | null>(null);
	const lists = d.priceLists;

	const set = (importId: number, undone: boolean) =>
		optimism.change({
			send: () => undoSupplierPriceList({ data: { importId, undone } }),
		});

	async function redo(importId: number) {
		setUndoing(importId);
		const r = await set(importId, false);
		setUndoing(null);
		setFresh(importId);
		const stayed = r?.value.draftLinesKept ?? [];
		if (stayed.length > 0)
			toast.warning(
				`${stayed.length} draft ${stayed.length === 1 ? "line" : "lines"} kept their price`,
				{ description: describeKept(stayed) },
			);
	}

	// Undoing a list is undone the same way, so a stray click costs nothing.
	async function undo(importId: number, tier: string | null) {
		setUndoing(importId);
		const r = await set(importId, true);
		setUndoing(null);
		if (!r) return;
		const kept = r.value.kept.length;
		const stayed = r.value.draftLinesKept;
		offerUndo(
			`${tier ?? "List"} prices put back${kept > 0 ? `; ${kept} changed since kept` : ""}${stayed.length > 0 ? `; ${stayed.length} draft ${stayed.length === 1 ? "line" : "lines"} kept` : ""}`,
			{
				...(stayed.length > 0
					? { tone: "warning" as const, description: describeKept(stayed) }
					: {}),
				undo: async () =>
					(await set(importId, false)) ? "Back in place" : null,
			},
		);
	}

	return (
		<Card
			title="Price lists"
			aside={
				<button
					type="button"
					onClick={() => setOpen(true)}
					className="inline-flex items-center gap-1 text-link hover:underline"
				>
					<FileSpreadsheet className="size-4" />
					Import
				</button>
			}
		>
			{lists.length === 0 ? (
				<button
					type="button"
					onClick={() => setOpen(true)}
					className="text-muted-foreground hover:text-foreground"
				>
					Import its price list to update every price at once
				</button>
			) : (
				<ul className="flex flex-col">
					{lists.map((l) => (
						<li
							key={l.id}
							className={cn(
								"flex items-center gap-2 border-t py-1.5 first:border-t-0",
								l.id === fresh &&
									"animate-in fade-in slide-in-from-top-1 bg-success-fill/60",
								l.undoneAt && "text-muted-foreground line-through",
							)}
						>
							<span className="min-w-0 flex-1 truncate">
								<span className="font-medium">{l.tier ?? "List"}</span>{" "}
								<span className="text-xs text-muted-foreground">
									{formatDay(l.createdAt)}
								</span>
							</span>
							<Tip
								content={
									l.undoneAt
										? `Undone ${formatDay(l.undoneAt)}`
										: `Changed ${formatCount(l.changed)}; ${formatCount(l.current)} still at its price`
								}
							>
								<span className="text-xs tabular-nums text-muted-foreground">
									{formatCount(l.undoneAt ? l.changed : l.current)}
								</span>
							</Tip>
							<button
								type="button"
								aria-label={
									l.undoneAt
										? `Put the ${l.tier ?? ""} list back`
										: `Undo the ${l.tier ?? ""} list`
								}
								disabled={undoing === l.id}
								onClick={() => (l.undoneAt ? redo(l.id) : undo(l.id, l.tier))}
								className="text-muted-foreground no-underline hover:text-foreground disabled:animate-pulse"
							>
								{l.undoneAt ? (
									<Redo2 className="size-4" />
								) : (
									<Undo2 className="size-4" />
								)}
							</button>
						</li>
					))}
				</ul>
			)}
			<PriceListDialog
				supplier={d.supplier}
				open={open}
				onOpenChange={setOpen}
				onApplied={setFresh}
			/>
		</Card>
	);
}
