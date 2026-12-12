/**
 * Kernel auto-launch for hosts that do not run `serve` themselves.
 *
 * Attach writes `kernel_launch` into the runtime config. On load the host
 * runtime checks `<EVOPLUG_HOME>/runtime/endpoint.json`: a live pid with a
 * listening socket means the kernel already runs. Otherwise one process takes
 * a launch lock, spawns the kernel detached and waits at most `wait_ms`
 * (default 2 s) for the endpoint. Every failure is reported, never thrown: a
 * host that cannot start the kernel still works, and the next hook tries
 * again.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { join } from "node:path";

import type { HostRuntimeConfig } from "./artifact.js";

const RUNTIME_DIR_NAME = "runtime";
const ENDPOINT_FILE_NAME = "endpoint.json";
const SOCKET_FILE_NAME = "kernel.sock";
const LAUNCH_LOCK_FILE_NAME = "launch.lock";

const DEFAULT_WAIT_MS = 2_000;
const LAUNCH_LEASE_MS = 15_000;
const POLL_INTERVAL_MS = 100;
const LOCK_MAX_BYTES = 4_096;
const RECLAIM_LOCK_SUFFIX = ".reclaim";
const MAX_LOCK_DEPTH = 8;
const LOCK_WRITE_ATTEMPTS = 3;

/** Set to `1` in tests that must not spawn a kernel. */
export const KERNEL_LAUNCH_DISABLED_ENV = "EVOPLUG_KERNEL_LAUNCH_DISABLED";

export type KernelLaunchState =
  | "running"
  | "launched"
  | "launching"
  | "disabled"
  | "unavailable"
  | "failed";

export interface KernelLaunchOutcome {
  readonly state: KernelLaunchState;
  /** Kernel pid when one is known: running, launched or launching. */
  readonly pid: number | null;
  /** Stable reason for diagnostics; never contains credentials. */
  readonly detail: string | null;
}

export interface EnsureKernelRunningOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly wait_ms?: number;
  readonly now?: () => number;
  readonly spawn_process?: typeof spawn;
  readonly is_process_alive?: (pid: number) => boolean;
  readonly sleep_ms?: (ms: number) => Promise<void>;
}

interface LaunchLock {
  readonly pid: number;
  readonly started_at: number;
  readonly expires_at: number;
}

type LaunchLockRead =
  | { readonly kind: "missing" }
  | { readonly kind: "lock"; readonly lock: LaunchLock }
  | { readonly kind: "corrupt" };

type LockWrite = "created" | "exists" | "failed";

type LockAcquisition =
  | { readonly ok: true; readonly lock: LaunchLock }
  | { readonly ok: false; readonly held: boolean; readonly detail: string };

type LockReclaim =
  | { readonly kind: "acquired" }
  | { readonly kind: "conflict" }
  | { readonly kind: "failed"; readonly detail: string };

function nowDefault(): number {
  return Date.now();
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True for a live pid; `EPERM` still means the process exists. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runtimeDirectory(home: string): string {
  return join(home, RUNTIME_DIR_NAME);
}

function endpointPath(home: string): string {
  return join(runtimeDirectory(home), ENDPOINT_FILE_NAME);
}

function launchLockPath(home: string): string {
  return join(runtimeDirectory(home), LAUNCH_LOCK_FILE_NAME);
}

function readJsonObject(path: string, maxBytes: number): Record<string, unknown> | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Pid from `endpoint.json` only when the recorded socket is still a socket.
 * A pid alone can survive as a reused number after an unclean shutdown.
 */
function liveEndpointPid(home: string, alive: (pid: number) => boolean): number | null {
  const endpoint = readJsonObject(endpointPath(home), 64 * 1024);
  if (endpoint === null) return null;
  const pid = endpoint["pid"];
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const socketPath = typeof endpoint["socket_path"] === "string"
    ? endpoint["socket_path"]
    : join(runtimeDirectory(home), SOCKET_FILE_NAME);
  try {
    const socket = lstatSync(socketPath);
    if (!socket.isSocket() || socket.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return alive(pid) ? pid : null;
}

/**
 * Reads the launch lock without following symlinks and without parsing an
 * oversized file. A missing file, a complete record and garbage are distinct:
 * garbage must be reclaimed, not mistaken for "another launcher holds it".
 */
function readLaunchLock(path: string): LaunchLockRead {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "corrupt" };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > LOCK_MAX_BYTES) {
    return { kind: "corrupt" };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "corrupt" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "corrupt" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "corrupt" };
  }
  const value = parsed as Record<string, unknown>;
  const pid = value["pid"];
  const startedAt = value["started_at"];
  const expiresAt = value["expires_at"];
  if (
    typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
    typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) ||
    typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)
  ) {
    return { kind: "corrupt" };
  }
  return { kind: "lock", lock: { pid, started_at: startedAt, expires_at: expiresAt } };
}

/**
 * Publishes a complete lock record. The record is written to a private file
 * and linked into place, so a reader never observes a half-written lock. The
 * link also reports `EEXIST` when a concurrent launcher won the race.
 */
function writeLaunchLock(path: string, lock: LaunchLock): LockWrite {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeSync(fd, JSON.stringify(lock));
    closeSync(fd);
    fd = null;
    linkSync(temporary, path);
    return "created";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "failed";
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Already closed or the open failed before assigning a descriptor.
      }
    }
    removeQuietly(temporary);
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Another launcher removed it first.
  }
}

/**
 * Takes the launch lock. A held, unexpired lock owned by a live pid means
 * another host process is already starting the kernel. A dead or expired
 * owner and a corrupt record are reclaimed while holding `launch.lock.reclaim`
 * so two launchers can never remove each other's fresh replacement.
 */
function acquireLaunchLock(
  home: string,
  now: number,
  alive: (pid: number) => boolean
): LockAcquisition {
  const directory = runtimeDirectory(home);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    return { ok: false, held: false, detail: "runtime_dir_create_failed" };
  }
  return acquireLaunchLockAt(launchLockPath(home), now, alive, 0);
}

function acquireLaunchLockAt(
  path: string,
  now: number,
  alive: (pid: number) => boolean,
  depth: number
): LockAcquisition {
  const lock: LaunchLock = {
    pid: process.pid,
    started_at: now,
    expires_at: now + LAUNCH_LEASE_MS
  };
  for (let attempt = 0; attempt < LOCK_WRITE_ATTEMPTS; attempt += 1) {
    const write = writeLaunchLock(path, lock);
    if (write === "created") return { ok: true, lock };
    if (write === "failed") {
      return { ok: false, held: false, detail: "launch_lock_write_failed" };
    }

    const current = readLaunchLock(path);
    if (current.kind === "missing") {
      // The lock vanished between the link and the read; try to publish again.
      continue;
    }
    if (current.kind === "lock" && current.lock.expires_at > now && alive(current.lock.pid)) {
      return { ok: false, held: true, detail: "launch_in_progress" };
    }
    if (depth >= MAX_LOCK_DEPTH) {
      return { ok: false, held: true, detail: "launch_lock_busy" };
    }

    const reclaim = reclaimLaunchLockAt(path, lock, now, alive, depth);
    if (reclaim.kind === "acquired") return { ok: true, lock };
    if (reclaim.kind === "conflict") {
      return { ok: false, held: true, detail: "launch_in_progress" };
    }
    return { ok: false, held: false, detail: reclaim.detail };
  }
  return { ok: false, held: true, detail: "launch_lock_busy" };
}

/**
 * Replaces a stale or corrupt lock while holding the reclamation lock. The
 * canonical record is re-read under that lock: a concurrent launcher that
 * already installed a fresh record wins, and this launcher leaves it alone.
 */
function reclaimLaunchLockAt(
  path: string,
  lock: LaunchLock,
  now: number,
  alive: (pid: number) => boolean,
  depth: number
): LockReclaim {
  const reclaimPath = `${path}${RECLAIM_LOCK_SUFFIX}`;
  const reclaim = acquireLaunchLockAt(reclaimPath, now, alive, depth + 1);
  if (!reclaim.ok) {
    return reclaim.held
      ? { kind: "conflict" }
      : { kind: "failed", detail: reclaim.detail };
  }
  try {
    const current = readLaunchLock(path);
    if (current.kind === "lock" && current.lock.expires_at > now && alive(current.lock.pid)) {
      return { kind: "conflict" };
    }
    if (current.kind !== "missing") {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return { kind: "failed", detail: "launch_lock_corrupt" };
        }
      }
    }
    const write = writeLaunchLock(path, lock);
    if (write === "created") return { kind: "acquired" };
    return write === "exists"
      ? { kind: "conflict" }
      : { kind: "failed", detail: "launch_lock_write_failed" };
  } finally {
    releaseLaunchLockAt(reclaimPath, reclaim.lock);
  }
}

function releaseLaunchLock(home: string, lock: LaunchLock): void {
  releaseLaunchLockAt(launchLockPath(home), lock);
}

function releaseLaunchLockAt(path: string, lock: LaunchLock): void {
  const current = readLaunchLock(path);
  if (
    current.kind === "lock" &&
    current.lock.pid === lock.pid &&
    current.lock.started_at === lock.started_at
  ) {
    removeQuietly(path);
  }
}

function hasListenableSocket(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isSocket();
  } catch {
    return false;
  }
}

/**
 * Ensures a kernel is reachable for this config. Safe to call from every host
 * process: a live endpoint returns immediately, one launcher spawns, and the
 * rest wait for the same endpoint.
 */
export async function ensureKernelRunning(
  config: HostRuntimeConfig,
  options: EnsureKernelRunningOptions = {}
): Promise<KernelLaunchOutcome> {
  const env = options.env ?? process.env;
  if (env[KERNEL_LAUNCH_DISABLED_ENV] === "1") {
    return { state: "disabled", pid: null, detail: "env_disabled" };
  }
  const launch = config.kernel_launch;
  if (launch === undefined) {
    return { state: "unavailable", pid: null, detail: "kernel_launch_absent" };
  }
  const home = config.ipc.evoplug_home;
  const now = options.now ?? nowDefault;
  const alive = options.is_process_alive ?? isProcessAlive;
  const sleep = options.sleep_ms ?? sleepDefault;
  const spawnProcess = options.spawn_process ?? spawn;
  const budget = options.wait_ms === undefined ? DEFAULT_WAIT_MS : Math.max(0, options.wait_ms);

  const running = liveEndpointPid(home, alive);
  if (running !== null) {
    return { state: "running", pid: running, detail: null };
  }

  const acquisition = acquireLaunchLock(home, now(), alive);
  if (!acquisition.ok) {
    if (!acquisition.held) {
      return { state: "failed", pid: null, detail: acquisition.detail };
    }
    // Another process is starting the kernel. Wait no longer than the caller's
    // budget and let the next hook see the finished endpoint.
    const deadline = now() + budget;
    for (;;) {
      const pid = liveEndpointPid(home, alive);
      if (pid !== null) return { state: "launched", pid, detail: "launched_by_peer" };
      if (now() >= deadline) return { state: "launching", pid: null, detail: acquisition.detail };
      await sleep(POLL_INTERVAL_MS);
    }
  }

  const lock = acquisition.lock;
  let child: ChildProcess | null = null;
  let spawnError: string | null = null;
  try {
    const [command, ...args] = launch.argv;
    if (command === undefined) {
      releaseLaunchLock(home, lock);
      return { state: "failed", pid: null, detail: "launch_argv_empty" };
    }
    child = spawnProcess(command, args, {
      detached: true,
      stdio: "ignore",
      env,
      ...(launch.cwd === undefined ? {} : { cwd: launch.cwd })
    });
    child.once("error", (error: Error) => {
      spawnError = error.name;
    });
    child.unref();
  } catch (error) {
    spawnError = error instanceof Error ? error.name : "spawn_failed";
  }
  if (child === null) {
    releaseLaunchLock(home, lock);
    return { state: "failed", pid: null, detail: spawnError ?? "spawn_failed" };
  }

  const deadline = lock.started_at + budget;
  for (;;) {
    if (spawnError !== null) {
      releaseLaunchLock(home, lock);
      return { state: "failed", pid: null, detail: spawnError };
    }
    const pid = liveEndpointPid(home, alive);
    if (pid !== null) {
      releaseLaunchLock(home, lock);
      return { state: "launched", pid, detail: null };
    }
    // A launcher that already exited never writes the endpoint. Waiting out
    // the rest of the budget would delay every host hook by `wait_ms` and
    // hold the lock for a kernel that cannot come up. (`signalCode` is also
    // read because a child killed by a signal reports `exitCode === null`.)
    if (child.exitCode !== null || (child.signalCode ?? null) !== null) {
      break;
    }
    if (now() >= deadline) {
      break;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  // The endpoint may still be a few seconds away (first migration run). Keep
  // the lock so later hooks wait instead of spawning a second kernel; the
  // kernel itself also refuses a second writer.
  if (child.exitCode === null && (child.signalCode ?? null) === null && child.pid !== undefined) {
    return { state: "launching", pid: child.pid, detail: "startup_grace" };
  }
  releaseLaunchLock(home, lock);
  return { state: "failed", pid: null, detail: "kernel_exited" };
}

/** True when `path` is a live kernel socket, used by diagnostics and tests. */
export function kernelSocketPresent(home: string): boolean {
  return hasListenableSocket(join(runtimeDirectory(home), SOCKET_FILE_NAME));
}
