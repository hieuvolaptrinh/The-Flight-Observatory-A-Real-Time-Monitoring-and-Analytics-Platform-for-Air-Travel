import { API_BASE } from "./flight-types";

export type ApiErrorDetail = { code: string; field: string | null; message: string };
export type ApiResponse<T> = {
  code: number;
  message: string;
  data: T;
  errors: ApiErrorDetail[] | null;
};

export class ApiError extends Error {
  constructor(public status: number, message: string, public errors: ApiErrorDetail[] = []) {
    const details = errors.filter((item) => item.field || item.message !== message)
      .map((item) => item.field ? `${item.field}: ${item.message}` : item.message);
    super([message, ...details].join("\n"));
    this.name = "ApiError";
  }
}

function isEnvelope(body: unknown, status: number): body is ApiResponse<unknown> {
  if (!body || typeof body !== "object") return false;
  const value = body as Record<string, unknown>;
  return value.code === status && typeof value.message === "string" && "data" in value &&
    (value.errors === null || (Array.isArray(value.errors) && value.errors.every((item) =>
      item && typeof item.code === "string" && typeof item.message === "string" &&
      (item.field === null || typeof item.field === "string"))));
}

// Shared by normal gateway calls and direct local ingestion calls.
export async function requestApiUrl<T>(url: string, options: RequestInit = {}): Promise<T> {
  const timeout = AbortSignal.timeout(options.method && options.method !== "GET" ? 65000 : 20000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(url, { ...options, cache: "no-store", signal });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError(0, "Unable to connect to the API. Please try again.");
  }
  if (response.status === 204 || (response.ok && options.method?.toUpperCase() === "HEAD")) return undefined as T;
  const body: unknown = await response.json().catch(() => null);
  if (!isEnvelope(body, response.status)) {
    throw new ApiError(response.status, response.ok ? "Invalid API response." : `Request failed (HTTP ${response.status}).`);
  }
  if (!response.ok) throw new ApiError(response.status, body.message, body.errors ?? []);
  if (body.errors !== null) throw new ApiError(response.status, "Invalid API response.");
  return body.data as T;
}

export function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  return requestApiUrl<T>(API_BASE.replace(/\/$/, "") + path, options);
}
