#!/usr/bin/env node
// Fork-only host gate. flock locks an inherited fd, not a command wrapper:
// its conflict status cannot be confused with the command's exit status.
// The gate and job share the locked open file description. The kernel releases
// it when both close it, including on SIGKILL; no PID or stale-lock files.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, mkdirSync, openSync } from "node:fs";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const env = process.env;
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
if (!args.length) {
  console.error("Usage: node scripts/heavy-job-gate.mjs -- <command> [args...]");
  process.exit(1);
}

let child;
let stoppedBy;
const waiting = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stoppedBy = signal;
    waiting.abort();
    if (child?.pid) {
      // This group contains only the job we started, including shell children.
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  });
}

function executable(name) {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.resolve(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function signalCode(signal) {
  return 128 + osConstants.signals[signal];
}

async function run(command, commandEnv = env, fd) {
  if (stoppedBy) return signalCode(stoppedBy);
  return new Promise((resolve) => {
    child = spawn(command[0], command.slice(1), {
      env: commandEnv,
      stdio: fd === undefined ? "inherit" : ["inherit", "inherit", "inherit", fd],
      detached: process.platform !== "win32",
    });
    child.once("error", (error) => {
      console.error(`[heavy-job-gate] ${error.message}`);
      resolve(error.code === "ENOENT" ? 127 : 126);
    });
    child.once("exit", (code, signal) => resolve(signal ? signalCode(signal) : code));
  });
}

async function main() {
  const active = Boolean(env.PAPERCLIP_RUN_ID) &&
    (!env.CI || env.CI === "false") && env.PAPERCLIP_HEAVY_JOB_GATE !== "off";
  if (!active || env.PAPERCLIP_HEAVY_JOB_SLOT !== undefined) return run(args);

  const slots = Number(env.PAPERCLIP_HEAVY_JOB_SLOTS ?? 3);
  if (!Number.isSafeInteger(slots) || slots < 1) {
    throw new Error("PAPERCLIP_HEAVY_JOB_SLOTS must be an integer >= 1");
  }
  const priorityCommand = ["nice", "-n", env.PAPERCLIP_HEAVY_JOB_NICE || "10"];
  const flock = executable("flock");
  if (!flock) {
    console.error("[heavy-job-gate] flock unavailable; using nice only, without a slot");
    return run([...priorityCommand, ...args]);
  }
  const ionice = executable("ionice");
  if (ionice) priorityCommand.push(ionice, "-c2", "-n7");
  priorityCommand.push(...args);

  const dir = env.PAPERCLIP_HEAVY_JOB_DIR || "/tmp/paperclip-heavy-jobs";
  // chmod only a directory we created, to avoid the caller's umask masking 0777.
  try {
    mkdirSync(dir, { mode: 0o777 });
    chmodSync(dir, 0o777);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const started = Date.now();
  let lastMessage;
  while (!stoppedBy) {
    for (let slot = 0; slot < slots && !stoppedBy; slot += 1) {
      const fd = openSync(path.join(dir, `slot-${slot}.lock`), "a+", 0o666);
      try {
        const lock = spawnSync(flock, ["--nonblock", "--conflict-exit-code", "75", "3"], {
          stdio: ["ignore", "ignore", "pipe", fd],
        });
        if (lock.error) throw lock.error;
        if (lock.status === 75) continue;
        if (lock.status !== 0) throw new Error(`flock failed: ${lock.stderr.toString().trim()}`);
        const seconds = Math.floor((Date.now() - started) / 1000);
        console.error(`[heavy-job-gate] slot ${slot + 1}/${slots} acquired after ${seconds}s`);
        return await run(priorityCommand, { ...env, PAPERCLIP_HEAVY_JOB_SLOT: String(slot) }, fd);
      } finally {
        closeSync(fd);
      }
    }
    const now = Date.now();
    if (lastMessage === undefined || now - lastMessage >= 60_000) {
      const waited = lastMessage === undefined ? "" : `; waited ${Math.floor((now - started) / 1000)}s`;
      console.error(`[heavy-job-gate] waiting for a free slot (${slots} of ${slots} busy)${waited}`);
      lastMessage = now;
    }
    await delay(3000, undefined, { signal: waiting.signal }).catch((error) => {
      if (error.name !== "AbortError") throw error;
    });
  }
  return signalCode(stoppedBy);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`[heavy-job-gate] ${error.message}`);
  process.exitCode = 1;
}
