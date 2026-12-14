import { test } from "node:test";
import assert from "node:assert/strict";
import { topNotes, type NoteDoc } from "../src/notes.ts";

const notes: NoteDoc[] = [
  { slug: "billing", title: "src/billing", text: "Purpose: charges customers. Invoices, refunds, payment retries with backoff." },
  { slug: "auth", title: "src/auth", text: "Purpose: login, sessions, password reset tokens." },
  { slug: "search", title: "src/search", text: "Purpose: full-text search index over products." },
  { slug: "web", title: "web", text: "Purpose: React screens. Checkout page calls billing API." },
  { slug: "jobs", title: "jobs", text: "Purpose: background queue. Sends emails, retries failed jobs." },
];

test("picks the obvious note", () => {
  assert.equal(topNotes("how do refunds work?", notes, 3)[0].slug, "billing");
  assert.equal(topNotes("what happens when a password reset is requested", notes, 3)[0].slug, "auth");
});

test("area name matches are boosted", () => {
  assert.equal(topNotes("tell me about search", notes, 1)[0].slug, "search");
});

test("no match gives nothing", () => {
  assert.deepEqual(topNotes("what is the weather", notes, 3), []);
});
