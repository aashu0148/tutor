// Turns picked, pasted or dropped files into small base64 images for the ask API.

export const MAX_IMAGES = 4;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_EDGE = 1568; // Claude gains no detail past this
const MAX_BYTES = 3.5 * 1024 * 1024;

export const isImage = (file) => TYPES.includes(file.type);

/** Returns { mediaType, data } with data as bare base64. Big images are shrunk to JPEG. */
export async function prepareImage(file) {
  if (!isImage(file)) throw new Error("Only PNG, JPEG, GIF or WebP images");
  const bmp = await createImageBitmap(file);
  const long = Math.max(bmp.width, bmp.height);
  if (long <= MAX_EDGE && file.size <= MAX_BYTES) {
    bmp.close();
    return { mediaType: file.type, data: await base64(file) };
  }
  const scale = Math.min(1, MAX_EDGE / long);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.88));
  return { mediaType: "image/jpeg", data: await base64(blob) };
}

export const dataUrl = (img) => `data:${img.mediaType};base64,${img.data}`;

function base64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
