import { createServerFn } from "@tanstack/react-start";
import { countWaiting } from "#/buyers/threads";
import { countListingsToFix } from "#/channels/listing-checks";
import { countUnmatched } from "#/channels/unmatched";
import { getDb } from "#/db/client";
import { diagnosticsAttention } from "#/diagnostics/overview";
import { countImportant } from "#/inbox/market-mail";
import { countCountsDue } from "#/inventory/counts-due";
import { countAtRisk } from "#/markets/refresh";
import { countReturnsDue } from "#/orders/return-rates";
import { countRepairsToDo } from "#/repairs/read";
import { countOrdersToShip } from "#/server/orders";
import { countEmailsToFile, countPosReady } from "#/server/purchasing";

// The work waiting behind each sidebar item, so staff see it without opening
// the page.
export const getNavCounts = createServerFn({ method: "GET" }).handler(
	async () => {
		const db = getDb();
		const [
			toShip,
			returnsDue,
			posReady,
			emailsToFile,
			importantMail,
			due,
			unmatched,
			toFix,
			attention,
			atRisk,
			buyers,
			repairsToDo,
		] = await Promise.all([
			countOrdersToShip(),
			countReturnsDue(db),
			countPosReady(),
			countEmailsToFile(),
			countImportant(db),
			countCountsDue(db),
			countUnmatched(db),
			countListingsToFix(db),
			diagnosticsAttention(db),
			countAtRisk(db),
			countWaiting(db, null),
			countRepairsToDo(db),
		]);
		return {
			toShip,
			returnsDue: returnsDue.due + returnsDue.refunds,
			// Refunds waiting on our answer, which turn the count red: the
			// marketplace refunds or closes them on its own clock.
			refundsToAnswer: returnsDue.refunds,
			posReady,
			// Buyers waiting on a reply, important marketplace notices, and
			// supplier emails to file.
			inbox: buyers + importantMail.important + emailsToFile,
			// Critical among them, which turn the inbox's count red: every
			// buyer waiting is, since the marketplace's clock is running.
			criticalMail: buyers + importantMail.critical,
			countsDue: due,
			// Listings needing someone: unmatched ones, and matched ones whose
			// channel SKU changed or that disagree with their product.
			unmatched: unmatched + toFix,
			attention,
			atRisk,
			// Tools in the shop not fixed yet.
			repairsToDo,
		};
	},
);

export type NavCounts = Awaited<ReturnType<typeof getNavCounts>>;
