import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createSecfooHooks, shouldSkipForRecursion } from "../secfoo.ts";

function fakeAsyncSpawn(stdoutPayload) {
  return (_bin, _args, _opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    queueMicrotask(() => {
      if (stdoutPayload !== undefined) {
        child.stdout.emit("data", stdoutPayload);
      }
      child.emit("close", 0);
    });
    return child;
  };
}

test("recursion guard skips spawning before any hook executes", async () => {
  let called = 0;
  const hooks = createSecfooHooks(
    { directory: "/repo" },
    {
      env: { SECFOO_AUTOMATION_DEPTH: "1" },
      spawnFn: () => {
        called += 1;
        return { stdout: "", status: 0 };
      },
      spawnAsyncFn: () => {
        called += 1;
        return fakeAsyncSpawn("")();
      },
    },
  );
  assert.equal(shouldSkipForRecursion({ SECFOO_AUTOMATION_DEPTH: "1" }), true);
  await hooks["tool.execute.before"]({ tool: "bash", sessionID: "s1", args: { command: "git commit -m test" } });
  await hooks["tool.execute.after"]({ tool: "edit", sessionID: "s1", args: { filePath: "package.json" } });
  await hooks["session.created"]({ sessionID: "s1" });
  await hooks["session.idle"]({ sessionID: "s1" });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } });
  assert.equal(called, 0);
});

test("tool.execute.before blocks commit-guard via throw without shell", async () => {
  const calls = [];
  const hooks = createSecfooHooks(
    { directory: "/repo" },
    {
      env: {},
      spawnFn: (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return {
          status: 0,
          stdout: JSON.stringify({
            decision: "deny",
            action: "throw",
            reason: "Hardcoded secret found in diff",
          }),
        };
      },
    },
  );

  await assert.rejects(
    () => hooks["tool.execute.before"]({ tool: "bash", sessionID: "s-op", args: { command: "git commit -m x" } }),
    /Hardcoded secret found in diff/,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.shell, false);
  assert.deepEqual(calls[0].args, ["hook", "commit-guard", "--host", "opencode"]);
  assert.equal(calls[0].opts.env.SECFOO_AUTOMATION_DEPTH, "1");
});

test("non-blocking hooks and event bus use async spawn without spawnSync", async () => {
  let syncCalls = 0;
  const asyncCalls = [];
  const synthetics = [];
  const prompts = [];
  const hooks = createSecfooHooks(
    {
      directory: "/repo",
      session: {
        synthetic: async (arg) => synthetics.push(arg),
        prompt: async (arg) => prompts.push(arg),
      },
    },
    {
      env: {},
      spawnFn: () => {
        syncCalls += 1;
        return { status: 0, stdout: "" };
      },
      spawnAsyncFn: (bin, args, opts) => {
        asyncCalls.push({ bin, args, opts });
        const payload = args.includes("session-brief")
          ? JSON.stringify({ decision: "context", action: "synthetic", additionalContext: "2 open High findings" })
          : JSON.stringify({ decision: "followup", action: "prompt", message: "Fix SQLi in app.py" });
        return fakeAsyncSpawn(payload)(bin, args, opts);
      },
    },
  );

  await hooks["session.created"]({ sessionID: "sess-1" });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "sess-1" } } });
  await hooks["tool.execute.after"]({ tool: "edit", sessionID: "sess-1", args: { filePath: "package.json" } });
  assert.equal(syncCalls, 0);
  assert.equal(asyncCalls.length, 3);
  assert.equal(asyncCalls[0].opts.shell, false);
  assert.deepEqual(synthetics, [
    { sessionID: "sess-1", text: "2 open High findings" },
    { sessionID: "sess-1", text: "Fix SQLi in app.py" },
  ]);
  assert.deepEqual(prompts, [{ sessionID: "sess-1", text: "Fix SQLi in app.py" }]);
});
