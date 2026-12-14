import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultImageQuestion, parseImages, userContent } from "../src/images.ts";

const png = { mediaType: "image/png", data: "iVBORw0KGgo=" };

test("no images field means no images", () => {
  assert.deepEqual(parseImages(undefined), []);
  assert.deepEqual(parseImages(null), []);
});

test("valid images pass through", () => {
  assert.deepEqual(parseImages([png, { mediaType: "image/jpeg", data: "/9j/4AAQ" }]), [png, { mediaType: "image/jpeg", data: "/9j/4AAQ" }]);
});

test("rejects too many, wrong types and bad data", () => {
  assert.throws(() => parseImages("nope"), /list/);
  assert.throws(() => parseImages([png, png, png, png, png]), /At most 4/);
  assert.throws(() => parseImages([{ mediaType: "text/plain", data: "aGk=" }]), /Unsupported/);
  assert.throws(() => parseImages([{ mediaType: "image/png", data: "data:image/png;base64,AAAA" }]), /Unsupported/);
  assert.throws(() => parseImages([{ mediaType: "image/png", data: "" }]), /Unsupported/);
});

test("user content is plain text without images", () => {
  assert.equal(userContent("hi", []), "hi");
});

test("user content puts image blocks before the text", () => {
  const c = userContent("what is this?", [png as never, png as never]) as any[];
  assert.equal(c.length, 3);
  assert.deepEqual(c[0], { type: "image", source: { type: "base64", media_type: "image/png", data: png.data } });
  assert.deepEqual(c[2], { type: "text", text: "what is this?" });
});

test("default question follows the count", () => {
  assert.match(defaultImageQuestion(1), /this image/);
  assert.match(defaultImageQuestion(2), /these images/);
});
