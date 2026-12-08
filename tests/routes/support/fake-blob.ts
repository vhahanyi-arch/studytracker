// Stands in for @vercel/blob: records each upload and deletion, keeps stored
// pathnames and byte contents in memory so list() and get() work for real
// route handlers.
export const uploads: string[] = [];
export const deleted: string[] = [];
export const stored = new Set<string>();
export const contents = new Map<string, { bytes: Buffer; contentType: string }>();
export const BASE = "https://store.private.blob.vercel-storage.com/";

async function toBuffer(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body && typeof (body as Blob).arrayBuffer === "function") {
    return Buffer.from(await (body as Blob).arrayBuffer());
  }
  return Buffer.alloc(0);
}

export async function put(
  pathname: string,
  body?: unknown,
  options?: { contentType?: string },
) {
  uploads.push(pathname);
  stored.add(pathname);
  const bytes = await toBuffer(body);
  const bodyType =
    body && typeof body === "object" && "type" in body && typeof (body as { type?: unknown }).type === "string"
      ? (body as { type: string }).type
      : "";
  const contentType = options?.contentType || bodyType || "application/octet-stream";
  contents.set(pathname, { bytes, contentType });
  return { url: BASE + pathname, pathname };
}

export async function del(urls: string | string[]) {
  for (const url of [urls].flat()) {
    deleted.push(url);
    const key = url.replace(BASE, "");
    stored.delete(key);
    contents.delete(key);
  }
}

export async function list({ prefix = "" }: { prefix?: string; cursor?: string; limit?: number } = {}) {
  const blobs = [...stored].filter((pathname) => pathname.startsWith(prefix)).map((pathname) => ({ url: BASE + pathname, pathname }));
  return { blobs, cursor: undefined, hasMore: false };
}

export async function get(urlOrPathname: string) {
  const key = urlOrPathname.replace(BASE, "").replace(/^\/+/, "");
  const entry = contents.get(key);
  if (!entry) return null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(entry.bytes));
      controller.close();
    },
  });
  return {
    statusCode: 200,
    stream,
    blob: { contentType: entry.contentType, pathname: key, url: BASE + key },
  };
}
