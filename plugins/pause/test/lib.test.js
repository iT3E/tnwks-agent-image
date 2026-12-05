import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULTS, GRACE_MS, createPauseTool, delay, findSleeps, hasOpenLoop, parseConfig, pauseSeconds,
  safeRefusal, sleepArgSeconds, sleepRefusal,
} from "../lib.js";

const CONFIG = { ...DEFAULTS };
const exec = (command, toolName = "exec") => ({ toolName, params: { command } });

test("the config takes its defaults, and a bad key keeps its default", () => {
  assert.deepEqual(parseConfig(undefined), { config: { maxSeconds: 55, sleepLimitSeconds: 5 }, errors: [] });
  assert.deepEqual(parseConfig({ maxSeconds: 30, sleepLimitSeconds: 2 }).config, { maxSeconds: 30, sleepLimitSeconds: 2 });
  const bad = parseConfig({ maxSeconds: 0, sleepLimitSeconds: 1.5, other: 1 });
  assert.deepEqual(bad.config, DEFAULTS);
  assert.equal(bad.errors.length, 3);
  assert.deepEqual(parseConfig([]).errors, ["the config is not an object"]);
  assert.equal(parseConfig({ maxSeconds: 301 }).errors.length, 1);
});

test("pause seconds round up and stay in 1..maxSeconds", () => {
  assert.equal(pauseSeconds({ seconds: 10 }, CONFIG), 10);
  assert.equal(pauseSeconds({ seconds: 0.2 }, CONFIG), 1);
  assert.equal(pauseSeconds({ seconds: 2.1 }, CONFIG), 3);
  assert.equal(pauseSeconds({ seconds: 600 }, CONFIG), 55);
  assert.equal(pauseSeconds({ seconds: -5 }, CONFIG), 1);
  assert.equal(pauseSeconds({ seconds: "20" }, CONFIG), 20);
  for (const params of [{}, { seconds: "x" }, { seconds: Number.NaN }, { seconds: Infinity }, null]) {
    assert.throws(() => pauseSeconds(params, CONFIG), /seconds must be a number from 1 to 55/);
  }
});

test("delay resolves after its time, and rejects at once on an abort", async () => {
  const timers = [];
  const fake = { setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} };
  const done = delay(3000, undefined, fake);
  assert.equal(timers[0].ms, 3000);
  timers[0].fn();
  await done;

  const ctrl = new AbortController();
  const cleared = [];
  const pending = delay(60000, ctrl.signal, { setTimer: () => 7, clearTimer: (t) => cleared.push(t) });
  ctrl.abort(new Error("stop"));
  await assert.rejects(pending, /stop/);
  assert.deepEqual(cleared, [7]);

  const pre = new AbortController();
  pre.abort();
  await assert.rejects(delay(1000, pre.signal, fake));
});

test("the pause tool waits its seconds and returns them", async () => {
  let clock = 1000;
  const tool = createPauseTool(CONFIG, {
    now: () => clock,
    setTimer: (fn, ms) => { clock += ms; queueMicrotask(fn); return 1; },
    clearTimer: () => {},
  });
  assert.equal(tool.name, "pause");
  assert.equal(tool.parameters.properties.seconds.maximum, 55);
  assert.equal(tool.parameters.additionalProperties, false);
  const result = await tool.execute("call-1", { seconds: 12 });
  assert.deepEqual(result.details, { seconds: 12, waitedMs: 12000 });
  assert.deepEqual(result.content, [{ type: "text", text: "paused 12s" }]);
  assert.equal(tool.getExecutionTimeoutMs({ seconds: 12 }), 12000 + GRACE_MS);
  assert.equal(tool.getExecutionTimeoutMs({ seconds: 999 }), 55000 + GRACE_MS);
  assert.equal(tool.getExecutionTimeoutMs({}), GRACE_MS);
  await assert.rejects(tool.execute("call-2", {}), /seconds must be/);
});

test("the pause tool stops on an abort", async () => {
  const tool = createPauseTool(CONFIG, { setTimer: () => 1, clearTimer: () => {} });
  const ctrl = new AbortController();
  const run = tool.execute("call-3", { seconds: 50 }, ctrl.signal);
  ctrl.abort(new Error("turn ended"));
  await assert.rejects(run, /turn ended/);
});

test("sleep arguments", () => {
  assert.equal(sleepArgSeconds("60"), 60);
  assert.equal(sleepArgSeconds("1.5"), 1.5);
  assert.equal(sleepArgSeconds("2m"), 120);
  assert.equal(sleepArgSeconds("1h"), 3600);
  assert.equal(sleepArgSeconds("1d"), 86400);
  assert.equal(sleepArgSeconds("infinity"), Infinity);
  assert.equal(sleepArgSeconds("$DELAY"), Infinity);
});

test("a sleep in the place of a command is found", () => {
  const seconds = (c) => findSleeps(c).map((s) => s.seconds);
  assert.deepEqual(seconds("sleep 60"), [60]);
  assert.deepEqual(seconds("  sleep 60"), [60]);
  assert.deepEqual(seconds("echo a; sleep 30 && echo b"), [30]);
  assert.deepEqual(seconds("make || sleep 1m"), [60]);
  assert.deepEqual(seconds("sleep 1 2"), [3]);
  assert.deepEqual(seconds("x=$(sleep 9; date)"), [9]);
  assert.deepEqual(seconds("sh -c 'sleep 20'"), [20]);
  assert.deepEqual(seconds("bash -c \"sleep 20\""), [20]);
  assert.deepEqual(seconds("nohup sleep 100 &"), [100]);
  assert.deepEqual(seconds("timeout 70 sleep 65"), [65]);
  assert.deepEqual(seconds("/bin/sleep 8"), [8]);
  assert.deepEqual(seconds("sleep \"$WAIT\""), [Infinity]);
  assert.deepEqual(seconds("if x; then sleep 6; fi"), [6]);
  assert.deepEqual(seconds("a\nsleep 7"), [7]);
});

test("the word sleep that is not a command is not a sleep", () => {
  for (const c of ["grep -rn sleep src", "cat sleep.log", "ls /tmp/sleep 60", "echo nosleep 60", "git log --grep sleep", "sleepy 60"]) {
    assert.deepEqual(findSleeps(c), [], c);
  }
});

test("Python's time.sleep counts only when the command runs Python", () => {
  assert.deepEqual(findSleeps("python3 -c 'import time; time.sleep(30)'").map((s) => s.seconds), [30]);
  assert.deepEqual(findSleeps("python -c 'from time import sleep; sleep(2)'").map((s) => s.kind), ["time.sleep"]);
  assert.deepEqual(findSleeps("grep -rn 'time.sleep(' ."), []);
});

test("open loops", () => {
  assert.equal(hasOpenLoop("while true; do curl x; sleep 1; done"), true);
  assert.equal(hasOpenLoop("until curl -s x; do sleep 1; done"), true);
  assert.equal(hasOpenLoop("while :\ndo\n  sleep 1\ndone"), true);
  assert.equal(hasOpenLoop("for i in 1 2 3; do sleep 1; done"), false);
  assert.equal(hasOpenLoop("python3 -c 'import time\nwhile True:\n  time.sleep(1)'"), true);
  assert.equal(hasOpenLoop("echo while we wait"), false);
});

test("the hook refuses a long sleep and a sleep in an open loop", () => {
  for (const c of ["sleep 60", "sleep 5", "sleep infinity", "sleep $N", "while true; do gh pr view; sleep 2; done", "until test -f x; do sleep 1; done", "python3 -c 'import time; time.sleep(60)'"]) {
    const r = sleepRefusal(exec(c), CONFIG);
    assert.ok(r, c);
    assert.match(r.reason, /^pause: refused /);
    assert.match(r.reason, /pause tool \(seconds 1 to 55\)/);
  }
  assert.match(sleepRefusal(exec("sleep 60"), CONFIG).found, /of 60s$/);
  assert.match(sleepRefusal(exec("sleep infinity"), CONFIG).found, /unbounded length$/);
  assert.match(sleepRefusal(exec("while true; do sleep 1; done"), CONFIG).found, /in a while or until loop$/);
  assert.ok(sleepRefusal(exec("sleep 60", "bash"), CONFIG));
});

test("the hook lets a short sleep, other tools and other commands run", () => {
  for (const c of ["sleep 1", "sleep 4.9", "for i in 1 2 3; do curl x || sleep 2; done", "grep -rn sleep .", "ls -la", ""]) {
    assert.equal(sleepRefusal(exec(c), CONFIG), null, c);
  }
  assert.equal(sleepRefusal({ toolName: "read", params: { command: "sleep 60" } }, CONFIG), null);
  assert.equal(sleepRefusal({ toolName: "exec", params: {} }, CONFIG), null);
  assert.equal(sleepRefusal({ toolName: "exec" }, CONFIG), null);
  assert.equal(sleepRefusal(undefined, CONFIG), null);
  assert.equal(sleepRefusal(exec("sleep 10"), { ...CONFIG, sleepLimitSeconds: 30 }), null);
});

test("a failed check lets the call run and logs it", () => {
  const lines = [];
  const event = { toolName: "exec", get params() { throw new Error("boom"); } };
  assert.equal(safeRefusal(event, CONFIG, (l) => lines.push(l)), null);
  assert.match(lines[0], /the sleep check failed \(Error: boom\)/);
});
