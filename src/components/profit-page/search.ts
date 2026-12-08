import { type Chip, defineSearch } from "#/lib/facet-search";
import { channelName } from "#/lib/format";
import type { Item } from "./item";
import { isThin } from "./verdict";

// What an item can be flagged for, each a word to filter on.
const FLAGS = [
	["lost money", (i) => i.profit < 0, "Made less than nothing"],
	["thin", isThin, "Thin margin"],
	["no cost", (i) => !i.costKnown, "Its product has no cost yet"],
	["not final", (i) => !i.complete, "Fees or labels still to come"],
	["rebilled", (i) => i.postageAdjusted, "A carrier adjusted the postage"],
] as const satisfies readonly (readonly [
	string,
	(i: Item) => boolean,
	string,
])[];
// A flag's word, so a chip made in code can only name a real one.
export type Flag = (typeof FLAGS)[number][0];
export const hasFlag = (i: Item, flag: Flag) =>
	FLAGS.some(([word, test]) => word === flag && test(i));

// The profit list's search. ~ is the period sold, which the page loads by
// rather than filtering what's loaded.
export const profitSearch = defineSearch<Item, "sold" | "channel" | "flag">({
	fields: {
		sold: {
			kind: "period",
			sigil: "~",
			label: "sold",
			menu: "Sold",
			words: ["sold", "date", "when", "time"],
			at: null,
		},
		flag: {
			kind: "values",
			sigil: "%",
			label: "flag",
			menu: "Flag",
			words: ["flag", "flagged", "status"],
			of: (i) =>
				FLAGS.filter(([, test]) => test(i)).map(([word]): string => word),
			known: FLAGS.map(([word]): string => word),
			details: new Map<string, string>(
				FLAGS.map(([word, , detail]) => [word, detail]),
			),
			closed: true,
		},
		channel: {
			kind: "values",
			sigil: "$",
			label: "sold on",
			menu: "Marketplace",
			words: ["marketplace", "channel"],
			of: (i) => channelName(i.soldOn),
		},
	},
	text: (i) => [i.sku, i.name, i.variantName, i.orderName],
});

export type ProfitChip = Chip<"sold" | "channel" | "flag">;
