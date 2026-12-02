import { type } from "arktype";
import { type ChannelListing, cleanTitle } from "#/channels/listings";

// A Shopify variant as a listing, the same for a full pass of the store
// (src/channels/shopify.ts) and a read of one (src/channels/listing-remote.ts),
// so a re-sync records exactly what a sync would.

// The fields to ask for on a ProductVariant.
export const VARIANT_FIELDS = `id sku displayName title barcode image { url }
product { tags productType vendor status featuredMedia { preview { image { url } } } }`;

export const shopifyVariant = type({
	id: "string",
	sku: "string | null",
	displayName: "string",
	title: "string",
	barcode: "string | null",
	image: type({ url: "string" }).or("null"),
	product: {
		tags: "string[]",
		productType: "string",
		vendor: "string",
		status: "string",
		featuredMedia: type({
			preview: { image: type({ url: "string" }).or("null") },
		}).or("null"),
	},
});

// The listing, and the photo a sync gives a product without one: the
// variant's own, else its product's main one.
export function variantListing(v: typeof shopifyVariant.infer): {
	listing: ChannelListing;
	imageUrl: string | null;
} {
	const imageUrl =
		v.image?.url ?? v.product.featuredMedia?.preview.image?.url ?? null;
	return {
		listing: {
			externalId: v.id,
			externalSku: v.sku || null,
			title: cleanTitle(v.displayName),
			fulfillment: "merchant",
			tags: v.product.tags,
			productType: v.product.productType || null,
			vendor: v.product.vendor || null,
			status: v.product.status,
			details: {
				imageUrl,
				barcode: v.barcode,
				// A product without variants has one called "Default Title".
				variantTitle: v.title === "Default Title" ? null : v.title,
			},
		},
		imageUrl,
	};
}
