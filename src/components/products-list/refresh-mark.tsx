import { Check, Minus, X } from "lucide-react";
import {
	describeChanges,
	FIELD_LABEL,
	useRefreshResult,
} from "#/components/product-page/refresh";
import { Tip } from "#/components/ui/tooltip";
import { cn } from "#/lib/utils";

// What refreshing from its listing just did to this row: green with the
// fields it changed, grey when nothing did, red when it couldn't, each
// saying the rest on hover. Nothing until it's refreshed here.
export function RefreshMark({ productId }: { productId: number }) {
	const r = useRefreshResult(productId);
	if (!r) return null;
	const chip =
		"inline-flex items-center gap-0.5 rounded px-1 animate-in fade-in zoom-in-95 [&_svg]:size-3";
	if (r.outcome === "changed")
		return (
			<Tip
				content={
					<span className="whitespace-pre-line">{describeChanges(r)}</span>
				}
			>
				<span className={cn(chip, "bg-success-surface text-success-text")}>
					<Check />
					{r.changes.map((c) => FIELD_LABEL[c.field]).join(", ")}
				</span>
			</Tip>
		);
	if (r.outcome === "unchanged")
		return (
			<Tip content={`Already matches ${r.store}`}>
				<span className={cn(chip, "text-muted-foreground")}>
					<Minus />
					Same
				</span>
			</Tip>
		);
	return (
		<Tip content={r.reason}>
			<span className={cn(chip, "bg-critical-surface text-critical-text")}>
				<X />
				Not refreshed
			</span>
		</Tip>
	);
}
