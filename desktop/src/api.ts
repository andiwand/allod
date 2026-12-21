// The app's own commands (src-tauri/src/lib.rs).

import { Channel, invoke } from "@tauri-apps/api/core";
import type { PhoneInfo, RemoteStat } from "./guides/engine.ts";

export interface Progress {
  files: number;
  filesTotal: number;
  bytes: number;
  bytesTotal: number;
  current: string | null;
}

export interface Summary {
  copied: number;
  kept: number;
  bytes: number;
  cancelled: boolean;
  folder: string | null;
  failed: [string, string][];
}

export const phones = () => invoke<PhoneInfo[]>("phones");
export const stat = (id: string, path: string) =>
  invoke<RemoteStat | null>("phone_stat", { id, path });
export const findDir = (id: string, name: string) =>
  invoke<string | null>("phone_find_dir", { id, name });
export const openApp = (id: string, pkg: string) =>
  invoke<void>("phone_open_app", { id, package: pkg });
export const cancelBackup = () => invoke<void>("cancel_backup");

export function backup(
  args: { id: string; paths: string[]; target: string; phone: string },
  onProgress: (p: Progress) => void,
): Promise<Summary> {
  const channel = new Channel<Progress>();
  channel.onmessage = onProgress;
  return invoke<Summary>("backup", { ...args, onProgress: channel });
}
