import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronRight, Link2 } from "lucide-react";
import { useState } from "react";
import type { SkuChange, SkuDecision } from "#/channels/sku-changes";
import { DisagreeQueue } from "#/components/listings/disagree-queue";
import { MatchPicker, resolveItem } from "#/components/match-picker";
import { Card, EmptyState, Page } from "#/components/page";
import { ProductImage } from "#/components/product";
import { ListSkeleton } from "#/components/skeleton";
import { SkuChangePanel, SkuShift } from "#/components/sku-change-panel";
import { Button } from "#/components/ui/button";
import { formatCount } from "#/lib/format";
import { optimism, optimistic } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import { listUnmatchedItems } from "#/server/catalog";
import {
	getSkuChanges,
	reopenListingSkuChange,
	resolveListingSkuChange,
	type SettledSkuChange,
} from "#/server/catalog/sku-changes";

import { listDisagreements } from "#/server/catalog/listing-fixes";

type View = "unmatched" | "disagree";

export const Route = createFileRoute("/listings")({
	validateSearch: (search: Record<string, unknown>): { view?: "disagree" } =>
		search.view === "disagree" ? { view: "disagree" } : {},
	loaderDeps: ({ search }) => ({ view: search.view ?? "unmatched" }),
	loader: async ({ deps }) => {
		if (deps.view === "disagree")
			return { view: "disagree" as const, flagged: await listDisagreements() };
		const [items, changes] = await Promise.all([
			listUnmatchedItems({ data: {} }),
			getSkuChanges(),
		]);
		return { view: "unmatched" as const, items, changes };
	},
	component: Listings,
	pendingComponent: () => <ListSkeleton title="Listings to fix" />,
});

type Item = Awaited<ReturnType<typeof listUnmatchedItems>>[number];

const tab = (active: boolean) =>
	cn(
		"inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 font-medium",
		active
			? "bg-surface-strong text-foreground"
			: "text-muted-foreground hover:bg-surface hover:text-foreground",
	);

// Listings that need someone: ones no product backs, and matched ones that
// look like they sell something else.
function Tabs({ view }: { view: View }) {
	return (
		<nav className="flex gap-1">
			<Link to="/listings" className={tab(view === "unmatched")}>
				To fix
			</Link>
			<Link
				to="/listings"
				search={{ view: "disagree" }}
				className={tab(view === "disagree")}
			>
				Disagree
			</Link>
		</nav>
	);
}

function Listings() {
	const data = Route.useLoaderData();
	return data.view === "disagree" ? (
		<Page
			title="Listings that disagree"
			width="wide"
			actions={<Tabs view="disagree" />}
		>
			<DisagreeQueue flagged={data.flagged} />
		</Page>
	) : (
		<Queue loaded={data} />
	);
}

const key = (i: Item) => i.listingIds.join("-");
const changeKey = (c: SkuChange) => `sku-${c.listingId}`;

// Resolving an item or a SKU change takes it off the queue at once.
const queueData = optimistic<Item[]>("unmatched");
const changesData = optimistic<SkuChange[]>("sku-changes");

const without = (listingId: number) =>
	changesData.patch("all", (list) =>
		list.filter((c) => c.listingId !== listingId),
	);
const withChange = (change: SkuChange) =>
	changesData.patch("all", (list) =>
		list.some((c) => c.listingId === change.listingId)
			? list
			: [...list, change].sort(
					(a, b) => new Date(a.since).getTime() - new Date(b.since).getTime(),
				),
	);

// What a decision did, shown with its undo.
function said(change: SkuChange, done: SettledSkuChange) {
	const { outcome } = done;
	switch (outcome.action) {
		case "rename":
			return `${outcome.rename.was} is now ${outcome.rename.sku}`;
		case "keep":
			return `${outcome.alias} also means ${change.product.sku}`;
		case "move":
			return `${change.title} → ${outcome.sku}`;
		case "split":
			return `${change.title} → new ${outcome.sku}`;
	}
}

// Sends a decision, then offers to undo it: the listing goes back to what
// it sold and its change waits again.
async function decide(change: SkuChange, decision: SkuDecision) {
	const r = await optimism.change({
		label: `Settling ${change.title}`,
		patch: without(change.listingId),
		send: () =>
			resolveListingSkuChange({
				data: { listingId: change.listingId, to: change.to, decision },
			}),
	});
	if (!r) return false;
	offerUndo(said(change, r.value), {
		tone: "success",
		undo: async () => {
			const back = await optimism.change({
				label: `Putting back ${change.title}`,
				patch: withChange(change),
				send: () => reopenListingSkuChange({ data: r.value }),
			});
			if (!back) return null;
			const split = back.value.splitProduct;
			return split && split.now !== "deleted"
				? `${change.title} waits again; ${split.sku} ${split.now}`
				: `${change.title} waits again`;
		},
	});
	return true;
}

function Queue({
	loaded,
}: {
	loaded: { items: Item[]; changes: SkuChange[] };
}) {
	const items = queueData.useData("all", loaded.items);
	const changes = changesData.useData("all", loaded.changes);
	const [selectedKey, setSelectedKey] = useState<string | null>(null);
	const [showUnsold, setShowUnsold] = useState(false);
	const [sending, setSending] = useState<number | null>(null);

	const selling = items.filter((i) => i.units > 0);
	const unsold = items.filter((i) => i.units === 0);
	const shown = showUnsold || selling.length === 0 ? items : selling;
	// One queue, SKU changes first: they're matched listings selling now.
	const queue: (
		| { kind: "change"; c: SkuChange }
		| { kind: "item"; i: Item }
	)[] = [
		...changes.map((c) => ({ kind: "change" as const, c })),
		...shown.map((i) => ({ kind: "item" as const, i })),
	];
	const keyOf = (e: (typeof queue)[number]) =>
		e.kind === "change" ? changeKey(e.c) : key(e.i);
	// The chosen entry, or the first left once it's been resolved.
	const at = Math.max(
		0,
		queue.findIndex((e) => keyOf(e) === selectedKey),
	);
	const entry = queue[at];

	const skip = () => {
		const next = queue[at + 1] ?? queue[0];
		if (next) setSelectedKey(keyOf(next));
	};

	if (items.length === 0 && changes.length === 0)
		return (
			<Page title="Listings to fix" actions={<Tabs view="unmatched" />}>
				<Card>
					<EmptyState icon={Link2} title="All matched" />
				</Card>
			</Page>
		);

	const row = (i: Item) => (
		<QueueRow
			key={key(i)}
			item={i}
			selected={entry?.kind === "item" && entry.i === i}
			onSelect={() => setSelectedKey(key(i))}
		/>
	);
	const skipButton = (
		<Button variant="ghost" size="sm" onClick={skip}>
			Skip
		</Button>
	);

	return (
		<Page
			title="Listings to fix"
			width="wide"
			actions={<Tabs view="unmatched" />}
		>
			<Card flush>
				<div className="grid min-h-[32rem] md:grid-cols-[22rem_minmax(0,1fr)]">
					<nav className="max-h-[75vh] overflow-y-auto border-b md:border-r md:border-b-0">
						{changes.length > 0 && (
							<Section title="SKU changed" count={changes.length} />
						)}
						{changes.map((c) => (
							<ChangeRow
								key={changeKey(c)}
								change={c}
								selected={entry?.kind === "change" && entry.c === c}
								onSelect={() => setSelectedKey(changeKey(c))}
							/>
						))}
						{selling.length > 0 && (
							<Section title="Selling" count={selling.length} />
						)}
						{selling.map(row)}
						{unsold.length > 0 && (
							<button
								type="button"
								onClick={() => setShowUnsold((s) => !s)}
								className="w-full text-left hover:bg-subtle"
							>
								<Section
									title="Never sold"
									count={unsold.length}
									open={showUnsold || selling.length === 0}
								/>
							</button>
						)}
						{(showUnsold || selling.length === 0) && unsold.map(row)}
					</nav>
					<div className="p-5">
						{entry?.kind === "change" && (
							<SkuChangePanel
								key={changeKey(entry.c)}
								change={entry.c}
								sending={sending === entry.c.listingId}
								onDecide={async (d) => {
									const done = entry.c;
									setSending(done.listingId);
									skip();
									const ok = await decide(done, d);
									setSending((s) => (s === done.listingId ? null : s));
									// A failed one is back on the queue; return to it.
									if (!ok) setSelectedKey(changeKey(done));
								}}
								actions={skipButton}
							/>
						)}
						{entry?.kind === "item" && (
							<MatchPicker
								item={entry.i}
								onResolve={async (r) => {
									const done = entry.i;
									skip();
									const ok = await resolveItem(
										done,
										r,
										queueData.patch("all", (list) =>
											list.filter((i) => key(i) !== key(done)),
										),
									);
									if (!ok) setSelectedKey(key(done));
									return ok;
								}}
								actions={skipButton}
							/>
						)}
					</div>
				</div>
			</Card>
		</Page>
	);
}

function Section({
	title,
	count,
	open,
}: {
	title: string;
	count: number;
	open?: boolean;
}) {
	return (
		<div className="flex items-center gap-1 px-4 pt-4 pb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
			<span className="flex-1">{title}</span>
			<span className="tabular-nums">{formatCount(count)}</span>
			{open !== undefined && (
				<ChevronRight
					className={cn("size-3.5 transition-transform", open && "rotate-90")}
				/>
			)}
		</div>
	);
}

const rowClass = (selected: boolean) =>
	cn(
		"flex w-full items-center gap-3 px-4 py-2 text-left",
		selected
			? "bg-surface shadow-[inset_3px_0_var(--ring)]"
			: "hover:bg-subtle",
	);

// Shaped like a product row: picture, title, SKU.
function QueueRow({
	item,
	selected,
	onSelect,
}: {
	item: Item;
	selected: boolean;
	onSelect: () => void;
}) {
	return (
		<button type="button" onClick={onSelect} className={rowClass(selected)}>
			<ProductImage src={null} className="size-8" />
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium">{item.title}</span>
				<span className="block truncate text-xs text-muted-foreground">
					{item.sku ?? "No SKU"}
				</span>
			</span>
			{item.units > 0 && (
				<span className="shrink-0 text-xs font-medium text-critical-text tabular-nums">
					{formatCount(item.units)}
				</span>
			)}
		</button>
	);
}

// The product it sells now, with the SKU going from old to new.
function ChangeRow({
	change,
	selected,
	onSelect,
}: {
	change: SkuChange;
	selected: boolean;
	onSelect: () => void;
}) {
	return (
		<button type="button" onClick={onSelect} className={rowClass(selected)}>
			<ProductImage src={change.product.imageUrl} className="size-8" />
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium">{change.title}</span>
				<SkuShift
					from={change.from}
					to={change.to}
					className="max-w-full text-xs"
				/>
			</span>
		</button>
	);
}
