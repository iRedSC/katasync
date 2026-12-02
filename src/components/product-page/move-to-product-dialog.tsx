import { ArrowRight, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { ProductImage, ProductName } from "#/components/product";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { formatCount } from "#/lib/format";
import { optimism, type Patch } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import { undoMovement } from "#/server/catalog";
import { moveToProductNow } from "#/server/catalog/product-edits";
import { type IndexedProduct, ProductSearch } from "./product-search";

type Place = { id: number; name: string };

// Moves units booked under this product to the one they really are, on one
// shelf: a mislabeled box, or stock counted onto a stand-in SKU. One change,
// not two counts, so neither shows a variance, and one undo puts both back
// (src/inventory/product-moves.ts). `patch` says how this page shows the
// units leaving, and what undoing it shows.
export function MoveToProductDialog({
	open,
	onOpenChange,
	productId,
	name,
	locations,
	onHandByLocation,
	patch,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	productId: number;
	name: string;
	locations: Place[];
	onHandByLocation: Map<string, number>;
	patch: (move: { location: string; quantity: number }) => {
		patch: Patch;
		undo: Patch;
	};
}) {
	const has = (l: Place | undefined) =>
		onHandByLocation.get(l?.name ?? "") ?? 0;
	// The shelf that holds some, so one location with stock needs no pick.
	const [placeId, setPlaceId] = useState<number | undefined>(
		() => (locations.find((l) => has(l) > 0) ?? locations[0])?.id,
	);
	const [target, setTarget] = useState<IndexedProduct | null>(null);
	const [quantity, setQuantity] = useState("");
	const [reason, setReason] = useState("Mislabeled");
	const place = locations.find((l) => l.id === placeId);
	const value = quantity === "" ? null : Number(quantity);
	const valid =
		value !== null && Number.isInteger(value) && value > 0 ? value : null;
	const short = valid !== null && valid > has(place);
	const ready =
		place && target && valid !== null && !short && reason.trim() !== "";

	async function submit(e: FormEvent) {
		e.preventDefault();
		if (!ready || !place || !target || valid === null) return;
		const laid = patch({ location: place.name, quantity: valid });
		const to = target;
		onOpenChange(false);
		setQuantity("");
		setTarget(null);
		const label = `Move of ${name} to ${to.sku}`;
		const r = await optimism.change({
			label,
			patch: laid.patch,
			send: () =>
				moveToProductNow({
					data: {
						fromProductId: productId,
						toProductId: to.id,
						locationId: place.id,
						quantity: valid,
						reason: reason.trim(),
					},
				}),
		});
		if (!r) return;
		const { batchId } = r.value;
		offerUndo(`Moved ${formatCount(valid)} to ${to.sku}`, {
			tone: "success",
			description: reason.trim(),
			undo: async () => {
				const undone = await optimism.change({
					label: `Undoing the ${label.toLowerCase()}`,
					patch: laid.undo,
					send: () => undoMovement({ data: { batchId } }),
				});
				return undone && `${formatCount(valid)} back on ${name}`;
			},
		});
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-md">
				<form onSubmit={submit} className="flex flex-col gap-6">
					<DialogHeader>
						<DialogTitle>Move to another SKU</DialogTitle>
						<DialogDescription className="truncate">{name}</DialogDescription>
					</DialogHeader>

					{target ? (
						<div className="flex items-center gap-3 rounded-lg bg-surface px-3 py-2">
							<ProductImage src={target.imageUrl} className="size-9" />
							<div className="min-w-0 flex-1">
								<ProductName
									name={target.name}
									variantName={target.variantName}
								/>
								<div className="text-xs text-muted-foreground">
									{target.sku}
								</div>
							</div>
							<button
								type="button"
								aria-label="Pick another"
								onClick={() => setTarget(null)}
								className="rounded-lg p-1.5 hover:bg-surface-strong"
							>
								<X className="size-4" />
							</button>
						</div>
					) : (
						<ProductSearch
							autoFocus
							placeholder="The SKU they really are"
							refuse={(p) =>
								p.id === productId
									? "This one"
									: p.kind === "bundle"
										? "Tool set"
										: null
							}
							onPick={setTarget}
							className="-mx-2 rounded-lg border"
						/>
					)}

					{locations.length > 1 && (
						<div className="flex flex-wrap items-center gap-2">
							{locations.map((l) => (
								<button
									key={l.id}
									type="button"
									onClick={() => setPlaceId(l.id)}
									className={cn(
										"h-7 rounded-lg px-3 font-medium transition-colors",
										l.id === placeId
											? "bg-primary text-primary-foreground"
											: "bg-surface hover:bg-surface-strong",
									)}
								>
									{l.name}
									<span className="ml-1.5 tabular-nums opacity-60">
										{formatCount(has(l))}
									</span>
								</button>
							))}
						</div>
					)}

					<div className="flex flex-col items-center gap-2">
						<input
							inputMode="numeric"
							value={quantity}
							onChange={(e) => setQuantity(e.target.value.replace(/\D/g, ""))}
							placeholder="0"
							aria-label="How many"
							className="w-full bg-transparent text-center text-6xl font-semibold tabular-nums outline-none placeholder:text-muted-foreground/30"
						/>
						<p
							className={cn(
								"text-muted-foreground",
								short && "text-critical-text",
							)}
						>
							{short ? (
								<>
									{place?.name} has only {formatCount(has(place))}. Count it
									there if that's wrong.
								</>
							) : valid !== null && target ? (
								<>
									{formatCount(has(place))}
									<ArrowRight className="mx-1 inline size-3.5" />
									{formatCount(has(place) - valid)} here, +{formatCount(valid)}{" "}
									on {target.sku}
								</>
							) : (
								<>{formatCount(has(place))} here</>
							)}
						</p>
					</div>

					<input
						value={reason}
						onChange={(e) => setReason(e.target.value)}
						aria-label="Why"
						placeholder="Why, e.g. Mislabeled"
						className="h-9 w-full rounded-md border border-input bg-white px-3 outline-none focus:border-ring focus:ring-1 focus:ring-ring"
					/>

					<DialogFooter>
						<Button
							type="submit"
							size="lg"
							className="w-full"
							disabled={!ready}
						>
							{target ? `Move to ${target.sku}` : "Move"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
