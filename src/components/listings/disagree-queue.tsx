import {
	ArrowRightLeft,
	Check,
	ExternalLink,
	RefreshCw,
	Upload,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { skuChangeBlocked } from "#/channels/sku-support";
import {
	Changed,
	DisagreementBadges,
	type JustChanged,
	resyncListing,
	SkuPushForm,
	useJustChanged,
} from "#/components/listing-actions";
import { Card, EmptyState } from "#/components/page";
import { ProductLink } from "#/components/product";
import { ProductSearch } from "#/components/product-page/product-search";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "#/components/ui/popover";
import { Tip } from "#/components/ui/tooltip";
import { channelName } from "#/lib/format";
import { optimism, optimistic } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import {
	type listDisagreements,
	markListingRight,
	relinkListing,
} from "#/server/catalog/listing-fixes";

// Matched listings that look like they sell something else, grouped by
// product, each fixable in place: push the product's SKU to the channel,
// relink it, read it again, or say it's right. A fixed one leaves the list.

type Flagged = Awaited<ReturnType<typeof listDisagreements>>[number];

const flaggedData = optimistic<Flagged[]>("disagree");

const without = (listingId: number) =>
	flaggedData.patch("all", (list) =>
		list.filter((f) => f.listingId !== listingId),
	);
const withFlag = (f: Flagged) =>
	flaggedData.patch("all", (list) =>
		list.some((x) => x.listingId === f.listingId) ? list : [...list, f],
	);

async function markRight(f: Flagged) {
	const setRight = (right: boolean) =>
		Promise.all(
			f.disagreements.map((d) =>
				markListingRight({
					data: { listingId: f.listingId, check: d.check, right },
				}),
			),
		);
	const r = await optimism.change({
		label: `Marking ${f.title} right`,
		patch: without(f.listingId),
		send: () => setRight(true),
	});
	if (!r) return;
	offerUndo(`${f.title} looks right`, {
		undo: async () => {
			const undone = await optimism.change({
				label: `Flagging ${f.title} again`,
				patch: withFlag(f),
				send: () => setRight(false),
			});
			return undone && `${f.title} flagged again`;
		},
	});
}

async function relink(f: Flagged, sku: string) {
	const r = await optimism.change({
		label: `Relinking ${f.title}`,
		patch: without(f.listingId),
		send: () => relinkListing({ data: { listingId: f.listingId, sku } }),
	});
	if (!r) return;
	offerUndo(`${f.title} → ${sku}`, {
		tone: "success",
		undo: async () => {
			const undone = await optimism.change({
				label: `Moving ${f.title} back`,
				patch: withFlag(f),
				send: () =>
					relinkListing({
						data: { listingId: f.listingId, sku: f.product.sku },
					}),
			});
			return undone && `${f.title} sells ${f.product.sku} again`;
		},
	});
}

export function DisagreeQueue({ flagged }: { flagged: Flagged[] }) {
	const list = flaggedData.useData("all", flagged);
	const lit = useJustChanged();
	if (list.length === 0)
		return (
			<Card>
				<EmptyState icon={Check} title="Every listing agrees" />
			</Card>
		);
	const byProduct = new Map<number, Flagged[]>();
	for (const f of list)
		byProduct.set(f.product.id, [...(byProduct.get(f.product.id) ?? []), f]);
	return (
		<Card flush>
			{[...byProduct.values()].map((rows) => (
				<section key={rows[0].product.id} className="border-t first:border-t-0">
					<header className="flex items-baseline gap-2 px-4 pt-3 pb-1">
						<ProductLink sku={rows[0].product.sku} />
						<span className="truncate text-muted-foreground">
							{rows[0].product.name}
						</span>
					</header>
					<ul className="pb-2">
						{rows.map((f) => (
							<Row key={f.listingId} f={f} lit={lit} />
						))}
					</ul>
				</section>
			))}
		</Card>
	);
}

function Row({ f, lit }: { f: Flagged; lit: JustChanged }) {
	const skuOff = f.disagreements.some((d) => d.check === "sku");
	// Every listing here is live, so only its channel can stand in the way.
	const blocked = skuChangeBlocked({ channel: f.channel, goneAt: null });
	return (
		<li className="flex items-center gap-3 px-4 py-1.5">
			<Changed
				as="div"
				at={lit.at(f.listingId, "current")}
				tone="confirmed"
				className="-my-1 -ml-2 min-w-0 flex-1 px-2 py-1"
			>
				<div className="flex items-center gap-2">
					<span>{f.store}</span>
					<DisagreementBadges list={f.disagreements} />
				</div>
				<div className="truncate text-xs text-muted-foreground">
					<Changed
						at={lit.at(f.listingId, "sku")}
						className={cn("font-mono", skuOff && "text-critical-text")}
					>
						{f.externalSku ?? "No SKU"}
					</Changed>
					{" · "}
					<Changed at={lit.at(f.listingId, "title")}>{f.title}</Changed>
				</div>
			</Changed>
			<div className="flex shrink-0 items-center gap-0.5">
				<Action
					label={`Change SKU on ${channelName(f.channel)}`}
					blocked={blocked}
					icon={<Upload />}
				>
					{(close) => (
						<SkuPushForm
							listing={{
								id: f.listingId,
								title: f.title,
								channel: f.channel,
								externalSku: f.externalSku,
							}}
							suggested={f.product.sku}
							lit={lit}
							onDone={close}
						/>
					)}
				</Action>
				<Action
					label="Relink to another product"
					icon={<ArrowRightLeft />}
					wide
				>
					{(close) => (
						<ProductSearch
							autoFocus
							placeholder="Sells which product? SKU or name"
							refuse={(x) =>
								x.id === f.product.id ? "Already this product" : null
							}
							onPick={(x) => {
								close();
								void relink(f, x.sku);
							}}
							onEscape={close}
						/>
					)}
				</Action>
				<IconButton
					label={`Re-sync from ${channelName(f.channel)}`}
					onClick={() =>
						void resyncListing(
							{
								id: f.listingId,
								title: f.title,
								channel: f.channel,
								externalSku: f.externalSku,
							},
							false,
							lit,
						).then((r) => {
							if (r?.outcome === "gone")
								toast.warning(`${f.title} is gone from ${f.store}`);
						})
					}
				>
					<RefreshCw />
				</IconButton>
				<IconButton label="It's right" onClick={() => void markRight(f)}>
					<Check />
				</IconButton>
				{f.sellerUrl && (
					<Tip content={`Open on ${channelName(f.channel)}`}>
						<a
							href={f.sellerUrl}
							target="_blank"
							rel="noreferrer"
							aria-label={`Open ${f.title} on ${channelName(f.channel)}`}
							className={iconClass}
						>
							<ExternalLink />
						</a>
					</Tip>
				)}
			</div>
		</li>
	);
}

const iconClass =
	"rounded-md p-1.5 text-muted-foreground hover:bg-surface hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4";

function IconButton({
	label,
	onClick,
	children,
}: {
	label: string;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Tip content={label}>
			<button
				type="button"
				aria-label={label}
				onClick={onClick}
				className={iconClass}
			>
				{children}
			</button>
		</Tip>
	);
}

// An icon that opens a small panel. Disabled with why when it can't.
function Action({
	label,
	icon,
	blocked = null,
	wide = false,
	children,
}: {
	label: string;
	icon: ReactNode;
	blocked?: string | null;
	wide?: boolean;
	children: (close: () => void) => ReactNode;
}) {
	const [open, setOpen] = useState(false);
	if (blocked)
		return (
			<Tip content={blocked}>
				<button type="button" aria-label={label} disabled className={iconClass}>
					{icon}
				</button>
			</Tip>
		);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Tip content={label}>
					<button type="button" aria-label={label} className={iconClass}>
						{icon}
					</button>
				</Tip>
			</PopoverTrigger>
			<PopoverContent className={wide ? "w-96 p-0" : "w-72"}>
				{children(() => setOpen(false))}
			</PopoverContent>
		</Popover>
	);
}
