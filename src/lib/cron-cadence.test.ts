import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STALE_AFTER } from "#/diagnostics/feed-health";
import { lookBackMs } from "./cron-cadence";

type Cron = { path: string; schedule: string };
const crons: Cron[] = JSON.parse(
	readFileSync(new URL("../../vercel.json", import.meta.url), "utf8"),
).crons;

// The minutes of the day a field like "*/5", "5-55/5", "0-4,12-23" or "7"
// matches, for crons that run every day.
function field(text: string, max: number): number[] {
	return text.split(",").flatMap((part) => {
		const [range, step = "1"] = part.split("/");
		const [from, to] =
			range === "*"
				? [0, max]
				: range.includes("-")
					? range.split("-").map(Number)
					: [Number(range), step === "1" ? Number(range) : max];
		const out: number[] = [];
		for (let n = from; n <= to; n += Number(step)) out.push(n);
		return out;
	});
}
function minutesOfDay(schedule: string): number[] {
	const [minute, hour, ...rest] = schedule.split(" ");
	expect(rest).toEqual(["*", "*", "*"]);
	return field(hour, 23).flatMap((h) =>
		field(minute, 59).map((m) => h * 60 + m),
	);
}

// Every run of a path through the day, with the gap since the run before it
// (around midnight for the first).
function runsOf(pathname: string) {
	const runs = crons
		.filter((c) => {
			const url = new URL(c.path, "https://x");
			return url.pathname === pathname && !url.searchParams.has("sweep");
		})
		.flatMap((c) =>
			minutesOfDay(c.schedule).map((at) => ({
				at,
				url: new URL(c.path, "https://x"),
			})),
		)
		.sort((a, b) => a.at - b.at);
	expect(new Set(runs.map((r) => r.at)).size).toBe(runs.length);
	return runs.map((r, i) => ({
		...r,
		gap:
			i === 0 ? r.at + 1440 - runs[runs.length - 1].at : r.at - runs[i - 1].at,
	}));
}

describe("vercel.json's frequent crons", () => {
	it.each([
		"/api/cron/inbox",
		"/api/cron/orders/amazon",
		"/api/cron/orders/ebay",
	])("%s looks back over the whole gap before each run", (path) => {
		const runs = runsOf(path);
		expect(runs.length).toBeGreaterThan(0);
		for (const r of runs)
			expect(lookBackMs(r.url), `run at minute ${r.at}`).toBeGreaterThan(
				r.gap * 60_000,
			);
	});

	it.each([
		["/api/cron/messages", STALE_AFTER.messages],
		["/api/cron/returns/ebay", STALE_AFTER.returns],
	])("%s runs often enough that its feed never reads as behind", (path, stale) => {
		const longest = Math.max(...runsOf(path).map((r) => r.gap));
		expect(2 * longest).toBeLessThan(stale);
	});

	it("rejects a bad ?every", () => {
		expect(() => lookBackMs(new URL("https://x/?every=1h"))).toThrow();
	});
});
