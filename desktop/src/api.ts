// The app's own commands (src-tauri/src/lib.rs).

import { Channel, invoke } from "@tauri-apps/api/core";
import type { PhoneInfo, RemoteStat } from "./guides/engine.ts";

export interface Progress {
  stage: "listing" | "hashing" | "copying";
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
  known: number;
  refused: number;
  cancelled: boolean;
  folder: string | null;
  failed: [string, string][];
}

/** Where the copy goes: a folder here, or one on the server (`/My files/Phone`). */
export type Target = { folder: string } | { server: string };

/** Where the server's app password is kept: nowhere means until the app quits. */
export type Keep = "keychain" | "file" | "nowhere";

export interface ServerInfo {
  url: string;
  user: string;
  keep: Keep;
}

export const serverAccount = () => invoke<ServerInfo | null>("server_account");
/** Asked to connect: the code shown here and in the browser, the page to allow it on. */
export interface Asked {
  code: string;
  secret: string;
  page: string;
}

export const serverConnect = (url: string) => invoke<Asked>("server_connect", { url });
export const serverConnectAnswer = (url: string, secret: string, keep: Keep) =>
  invoke<"waiting" | "denied" | "connected">("server_connect_answer", { url, secret, keep });
export const serverKeep = (keep: Keep) => invoke<ServerInfo>("server_keep", { keep });
export const serverSignOut = () => invoke<void>("server_sign_out");
export const serverFolders = (path: string) => invoke<string[]>("server_folders", { path });

export const phones = () => invoke<PhoneInfo[]>("phones");
export const stat = (id: string, path: string) =>
  invoke<RemoteStat | null>("phone_stat", { id, path });
export const findDir = (id: string, name: string) =>
  invoke<string | null>("phone_find_dir", { id, name });
export const openApp = (id: string, pkg: string) =>
  invoke<void>("phone_open_app", { id, package: pkg });
export const cancelBackup = () => invoke<void>("cancel_backup");

export function backup(
  args: { id: string; paths: string[]; target: Target; phone: string },
  onProgress: (p: Progress) => void,
): Promise<Summary> {
  const channel = new Channel<Progress>();
  channel.onmessage = onProgress;
  return invoke<Summary>("backup", { ...args, onProgress: channel });
}
