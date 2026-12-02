import { type } from "arktype";
import { XMLParser } from "fast-xml-parser";
import { ebayStockPage, trading } from "#/stock-push/channels/ebay";
import { MARKETPLACE_US, spApi } from "./amazon-api";
import { activeListings, type EbayItemSkus } from "./ebay";
import { type ChannelListing, cleanTitle } from "./listings";
import { shopifyQuery, userErrors } from "./shopify/client";
import { AMAZON_SKU_FIXED } from "./sku-support";
import { productsPage, shopCipher, tiktokApi } from "./tiktok";

// One listing at a time on its channel: read it as a sync would, and change
// its SKU where the channel allows. src/channels/listing-resync.ts and
// listing-sku.ts go through these; tests pass their own.

export type RemoteListing = {
	listing: ChannelListing;
	// The photo a sync would give a product without one (Shopify only).
	imageUrl: string | null;
};

// Why a channel refused, or what keeps katasync from asking it.
export class ChannelRefusal extends Error {}

export type ListingRemote = {
	// The listing as the channel shows it now, or null once it doesn't list
	// it at all.
	fetch(l: {
		externalId: string;
		externalSku: string | null;
	}): Promise<RemoteListing | null>;
	// Changes the listing's SKU on the channel. Resolves only once the channel
	// has taken it, with the external ID the listing goes by after. A channel
	// that keys listings by SKU (eBay) first awaits noteItem with the ID of
	// the item it changes, which keeps through the change, so a change whose
	// answer is lost can be found again (items).
	changeSku:
		| {
				can: true;
				change(
					l: { externalId: string; externalSku: string | null },
					sku: string,
					noteItem: (itemId: string) => Promise<void>,
				): Promise<{ externalId: string }>;
		  }
		| { can: false; why: string };
	// Each item's own SKU by the ID noteItem gave; only on a channel that
	// gives one.
	items?: () => Promise<EbayItemSkus>;
};

export type ListingRemotes = Record<
	"shopify" | "ebay" | "tiktok" | "amazon",
	ListingRemote
>;

// --- Shopify: a listing is a variant; its SKU lives on its inventory item.

const variant = type({
	productVariant: type({
		id: "string",
		sku: "string | null",
		displayName: "string",
		image: type({ url: "string" }).or("null"),
		inventoryItem: { id: "string" },
		product: {
			tags: "string[]",
			productType: "string",
			vendor: "string",
			status: "string",
			featuredMedia: type({
				preview: { image: type({ url: "string" }).or("null") },
			}).or("null"),
		},
	}).or("null"),
});

const VARIANT_QUERY = `
query Variant($id: ID!) {
	productVariant(id: $id) {
		id sku displayName image { url } inventoryItem { id }
		product { tags productType vendor status featuredMedia { preview { image { url } } } }
	}
}`;

const SKU_MUTATION = `
mutation Sku($id: ID!, $input: InventoryItemInput!) {
	inventoryItemUpdate(id: $id, input: $input) {
		inventoryItem { id sku }
		userErrors { field message }
	}
}`;

const skuResult = type({
	inventoryItemUpdate: {
		inventoryItem: type({ id: "string", sku: "string | null" }).or("null"),
		userErrors,
	},
});

async function shopifyVariant(id: string) {
	return variant.assert(await shopifyQuery(VARIANT_QUERY, { id }))
		.productVariant;
}

export const shopifyRemote: ListingRemote = {
	async fetch({ externalId }) {
		const v = await shopifyVariant(externalId);
		if (!v) return null;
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
			},
			imageUrl:
				v.image?.url ?? v.product.featuredMedia?.preview.image?.url ?? null,
		};
	},
	changeSku: {
		can: true,
		async change({ externalId }, sku) {
			const v = await shopifyVariant(externalId);
			if (!v) throw new ChannelRefusal("Shopify doesn't list it any more");
			const r = skuResult.assert(
				await shopifyQuery(SKU_MUTATION, {
					id: v.inventoryItem.id,
					input: { sku },
				}),
			).inventoryItemUpdate;
			if (r.userErrors.length > 0)
				throw new ChannelRefusal(
					`Shopify refused it: ${r.userErrors.map((e) => e.message).join("; ")}`,
				);
			if (r.inventoryItem?.sku !== sku)
				throw new ChannelRefusal(
					`Shopify kept the SKU as ${r.inventoryItem?.sku ?? "nothing"}`,
				);
			return { externalId };
		},
	},
};

// --- eBay: a listing is keyed by its SKU (or item ID when it has none), so
// a new SKU is a new key. Only a whole item's own SKU is changed: a
// variation is identified by its SKU, and one SKU on several items would
// leave them split if any refused.

const xml = new XMLParser({
	isArray: (name) => name === "Errors",
	parseTagValue: false,
});

const reviseResult = type({
	ReviseFixedPriceItemResponse: {
		Ack: "string",
		"Errors?": type({ LongMessage: "string", SeverityCode: "string" }).array(),
	},
});

const xmlText = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The ReviseFixedPriceItem call giving one item a new SKU.
export function ebaySkuRevision(itemId: string, sku: string) {
	return `<?xml version="1.0" encoding="utf-8"?>
<ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
	<Item><ItemID>${xmlText(itemId)}</ItemID><SKU>${xmlText(sku)}</SKU></Item>
</ReviseFixedPriceItemRequest>`;
}

// eBay's refusal in a ReviseFixedPriceItem answer, or null when it took it.
// Warnings don't stop a revision.
export function ebayRevisionError(body: string): string | null {
	const r = reviseResult.assert(xml.parse(body)).ReviseFixedPriceItemResponse;
	const errors = (r.Errors ?? []).filter((e) => e.SeverityCode === "Error");
	if (r.Ack !== "Failure" && errors.length === 0) return null;
	return errors.map((e) => e.LongMessage).join("; ") || "eBay refused it";
}

async function ebayPlaces() {
	const places = new Map<
		string,
		{ itemId: string; variationSku: string | null; shows: number | null }[]
	>();
	const blind = new Set<string>();
	for (let page = 1, pages = 1; page <= pages; page++)
		pages = ebayStockPage(
			await trading(
				"GetMyeBaySelling",
				`<?xml version="1.0" encoding="utf-8"?>
<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
	<ActiveList>
		<Include>true</Include>
		<Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination>
	</ActiveList>
	<OutputSelector>ActiveList.ItemArray.Item.ItemID</OutputSelector>
	<OutputSelector>ActiveList.ItemArray.Item.SKU</OutputSelector>
	<OutputSelector>ActiveList.ItemArray.Item.Variations</OutputSelector>
	<OutputSelector>ActiveList.PaginationResult</OutputSelector>
</GetMyeBaySellingRequest>`,
			),
			places,
			blind,
		);
	return { places, blind };
}

export const ebayRemote: ListingRemote = {
	// GetMyeBaySelling has no lookup by SKU, so this reads every active
	// listing, as a sync does, and keeps the one asked for.
	async fetch({ externalId }) {
		const listing = (await activeListings()).listings.find(
			(l) => l.externalId === externalId,
		);
		return listing ? { listing, imageUrl: null } : null;
	},
	items: async () => (await activeListings()).items,
	changeSku: {
		can: true,
		async change({ externalId }, sku, noteItem) {
			const { places, blind } = await ebayPlaces();
			if (blind.has(externalId))
				throw new ChannelRefusal(
					"Its eBay variations have no SKUs; change them on eBay",
				);
			if (places.has(sku))
				throw new ChannelRefusal(`Another eBay listing already uses ${sku}`);
			const items = places.get(externalId);
			if (!items) throw new ChannelRefusal("eBay doesn't list it any more");
			if (items.some((i) => i.variationSku !== null))
				throw new ChannelRefusal(
					"It's a variation, which eBay identifies by its SKU; change it on eBay",
				);
			if (items.length > 1)
				throw new ChannelRefusal(
					`It's on ${items.length} eBay items; change it on eBay so they stay together`,
				);
			await noteItem(items[0].itemId);
			const error = ebayRevisionError(
				await trading(
					"ReviseFixedPriceItem",
					ebaySkuRevision(items[0].itemId, sku),
				),
			);
			if (error) throw new ChannelRefusal(`eBay refused it: ${error}`);
			return { externalId: sku };
		},
	},
};

// --- TikTok: a listing is one SKU of a product. The API finds products,
// not SKUs, so both calls read products until the SKU turns up.

type TiktokProduct = NonNullable<
	(typeof productsPage.infer)["products"]
>[number];

async function tiktokProductOf(skuId: string): Promise<TiktokProduct | null> {
	const cipher = await shopCipher();
	let pageToken: string | undefined;
	do {
		const page = productsPage.assert(
			await tiktokApi(
				"/product/202309/products/search",
				{
					shop_cipher: cipher,
					page_size: "100",
					...(pageToken ? { page_token: pageToken } : {}),
				},
				{},
			),
		);
		const found = page.products?.find((p) =>
			p.skus.some((s) => s.id === skuId),
		);
		if (found) return found;
		pageToken = page.next_page_token || undefined;
	} while (pageToken);
	return null;
}

// The partial edit naming every SKU of the product, the asked one with its
// new seller SKU, so none is dropped whatever TikTok does with SKUs left out.
export function tiktokSkuEdit(
	product: TiktokProduct,
	skuId: string,
	sku: string,
) {
	return {
		skus: product.skus.map((s) => ({
			id: s.id,
			seller_sku: s.id === skuId ? sku : (s.seller_sku ?? ""),
		})),
	};
}

export const tiktokRemote: ListingRemote = {
	async fetch({ externalId }) {
		const p = await tiktokProductOf(externalId);
		const s = p?.skus.find((x) => x.id === externalId);
		if (!p || !s) return null;
		return {
			listing: {
				externalId: s.id,
				externalSku: s.seller_sku || null,
				title: p.title,
				fulfillment: "merchant",
				status: p.status,
			},
			imageUrl: null,
		};
	},
	changeSku: {
		can: true,
		async change({ externalId }, sku) {
			const p = await tiktokProductOf(externalId);
			if (!p) throw new ChannelRefusal("TikTok doesn't list it any more");
			await tiktokApi(
				`/product/202309/products/${encodeURIComponent(p.id)}/partial_edit`,
				{ shop_cipher: await shopCipher() },
				tiktokSkuEdit(p, externalId, sku),
			);
			return { externalId };
		},
	},
};

// --- Amazon: a listing is its seller SKU, read through the Listings Items
// API (needs AMAZON_SELLER_ID). Its status is put as the listings report
// words it, so a sync and a re-sync agree.

const amazonItem = type({
	sku: "string",
	"summaries?": type({
		marketplaceId: "string",
		"itemName?": "string",
		"status?": "string[]",
	}).array(),
	"fulfillmentAvailability?": type({
		fulfillmentChannelCode: "string",
	}).array(),
});

export function amazonListingOf(item: typeof amazonItem.infer): ChannelListing {
	const summary = item.summaries?.find(
		(s) => s.marketplaceId === MARKETPLACE_US,
	);
	return {
		externalId: item.sku,
		externalSku: item.sku,
		title: summary?.itemName?.trim() ?? "",
		fulfillment: item.fulfillmentAvailability?.some((f) =>
			f.fulfillmentChannelCode.startsWith("AMAZON"),
		)
			? "fba"
			: "merchant",
		status: summary?.status?.includes("BUYABLE") ? "Active" : "Inactive",
	};
}

export const amazonRemote: ListingRemote = {
	async fetch({ externalId }) {
		const seller = process.env.AMAZON_SELLER_ID;
		if (!seller)
			throw new Error(
				"Set AMAZON_SELLER_ID to the merchant token to read one Amazon listing",
			);
		let body: unknown;
		try {
			body = await spApi(
				`/listings/2021-08-01/items/${encodeURIComponent(seller)}/${encodeURIComponent(externalId)}?marketplaceIds=${MARKETPLACE_US}&includedData=summaries,fulfillmentAvailability`,
			);
		} catch (error) {
			// spApi words every failure "Amazon answered <status>: ...".
			if (
				error instanceof Error &&
				error.message.startsWith("Amazon answered 404")
			)
				return null;
			throw error;
		}
		return {
			listing: amazonListingOf(amazonItem.assert(body)),
			imageUrl: null,
		};
	},
	changeSku: {
		can: false,
		why: AMAZON_SKU_FIXED,
	},
};

export const listingRemotes: ListingRemotes = {
	shopify: shopifyRemote,
	ebay: ebayRemote,
	tiktok: tiktokRemote,
	amazon: amazonRemote,
};
