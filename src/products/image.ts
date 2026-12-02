import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import type { Db } from "#/db/client";
import { productPhotos, productPhotoUploads } from "#/db/schema";
import { imageType } from "#/purchasing/damage";
import { ProductError } from "./errors";

// A product's photo: an http(s) address anywhere, or one uploaded here,
// which shows at /products/photo/<id>. One set by hand (an edit, an upload)
// is kept from syncs, which only fill in a product that has none and never
// had one chosen (src/channels/listings.ts fillProductImages).

export const MAX_PRODUCT_PHOTO_BYTES = 2_000_000;
const UPLOAD_LINK_MINUTES = 30;

const PHOTO_PATH = /^\/products\/photo\/([1-9]\d*)$/;
export const photoPath = (id: number) => `/products/photo/${id}`;

// The address as stored, or refused saying why. An uploaded photo's path
// counts only when that photo exists.
export async function imageAddress(db: Db, raw: string) {
	const given = raw.trim();
	const own = PHOTO_PATH.exec(given);
	if (own) {
		const [photo] = await db
			.select({ id: productPhotos.id })
			.from(productPhotos)
			.where(eq(productPhotos.id, Number(own[1])));
		if (!photo) throw new ProductError(`There's no product photo ${own[1]}`);
		return given;
	}
	let url: URL;
	try {
		url = new URL(given);
	} catch {
		throw new ProductError(
			"A photo needs a full address with https://, e.g. https://cdn.shopify.com/…/photo.jpg",
		);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:")
		throw new ProductError(
			"A photo needs a full address with https://, e.g. https://cdn.shopify.com/…/photo.jpg",
		);
	return url.href;
}

// Keeps an uploaded photo and returns the address a product shows it by.
export async function addProductPhoto(db: Db, bytes: Uint8Array) {
	const contentType = imageType(bytes);
	if (!contentType)
		throw new ProductError("Photos must be JPEG, PNG, or WebP");
	if (bytes.length > MAX_PRODUCT_PHOTO_BYTES)
		throw new ProductError(
			`Photos can be up to ${MAX_PRODUCT_PHOTO_BYTES / 1_000_000} MB; this one is ${(bytes.length / 1_000_000).toFixed(1)} MB`,
		);
	const [made] = await db
		.insert(productPhotos)
		.values({ contentType, data: Buffer.from(bytes) })
		.returning({ id: productPhotos.id });
	return photoPath(made.id);
}

export async function productPhoto(db: Db, id: number) {
	const [photo] = await db
		.select({
			contentType: productPhotos.contentType,
			data: productPhotos.data,
		})
		.from(productPhotos)
		.where(eq(productPhotos.id, id));
	return photo ?? null;
}

const hash = (token: string) =>
	createHash("sha256").update(token).digest("base64url");

// A link that sets one product's photo without a session, for Claude to
// upload from its shell. It works for a while, for any number of uploads;
// the last one shows.
export async function createProductPhotoLink(
	db: Db,
	productId: number,
	now = new Date(),
) {
	const token = randomBytes(32).toString("base64url");
	const expiresAt = new Date(now.getTime() + UPLOAD_LINK_MINUTES * 60_000);
	await db
		.insert(productPhotoUploads)
		.values({ tokenHash: hash(token), productId, expiresAt });
	return { token, expiresAt };
}

// The product an upload link is for, or null when it's unknown or expired.
export async function productForPhotoLink(
	db: Db,
	token: string,
	now = new Date(),
) {
	const [link] = await db
		.select({ productId: productPhotoUploads.productId })
		.from(productPhotoUploads)
		.where(
			and(
				eq(productPhotoUploads.tokenHash, hash(token)),
				gt(productPhotoUploads.expiresAt, now),
			),
		);
	return link?.productId ?? null;
}
