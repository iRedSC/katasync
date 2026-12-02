import { ImagePlus, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ProductImage } from "#/components/product";
import { shake } from "#/components/shake";
import { Button } from "#/components/ui/button";
import { Tip } from "#/components/ui/tooltip";
import { shrinkPhoto } from "#/lib/photo";
import { cn } from "#/lib/utils";
import type { ProductDetail } from "#/server/catalog";
import { editProduct } from "./details-card";
import { refreshFromListing } from "./refresh";

type Product = ProductDetail["product"];

// Product photos show at most a few hundred px wide.
const LONGEST = 1200;

async function upload(file: Blob) {
	const photo = await shrinkPhoto(file, LONGEST);
	const res = await fetch("/api/product-photos", {
		method: "POST",
		headers: { "Content-Type": photo.type || "image/jpeg" },
		body: photo,
	}).catch(() => null);
	const body = (await res?.json().catch(() => null)) as {
		imageUrl?: string;
		error?: string;
	} | null;
	if (!res?.ok || !body?.imageUrl)
		throw new Error(body?.error ?? "Couldn't upload that photo");
	return body.imageUrl;
}

const isAddress = (text: string) => /^https?:\/\/\S+$/i.test(text.trim());

// The product's photo. Click to pick one, drop one on it, or paste an image
// or its address anywhere on the page; the old one comes back with Undo. A
// photo set here is kept from syncs.
export function ProductPhoto({ p }: { p: Product }) {
	const input = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const [over, setOver] = useState(false);

	async function take(file: File | undefined) {
		if (!file?.type.startsWith("image/")) return;
		setBusy(true);
		try {
			await editProduct(p, { imageUrl: await upload(file) }, "Photo");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}

	// A pasted image or image address anywhere on the page, outside a field,
	// becomes the photo.
	const latest = useRef({ take, p });
	latest.current = { take, p };
	useEffect(() => {
		const paste = (e: ClipboardEvent) => {
			const t = e.target;
			if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement)
				return;
			const file = [...(e.clipboardData?.files ?? [])].find((f) =>
				f.type.startsWith("image/"),
			);
			const text = e.clipboardData?.getData("text/plain") ?? "";
			if (file) {
				e.preventDefault();
				latest.current.take(file);
			} else if (isAddress(text)) {
				e.preventDefault();
				editProduct(latest.current.p, { imageUrl: text.trim() }, "Photo");
			}
		};
		window.addEventListener("paste", paste);
		return () => window.removeEventListener("paste", paste);
	}, []);

	return (
		<div className="group relative w-fit shrink-0">
			<Tip content="Click, drop, or paste a photo or its address">
				<button
					type="button"
					aria-label={p.imageUrl ? "Change photo" : "Add a photo"}
					disabled={busy}
					onClick={() => input.current?.click()}
					onDragOver={(e) => {
						e.preventDefault();
						setOver(true);
					}}
					onDragLeave={() => setOver(false)}
					onDrop={(e) => {
						e.preventDefault();
						setOver(false);
						take(e.dataTransfer.files[0]);
					}}
					className={cn(
						"relative block rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring",
						over && "ring-2 ring-primary ring-offset-2",
					)}
				>
					<ProductImage src={p.imageUrl} className="size-24" />
					<span
						className={cn(
							"absolute inset-0 flex items-center justify-center rounded-lg bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100",
							(busy || over) && "opacity-100",
						)}
					>
						{busy ? (
							<Loader2 className="size-5 animate-spin" />
						) : (
							<ImagePlus className="size-5" />
						)}
					</span>
				</button>
			</Tip>
			{p.imageUrl !== null && !busy && (
				<button
					type="button"
					aria-label="Remove photo"
					onClick={() => editProduct(p, { imageUrl: null }, "Photo")}
					className="absolute -top-1.5 -right-1.5 rounded-full bg-card p-1 text-muted-foreground opacity-0 shadow-card transition-opacity group-hover:opacity-100 hover:text-critical-text focus-visible:opacity-100"
				>
					<Trash2 className="size-3.5" />
				</button>
			)}
			<input
				ref={input}
				type="file"
				accept="image/*"
				hidden
				onChange={(e) => {
					take(e.target.files?.[0]);
					e.target.value = "";
				}}
			/>
		</div>
	);
}

// Takes the name, photo, barcode, and variant name from the product's
// listing on the primary store, over any set by hand. What changed shows on
// the page and in the toast, with Undo; a refusal shakes and says why.
export function RefreshButton({ p }: { p: Product }) {
	const ref = useRef<HTMLButtonElement>(null);
	const [busy, setBusy] = useState(false);
	return (
		<Tip content="Name, photo, barcode, and variant from its primary-store listing">
			<Button
				ref={ref}
				variant="outline"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					try {
						const [r] = (await refreshFromListing([p])) ?? [];
						if (r?.outcome === "refused") shake(ref.current);
					} finally {
						setBusy(false);
					}
				}}
			>
				<RefreshCw className={cn(busy && "animate-spin")} />
				Refresh from listing
			</Button>
		</Tip>
	);
}
