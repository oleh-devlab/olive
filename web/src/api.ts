export class ApiError extends Error {
  status: number;
  // The rest of what the server answered, such as the item a refused edit
  // clashed with.
  data: Record<string, unknown>;

  constructor(message: string, status = 0, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const options: RequestInit = { method, headers: {}, credentials: "same-origin" };
  if (body !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new ApiError("The server is not responding.");
  }

  if (response.status === 204) return null as T;

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const answer = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    throw new ApiError(answer.error || `Error ${response.status}`, response.status, answer);
  }
  return data as T;
}
