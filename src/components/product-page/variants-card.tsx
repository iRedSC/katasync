import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Command as CommandPrimitive } from "cmdk";
import { Loader2, Search } from "lucide-react";
import { useState } from "react";
import { Card } from "#/components/page";
import { Tip } from "#/components/ui/tooltip";
import { formatCount } from "#/lib/format";
import { optimism, optimistic } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import type { ProductDetail } from "#/server/catalog";
import { listVariantGroups } from "#/server/catalog/lookups";
import {
	renameVariantGroupNow,
	setVariantGroupsNow,
} from "#/server/catalog/product-edits";
import { InlineInput } from "./details-card";
import { ProductSearch } from "./product-search";

// The product's variant group: its siblings to jump between, the group's
// name to type over, and a search to bring another product in. A product
// in no group offers to join one or start one by name. Every change shows
// at once and can be undone; the label itself is typed under the name at
// the top of the page (VariantField).

type Group = NonNullable<ProductDetail["group"]>;
type Variant = ProductDetail["variants"][number];
type Membership = { group: string; variantName: string | null } | null;

// The product page's data, patched under the same key as the page's own.
const productData = optimistic<ProductDetail>("product");

// This product's group as it stands, to lay back over the page on undo.
type Snapshot = Pick<ProductDetail, "group" | "variants"> & {
	groupId: number | null;
	variantName: string | null;
};

const snapshot = (d: ProductDetail): Snapshot => ({
	group: d.group,
	variants: d.variants,
	groupId: d.product.groupId,
	variantName: d.product.variantName,
});

const restore = (productId: number, s: Snapshot) =>
	productData.patch(productId, (d) => ({
		...d,
		group: s.group,
		variants: s.variants,
		product: { ...d.product, groupId: s.groupId, variantName: s.variantName },
	}));

// Undoes a membership change by putting back each product's `before`.
const undoTo = (results: { productId: number; before: Membership }[]) =>
	setVariantGroupsNow({
		data: {
			changes: results.map((r) => ({
				productId: r.productId,
				group: r.before?.group ?? null,
				variantName: r.before?.variantName ?? null,
			})),
			undoing: true,
		},
	});

export function VariantsCard({ d }: { d: ProductDetail }) {
	const p = d.product;
	const [mode, setMode] = useState<"idle" | "picking" | "renaming" | "adding">(
		"idle",
	);
	const idle = () => setMode("idle");

	async function join(picked: { id: number | null; name: string }) {
		idle();
		const was = snapshot(d);
		const group: Group = {
			id: picked.id ?? 0,
			name: picked.name,
			imageUrl: null,
			createdAt: new Date(),
		};
		const r = await optimism.change({
			label: `Grouping ${p.sku}`,
			patch: productData.patch(p.id, (data) => ({
				...data,
				group,
				variants: [{ id: p.id, sku: p.sku, variantName: null }],
				product: { ...data.product, groupId: group.id, variantName: null },
			})),
			send: () =>
				setVariantGroupsNow({
					data: { changes: [{ productId: p.id, group: picked.name }] },
				}),
		});
		if (!r) return;
		offerUndo(`Added to ${picked.name}`, {
			tone: "success",
			undo: async () => {
				const undone = await optimism.change({
					label: `Ungrouping ${p.sku}`,
					patch: restore(p.id, was),
					send: () => undoTo(r.value),
				});
				return undone && `${p.sku} left ${picked.name}`;
			},
		});
	}

	if (!d.group) {
		if (p.archivedAt) return null;
		return (
			<Card title="Variants" flush={mode === "picking"}>
				{mode === "picking" ? (
					<GroupPicker onPick={join} onEscape={idle} />
				) : (
					<button
						type="button"
						onClick={() => setMode("picking")}
						className="text-link hover:underline"
					>
						+ Group with its variants
					</button>
				)}
			</Card>
		);
	}
	const group = d.group;

	async function leave() {
		const was = snapshot(d);
		const r = await optimism.change({
			label: `Ungrouping ${p.sku}`,
			patch: productData.patch(p.id, (data) => ({
				...data,
				group: null,
				variants: [],
				product: { ...data.product, groupId: null, variantName: null },
			})),
			send: () =>
				setVariantGroupsNow({
					data: { changes: [{ productId: p.id, group: null }] },
				}),
		});
		if (!r) return;
		offerUndo(`Left ${group.name}`, {
			tone: "success",
			undo: async () => {
				const undone = await optimism.change({
					label: `Regrouping ${p.sku}`,
					patch: restore(p.id, was),
					send: () => undoTo(r.value),
				});
				return undone && `${p.sku} back in ${group.name}`;
			},
		});
	}

	async function add(sibling: { id: number; sku: string }) {
		idle();
		const was = snapshot(d);
		const r = await optimism.change({
			label: `Grouping ${sibling.sku}`,
			patch: productData.patch(p.id, (data) => ({
				...data,
				variants: [
					...data.variants,
					{ id: sibling.id, sku: sibling.sku, variantName: null },
				],
			})),
			send: () =>
				setVariantGroupsNow({
					data: {
						changes: [
							{ productId: sibling.id, group: group.name, variantName: null },
						],
					},
				}),
		});
		if (!r) return;
		offerUndo(`${sibling.sku} added`, {
			tone: "success",
			undo: async () => {
				const undone = await optimism.change({
					label: `Ungrouping ${sibling.sku}`,
					patch: restore(p.id, was),
					send: () => undoTo(r.value),
				});
				return undone && `${sibling.sku} taken back out`;
			},
		});
	}

	async function rename(name: string) {
		const patch = (to: string) =>
			productData.patch(p.id, (data) => ({
				...data,
				group: data.group && { ...data.group, name: to },
			}));
		const send = (to: string) => () =>
			renameVariantGroupNow({ data: { groupId: group.id, name: to } });
		const r = await optimism.change({
			label: `Renaming ${group.name}`,
			patch: patch(name),
			send: send(name),
		});
		if (!r) return;
		const { before } = r.value;
		offerUndo("Group renamed", {
			tone: "success",
			undo: async () => {
				const undone = await optimism.change({
					label: `Renaming ${name}`,
					patch: patch(before),
					send: send(before),
				});
				return undone && `${before} put back`;
			},
		});
	}

	const here = new Set(d.variants.map((v) => v.id));
	return (
		<Card
			title={
				mode === "renaming" ? (
					<InlineInput
						initial={group.name}
						label="Group name"
						parse={(t) => (t.trim() ? { value: t.trim() } : null)}
						onSave={rename}
						onDone={idle}
					/>
				) : (
					<button
						type="button"
						onClick={() => setMode("renaming")}
						className="-mx-1 truncate rounded px-1 text-left hover:bg-surface"
					>
						{group.name}
					</button>
				)
			}
			aside={
				<button
					type="button"
					onClick={leave}
					className="shrink-0 text-muted-foreground hover:text-critical-text"
				>
					Leave
				</button>
			}
		>
			<div className="flex flex-wrap gap-1.5">
				{d.variants.map((v) => (
					<VariantChip key={v.id} v={v} current={v.id === p.id} />
				))}
			</div>
			{mode === "adding" ? (
				<ProductSearch
					autoFocus
					placeholder="Add a variant by SKU or name"
					refuse={(x) => (here.has(x.id) ? "In this group" : null)}
					onPick={add}
					onEscape={idle}
					className="-mx-4 -mb-4 mt-3 border-t"
				/>
			) : (
				<button
					type="button"
					onClick={() => setMode("adding")}
					className="mt-3 text-link hover:underline"
				>
					+ Add a variant
				</button>
			)}
		</Card>
	);
}

function VariantChip({ v, current }: { v: Variant; current: boolean }) {
	return (
		<Tip content={v.sku}>
			<Link
				to="/products/$sku"
				params={{ sku: v.sku }}
				className={cn(
					"rounded-lg px-2 py-0.5 font-medium",
					current
						? "bg-primary text-primary-foreground"
						: "bg-surface hover:bg-surface-strong",
					v.variantName === null && "font-normal italic",
				)}
			>
				{v.variantName ?? v.sku}
			</Link>
		</Tip>
	);
}

// Picks a group by name: one that exists, or a new one named as typed.
function GroupPicker({
	onPick,
	onEscape,
}: {
	onPick: (group: { id: number | null; name: string }) => void;
	onEscape: () => void;
}) {
	const groups = useQuery({
		queryKey: ["variant-groups"],
		queryFn: () => listVariantGroups(),
	});
	const [query, setQuery] = useState("");
	const typed = query.trim();
	const lower = typed.toLowerCase();
	const all = groups.data ?? [];
	const matches = all
		.filter((g) => g.name.toLowerCase().includes(lower))
		.slice(0, 20);
	const exists = all.some((g) => g.name.toLowerCase() === lower);
	return (
		<CommandPrimitive
			shouldFilter={false}
			onKeyDown={(e) => {
				if (e.key !== "Escape") return;
				// Not the page's Escape, which goes back.
				e.preventDefault();
				e.stopPropagation();
				if (query) setQuery("");
				else onEscape();
			}}
		>
			<div className="flex items-center gap-2 px-4 py-2">
				<Search className="size-4 shrink-0 text-muted-foreground" />
				<CommandPrimitive.Input
					autoFocus
					value={query}
					onValueChange={setQuery}
					placeholder="Group name"
					className="h-9 min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
				/>
				{groups.isFetching && (
					<Loader2 className="size-4 animate-spin text-muted-foreground" />
				)}
			</div>
			<CommandPrimitive.List className="max-h-72 overflow-y-auto border-t p-1 empty:hidden">
				{typed !== "" && !exists && (
					<CommandPrimitive.Item
						value={`new:${typed}`}
						onSelect={() => onPick({ id: null, name: typed })}
						className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 data-[selected=true]:bg-surface"
					>
						<span className="min-w-0 flex-1 truncate">{typed}</span>
						<span className="shrink-0 text-xs text-muted-foreground">new</span>
					</CommandPrimitive.Item>
				)}
				{matches.map((g) => (
					<CommandPrimitive.Item
						key={g.id}
						value={`group:${g.id}`}
						onSelect={() => onPick(g)}
						className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 data-[selected=true]:bg-surface"
					>
						<span className="min-w-0 flex-1 truncate">{g.name}</span>
						<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
							{formatCount(g.members)}
						</span>
					</CommandPrimitive.Item>
				))}
			</CommandPrimitive.List>
		</CommandPrimitive>
	);
}
