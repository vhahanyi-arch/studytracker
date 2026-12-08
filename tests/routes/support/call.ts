// Calls a route handler as the browser would, signed in as `as`.
import { signIn } from "./fake-clerk";

// Each route types its own params ({ id } or none); the test passes the ones it needs.
type Handler = (request: Request, context: { params: Promise<any> }) => Promise<Response>;

export async function call(
  handler: Handler,
  options: { as?: string | null; method?: string; json?: unknown; raw?: string; form?: Record<string, string | File | File[]>; params?: Record<string, string>; query?: string } = {},
) {
  signIn(options.as ?? null);
  const init: RequestInit = { method: options.method ?? "POST" };
  if (options.json !== undefined || options.raw !== undefined) {
    // `raw` sends the text as it is, for a body that is not valid JSON.
    init.body = options.raw ?? JSON.stringify(options.json);
    init.headers = { "content-type": "application/json" };
  } else if (options.form) {
    const form = new FormData();
    for (const [key, value] of Object.entries(options.form))
      for (const item of Array.isArray(value) ? value : [value]) form.append(key, item);
    init.body = form;
  } else if (!options.method) init.method = "GET";
  const request = new Request(`http://localhost/api/test${options.query ? "?" + options.query : ""}`, init);
  const response = await handler(request, { params: Promise.resolve(options.params ?? {}) });
  const type = response.headers.get("content-type") ?? "";
  // Tests read whatever shape each route returns.
  const body: any = type.includes("json") ? await response.json() : await response.arrayBuffer();
  return { status: response.status, body, headers: response.headers };
}

export const pdf = (name: string) => new File([`%PDF-1.4 ${name}`], `${name}.pdf`, { type: "application/pdf" });
export const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71, name.length])], `${name}.png`, { type: "image/png" });

export const accounts = [
  { id: "t1", username: "tess", firstName: "Tess", lastName: "Teacher", publicMetadata: { role: "teacher" } },
  { id: "s1", username: "sam", firstName: "Sam", lastName: "Student", publicMetadata: { role: "student", teacherId: "t1" } },
  { id: "s2", username: "sia", firstName: "Sia", lastName: null, publicMetadata: { role: "student", teacherId: "t1" } },
  { id: "s3", username: "sol", firstName: null, lastName: null, publicMetadata: { role: "student", teacherId: "t1" } },
  { id: "x", username: "nobody", firstName: null, lastName: null, publicMetadata: {} },
];

// A second teacher with a student of their own, for tests of scoping between
// teachers. Kept out of `accounts`: the app is one teacher per deployment, and
// most tests assume it.
export const secondTeacher = [
  { id: "t2", username: "tom", firstName: "Tom", lastName: "Teacher", publicMetadata: { role: "teacher" } },
  { id: "s4", username: "sky", firstName: "Sky", lastName: "Student", publicMetadata: { role: "student", teacherId: "t2" } },
];
