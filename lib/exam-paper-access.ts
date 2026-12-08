// What a student may see of an exam paper before submitting it. Answers stay
// on the server: the mark scheme's expected answers, accepted alternatives,
// numeric rules and notes are removed, and so is the mark-scheme PDF.
import type { Paper, Submission } from "./physics-extraction-schema";

export type StudentScheme = {
  questionId: string;
  kind: Paper["schemes"][number]["kind"];
  marks: number;
  // Step fields need an id, a label and a mark; the accepted answers do not travel.
  points: Array<{ id: string; description: string; marks: number; kind: string }>;
};
export type StudentPaper = Omit<Paper, "schemes" | "warnings" | "schemeCrops"> & { schemes: StudentScheme[] };

export function studentView(paper: Paper): StudentPaper {
  const { schemes, warnings: _warnings, schemeCrops: _schemeCrops, ...rest } = paper;
  return {
    ...rest,
    files: paper.files.filter((f) => f.role !== "scheme"),
    schemes: schemes.map((s) => ({
      questionId: s.questionId, kind: s.kind, marks: s.marks,
      // Only stepped parts need their points, as the labels of the step
      // fields. Elsewhere a point is a line of the mark scheme ("A1 = 0.87 s"
      // on a paper read without AI), so it stays on the server.
      points: s.kind !== "stepped" ? [] : s.points.map((p) => ({ id: p.id, description: p.description, marks: p.marks, kind: p.kind })),
    })),
  };
}

/**
 * Every stored file that belongs to a paper, for deleting it: its PDFs, and
 * each submission's answer photos and whole-paper pages.
 */
export function filesOfPaper(paper: Pick<Paper, "files">, submissions: Submission[]): string[] {
  return [...new Set([
    ...paper.files.map((f) => f.file.id),
    ...submissions.flatMap((s) => [...s.answers.flatMap((a) => (a.file ? [a.file.id] : [])), ...(s.wholePaperFiles ?? []).map((f) => f.id)]),
  ])];
}

/**
 * Whether a student may open this file of their teacher's paper: only once it
 * is published, and never the mark scheme. A combined PDF holds the scheme
 * too, which is why the upload screen recommends separate files.
 */
export function studentMayOpen(paper: Pick<Paper, "status" | "files">, fileId: string) {
  return paper.status === "ready" && paper.files.some((f) => f.file.id === fileId && f.role !== "scheme");
}

/**
 * Exact structural file-id checks on papers, submissions and drafts. Never use
 * substring search on serialized payloads (`payload::text LIKE`), because an
 * answer's text field can contain any UUID and would grant access to another
 * user's or paper's private file.
 */
export function paperHasFile(paper: Pick<Paper, "files">, fileId: string): boolean {
  return paper.files.some((f) => f.file.id === fileId);
}

export function submissionHasFile(
  submission: Pick<Submission, "answers" | "wholePaperFiles">,
  fileId: string,
): boolean {
  return (
    submission.answers.some((a) => a.file?.id === fileId) ||
    (submission.wholePaperFiles ?? []).some((f) => f.id === fileId)
  );
}

export function draftHasFile(
  draft: {
    answers?: Record<string, { file?: { id?: string } | null }>;
    wholePaperFiles?: Array<{ id?: string }>;
  } | null | undefined,
  fileId: string,
): boolean {
  if (!draft) return false;
  const inAnswers = Object.values(draft.answers ?? {}).some((a) => a?.file?.id === fileId);
  const inWhole = (draft.wholePaperFiles ?? []).some((f) => f?.id === fileId);
  return inAnswers || inWhole;
}

/**
 * Whether a student may attach a stored file to their physics-exam submission.
 * New uploads record `kind: "answer"` and `ownerId`; legacy files uploaded
 * before those fields existed are allowed only when referenced in the student's
 * own draft and absent from every paper and other student's submission.
 */
export function canStudentAttachFile(
  meta: { ownerId?: string; kind?: string },
  userId: string,
  legacyAllowed: boolean,
): boolean {
  if (meta.kind && meta.kind !== "answer") return false;
  if (meta.ownerId) return meta.ownerId === userId;
  return legacyAllowed;
}
