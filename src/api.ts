// Identifies this page load, so the server can retire the sessions of earlier ones.
const pageId = crypto.randomUUID();

async function send(
  path: string,
  body: unknown,
  signal?: AbortSignal,
  method?: string,
) {
  const response = await fetch(`/api${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      "Content-Type": "application/json",
      "X-Exql-Client": "1",
      "X-Exql-Page": pageId,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
  });
  if (!response.ok) {
    // A proxy or crash can answer without ExQL's error body, or with other JSON.
    const body: unknown = await response.json().catch(() => null);
    throw new Error(
      typeof body === "object" &&
        body !== null &&
        "error" in body &&
        typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status})`,
    );
  }
  return response;
}
export async function request<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: string,
): Promise<T> {
  const response = await send(path, body, signal, method);
  return response.status === 204
    ? (undefined as T)
    : (response.json() as Promise<T>);
}
export async function exportText(
  path: string,
  body: unknown,
  signal: AbortSignal,
) {
  return (await send(path, body, signal)).text();
}
export async function download(
  path: string,
  body: unknown,
  name: string,
  signal: AbortSignal,
) {
  const response = await send(path, body, signal);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
