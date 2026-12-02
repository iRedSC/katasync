import { describe, expect, it } from "vitest";
import { guessMapping, money, readSheet, rowsOf } from "./columns";

describe("price list columns", () => {
	it("reads a pasted spreadsheet and guesses its columns", () => {
		const sheet = readSheet(
			"Item No.\tDescription\tDealer Price\tMSRP\tPack\nB700-V1\tNyCor adapter\t$1,204.50\t1,999.00\t1\n\nH9200\tCable\t12\t\t6\n\t(discontinued)\t\t\t",
		);
		if (!sheet) throw new Error("no sheet");
		const m = guessMapping(sheet.headers);
		expect(m).toEqual({
			supplierSku: 0,
			description: 1,
			cost: 2,
			msrp: 3,
			packSize: 4,
			unit: null,
			sku: null,
		});
		expect(rowsOf(sheet, m)).toEqual([
			{
				supplierSku: "B700-V1",
				description: "NyCor adapter",
				cost: 1204.5,
				msrp: 1999,
				packSize: 1,
				unit: null,
				sku: null,
			},
			{
				supplierSku: "H9200",
				description: "Cable",
				cost: 12,
				msrp: null,
				packSize: 6,
				unit: null,
				sku: null,
			},
		]);
	});

	it("reads quoted CSV, and nothing from a header alone", () => {
		const sheet = readSheet('Part,Price\n"A,1","3.50"');
		expect(sheet?.rows).toEqual([["A,1", "3.50"]]);
		expect(readSheet("Part,Price")).toBeNull();
		expect(money("call")).toBeNull();
	});
});
