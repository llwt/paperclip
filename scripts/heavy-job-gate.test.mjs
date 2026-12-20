import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const gate = fileURLToPath(new URL("./heavy-job-gate.mjs", import.meta.url));
const linux = process.platform === "linux";

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heavy-job-gate-test-"));
  const jobs = [];
  t.after(async () => {
    for (const job of jobs) {
      if (!job.done) job.child.kill("SIGTERM");
    }
    await Promise.all(jobs.map((job) => job.result));
    rmSync(dir, { recursive: true, force: true });
  });
  function start(code, overrides = {}, command) {
    const child = spawn(process.execPath, [gate, "--", ...(command ?? [process.execPath, "-e", code])], {
      env: {
        ...process.env,
        PAPERCLIP_RUN_ID: "gate-test",
        CI: "",
        PAPERCLIP_HEAVY_JOB_GATE: "",
        PAPERCLIP_HEAVY_JOB_SLOT: undefined,
        PAPERCLIP_HEAVY_JOB_SLOTS: "1",
        PAPERCLIP_HEAVY_JOB_NICE: "10",
        PAPERCLIP_HEAVY_JOB_DIR: path.join(dir, "locks"),
        ...overrides,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const job = { child, stdout: "", stderr: "", done: false };
    child.stdout.on("data", (data) => { job.stdout += data; });
    child.stderr.on("data", (data) => { job.stderr += data; });
    job.result = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        job.done = true;
        resolve({ code, signal, stdout: job.stdout, stderr: job.stderr });
      });
    });
    jobs.push(job);
    return job;
  }
  return { dir, start };
}

async function until(predicate) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "timed out waiting for job evidence");
    await delay(25);
  }
}

test("inactive gates pass through with no locks or priority change", async (t) => {
  for (const overrides of [
    { PAPERCLIP_RUN_ID: undefined },
    { PAPERCLIP_RUN_ID: "" },
    { CI: "true" },
    { PAPERCLIP_HEAVY_JOB_GATE: "off" },
  ]) {
    const { dir, start } = fixture(t);
    const result = await start("console.log(require('node:os').getPriority()); process.exit(3)", overrides).result;
    assert.equal(result.code, 3);
    assert.equal(Number(result.stdout.trim()), os.getPriority());
    assert.equal(result.stderr, "");
    assert.ok(!existsSync(path.join(dir, "locks")));
  }
});

for (const slots of [1, 2]) {
  test(`${slots} slots ${slots === 1 ? "serialize jobs" : "allow overlap"}`, { skip: !linux, timeout: 15_000 }, async (t) => {
    const { start } = fixture(t);
    const code = "console.log('start', Date.now()); setTimeout(() => console.log('end', Date.now()), 900)";
    const jobs = [start(code, { PAPERCLIP_HEAVY_JOB_SLOTS: String(slots) }), start(code, { PAPERCLIP_HEAVY_JOB_SLOTS: String(slots) })];
    const results = await Promise.all(jobs.map((job) => job.result));
    const times = results.map((result) => {
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim().split("\n").map((line) => Number(line.split(" ")[1]));
    });
    const overlap = Math.max(...times.map(([start]) => start)) < Math.min(...times.map(([, end]) => end));
    assert.equal(overlap, slots === 2);
    if (slots === 1) assert.ok(results.some((result) => result.stderr.includes("waiting for a free slot (1 of 1 busy)")));
  });
}

test("nested calls bypass a busy slot without adding nice priority", { skip: !linux, timeout: 15_000 }, async (t) => {
  const { start } = fixture(t);
  const holder = start("console.log('ready'); setInterval(() => {}, 1000)");
  await until(() => holder.stdout.includes("ready"));
  const nested = await start("console.log(require('node:os').getPriority())", { PAPERCLIP_HEAVY_JOB_SLOT: "0" }).result;
  assert.equal(nested.code, 0);
  assert.equal(Number(nested.stdout.trim()), os.getPriority());
  assert.equal(nested.stderr, "");
  assert.equal(holder.done, false);
});

test("a real nested gate inherits the held slot", { skip: !linux }, async (t) => {
  const { start } = fixture(t);
  const result = await start(`
    const { spawnSync } = require('node:child_process');
    const child = spawnSync(process.execPath, [${JSON.stringify(gate)}, '--', process.execPath, '-e',
      'console.log(process.env.PAPERCLIP_HEAVY_JOB_SLOT, require("node:os").getPriority())'], { stdio: 'inherit' });
    process.exit(child.status);
  `).result;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^0 (1\d|20)\n$/);
  assert.equal((result.stderr.match(/acquired/g) ?? []).length, 1);
});

test("active commands preserve exit 3 and run at nice >= 10", { skip: !linux }, async (t) => {
  const { dir, start } = fixture(t);
  const result = await start("console.log(require('node:os').getPriority()); process.exit(3)", { CI: "false" }).result;
  assert.equal(result.code, 3);
  assert.ok(Number(result.stdout.trim()) >= 10);
  assert.deepEqual(readdirSync(path.join(dir, "locks")), ["slot-0.lock"]);
  assert.equal(statSync(path.join(dir, "locks")).mode & 0o777, 0o777);
});

test("SIGKILL of the job releases its slot for a waiter", { skip: !linux, timeout: 15_000 }, async (t) => {
  const { start } = fixture(t);
  const holder = start("console.log(process.pid); setInterval(() => {}, 1000)");
  await until(() => holder.stdout.trim());
  const waiter = start("console.log('started')");
  await until(() => waiter.stderr.includes("waiting for a free slot"));
  process.kill(Number(holder.stdout.trim()), "SIGKILL");
  assert.equal((await holder.result).code, 137);
  const result = await waiter.result;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "started");
});

test("SIGKILL of the gate keeps the slot until its job exits", { skip: !linux, timeout: 15_000 }, async (t) => {
  const { start } = fixture(t);
  const holder = start("console.log(process.pid); setTimeout(() => {}, 1200)");
  await until(() => holder.stdout.trim());
  holder.child.kill("SIGKILL");
  const waiter = start("console.log('started')");
  await until(() => waiter.stderr.includes("waiting for a free slot"));
  assert.equal((await holder.result).signal, "SIGKILL");
  assert.equal((await waiter.result).code, 0);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} forwards to the job and terminates a waiting gate`, { skip: !linux, timeout: 15_000 }, async (t) => {
    const { start } = fixture(t);
    const holder = start("console.log('ready'); setInterval(() => {}, 1000)");
    await until(() => holder.stdout.includes("ready"));
    const waiter = start("process.exit(99)");
    await until(() => waiter.stderr.includes("waiting for a free slot"));
    waiter.child.kill(signal);
    assert.equal((await waiter.result).code, signal === "SIGINT" ? 130 : 143);
    holder.child.kill(signal);
    assert.equal((await holder.result).code, signal === "SIGINT" ? 130 : 143);
    assert.equal((await start("process.exit(0)").result).code, 0);
  });
}

test("missing flock warns once and uses nice only", { skip: !linux }, async (t) => {
  const { dir, start } = fixture(t);
  symlinkSync("/usr/bin/nice", path.join(dir, "nice"));
  const result = await start("console.log(require('node:os').getPriority())", { PATH: dir }).result;
  assert.equal(result.code, 0);
  assert.ok(Number(result.stdout.trim()) >= 10);
  assert.match(result.stderr, /flock unavailable; using nice only/);
  assert.equal(result.stderr.trim().split("\n").length, 1);
  assert.ok(!existsSync(path.join(dir, "locks")));
});

test("missing ionice still takes a slot and uses nice", { skip: !linux }, async (t) => {
  const { dir, start } = fixture(t);
  for (const name of ["flock", "nice"]) symlinkSync(`/usr/bin/${name}`, path.join(dir, name));
  const result = await start("console.log(require('node:os').getPriority())", { PATH: dir }).result;
  assert.equal(result.code, 0, result.stderr);
  assert.ok(Number(result.stdout.trim()) >= 10);
  assert.match(result.stderr, /slot 1\/1 acquired/);
});

test("invalid slot counts fail without starting a command", { skip: !linux }, async (t) => {
  const { start } = fixture(t);
  for (const value of ["0", "-1", "1.5", "NaN", ""]) {
    const result = await start("console.log('started')", { PAPERCLIP_HEAVY_JOB_SLOTS: value }).result;
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /must be an integer >= 1/);
  }
});
