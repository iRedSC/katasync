import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import {
	listingDisagreements,
	reviewListingChecks,
} from "#/channels/listing-checks";
import {
	deleteListings,
	relinkListings,
	unlinkListings,
} from "#/channels/listing-edits";
import { resyncListing } from "#/channels/listing-resync";
import { pushListingSku } from "#/channels/listing-sku-push";
import { sellerListingUrl } from "#/channels/listing-urls";
import { getDb } from "#/db/client";

// Fixing a listing already matched, from its product's page. The same core
// functions as Claude's tools (src/channels/listing-edits.ts), one listing at
// a time.

const listing = { listingId: "number.integer > 0" } as const;

// Says what the listing sells now: a product its SKU names, a new product
// the next sync makes, or nothing until someone matches it.
export const unlinkListing = createServerFn({ method: "POST" })
	.validator(type(listing))
	.handler(async ({ data }) => {
		const { listings, problems } = await unlinkListings(getDb(), [
			data.listingId,
		]);
		return { now: listings[0].now, problems };
	});

export const relinkListing = createServerFn({ method: "POST" })
	.validator(type({ ...listing, sku: "string > 0" }))
	.handler(async ({ data }) => {
		const [moved] = await relinkListings(getDb(), [data.listingId], data.sku);
		return moved;
	});

// Only one gone from its channel that never sold; anything else is refused,
// saying why.
export const deleteListing = createServerFn({ method: "POST" })
	.validator(type(listing))
	.handler(async ({ data }) => {
		await deleteListings(getDb(), [data.listingId]);
	});

// Changes the listing's SKU on its channel, then here once the channel took
// it. Says which listing carries it now: a new one on eBay.
export const pushSku = createServerFn({ method: "POST" })
	.validator(type({ ...listing, sku: "string > 0" }))
	.handler(async ({ data }) =>
		pushListingSku(getDb(), data.listingId, data.sku),
	);

// Reads the listing from its channel now, as a sync would, or (replace)
// imports it fresh. Says what changed.
export const resync = createServerFn({ method: "POST" })
	.validator(type({ ...listing, replace: "boolean" }))
	.handler(async ({ data }) =>
		resyncListing(getDb(), data.listingId, { replace: data.replace }),
	);

// Says a flag on the listing is right, or (right false) takes that back.
export const markListingRight = createServerFn({ method: "POST" })
	.validator(type({ ...listing, check: "'sku' | 'title'", right: "boolean" }))
	.handler(async ({ data }) => {
		await reviewListingChecks(
			getDb(),
			[{ listingId: data.listingId, check: data.check }],
			data.right,
		);
	});

// Matched listings that look like they sell something else.
export const listDisagreements = createServerFn({ method: "GET" }).handler(
	async () =>
		(await listingDisagreements(getDb())).map((f) => ({
			...f,
			sellerUrl: sellerListingUrl(f),
		})),
);
