import { Check, Minus, X } from "lucide-react";
import { useRefreshResult } from "#/components/product-page/refresh";
import {
	describeRefresh,
	FIELD_LABEL,
	refreshLook,
} from "#/components/product-page/refresh-look";
import { Tip } from "#/components/ui/tooltip";
import { cn } from "#/lib/utils";

// What refreshing from its listing just did to this row: green with the
// fields it changed, amber when it left some out (struck through), grey
// when nothing did, red when it couldn't, each saying the rest on hover.
// Nothing until it's refreshed here.
export function RefreshMark({ productId }: { productId: number }) {
	const r = useRefreshResult(productId);
	if (!r) return null;
	const chip =
		"inline-flex items-center gap-0.5 rounded px-1 animate-in fade-in zoom-in-95 [&_svg]:size-3";
	if (r.outcome === "refused")
		return (
			<Tip content={r.reason}>
				<span className={cn(chip, "bg-critical-surface text-critical-text")}>
					<X />
					Not refreshed
				</span>
			</Tip>
		);
	const look = refreshLook(r);
	if (look === "same")
		return (
			<Tip content={`Already matches ${r.store}`}>
				<span className={cn(chip, "text-muted-foreground")}>
					<Minus />
					Same
				</span>
			</Tip>
		);
	const taken = r.outcome === "changed" ? r.changes : [];
	return (
		<Tip
			content={
				<span className="whitespace-pre-line">{describeRefresh(r)}</span>
			}
		>
			<span
				className={cn(
					chip,
					look === "done"
						? "bg-success-surface text-success-text"
						: "bg-warning-surface text-warning-text",
				)}
			>
				{taken.length > 0 ? <Check /> : <Minus />}
				{taken.map((c) => FIELD_LABEL[c.field]).join(", ")}
				{r.skipped.map((s) => (
					<s key={s.field} className="opacity-70">
						{FIELD_LABEL[s.field]}
					</s>
				))}
			</span>
		</Tip>
	);
}
