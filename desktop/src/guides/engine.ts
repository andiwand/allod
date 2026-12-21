// Runs a guide's checks against the phone. Pure but for what `Phone` asks the phone, so it is
// tested without one.

import type { Check, Guide, Step } from "./types.ts";

export interface PhoneInfo {
  id: string;
  state: "ready" | "unauthorized" | "busy" | "noperm" | "offline";
  model: string | null;
}

export interface RemoteStat {
  path: string;
  size: number;
  /** Seconds since 1970. */
  mtime: number;
}

export interface Context {
  phones: PhoneInfo[];
  /** The phone the guide is for: the first ready one unless one was chosen. */
  phone: PhoneInfo | undefined;
  /** What earlier steps found ({signal}). */
  vars: Record<string, string>;
  target: string | undefined;
  copied: boolean;
  /** When the current step began, in seconds. */
  startedAt: number;
  now: number;
  stat(path: string): Promise<RemoteStat | null>;
  findDir(name: string): Promise<string | null>;
}

/** A path with {name}s filled in; undefined while one isn't known. */
export function expand(path: string, vars: Record<string, string>): string | undefined {
  let missing = false;
  const out = path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = vars[name];
    if (v === undefined) missing = true;
    return v ?? "";
  });
  return missing ? undefined : out;
}

/** Whether a check holds. A find-dir that holds records what it found in `ctx.vars`. */
export async function holds(check: Check, ctx: Context): Promise<boolean> {
  const ready = ctx.phone?.state === "ready";
  switch (check.kind) {
    case "phone-seen":
      return ctx.phone !== undefined;
    case "phone-ready":
      return ready;
    case "exists": {
      const path = expand(check.path, ctx.vars);
      return ready && path !== undefined && (await ctx.stat(path)) !== null;
    }
    case "fresh": {
      const path = expand(check.path, ctx.vars);
      if (!ready || path === undefined) return false;
      const s = await ctx.stat(path);
      if (!s) return false;
      // A few seconds of leeway: the phone's clock and this computer's differ a little.
      return s.mtime >= ctx.now - check.hours * 3600 || s.mtime >= ctx.startedAt - 5;
    }
    case "find-dir": {
      if (!ready) return false;
      const found = await ctx.findDir(check.name);
      if (found) ctx.vars[check.as] = found;
      return found !== null;
    }
    case "target":
      return ctx.target !== undefined;
    case "copied":
      return ctx.copied;
    case "done":
      return false;
  }
}

/** The step to show: the first one not done. Undefined when all are. */
export function current(guide: Guide, done: ReadonlySet<string>): Step | undefined {
  return guide.steps.find((s) => !done.has(s.id));
}

/**
 * Moves on as far as the checks hold: from the current step, each one that holds is done.
 * Returns the steps done now. A step a check of the phone needs waits while there is none.
 */
export async function advance(guide: Guide, done: Set<string>, ctx: Context): Promise<string[]> {
  const now: string[] = [];
  for (let step = current(guide, done); step; step = current(guide, done)) {
    if (!(await holds(step.check, ctx))) break;
    done.add(step.id);
    now.push(step.id);
    ctx.startedAt = ctx.now;
  }
  return now;
}

/** The hints of a step that hold now. */
export async function hintsFor(step: Step, ctx: Context): Promise<string[]> {
  const out: string[] = [];
  for (const h of step.hints ?? []) if (await holds(h.when, ctx)) out.push(h.text);
  return out;
}

/** The phone a guide is for: the chosen one if still there, else the first ready, else any. */
export function pickPhone(phones: PhoneInfo[], chosen: string | undefined): PhoneInfo | undefined {
  return (
    phones.find((p) => p.id === chosen) ?? phones.find((p) => p.state === "ready") ?? phones[0]
  );
}
