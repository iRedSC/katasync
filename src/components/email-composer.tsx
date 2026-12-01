import { Link } from "@tanstack/react-router";
import { Mail, Paperclip } from "lucide-react";
import { type ComponentProps, useRef, useState } from "react";
import { toast } from "sonner";
import { RecipientInput } from "#/components/recipient-input";
import { Button } from "#/components/ui/button";
import { DialogFooter } from "#/components/ui/dialog";
import { optimism } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import { cn } from "#/lib/utils";
import {
	addressIn,
	type Recipients,
	type SupplierContact,
} from "#/purchasing/contacts";
import { restoreSupplierContacts } from "#/server/purchasing";

export type EmailPreview = {
	// Who it goes to unless changed here, all in To: the supplier's contacts.
	to: readonly SupplierContact[];
	// The supplier, whose contacts the recipients can be saved as.
	supplier: string;
	subject: string;
	text: string;
	attachments: string[];
};

export type EmailEdit = {
	to: Recipients;
	// Make the recipients the supplier's contacts once it's gone.
	saveContacts: boolean;
	subject: string;
	text: string;
};

type Draft = { to: readonly SupplierContact[]; subject: string; text: string };

const sameTo = (a: readonly SupplierContact[], b: readonly SupplierContact[]) =>
	a.length === b.length && a.every((c, n) => c.email === b[n].email);

const field =
	"w-full rounded-lg border border-input bg-white px-2.5 outline-none focus:border-ring";

// Keeps a dialog open over edits that would be lost: a click outside shakes
// it and says why instead. Cancel and Esc still close it.
export function useCloseGuard() {
	const [dirty, setDirty] = useState(false);
	const [blocked, setBlocked] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const contentProps: Pick<ComponentProps<"div">, "ref"> & {
		onInteractOutside: (e: Event) => void;
	} = {
		ref,
		onInteractOutside: (e) => {
			if (!dirty) return;
			e.preventDefault();
			setBlocked(true);
			if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
				ref.current?.animate(
					[0, -6, 6, -4, 4, 0].map((x) => ({
						transform: `translateX(${x}px)`,
					})),
					{ duration: 300 },
				);
		},
	};
	return {
		blocked,
		contentProps,
		setDirty: (d: boolean) => {
			setDirty(d);
			if (!d) setBlocked(false);
		},
	};
}

// The email as it will go, from its template, for a last read and edit.
// Edits change this email only; the template is in Settings. Settings would
// unmount these edits, so the link to it is out of reach until they're sent
// or discarded.
export function EmailComposer({
	preview,
	sending,
	blocked,
	onDirty,
	onSend,
	onCancel,
	cancelLabel = "Cancel",
}: {
	preview: EmailPreview;
	sending: boolean;
	blocked: boolean;
	onDirty: (dirty: boolean) => void;
	onSend: (edit: EmailEdit) => void;
	onCancel: () => void;
	cancelLabel?: string;
}) {
	const [draft, setDraft] = useState<Draft>({
		to: preview.to,
		subject: preview.subject,
		text: preview.text,
	});
	const { to, subject, text } = draft;
	// Typed into To and not yet a chip; sending takes it along.
	const [typed, setTyped] = useState("");
	const [typedInvalid, setTypedInvalid] = useState(false);
	// Changed recipients are usually a fix, so they're kept by default; the
	// toast after sending can undo it.
	const [saveContacts, setSaveContacts] = useState(true);
	const emptySubject = !subject.trim();
	const emptyText = !text.trim();
	const edited = (d: Draft) =>
		!sameTo(d.to, preview.to) ||
		d.subject !== preview.subject ||
		d.text !== preview.text;
	const dirty = edited(draft) || typed.trim() !== "";
	const change = (next: Partial<Draft>) => {
		const d = { ...draft, ...next };
		setDraft(d);
		onDirty(edited(d));
	};
	const pending = typed.trim() ? addressIn(typed) : null;
	const nobody = to.length === 0 && !typed.trim();
	const pendingNew =
		pending !== null &&
		!to.some((c) => c.email.toLowerCase() === pending.toLowerCase());
	const changedTo = !nobody && (pendingNew || !sameTo(to, preview.to));

	function send() {
		if (typed.trim() && !pending) {
			setTypedInvalid(true);
			return;
		}
		const emails = to.map((c) => c.email);
		if (
			pending &&
			!emails.some((e) => e.toLowerCase() === pending.toLowerCase())
		)
			emails.push(pending);
		const [first, ...rest] = emails;
		if (first === undefined) return;
		onSend({
			to: [first, ...rest],
			saveContacts: changedTo && saveContacts,
			subject,
			text,
		});
	}
	return (
		<>
			<div className="flex flex-col gap-3">
				<RecipientInput
					value={to}
					onChange={(next) => change({ to: next })}
					typed={typed}
					onType={(t) => {
						setTyped(t);
						setTypedInvalid(false);
						onDirty(edited(draft) || t.trim() !== "");
					}}
					known={preview.to}
					disabled={sending}
					invalid={typedInvalid}
				/>
				{changedTo && (
					<label className="-mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
						<input
							type="checkbox"
							checked={saveContacts}
							disabled={sending}
							onChange={(e) => setSaveContacts(e.target.checked)}
						/>
						Save as {preview.supplier}'s contacts
					</label>
				)}
				<input
					aria-label="Subject"
					value={subject}
					disabled={sending}
					onChange={(e) => change({ subject: e.target.value })}
					className={cn(
						field,
						"h-9 font-medium",
						emptySubject && "border-critical-border",
					)}
				/>
				<textarea
					aria-label="Message"
					value={text}
					disabled={sending}
					rows={14}
					onChange={(e) => change({ text: e.target.value })}
					className={cn(
						field,
						"resize-y py-2 text-sm leading-relaxed",
						emptyText && "border-critical-border",
					)}
				/>
				{preview.attachments.length > 0 && (
					<div className="flex flex-wrap gap-1.5">
						{preview.attachments.map((name) => (
							<span
								key={name}
								className="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground"
							>
								<Paperclip className="size-3" />
								{name}
							</span>
						))}
					</div>
				)}
			</div>
			<DialogFooter className="items-center gap-2">
				{dirty ? (
					<span
						role="alert"
						className={cn(
							"text-sm text-warning-text sm:mr-auto",
							blocked && "font-medium",
						)}
					>
						Unsaved edits. Send, or {cancelLabel} to discard.
					</span>
				) : (
					<Link
						to="/settings"
						hash="email-templates"
						className="text-sm text-link hover:underline sm:mr-auto"
					>
						Edit template
					</Link>
				)}
				<Button variant="outline" disabled={sending} onClick={onCancel}>
					{cancelLabel}
				</Button>
				<Button
					disabled={sending || nobody || emptySubject || emptyText}
					onClick={send}
				>
					<Mail />
					{sending ? "Sending…" : "Send"}
				</Button>
			</DialogFooter>
		</>
	);
}

// Says an email went, with Undo for its recipients saved as the supplier's
// contacts when they were.
export function announceSent(
	message: string,
	saved: { supplierId: number; was: SupplierContact[] } | null,
	supplier: string,
) {
	if (!saved) {
		toast.success(message);
		return;
	}
	offerUndo(`${message}, now ${supplier}'s contacts`, {
		tone: "success",
		undo: async () => {
			const r = await optimism.change({
				send: () =>
					restoreSupplierContacts({
						data: { id: saved.supplierId, contacts: saved.was },
					}),
			});
			return r && `${supplier}'s contacts are back as they were`;
		},
	});
}
