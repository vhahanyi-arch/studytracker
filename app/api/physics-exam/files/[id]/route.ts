import { NextResponse } from "next/server";
import { currentViewer } from "@/lib/session";
import { sql, ensureSchema } from "@/lib/db";
import { getFileBytes, getFileMeta, type StoredFileMeta } from "@/lib/physics-exam-storage";
import { teacherFor } from "@/lib/physics-exam-repository";
import { paperHasFile, studentMayOpen, submissionHasFile } from "@/lib/exam-paper-access";
import type { Paper, Submission } from "@/lib/physics-extraction-schema";

export const runtime = "nodejs";

const parseJson = <T,>(raw: unknown): T => (typeof raw === "string" ? JSON.parse(raw) : raw) as T;

// Exact structural access check for physics-exam files. Never authorizes via
// `payload::text LIKE` alone (which would match a UUID typed inside an answer's
// text field); every candidate row is verified against its actual file fields.
async function canAccessFile(
  userId: string,
  role: unknown,
  fileId: string,
  meta: StoredFileMeta,
): Promise<boolean> {
  if (role === "teacher") {
    if (meta.kind === "pdf" && meta.ownerId === userId) return true;
    const [papers, subs, jobs] = await Promise.all([
      sql`SELECT payload FROM physics_exam_papers WHERE teacher_id=${userId} AND payload::text LIKE ${"%" + fileId + "%"}`,
      sql`SELECT s.payload FROM physics_exam_submissions s JOIN physics_exam_papers p ON p.id = s.paper_id WHERE p.teacher_id=${userId} AND s.payload::text LIKE ${"%" + fileId + "%"}`,
      sql`SELECT payload FROM physics_exam_jobs WHERE teacher_id=${userId} AND payload::text LIKE ${"%" + fileId + "%"}`,
    ]);
    if (papers.some((row) => paperHasFile(parseJson<Paper>(row.payload), fileId))) return true;
    if (subs.some((row) => submissionHasFile(parseJson<Submission>(row.payload), fileId))) return true;
    return jobs.some((row) => {
      const payload = parseJson<{ files?: Paper["files"] }>(row.payload);
      return (payload.files ?? []).some((f) => f.file.id === fileId);
    });
  }
  if (role === "student") {
    // Student's own uploaded answer attachment (works in draft and after submit).
    if (meta.kind === "answer" && meta.ownerId === userId) return true;
    // Own submissions: check ONLY structured file fields, never answer text.
    const ownSubmissions = await sql`
      SELECT payload FROM physics_exam_submissions
      WHERE student_id=${userId} AND payload::text LIKE ${"%" + fileId + "%"}
    `;
    if (ownSubmissions.some((row) => submissionHasFile(parseJson<Submission>(row.payload), fileId))) return true;
    const myTeacherId = await teacherFor(userId);
    if (!myTeacherId) return false;
    // Only a published paper's question pages: not its mark scheme, and
    // nothing from a draft the teacher has not released.
    const teacherPapers = await sql`
      SELECT payload FROM physics_exam_papers
      WHERE teacher_id=${myTeacherId} AND status='ready' AND payload::text LIKE ${"%" + fileId + "%"}
    `;
    return teacherPapers.some((row) => studentMayOpen(parseJson<Paper>(row.payload), fileId));
  }
  return false;
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await currentViewer();
  if (!session) return NextResponse.json({ error: "Please sign in." }, { status: 401 });
  const { id } = await params;
  if (!/^[a-f0-9-]{36}$/.test(id)) return NextResponse.json({ error: "Invalid file ID." }, { status: 400 });
  await ensureSchema();
  const { userId, user } = session;
  try {
    const meta = await getFileMeta(id);
    const allowed = await canAccessFile(userId, user.publicMetadata.role, id, meta);
    if (!allowed) return NextResponse.json({ error: "File not found." }, { status: 404 });
    const bytes = await getFileBytes(id);
    const safeDispositionName = meta.name.replace(/["\r\n\\;]/g, "").slice(0, 180) || "file";
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "Content-Type": meta.mime,
        "Content-Disposition": `inline; filename="${safeDispositionName}"`,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json({ error: "File not found." }, { status: 404 });
  }
}
