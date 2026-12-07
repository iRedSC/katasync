import { vi } from "vitest";
import {
	ChannelRefusal,
	type ListingRemote,
	type ListingRemotes,
	type RemoteListing,
} from "./listing-remote";
import type { ChannelHold } from "./listing-sku-push";

// Channels in memory, for tests: each holds its listings by external ID, and
// changing a SKU changes it there. eBay keys a listing by its SKU, as the
// real one does, and keeps an item ID through the change. Nothing here
// reaches a real channel.

export type FakeChannel = Map<string, RemoteListing>;

export function fakeRemotes() {
	const channels = {
		shopify: new Map() as FakeChannel,
		ebay: new Map() as FakeChannel,
		tiktok: new Map() as FakeChannel,
		amazon: new Map() as FakeChannel,
	};
	// What the next SKU change does instead of succeeding, or (lost) after
	// succeeding, as an answer lost on the way back.
	const fail: { next: Error | null; lost: Error | null } = {
		next: null,
		lost: null,
	};
	// eBay's item IDs: each item's current key. An item not yet here is
	// named for the key it was first seen under.
	const ebayItems = new Map<string, string>();
	const itemOf = (key: string) =>
		[...ebayItems].find(([, k]) => k === key)?.[0] ?? `item:${key}`;

	const remote = (
		channel: keyof typeof channels,
		keyedBySku: boolean,
	): ListingRemote => ({
		fetch: vi.fn(
			async ({ externalId }) => channels[channel].get(externalId) ?? null,
		),
		changeSku: {
			can: true,
			change: vi.fn(
				async (
					{ externalId },
					sku: string,
					noteItem: (itemId: string) => Promise<void>,
				) => {
					const error = fail.next;
					fail.next = null;
					if (error) throw error;
					const shown = channels[channel].get(externalId);
					if (!shown) throw new ChannelRefusal("Not listed");
					const key = keyedBySku ? sku : externalId;
					if (keyedBySku) {
						const item = itemOf(externalId);
						await noteItem(item);
						ebayItems.set(item, key);
					}
					channels[channel].delete(externalId);
					channels[channel].set(key, {
						...shown,
						listing: { ...shown.listing, externalId: key, externalSku: sku },
					});
					const lost = fail.lost;
					fail.lost = null;
					if (lost) throw lost;
					return { externalId: key };
				},
			),
		},
		...(keyedBySku && {
			items: async () =>
				new Map(
					[...channels[channel]].map(([key, r]) => [
						itemOf(key),
						r.listing.externalSku,
					]),
				),
		}),
	});

	const remotes: ListingRemotes = {
		shopify: remote("shopify", false),
		ebay: remote("ebay", true),
		tiktok: remote("tiktok", false),
		amazon: {
			...remote("amazon", false),
			changeSku: { can: false, why: "Fixed" },
		},
	};
	return { channels, remotes, fail };
}

// No lock: tests run one thing at a time.
export const noHold: ChannelHold = (_channel, work) => work();
// A sync holding the channel the whole time.
export const busy: ChannelHold = async () => null;
