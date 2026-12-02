// Whether katasync can change a listing's SKU on its channel, and why not
// when it can't. Plain data, so the app can show it on a disabled action
// before anyone tries. src/channels/listing-sku.ts enforces the same.

type Listing = { channel: string; goneAt: Date | string | null };

export const AMAZON_SKU_FIXED =
	"Amazon SKUs can't change; list the new SKU as a new offer and end this one";

const NEVER: Record<string, string> = { amazon: AMAZON_SKU_FIXED };

export function skuChangeBlocked(l: Listing): string | null {
	if (NEVER[l.channel]) return NEVER[l.channel];
	if (!["shopify", "ebay", "tiktok"].includes(l.channel))
		return `katasync can't change SKUs on ${l.channel}`;
	if (l.goneAt) return "It's gone from the channel";
	return null;
}
