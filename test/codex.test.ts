import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { CodexProc, codexArgs, codexErrorText, pickAgent, unwrapShell } from "../src/codex.ts";

const has = (...names: string[]) => (name: string) => (names.includes(name) ? `/bin/${name}` : null);

test("pickAgent prefers claude, falls back to codex, honours TUTOR_AGENT", () => {
  assert.equal(pickAgent({}, has("claude", "codex")), "claude");
  assert.equal(pickAgent({}, has("codex")), "codex");
  assert.equal(pickAgent({}, has()), "claude");
  assert.equal(pickAgent({ TUTOR_AGENT: "Codex" }, has("claude", "codex")), "codex");
  assert.equal(pickAgent({ TUTOR_AGENT: "claude" }, has("codex")), "claude");
});

test("codexArgs: first turn is read-only in cwd, never passes a model", () => {
  const a = codexArgs({ cwd: "/repo", systemPrompt: 'Say "hi"\nplease', codeTools: true });
  assert.deepEqual(a, ["exec", "--json", "--skip-git-repo-check", "--ignore-user-config", "-c", 'developer_instructions="Say \\"hi\\"\\nplease"', "-s", "read-only", "-C", "/repo", "-"]);
  assert.ok(!a.includes("-m") && !a.includes("--model"));
});

test("codexArgs: resume, no shell without code tools, images before the first flag", () => {
  const a = codexArgs({ cwd: "/repo", systemPrompt: "x" }, "thread-1", ["/tmp/a.png"]);
  assert.deepEqual(a.slice(0, 5), ["exec", "resume", "-i", "/tmp/a.png", "--json"]);
  assert.ok(a.join(" ").includes("--disable shell_tool"));
  assert.deepEqual(a.slice(-4), ["-c", 'sandbox_mode="read-only"', "thread-1", "-"]);
});

test("codexErrorText and unwrapShell", () => {
  assert.equal(codexErrorText('{"error":{"message":"bad model"}}'), "bad model");
  assert.equal(codexErrorText("plain"), "plain");
  assert.equal(unwrapShell("/bin/bash -lc 'rg -n foo'"), "rg -n foo");
  assert.equal(unwrapShell("ls"), "ls");
});

/** A fake `codex` on PATH: logs its argv and stdin, prints JSONL picked by the prompt. */
function fakeCodex(): { dir: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "tutor-fake-codex-"));
  const log = join(dir, "calls.log");
  const script = `#!/bin/bash
input=$(cat)
echo "ARGS $* STDIN $input" >> "${log}"
if [[ "$input" == *fail* ]]; then
  echo '{"type":"thread.started","thread_id":"t-1"}'
  echo '{"type":"turn.failed","error":{"message":"{\\"error\\":{\\"message\\":\\"model not found\\"}}"}}'
  exit 1
fi
echo '{"type":"thread.started","thread_id":"t-1"}'
echo '{"type":"turn.started"}'
echo '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"Looking now."}}'
echo '{"type":"item.started","item":{"id":"i1","type":"command_execution","command":"/bin/bash -lc '"'"'rg foo'"'"'","aggregated_output":"","status":"in_progress"}}'
echo '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"answer to: '"$input"'"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
`;
  writeFileSync(join(dir, "codex"), script);
  chmodSync(join(dir, "codex"), 0o755);
  return { dir, log };
}

test("CodexProc answers two turns, resuming the thread, and reports tools", async () => {
  const { dir, log } = fakeCodex();
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${oldPath}`;
  try {
    const proc = new CodexProc({ cwd: dir, systemPrompt: "sys", codeTools: true });
    const tools: string[] = [];
    const texts: string[] = [];
    proc.on("tool", (t) => tools.push(String(t.input.command)));
    proc.on("text", (t) => texts.push(t));

    const first = await proc.ask("q1", 10_000);
    assert.deepEqual(first, { text: "answer to: q1", isError: false });
    const second = await proc.ask("q2", 10_000);
    assert.deepEqual(second, { text: "answer to: q2", isError: false });

    assert.deepEqual(tools, ["rg foo", "rg foo"]);
    assert.deepEqual(texts, ["answer to: q1", "answer to: q2"]);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    assert.ok(calls[0].startsWith("ARGS exec --json") && !calls[0].includes("resume"));
    assert.ok(calls[1].startsWith("ARGS exec resume --json") && calls[1].includes("t-1 -"));

    const exited = new Promise((r) => proc.once("exit", r));
    proc.kill();
    await exited;
    assert.equal(proc.alive, false);
  } finally {
    process.env.PATH = oldPath;
  }
});

test("CodexProc reports a failed turn with Codex's own message", async () => {
  const { dir } = fakeCodex();
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${oldPath}`;
  try {
    const proc = new CodexProc({ cwd: dir, systemPrompt: "sys" });
    const r = await proc.ask("please fail", 10_000);
    assert.deepEqual(r, { text: "model not found", isError: true });
    proc.kill();
  } finally {
    process.env.PATH = oldPath;
  }
});
