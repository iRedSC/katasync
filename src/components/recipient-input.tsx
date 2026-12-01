import { X } from "lucide-react";
import { useRef, useState } from "react";
import { Tip } from "#/components/ui/tooltip";
import { cn } from "#/lib/utils";
import {
	addressIn,
	MAX_CONTACTS,
	type SupplierContact,
} from "#/purchasing/contacts";

const shake = (el: HTMLElement | null) => {
	if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	el.animate(
		[0, -5, 5, -3, 3, 0].map((x) => ({ transform: `translateX(${x}px)` })),
		{ duration: 280 },
	);
};

const pulse = (el: Element | null | undefined) => {
	if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	el.animate([{ transform: "scale(1.12)" }, { transform: "scale(1)" }], {
		duration: 260,
	});
};

// Who an email goes to, as chips, like a mail app's To field. Enter, comma,
// semicolon, Tab or leaving the field turns what's typed into a chip;
// Backspace on an empty field takes the last one off; a pasted list becomes
// one chip each. Known contacts show their names.
//
// What's typed and not yet a chip is the parent's (`typed`), so sending can
// take it along instead of losing it.
export function RecipientInput({
	value,
	onChange,
	typed,
	onType,
	known,
	disabled,
	invalid,
}: {
	value: readonly SupplierContact[];
	onChange: (next: SupplierContact[]) => void;
	typed: string;
	onType: (text: string) => void;
	// Contacts to name addresses by when typed in.
	known: readonly SupplierContact[];
	disabled: boolean;
	// Set by the parent when sending was stopped by what's typed.
	invalid: boolean;
}) {
	const box = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const shown = problem ?? (invalid ? "Not an email address" : null);

	const contactFor = (email: string): SupplierContact =>
		known.find((c) => c.email.toLowerCase() === email.toLowerCase()) ?? {
			name: null,
			email,
		};

	// Adds each piece as a chip; keeps the pieces that aren't addresses typed.
	function commit(text: string) {
		const pieces = text.split(/[,;\n]+/).map((p) => p.trim());
		const next = [...value];
		const bad: string[] = [];
		let full = false;
		for (const piece of pieces) {
			if (!piece) continue;
			const email = addressIn(piece);
			if (!email) {
				bad.push(piece);
				continue;
			}
			const at = next.findIndex(
				(c) => c.email.toLowerCase() === email.toLowerCase(),
			);
			if (at >= 0) {
				pulse(box.current?.querySelectorAll("[data-chip]")[at]);
				continue;
			}
			if (next.length === MAX_CONTACTS) {
				full = true;
				bad.push(piece);
				continue;
			}
			next.push(contactFor(email));
		}
		if (next.length !== value.length) onChange(next);
		onType(bad.join(", "));
		setProblem(
			full
				? `${MAX_CONTACTS} at most`
				: bad.length
					? "Not an email address"
					: null,
		);
		if (bad.length) shake(box.current);
	}

	function remove(at: number) {
		onChange(value.filter((_, n) => n !== at));
		input.current?.focus();
	}

	return (
		<div className="flex flex-col gap-1">
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a click on the field's padding focuses its input, as in a mail app. */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the input inside takes the keys. */}
			<div
				ref={box}
				onClick={() => input.current?.focus()}
				className={cn(
					"flex min-h-9 w-full cursor-text flex-wrap items-center gap-1.5 rounded-lg border border-input bg-white px-2.5 py-1 text-sm focus-within:border-ring",
					(shown || value.length === 0) && "border-critical-border",
				)}
			>
				<span className="text-muted-foreground">To</span>
				{value.map((c, n) => (
					<Tip key={c.email} content={c.name && c.email}>
						<span
							data-chip
							className="inline-flex items-center gap-0.5 rounded-full bg-muted py-0.5 pr-0.5 pl-2 text-foreground"
						>
							{c.name ?? c.email}
							<button
								type="button"
								aria-label={`Remove ${c.email}`}
								disabled={disabled}
								onClick={(e) => {
									e.stopPropagation();
									remove(n);
								}}
								className="rounded-full p-0.5 text-muted-foreground hover:bg-black/10 hover:text-foreground"
							>
								<X className="size-3" />
							</button>
						</span>
					</Tip>
				))}
				<input
					ref={input}
					aria-label="To"
					value={typed}
					disabled={disabled}
					onChange={(e) => {
						setProblem(null);
						const text = e.target.value;
						// A separator typed or pasted in ends the address before it.
						if (/[,;\n]/.test(text)) commit(text);
						else onType(text);
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter" || (e.key === "Tab" && typed.trim())) {
							if (!typed.trim()) return;
							e.preventDefault();
							commit(typed);
						} else if (e.key === "Backspace" && typed === "" && value.length)
							remove(value.length - 1);
					}}
					onPaste={(e) => {
						const text = e.clipboardData.getData("text");
						if (!/[,;\n]/.test(text)) return;
						e.preventDefault();
						commit(typed + text);
					}}
					onBlur={() => typed.trim() && commit(typed)}
					className="h-7 min-w-40 flex-1 bg-transparent outline-none"
				/>
			</div>
			{shown && (
				<span role="alert" className="text-xs text-critical-text">
					{shown}
				</span>
			)}
		</div>
	);
}
