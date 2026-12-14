/**
 * Images the user attaches to a question. The browser already shrinks them;
 * here they are checked and turned into the content blocks claude expects.
 */

export type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface ImageInput {
  mediaType: ImageType;
  /** Base64, without a "data:" prefix. */
  data: string;
}

export const MAX_IMAGES = 4;
const ALLOWED = new Set<string>(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Validates the `images` field of an ask request. Throws a user-readable Error. */
export function parseImages(raw: unknown): ImageInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("images must be a list");
  if (raw.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} images`);
  return raw.map((item) => {
    const i = item as { mediaType?: unknown; data?: unknown };
    if (typeof i?.mediaType !== "string" || !ALLOWED.has(i.mediaType) || typeof i.data !== "string" || !BASE64.test(i.data)) {
      throw new Error("Unsupported image");
    }
    return { mediaType: i.mediaType as ImageType, data: i.data };
  });
}

/** The `content` of a user turn: plain text, or image blocks followed by the text. */
export function userContent(text: string, images: ImageInput[] = []): string | object[] {
  if (!images.length) return text;
  return [
    ...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } })),
    { type: "text", text },
  ];
}

/** The question asked when the user sends images with no text. */
export function defaultImageQuestion(n: number): string {
  return n > 1 ? "What can you tell me about these images?" : "What can you tell me about this image?";
}
