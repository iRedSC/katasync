import { createFileRoute } from "@tanstack/react-router";

// A product's photo from a link Claude got from product_image_upload_link,
// for uploading from its shell. Public: the link is the key, and it expires.
export const Route = createFileRoute("/api/uploads/product-photo/$token")({
	server: {
		handlers: {
			// Without it the sign-in guard, which lets every method through here,
			// would hand a signed-out GET to the app's pages.
			GET: () =>
				new Response("Method Not Allowed", {
					status: 405,
					headers: { Allow: "POST" },
				}),
			POST: async ({ request, params }) => {
				const [
					{ productForPhotoLink },
					{ productPhotoUploadResponse },
					{ getDb },
				] = await Promise.all([
					import("#/products/image"),
					import("#/products/photo-upload"),
					import("#/db/client"),
				]);
				const db = getDb();
				const productId = await productForPhotoLink(db, params.token);
				if (productId === null)
					return Response.json(
						{ error: "This link is unknown or expired; ask for a new one" },
						{ status: 404 },
					);
				return productPhotoUploadResponse(db, productId, request);
			},
		},
	},
});
