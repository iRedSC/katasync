// How often the frequent crons run (vercel.json): every few minutes by day,
// hourly overnight (05:00 to 10:59 UTC, about midnight to 6am Eastern), when
// nobody's working and the database can sleep between runs instead of
// staying awake all night. cron-cadence.test.ts checks vercel.json against
// these.
export const DAY_EVERY_MINUTES = 5;
export const NIGHT_EVERY_MINUTES = 60;

// Slack for a run that starts a little late.
const LATE_MINUTES = 2;

// How far back a run that asks "what changed lately" looks: the gap since the
// run before it, which vercel.json passes as ?every=<minutes> on runs that
// follow a longer gap than DAY_EVERY_MINUTES. A bad value fails the run, so
// it shows in Vercel rather than quietly looking back too little.
export function lookBackMs(url: URL): number {
	const raw = url.searchParams.get("every");
	const every = raw === null ? DAY_EVERY_MINUTES : Number(raw);
	if (!Number.isInteger(every) || every < 1 || every > 24 * 60)
		throw new Error(`?every must be whole minutes, got ${raw}`);
	return (every + LATE_MINUTES) * 60_000;
}
