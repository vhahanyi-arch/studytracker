import { currentViewer } from "@/lib/session";
import { get } from "@vercel/blob";
import { NextResponse } from "next/server";
import { ensureSchema, sql } from "@/lib/db";
import { submissionDrawingUrl } from "@/lib/assignment-files";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const session = await currentViewer();
  if (!session) return new NextResponse("Please sign in.", { status: 401 });
  const { userId, user } = session;
  const { id } = await context.params;
  const index = Math.max(
    0,
    Number(new URL(request.url).searchParams.get("index")) || 0,
  );
  await ensureSchema();
  const rows =
    user.publicMetadata.role === "teacher"
      ? await sql`SELECT s.assignment_id, s.student_id, s.answer_text FROM submissions s JOIN assignments a ON a.id = s.assignment_id WHERE s.id = ${id} AND a.teacher_id = ${userId}`
      : await sql`SELECT assignment_id, student_id, answer_text FROM submissions WHERE id = ${id} AND student_id = ${userId} AND status = 'published'`;
  if (!rows.length) return new NextResponse("Not found.", { status: 404 });
  // Only drawingUrl is read; the stored answer objects carry more than this.
  let answers: Array<{ drawingUrl?: string }> = [];
  try {
    const parsed = JSON.parse(String(rows[0].answer_text || "[]"));
    if (Array.isArray(parsed)) answers = parsed;
    // Malformed stored answers leave the list empty, which the lookup below
    // then reports as a missing drawing.
  } catch {}
  const url = submissionDrawingUrl(
    answers[index]?.drawingUrl,
    String(rows[0].assignment_id),
    String(rows[0].student_id),
  );
  if (!url) return new NextResponse("Drawing not found.", { status: 404 });
  const result = await get(url, { access: "private" });
  if (!result || result.statusCode !== 200)
    return new NextResponse("Drawing not found.", { status: 404 });
  return new NextResponse(result.stream, {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
