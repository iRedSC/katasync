import { eq } from "drizzle-orm";
import type { Db } from "#/db/client";
import { products } from "#/db/schema";
import { photosFromRequest } from "#/purchasing/damage";
import {
	ProductError,
	updateProductDetails,
	updateProductFields,
} from "./details";
import { addProductPhoto } from "./image";

// Sets an upload as the product's photo, by hand, and answers with it and
// before: the update_product fields that put the one before back, whoever
// chose it.
export async function productPhotoUploadResponse(
	db: Db,
	productId: number,
	request: Request,
) {
	const photos = await photosFromRequest(request).catch(() => null);
	if (!photos)
		return Response.json(
			{ error: "Couldn't read the upload" },
			{ status: 400 },
		);
	if (photos.length !== 1)
		return Response.json(
			{
				error:
					photos.length === 0
						? "No photo in the upload"
						: "One photo per upload; a product shows one",
			},
			{ status: 400 },
		);
	try {
		const imageUrl = await addProductPhoto(db, photos[0]);
		const before = await productImageOf(db, productId);
		const saved = await updateProductDetails(db, productId, { imageUrl });
		return Response.json({ sku: saved.sku, imageUrl, before });
	} catch (err) {
		if (!(err instanceof ProductError)) throw err;
		return Response.json({ error: err.message }, { status: 422 });
	}
}

async function productImageOf(db: Db, productId: number) {
	const [p] = await db
		.select({ imageUrl: products.imageUrl, imageByHand: products.imageByHand })
		.from(products)
		.where(eq(products.id, productId));
	if (!p) throw new ProductError("No such product");
	return updateProductFields(p);
}
