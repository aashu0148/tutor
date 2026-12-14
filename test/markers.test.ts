import { test } from "node:test";
import assert from "node:assert/strict";
import { MarkerFilter, parseMarker, stripMarkers } from "../src/markers.ts";

const reply = "Payments retry three times. Not sure how long it waits — let me double-check.\n[[check: retry backoff timing]]";

test("marker split at every position never leaks", () => {
  for (let i = 0; i <= reply.length; i++) {
    const f = new MarkerFilter();
    const shown = f.push(reply.slice(0, i)) + f.push(reply.slice(i)) + f.end();
    assert.equal(shown.includes("[["), false, `leak at split ${i}`);
    assert.equal(shown.includes("check:"), false, `leak at split ${i}`);
    assert.equal(f.markers.length, 1);
    assert.deepEqual(f.markers[0], { type: "check", text: "retry backoff timing" });
  }
});

test("char-by-char streaming", () => {
  const f = new MarkerFilter();
  let shown = "";
  for (const ch of reply) shown += f.push(ch);
  shown += f.end();
  assert.equal(shown.trim(), "Payments retry three times. Not sure how long it waits — let me double-check.");
});

test("ordinary brackets pass through", () => {
  const { text, markers } = stripMarkers("Use a list like [1, 2] or a[i] and [[not a marker]] here.");
  assert.equal(text, "Use a list like [1, 2] or a[i] and [[not a marker]] here.");
  assert.equal(markers.length, 0);
});

test("multiple markers and remember parsing", () => {
  const { text, markers } = stripMarkers("Got it, I'll keep it short. [[remember: global; rule; answers max one sentence]] [[check: x]]");
  assert.equal(text, "Got it, I'll keep it short.");
  assert.deepEqual(markers[0], { type: "remember", scope: "global", kind: "rule", text: "answers max one sentence" });
  assert.equal(markers[1].type, "check");
});

test("remember defaults to project rule", () => {
  assert.deepEqual(parseMarker("remember: use examples from billing"), {
    type: "remember", scope: "project", kind: "rule", text: "use examples from billing",
  });
  assert.deepEqual(parseMarker("remember: project; fact; refunds go through the ledger service"), {
    type: "remember", scope: "project", kind: "fact", text: "refunds go through the ledger service",
  });
});

test("a marker cut off at the end of the stream is hidden but still used", () => {
  const f = new MarkerFilter();
  const shown = f.push("Not sure — let me double-check. [[check: retry tim") + f.end();
  assert.equal(shown.trim(), "Not sure — let me double-check.");
  assert.deepEqual(f.markers, [{ type: "check", text: "retry tim" }]);
});

test("unclosed ordinary brackets at the end are still shown", () => {
  const f = new MarkerFilter();
  assert.equal(f.push("see [[foo") + f.end(), "see [[foo");
});

test("unclosed nested brackets at the end stay visible", () => {
  const f = new MarkerFilter();
  assert.equal(f.push("x [[1, 2], [3") + f.end(), "x [[1, 2], [3");
});
