import { Link } from "@tanstack/react-router";
import {
	ArrowRight,
	ArrowRightLeft,
	Check,
	Loader2,
	PackagePlus,
	PenLine,
	Tag,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import type { SkuChange, SkuDecision, SplitCopy } from "#/channels/sku-changes";
import { ChannelBadge } from "#/components/channel-badge";
import { Badge } from "#/components/page";
import { ProductImage, ProductName } from "#/components/product";
import { ProductSearch } from "#/components/product-page/product-search";
import { Button } from "#/components/ui/button";
import { Tip } from "#/components/ui/tooltip";
import { formatDate } from "#/lib/format";
import { cn } from "#/lib/utils";

// One matched listing whose channel SKU changed, and the four ways to settle
// it. When another product already has the new SKU, moving there is the
// likely answer and leads; renaming, a new product, or keeping it as an
// alias would each need that SKU, so they wait behind it.

const COPIES: { key: SplitCopy; label: string }[] = [
	{ key: "catalog", label: "Catalog" },
	{ key: "group", label: "Group" },
	{ key: "cost", label: "Cost" },
	{ key: "suppliers", label: "Suppliers" },
	{ key: "size", label: "Weight and box" },
];

// The old SKU struck through, then the new one.
export function SkuShift({
	from,
	to,
	className,
}: {
	from: string | null;
	to: string;
	className?: string;
}) {
	return (
		<span className={cn("inline-flex min-w-0 items-center gap-1", className)}>
			<span className="truncate text-muted-foreground line-through">
				{from ?? "No SKU"}
			</span>
			<ArrowRight className="size-3 shrink-0 text-muted-foreground" />
			<span className="truncate font-medium">{to}</span>
		</span>
	);
}

type Mode = "choose" | "move" | "split";

// Key it by the listing, so another change starts with the choices.
export function SkuChangePanel({
	change,
	sending,
	onDecide,
	actions,
}: {
	change: SkuChange;
	// A decision on this change is on its way.
	sending: boolean;
	onDecide: (d: SkuDecision) => void;
	actions?: ReactNode;
}) {
	const [mode, setMode] = useState<Mode>("choose");
	const { product: p, owner, to } = change;
	const taken = owner ? `${owner.sku} has that SKU` : false;

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-center gap-3">
				<ProductImage src={p.imageUrl} className="size-12" />
				<div className="min-w-0 flex-1">
					<div className="truncate text-base font-semibold">{change.title}</div>
					<div className="mt-0.5 flex items-center gap-2 text-xs">
						<ChannelBadge
							channel={change.channel}
							salesChannel={null}
							compact
						/>
						<SkuShift from={change.from} to={to} />
						<span className="shrink-0 text-muted-foreground">
							{formatDate(change.since)}
						</span>
					</div>
				</div>
			</div>

			<Link
				to="/products/$sku"
				params={{ sku: p.sku }}
				className="flex items-center gap-3 rounded-xl border px-3 py-2 hover:bg-subtle"
			>
				<span className="w-12 shrink-0 text-xs text-muted-foreground">
					Sells
				</span>
				<ProductImage src={p.imageUrl} className="size-9" />
				<div className="min-w-0 flex-1">
					<ProductName name={p.name} variantName={p.variantName} />
					<div className="text-xs text-muted-foreground">{p.sku}</div>
				</div>
			</Link>

			{owner && (
				<div className="flex items-center gap-3 rounded-xl border border-success-border bg-success-surface px-3 py-2">
					<span className="w-12 shrink-0 text-xs text-success-text">
						Likely
					</span>
					<div className="min-w-0 flex-1">
						<ProductName name={owner.name} variantName={owner.variantName} />
						<div className="text-xs text-muted-foreground">{owner.sku}</div>
					</div>
					{owner.archived ? (
						<Tip content="Restore it first">
							<span>
								<Badge tone="warning">Archived</Badge>
							</span>
						</Tip>
					) : (
						<Button
							size="sm"
							disabled={sending}
							onClick={() => onDecide({ action: "move", sku: owner.sku })}
						>
							{sending ? (
								<Loader2 className="animate-spin" />
							) : (
								<ArrowRightLeft />
							)}
							Move there
						</Button>
					)}
				</div>
			)}

			{mode === "move" ? (
				<ProductSearch
					autoFocus
					busy={sending}
					placeholder="Sells which product? SKU or name"
					className="rounded-xl border"
					refuse={(x) => (x.id === p.id ? "Sells it now" : null)}
					onPick={(x) => onDecide({ action: "move", sku: x.sku })}
					onEscape={() => setMode("choose")}
				/>
			) : mode === "split" ? (
				<SplitForm
					change={change}
					sending={sending}
					onBack={() => setMode("choose")}
					onCreate={(name, copy) => onDecide({ action: "split", name, copy })}
				/>
			) : (
				<div className="grid gap-2 sm:grid-cols-2">
					<Choice
						icon={<PenLine />}
						disabled={taken || sending}
						onClick={() => onDecide({ action: "rename" })}
						title={`Rename to ${to}`}
						detail={`${p.sku} stays findable`}
					/>
					<Choice
						icon={<Tag />}
						disabled={taken || sending}
						onClick={() => onDecide({ action: "keep" })}
						title="Same product"
						detail={`${to} also means ${p.sku}`}
					/>
					<Choice
						icon={<PackagePlus />}
						disabled={taken || sending}
						onClick={() => setMode("split")}
						title={`New product ${to}`}
						detail={`Filled in from ${p.sku}`}
					/>
					<Choice
						icon={<ArrowRightLeft />}
						disabled={sending}
						onClick={() => setMode("move")}
						title="Another product"
					/>
				</div>
			)}
			{actions && <div className="flex justify-end gap-2">{actions}</div>}
		</div>
	);
}

function Choice({
	icon,
	title,
	detail,
	disabled,
	onClick,
}: {
	icon: ReactNode;
	title: string;
	detail?: string;
	// Why it can't be chosen, shown on hover; true while one is sending.
	disabled: string | boolean;
	onClick: () => void;
}) {
	const button = (
		<button
			type="button"
			disabled={disabled !== false}
			onClick={onClick}
			className="flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground"
		>
			{icon}
			<span className="min-w-0">
				<span className="block truncate font-medium">{title}</span>
				{detail && (
					<span className="block truncate text-xs text-muted-foreground">
						{detail}
					</span>
				)}
			</span>
		</button>
	);
	return typeof disabled === "string" ? (
		<Tip content={disabled}>
			<span className="block">{button}</span>
		</Tip>
	) : (
		button
	);
}

// A new product with the listing's new SKU, named from the listing and
// taking what's ticked from the product it sold. Its image comes from the
// listing on the next sync, and a barcode is never shared.
function SplitForm({
	change,
	sending,
	onCreate,
	onBack,
}: {
	change: SkuChange;
	sending: boolean;
	onCreate: (name: string, copy: SplitCopy[]) => void;
	onBack: () => void;
}) {
	const [name, setName] = useState(change.title);
	const [copy, setCopy] = useState<SplitCopy[]>(COPIES.map((c) => c.key));
	const ready = name.trim() !== "" && !sending;
	return (
		<form
			className="flex flex-col gap-3 rounded-xl border p-3"
			onSubmit={(e) => {
				e.preventDefault();
				if (ready) onCreate(name.trim(), copy);
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.preventDefault();
					e.stopPropagation();
					onBack();
				}
			}}
		>
			<div className="flex items-center gap-3">
				<ProductImage src={null} className="size-9" />
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<input
						// biome-ignore lint/a11y/noAutofocus: the name is what to check
						autoFocus
						value={name}
						onChange={(e) => setName(e.target.value)}
						aria-label="Name"
						className="h-8 rounded-md border bg-transparent px-2 font-medium outline-none focus:ring-2 focus:ring-ring"
					/>
					<span className="px-2 text-xs text-muted-foreground">
						{change.to}
					</span>
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="mr-1 text-xs text-muted-foreground">
					From {change.product.sku}
				</span>
				{COPIES.map((c) => {
					const on = copy.includes(c.key);
					return (
						<button
							key={c.key}
							type="button"
							aria-pressed={on}
							onClick={() =>
								setCopy((now) =>
									on ? now.filter((k) => k !== c.key) : [...now, c.key],
								)
							}
							className={cn(
								"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors",
								on
									? "border-ring bg-surface font-medium"
									: "text-muted-foreground line-through",
							)}
						>
							{on && <Check className="size-3" />}
							{c.label}
						</button>
					);
				})}
			</div>
			<div className="flex justify-end gap-2">
				<Button type="button" variant="ghost" size="sm" onClick={onBack}>
					Back
				</Button>
				<Button type="submit" size="sm" disabled={!ready}>
					{sending && <Loader2 className="animate-spin" />}
					Create
				</Button>
			</div>
		</form>
	);
}
