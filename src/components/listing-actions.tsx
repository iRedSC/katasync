import { Upload } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import type { Disagreement } from "#/channels/listing-checks";
import type { ListingField } from "#/channels/listing-resync";
import { Badge } from "#/components/page";
import { Button } from "#/components/ui/button";
import { Tip } from "#/components/ui/tooltip";
import { channelName } from "#/lib/format";
import { optimism } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import { pushSku, resync } from "#/server/catalog/listing-fixes";

// What the product page and the listings page share for acting on one
// listing on its channel: changing its SKU there, reading it again, and
// lighting up what that changed.

export type ChannelListingRef = {
	id: number;
	title: string;
	channel: string;
	externalSku: string | null;
};

// "current": read again and found as it was.
type Lit = ListingField | "current";

// Which fields of which listings just changed, each with when, so the same
// field lighting up twice plays again.
export function useJustChanged() {
	const [lit, setLit] = useState(
		() => new Map<number, { fields: Set<Lit>; at: number }>(),
	);
	return {
		mark(listingId: number, fields: Lit[]) {
			setLit((m) =>
				new Map(m).set(listingId, { fields: new Set(fields), at: Date.now() }),
			);
		},
		// When the field last changed, or null.
		at(listingId: number, field: Lit): number | null {
			const l = lit.get(listingId);
			return l?.fields.has(field) ? l.at : null;
		},
	};
}

export type JustChanged = ReturnType<typeof useJustChanged>;

// Lights up once when `at` is set, again each time it changes.
export function Changed({
	at,
	tone = "changed",
	as: Tag = "span",
	className,
	children,
}: {
	at: number | null;
	tone?: "changed" | "confirmed";
	as?: "span" | "div";
	className?: string;
	children: ReactNode;
}) {
	return (
		<Tag
			key={at ?? "still"}
			className={cn(
				"rounded-sm",
				at !== null &&
					(tone === "changed"
						? "motion-safe:animate-changed"
						: "motion-safe:animate-confirmed"),
				className,
			)}
		>
			{children}
		</Tag>
	);
}

// Reads the listing from its channel now, or (replace) imports it fresh,
// and lights up what changed. A listing that now sells another product
// leaves the page it was on, so that says where it went.
export async function resyncListing(
	l: ChannelListingRef,
	replace: boolean,
	lit: JustChanged,
) {
	const r = await optimism.change({
		send: () => resync({ data: { listingId: l.id, replace } }),
	});
	if (!r) return null;
	const { listingId, outcome, changes, problems } = r.value;
	lit.mark(
		listingId,
		outcome === "current" ? ["current"] : changes.map((c) => c.field),
	);
	const moved = changes.find((c) => c.field === "product");
	if (moved)
		toast.success(
			moved.now ? `${l.title} → ${moved.now}` : `${l.title} unmatched`,
		);
	if (problems.length > 0)
		toast.warning("Stock not taken for some orders", {
			description: problems.join(". "),
		});
	return r.value;
}

// Changes the listing's SKU on its channel. A refusal shakes the field, and
// the toast says why. Pushing the old SKU back undoes it.
export function SkuPushForm({
	listing,
	suggested,
	lit,
	onDone,
}: {
	listing: ChannelListingRef;
	suggested: string;
	lit: JustChanged;
	onDone: () => void;
}) {
	const [sku, setSku] = useState(suggested);
	const [sending, setSending] = useState(false);
	const [refusals, setRefusals] = useState(0);
	const same = sku.trim() === (listing.externalSku ?? "");
	const send = async () => {
		const to = sku.trim();
		if (!to || same) return;
		setSending(true);
		const r = await optimism.change({
			send: () => pushSku({ data: { listingId: listing.id, sku: to } }),
		});
		setSending(false);
		if (!r) {
			setRefusals((n) => n + 1);
			return;
		}
		onDone();
		lit.mark(r.value.listingId, ["sku"]);
		const was = r.value.was;
		const message = `${channelName(listing.channel)} SKU → ${to}`;
		if (!was) return toast.success(message);
		offerUndo(message, {
			tone: "success",
			undo: async () => {
				const back = await optimism.change({
					send: () =>
						pushSku({ data: { listingId: r.value.listingId, sku: was } }),
				});
				if (!back) return null;
				lit.mark(back.value.listingId, ["sku"]);
				return `${channelName(listing.channel)} SKU is ${was} again`;
			},
		});
	};
	return (
		<form
			className="flex flex-col gap-2 p-1"
			onSubmit={(e) => {
				e.preventDefault();
				void send();
			}}
		>
			<label className="text-xs text-muted-foreground" htmlFor="push-sku">
				SKU on {channelName(listing.channel)}
			</label>
			<div
				key={refusals}
				className={cn(
					"flex gap-2",
					refusals > 0 && "motion-safe:animate-shake",
				)}
			>
				<input
					id="push-sku"
					// biome-ignore lint/a11y/noAutofocus: the popover opened for this
					autoFocus
					value={sku}
					onChange={(e) => setSku(e.target.value)}
					aria-invalid={refusals > 0}
					className="h-8 min-w-0 flex-1 rounded-md border border-input bg-white px-2 font-mono text-sm outline-none focus:border-ring aria-invalid:border-critical-text"
				/>
				<Button
					type="submit"
					size="sm"
					disabled={sending || !sku.trim() || same}
				>
					<Upload />
					{sending ? "Sending" : "Push"}
				</Button>
			</div>
		</form>
	);
}

// Why a listing is flagged, as small badges; hover says the detail.
export function DisagreementBadges({ list }: { list: Disagreement[] }) {
	return list.map((d) =>
		d.check === "sku" ? (
			<Tip key="sku" content={`The product's SKU is ${d.productSku}`}>
				<span>
					<Badge tone="critical">SKU differs</Badge>
				</span>
			</Tip>
		) : (
			<Tip
				key="title"
				content={
					d.models
						? `Names ${d.models.listing.join(", ").toUpperCase()}; the product is ${d.models.product.join(", ").toUpperCase()}`
						: `${Math.round(d.score * 100)}% of its words match the product`
				}
			>
				<span>
					<Badge tone="warning">Title differs</Badge>
				</span>
			</Tip>
		),
	);
}
