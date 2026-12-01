import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import { eq } from "drizzle-orm";
import { type Db, getDb } from "#/db/client";
import { purchaseOrders } from "#/db/schema";

import {
	greetingFor,
	recipientsFrom,
	type SupplierContact,
} from "#/purchasing/contacts";
import { sendEmail } from "#/purchasing/email";
import { renderTemplate, templateFor } from "#/purchasing/email-templates";
import { documentFor, loadOrder } from "#/purchasing/load";
import {
	cancelOrder,
	closeOrder,
	deleteDraft,
	markSent,
	orderAgain,
	poName,
	resend,
	restoreDraft,
	restoreOrder,
	sentDay,
} from "#/purchasing/orders";
import { contactsFromRecipients } from "#/purchasing/suppliers";
import { discount } from "./discount-input";

// Recipients saved as a supplier's contacts, and what it had, for undo.
export type SavedContacts = { supplierId: number; was: SupplierContact[] };

import { id } from "./id-input";

// The PO email as it would go, for staff to read and edit before sending.
export const previewPurchaseOrderEmail = createServerFn({ method: "GET" })
	.validator(id)
	.handler(async ({ data }) => {
		const db = getDb();
		const po = await loadOrder(db, data.id);
		const template = await templateFor(db, "purchase_order");
		const lines = po.lines.length;
		return {
			to: po.supplier.contacts,
			supplier: po.supplier.name,
			...renderTemplate<"purchase_order">(template, {
				greeting: greetingFor(po.supplier.contacts),
				po: String(data.id),
				supplier: po.supplier.name,
				from: po.location.shipFromName ?? po.location.name,
				items: `${lines} ${lines === 1 ? "item" : "items"}`,
			}),
			attachments: [`${poName(data.id).replace(" ", "-")}.pdf`],
		};
	});

// Emails the PO to the supplier, worded as previewed and edited, and puts it
// on order. A PO already on order is emailed again instead. With `email: false` it's only marked sent, for orders placed by
// phone or on the supplier's website, on `sentOn` when it went out before
// today.
export const sendPurchaseOrder = createServerFn({ method: "POST" })
	.validator(
		type({
			id: "number.integer > 0",
			email: "false",
			// YYYY-MM-DD, which sentDay checks.
			"sentOn?": "string",
		}).or({
			id: "number.integer > 0",
			email: {
				to: "string[]",
				// Also make them the supplier's contacts, once it's gone.
				saveContacts: "boolean",
				subject: "/\\S/",
				text: "/\\S/",
			},
		}),
	)
	.handler(async ({ data }) => {
		const db = getDb();
		if (data.email === false) {
			// The same day as mark_po_sent takes: not ahead, not before the PO.
			const now = data.sentOn
				? await sentDay(db, data.id, data.sentOn)
				: undefined;
			await markSent(db, { purchaseOrderId: data.id, sentTo: null, now });
			return { sentTo: null, saved: null };
		}
		const { email } = data;
		// Built inside the send, with the PO locked, so the PDF matches
		// exactly what's saved as sent.
		let saved: SavedContacts | null = null;
		const deliver = async (tx: Db) => {
			const { po, pdf, filename } = await documentFor(tx, data.id);
			// Whoever was chosen in the composer, starting from the contacts.
			const to = recipientsFrom(email.to);
			await sendEmail({
				purchaseOrderId: data.id,
				to,
				subject: email.subject,
				text: email.text,
				attachments: [{ filename, content: pdf }],
			});
			if (email.saveContacts)
				saved = {
					supplierId: po.supplier.id,
					was: await contactsFromRecipients(tx, po.supplier.id, to),
				};
			return to;
		};
		// One already on order goes again as it was sent, say to a corrected
		// address; each locks the statuses it takes, so a race only errors.
		const [row] = await db
			.select({ status: purchaseOrders.status })
			.from(purchaseOrders)
			.where(eq(purchaseOrders.id, data.id));
		const sentTo =
			row?.status === "sent"
				? await resend(db, { purchaseOrderId: data.id, deliver })
				: await markSent(db, { purchaseOrderId: data.id, deliver });
		return { sentTo, saved };
	});

export const closePurchaseOrder = createServerFn({ method: "POST" })
	.validator(id)
	.handler(async ({ data }) => closeOrder(getDb(), data.id));

export const cancelPurchaseOrder = createServerFn({ method: "POST" })
	.validator(id)
	.handler(async ({ data }) => cancelOrder(getDb(), data.id));

// Undoes cancelPurchaseOrder: back on order.
export const restorePurchaseOrder = createServerFn({ method: "POST" })
	.validator(id)
	.handler(async ({ data }) => restoreOrder(getDb(), data.id));

// Returns what was deleted, for restoreDraftPurchaseOrder.
export const deleteDraftPurchaseOrder = createServerFn({ method: "POST" })
	.validator(id)
	.handler(async ({ data }) => deleteDraft(getDb(), data.id));

const positive = "number.integer > 0";

// Undoes deleteDraftPurchaseOrder with what it returned.
export const restoreDraftPurchaseOrder = createServerFn({ method: "POST" })
	.validator(
		type({
			id: positive,
			supplierId: positive,
			locationId: positive,
			notes: "string | null",
			coverDays: "number.integer | null",
			includePricier: "boolean",
			createdAt: "Date",
			lines: type({
				productId: positive,
				unit: "string",
				packSize: positive,
				supplierCount: positive,
				minimumQuantity: positive,
				quantity: "number.integer >= 0",
				unitCost: "number >= 0 | null",
				locked: "boolean",
				addedAt: "Date",
				discounts: discount.array(),
			}).array(),
			charges: type({
				kind: "'freight' | 'duty' | 'fee' | 'credit'",
				amount: "number",
				createdAt: "Date",
			}).array(),
			excludedCatalogIds: type(positive).array(),
			skippedParts: type({
				setProductId: positive,
				partProductId: positive,
			}).array(),
		}),
	)
	.handler(async ({ data }) => restoreDraft(getDb(), data));

// A finished PO's products onto its supplier's draft again.
export const orderPurchaseOrderAgain = createServerFn({ method: "POST" })
	.validator(id)
	.handler(async ({ data }) => orderAgain(getDb(), data.id));
