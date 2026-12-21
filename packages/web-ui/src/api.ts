// The API client of the web apps: JSON in and out, the X-Allod header on changes, errors as
// ApiError with the server's message.

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Listener = () => void;
const unauthorized = new Set<Listener>();

/** Called when the server says the session is gone, so the app can show the sign-in page. */
export function onUnauthorized(listener: Listener): () => void {
  unauthorized.add(listener);
  return () => unauthorized.delete(listener);
}

export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  init: RequestInit = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (method !== "GET") headers["x-allod"] = "1";
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    throw new ApiError(0, "The server can't be reached. Check the connection and try again.");
  }
  const type = res.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await res.json().catch(() => ({})) : {};
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/api/login")) for (const l of unauthorized) l();
    const message = (data as { error?: string }).error;
    // The server writes its messages in lower case, to be read as sentences here.
    throw new ApiError(
      res.status,
      message ? message.charAt(0).toUpperCase() + message.slice(1) : `Error ${res.status}`,
    );
  }
  return data as T;
}

export const get = <T>(path: string) => api<T>("GET", path);
export const post = <T>(path: string, body?: unknown) => api<T>("POST", path, body ?? {});
export const put = <T>(path: string, body?: unknown) => api<T>("PUT", path, body ?? {});
export const patch = <T>(path: string, body?: unknown) => api<T>("PATCH", path, body ?? {});
export const del = <T>(path: string) => api<T>("DELETE", path);

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export interface Library {
  id: number;
  app: "photos" | "messages" | "files" | "mail" | "notes" | "calendar" | "contacts";
  name: string;
  path: string;
  ownerId: number | null;
  role: "owner" | "read" | "write";
  /** Anything in it yet (from /api/me). */
  filled?: boolean;
}

export interface User {
  id: number;
  username: string;
  displayName: string;
  isAdmin: boolean;
  quotaBytes: number | null;
  disabled: boolean;
  createdAt: string;
}
