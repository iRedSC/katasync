// Where to see a listing in its channel's seller tools, as a search for its
// SKU (or title), since katasync doesn't keep each channel's page ID. eBay
// listings without a SKU are keyed by item ID, which has a page of its own.
// Null for Shopify when SHOPIFY_STORE_DOMAIN isn't set. Server only.
export function sellerListingUrl(l: {
	channel: string;
	externalId: string;
	externalSku: string | null;
	title: string;
}): string | null {
	const find = encodeURIComponent(l.externalSku?.trim() || l.title);
	switch (l.channel) {
		case "shopify": {
			const handle = process.env.SHOPIFY_STORE_DOMAIN?.replace(
				".myshopify.com",
				"",
			);
			return handle
				? `https://admin.shopify.com/store/${handle}/products?query=${find}`
				: null;
		}
		case "ebay":
			return l.externalSku
				? `https://www.ebay.com/sh/lst/active?keyword=${find}`
				: `https://www.ebay.com/itm/${encodeURIComponent(l.externalId)}`;
		case "amazon":
			return `https://sellercentral.amazon.com/myinventory/inventory?searchField=all&searchTerm=${find}`;
		case "tiktok":
			return `https://seller-us.tiktok.com/product/manage?keyword=${find}`;
		default:
			return null;
	}
}
