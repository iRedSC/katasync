import { createFileRoute } from "@tanstack/react-router";

// A product's photo, as uploaded. Photos never change (a new one gets a new
// id), so browsers keep them.
export const Route = createFileRoute("/products/photo/$id")({
	server: {
		handlers: {
			GET: async ({ params }) => {
				const [{ productPhoto }, { getDb }] = await Promise.all([
					import("#/products/image"),
					import("#/db/client"),
				]);
				const id = Number(params.id);
				const photo =
					Number.isInteger(id) && id > 0
						? await productPhoto(getDb(), id)
						: null;
				if (!photo) return new Response("No such photo", { status: 404 });
				return new Response(new Uint8Array(photo.data), {
					headers: {
						"Content-Type": photo.contentType,
						"Cache-Control": "private, max-age=31536000, immutable",
					},
				});
			},
		},
	},
});
