import { createFileRoute } from "@tanstack/react-router";

// A product photo from the app (the sign-in guard refuses this without a
// session). Answers with the address the product then shows it by, which
// the page saves as an edit, so it can be undone.
export const Route = createFileRoute("/api/product-photos/")({
	server: {
		handlers: {
			POST: async ({ request }) => {
				const [{ addProductPhoto }, { ProductError }, { getDb }] =
					await Promise.all([
						import("#/products/image"),
						import("#/products/errors"),
						import("#/db/client"),
					]);
				const bytes = new Uint8Array(await request.arrayBuffer());
				if (bytes.length === 0)
					return Response.json(
						{ error: "No photo in the upload" },
						{ status: 400 },
					);
				try {
					return Response.json({
						imageUrl: await addProductPhoto(getDb(), bytes),
					});
				} catch (err) {
					if (!(err instanceof ProductError)) throw err;
					return Response.json({ error: err.message }, { status: 422 });
				}
			},
		},
	},
});
