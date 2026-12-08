import { timingSafeEqual } from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { lookBackMs } from "#/lib/cron-cadence";

// Every five minutes by day and hourly overnight (vercel.json, src/lib/cron-cadence.ts), asks Microsoft 365 whether a supplier
// emailed the purchasing inbox lately, and whether a marketplace emailed the
// marketplaces one (src/inbox/market-mail.ts), each on its own so one
// mailbox failing never stops the other. Only a yes wakes the database, to file
// the email on its PO (src/purchasing/inbox). With ?sweep=1, every four hours
// alongside the sync crons (the database is awake then anyway), it looks back
// three days for anything a run missed and asks Shippo about packages still
// on their way. Signed with `Authorization: Bearer $CRON_SECRET`.

// How long the AI may spend filing what nothing filed by itself, from the
// run's start: Vercel stops a function at 300s, and a sweep has Shippo and
// old emails' HTML to do after it.
const AI_BUDGET_MS = 150_000;

const SWEEP_LOOK_BACK_MS = 3 * 86_400_000;

function fromVercel(request: Request) {
	const secret = process.env.CRON_SECRET;
	if (!secret) return false;
	const sent = Buffer.from(request.headers.get("authorization") ?? "");
	const expected = Buffer.from(`Bearer ${secret}`);
	return sent.length === expected.length && timingSafeEqual(sent, expected);
}

export const Route = createFileRoute("/api/cron/inbox")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const voicemailDeadline = Date.now() + AI_BUDGET_MS;
				if (!process.env.CRON_SECRET)
					return new Response("Set CRON_SECRET to read the inbox", {
						status: 500,
					});
				if (!fromVercel(request))
					return new Response("Not from Vercel Cron", { status: 401 });
				const url = new URL(request.url);
				const sweep = url.searchParams.has("sweep");
				const lookBack = sweep ? SWEEP_LOOK_BACK_MS : lookBackMs(url);
				const db = async () => (await import("#/db/client")).getDb();
				const [purchasing, marketplaces] = await Promise.all([
					readPurchasing(sweep, lookBack).catch((e: unknown) => ({
						error: e instanceof Error ? e.message : String(e),
					})),
					(async () => {
						const { readMarketMail } = await import("#/inbox/market-mail");
						const getDb = await db();
						const mail = await readMarketMail({
							since: new Date(Date.now() - lookBack),
							sweep,
							db: () => getDb,
						});
						const { triageVoicemails } = await import("#/inbox/voicemail");
						const voicemails = await triageVoicemails(getDb, {
							deadline: voicemailDeadline,
						});
						return { ...mail, voicemails };
					})().catch((e: unknown) => ({
						error: e instanceof Error ? e.message : String(e),
					})),
				]);
				return Response.json({ purchasing, marketplaces });
			},
		},
	},
});

async function readPurchasing(sweep: boolean, lookBack: number) {
	const started = Date.now();
	const [{ INBOX_ENV, messagesSince }, { missingEnv }] = await Promise.all([
		import("#/purchasing/inbox/graph"),
		import("#/diagnostics/checks"),
	]);
	const missing = missingEnv(INBOX_ENV);
	if (missing.length > 0) return { skipped: `set ${missing.join(", ")}` };
	const messages = await messagesSince(new Date(Date.now() - lookBack));
	if (messages.length === 0 && !sweep) return { quiet: true };
	const [{ ingest, backfillHtml }, { refreshTracking }, { getDb }] =
		await Promise.all([
			import("#/purchasing/inbox/ingest"),
			import("#/purchasing/tracking"),
			import("#/db/client"),
		]);
	const db = getDb();
	const result = {
		...(await ingest(db, messages, undefined, { retrack: sweep })),
		ai: await fileByAi(db, started + AI_BUDGET_MS),
	};
	if (!sweep) return result;
	const [graph, { readHtml }] = await Promise.all([
		import("#/purchasing/inbox/graph"),
		import("#/inbox/market-mail"),
	]);
	return {
		...result,
		tracking: await refreshTracking(db),
		// Emails kept before katasync kept their HTML, a few a sweep.
		formatted: await backfillHtml(db, (messageId) =>
			readHtml(graph, messageId, "purchasing"),
		),
	};
}

// The AI's go at the emails that weren't filed by themselves; a failed one is
// tried again on a later run.
async function fileByAi(db: import("#/db/client").Db, deadline: number) {
	const [{ aiConfigured, runAgent }, { fileWithAi }] = await Promise.all([
		import("#/ai/harness"),
		import("#/purchasing/inbox/ai-filing"),
	]);
	if (!aiConfigured()) return { skipped: "set AI_PROXY_URL and AI_PROXY_KEY" };
	const run: typeof runAgent = (agent, input, options) =>
		runAgent(agent, input, { ...options, deadline });
	return fileWithAi(db, { run }).catch((e: unknown) => ({
		problems: [e instanceof Error ? e.message : String(e)],
	}));
}
