// Uploads in chunks, resuming where the server says it is (after a dropped connection or a
// reload with the same file chosen again).

import { ApiError, post } from "@allod/web-ui";

const CHUNK = 8 * 1024 * 1024;

export interface UploadInfo {
  id: string;
  name: string;
  size: number;
  received: number;
}

export async function upload(
  file: File,
  onProgress: (received: number) => void,
  signal?: AbortSignal,
  existing?: UploadInfo,
): Promise<UploadInfo> {
  let info =
    existing ??
    (await post<{ upload: UploadInfo }>("/api/uploads", { name: file.name, size: file.size }))
      .upload;
  let offset = info.received;
  let failures = 0;
  while (offset < file.size) {
    if (signal?.aborted) throw new DOMException("cancelled", "AbortError");
    const end = Math.min(offset + CHUNK, file.size) - 1;
    try {
      const res = await fetch(`/api/uploads/${info.id}`, {
        method: "PUT",
        headers: { "x-allod": "1", "content-range": `bytes ${offset}-${end}/${file.size}` },
        body: file.slice(offset, end + 1),
        credentials: "same-origin",
        ...(signal ? { signal } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as { upload?: UploadInfo; error?: string };
      if (res.status === 409) {
        // The server has a different offset: continue from there.
        const expected = Number(/expected offset (\d+)/.exec(data.error ?? "")?.[1]);
        if (Number.isFinite(expected)) {
          offset = expected;
          continue;
        }
      }
      if (!res.ok || !data.upload)
        throw new ApiError(res.status, data.error ?? `Error ${res.status}`);
      info = data.upload;
      offset = info.received;
      failures = 0;
      onProgress(offset);
    } catch (error) {
      if ((error as Error).name === "AbortError") throw error;
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      )
        throw error;
      failures++;
      if (failures > 8) throw error;
      // Wait a little longer each time, then ask again.
      await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** failures)));
    }
  }
  return info;
}
