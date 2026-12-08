// Phase A security gates: drawingUrl injection, physics-exam file access
// bypasses, attachment role checks, mustChangePassword enforcement, and
// homework upload pathname / store-host validation — all through the real
// route handlers on PGlite.
import "./support/redirect";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { freshDatabase, sql } from "./support/fake-db";
import { setAccounts, clerkUpdates } from "./support/fake-clerk";
import { BASE, contents, stored, put } from "./support/fake-blob";
import { call, pdf, accounts, secondTeacher } from "./support/call";
import * as assignments from "@/app/api/assignments/route";
import * as questions from "@/app/api/assignments/[id]/questions/route";
import * as assigned from "@/app/api/assignments/[id]/students/route";
import * as submit from "@/app/api/assignments/[id]/submit/route";
import * as drawing from "@/app/api/submissions/[id]/drawing/route";
import * as handwritten from "@/app/api/submissions/[id]/handwritten/route";
import * as physicsExam from "@/app/api/physics-exam/route";
import * as physicsExamFile from "@/app/api/physics-exam/files/[id]/route";
import * as passwordRoute from "@/app/api/account/password/route";
import * as adminUsers from "@/app/api/admin/users/route";
import * as checklist from "@/app/api/physics/checklist/route";
import * as roster from "@/app/api/lower-secondary/students/route";
import { insertPaper, saveExamDraft } from "@/lib/physics-exam-repository";
import { storeFile } from "@/lib/physics-exam-storage";
import { isValidHomeworkUploadPathname, storePathname } from "@/lib/assignment-files";
import type { Paper } from "@/lib/physics-extraction-schema";

const PNG_1X1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const REAL_PNG = () =>
  new File(
    [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])],
    "work.png",
    { type: "image/png" },
  );

beforeEach(async () => {
  await freshDatabase();
  stored.clear();
  contents.clear();
  setAccounts([...accounts, ...secondTeacher]);
});

async function mcqAssignment() {
  const created = await call(assignments.POST, {
    as: "t1",
    form: {
      title: "MCQ Paper",
      className: "10A",
      profile: "igcse-physics-0625",
      paperMode: "multiple_choice",
      paper: pdf("question-paper-secret"),
      scheme: pdf("mark-scheme-secret"),
    },
  });
  assert.equal(created.status, 200);
  const id = created.body.id as string;
  assert.equal(
    (
      await call(questions.POST, {
        as: "t1",
        params: { id },
        json: { questions: [{ label: "1", marks: 1, page_number: 1, expected_answer: "A" }] },
      })
    ).status,
    200,
  );
  assert.equal(
    (await call(assigned.POST, { as: "t1", params: { id }, json: { studentIds: ["s1", "s2"] } })).status,
    200,
  );
  return id;
}

test("drawingUrl injection in submit cannot read mark schemes or other private blobs", async () => {
  const id = await mcqAssignment();
  // Attempt to inject a deterministic mark-scheme pathname and full Blob URL.
  const submitted = await call(submit.POST, {
    as: "s1",
    params: { id },
    form: {
      answers: JSON.stringify([
        {
          question: "1",
          answer: "A",
          drawingUrl: `assignments/${id}/mark-scheme.pdf`,
        },
        {
          question: "2",
          answer: "B",
          drawingUrl: `${BASE}assignments/${id}/mark-scheme.pdf`,
        },
      ]),
    },
  });
  assert.equal(submitted.status, 200);
  const [storedRow] = await sql`SELECT id, answer_text FROM submissions WHERE assignment_id = ${id} AND student_id = 's1'`;
  const submissionId = String(storedRow.id);

  // drawingUrl must have been stripped before storing in submissions.answer_text.
  const storedAnswers = JSON.parse(String(storedRow.answer_text));
  assert.equal(storedAnswers[0].drawingUrl, undefined);
  assert.equal(storedAnswers[1].drawingUrl, undefined);

  assert.equal((await call(drawing.GET, { as: "s1", params: { id: submissionId }, query: "index=0" })).status, 404);
  assert.equal((await call(drawing.GET, { as: "s1", params: { id: submissionId }, query: "index=1" })).status, 404);

  // Defense in depth: even if a DB row directly contained a tampered drawingUrl
  // pointing at a mark scheme or another student's drawing, drawing/route refuses it.
  await put(`submissions/${id}/s2/drawing-1-123.png`, Buffer.from("other-student"), { contentType: "image/png" });
  await sql`
    UPDATE submissions
    SET answer_text = ${JSON.stringify([
      { question: "1", answer: "A", drawingUrl: `${BASE}assignments/${id}/mark-scheme.pdf` },
      { question: "2", answer: "B", drawingUrl: `assignments/${id}/mark-scheme.pdf` },
      { question: "3", answer: "C", drawingUrl: `${BASE}submissions/${id}/s2/drawing-1-123.png` },
    ])}
    WHERE id = ${submissionId}
  `;
  for (const idx of [0, 1, 2]) {
    assert.equal(
      (await call(drawing.GET, { as: "s1", params: { id: submissionId }, query: `index=${idx}` })).status,
      404,
      `tampered drawing index ${idx} must be refused`,
    );
  }
});

test("legitimate drawing submission streams back with nosniff and sanitizes handwritten filenames", async () => {
  const id = await mcqAssignment();
  const traversalFile = new File([new Uint8Array([137, 80, 78, 71, 1])], "../../assignments/escape.png", {
    type: "image/png",
  });
  const submitted = await call(submit.POST, {
    as: "s1",
    params: { id },
    form: {
      answers: JSON.stringify([{ question: "1", answer: "A", drawing: PNG_1X1 }]),
      handwritten: traversalFile,
    },
  });
  assert.equal(submitted.status, 200);
  const [subRow] = await sql`SELECT id FROM submissions WHERE assignment_id = ${id} AND student_id = 's1'`;
  const submissionId = String(subRow.id);

  // Handwritten upload path stayed safely under submissions/<id>/s1/.
  const uploadedHandwritten = [...stored].find((p) => p.includes("handwritten-page-1"));
  assert.ok(uploadedHandwritten?.startsWith(`submissions/${id}/s1/`), `path escaped: ${uploadedHandwritten}`);
  assert.ok(!uploadedHandwritten!.includes(".."), "no traversal segment");

  const img = await call(drawing.GET, { as: "s1", params: { id: submissionId }, query: "index=0" });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("x-content-type-options"), "nosniff");

  const hw = await call(handwritten.GET, { as: "s1", params: { id: submissionId }, query: "page=0" });
  assert.equal(hw.status, 200);
  assert.equal(hw.headers.get("x-content-type-options"), "nosniff");
});

async function seedPhysicsExamPaper(teacherId: string, status: "draft" | "ready") {
  const qFile = await storeFile(pdf("qp-doc"), "pdf", teacherId);
  const msFile = await storeFile(pdf("ms-doc"), "pdf", teacherId);
  const paper: Paper = {
    id: crypto.randomUUID(),
    title: "0625 Paper 4",
    syllabus: "0625",
    status,
    revision: 1,
    createdAt: new Date().toISOString(),
    warnings: [],
    files: [
      { role: "questions", file: qFile },
      { role: "scheme", file: msFile },
    ],
    questions: [
      {
        id: "q1",
        text: "Calculate the speed.",
        context: "",
        marks: 2,
        topic: "Motion",
        sourcePages: [1],
        references: [],
        issues: [],
      },
    ],
    schemes: [
      {
        questionId: "q1",
        raw: "5 m/s",
        expected: "5 m/s",
        marks: 2,
        kind: "exact",
        numeric: null,
        accepted: ["5 m/s"],
        points: [],
        notes: [],
        unresolvedRules: [],
        finalAnswerAwardsAll: true,
        sourcePages: [1],
      },
    ],
  };
  await insertPaper(teacherId, paper);
  return { paper, qFile, msFile };
}

test("physics-exam attachment requires a linked student and stamps ownership metadata", async () => {
  // Signed out, no role, teacher, and unlinked student are all refused.
  assert.equal((await call(physicsExam.POST, { as: null, form: { action: "attachment", file: REAL_PNG() } })).status, 401);
  assert.equal((await call(physicsExam.POST, { as: "x", form: { action: "attachment", file: REAL_PNG() } })).status, 403);
  assert.equal((await call(physicsExam.POST, { as: "t1", form: { action: "attachment", file: REAL_PNG() } })).status, 403);
  assert.equal((await call(physicsExam.POST, { as: "s1", form: { action: "attachment", file: REAL_PNG() } })).status, 403);

  // Enroll s1 with t1, then upload succeeds.
  assert.equal((await call(roster.POST, { as: "t1", json: { stage: 8, studentIds: ["s1", "s2"] } })).status, 200);
  const uploaded = await call(physicsExam.POST, { as: "s1", form: { action: "attachment", file: REAL_PNG() } });
  assert.equal(uploaded.status, 200);
  const fileId = uploaded.body.file.id as string;

  // Own student can view draft attachment before submitting; other student cannot.
  const ownView = await call(physicsExamFile.GET, { as: "s1", params: { id: fileId } });
  assert.equal(ownView.status, 200);
  assert.equal(ownView.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await call(physicsExamFile.GET, { as: "s2", params: { id: fileId } })).status, 404);
});

test("physics-exam files reject UUID-in-text LIKE bypass and foreign fileId hijack on submit", async () => {
  assert.equal((await call(roster.POST, { as: "t1", json: { stage: 8, studentIds: ["s1", "s2"] } })).status, 200);
  const ready = await seedPhysicsExamPaper("t1", "ready");
  const draft = await seedPhysicsExamPaper("t1", "draft");

  // s2 uploads a legitimate answer attachment.
  const s2Upload = await call(physicsExam.POST, { as: "s2", form: { action: "attachment", file: REAL_PNG() } });
  assert.equal(s2Upload.status, 200);
  const s2FileId = s2Upload.body.file.id as string;

  // s1 cannot hijack the mark scheme or s2's attachment via fileId or wholePaperFiles.
  for (const payload of [
    {
      action: "submit",
      paperId: ready.paper.id,
      name: "Sam Student",
      selfPractice: true,
      answers: [{ questionId: "q1", mode: "handwritten", text: "", steps: {}, fileId: ready.msFile.id }],
    },
    {
      action: "submit",
      paperId: ready.paper.id,
      name: "Sam Student",
      selfPractice: true,
      answers: [{ questionId: "q1", mode: "handwritten", text: "", steps: {}, fileId: s2FileId }],
    },
    {
      action: "submit",
      paperId: ready.paper.id,
      name: "Sam Student",
      selfPractice: true,
      answers: [{ questionId: "q1", mode: "handwritten", text: "", steps: {}, fileId: null }],
      wholePaperFiles: [ready.msFile.id],
    },
  ]) {
    const res = await call(physicsExam.POST, { as: "s1", json: payload });
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /Attached file not found/);
  }

  // s1 embeds the mark-scheme UUID, draft-paper UUID, and s2's file UUID inside
  // answer text/formula/working (the old `payload::text LIKE` bypass).
  const submitted = await call(physicsExam.POST, {
    as: "s1",
    json: {
      action: "submit",
      paperId: ready.paper.id,
      name: "Sam Student",
      selfPractice: true,
      answers: [
        {
          questionId: "q1",
          mode: "typed",
          text: `${ready.msFile.id} ${draft.qFile.id} ${s2FileId}`,
          formula: ready.msFile.id,
          working: draft.msFile.id,
          steps: {},
          fileId: null,
        },
      ],
    },
  });
  assert.equal(submitted.status, 200);

  // s1 can open the ready question paper, and NONE of the secret files.
  assert.equal((await call(physicsExamFile.GET, { as: "s1", params: { id: ready.qFile.id } })).status, 200);
  assert.equal((await call(physicsExamFile.GET, { as: "s1", params: { id: ready.msFile.id } })).status, 404);
  assert.equal((await call(physicsExamFile.GET, { as: "s1", params: { id: draft.qFile.id } })).status, 404);
  assert.equal((await call(physicsExamFile.GET, { as: "s1", params: { id: draft.msFile.id } })).status, 404);
  assert.equal((await call(physicsExamFile.GET, { as: "s1", params: { id: s2FileId } })).status, 404);

  // Own teacher t1 can read their own scheme and draft; another teacher t2 cannot.
  assert.equal((await call(physicsExamFile.GET, { as: "t1", params: { id: ready.msFile.id } })).status, 200);
  assert.equal((await call(physicsExamFile.GET, { as: "t1", params: { id: draft.qFile.id } })).status, 200);
  assert.equal((await call(physicsExamFile.GET, { as: "t2", params: { id: ready.msFile.id } })).status, 404);
});

test("legacy physics-exam files without ownerId cannot be hijacked from orphans or another student's draft", async () => {
  assert.equal((await call(roster.POST, { as: "t1", json: { stage: 8, studentIds: ["s1", "s2"] } })).status, 200);
  const ready = await seedPhysicsExamPaper("t1", "ready");

  // Simulate a pre-Phase-A orphaned teacher PDF (no ownerId, no kind in .json).
  const orphanId = crypto.randomUUID();
  await put(`physics-exam/${orphanId}`, Buffer.from("%PDF-1.4 orphan-scheme"), { contentType: "application/pdf" });
  await put(
    `physics-exam/${orphanId}.json`,
    JSON.stringify({ id: orphanId, name: "orphan-ms.pdf", mime: "application/pdf", size: 22 }),
    { contentType: "application/json" },
  );

  // Simulate a pre-Phase-A legacy attachment saved only in s2's draft.
  const s2LegacyId = crypto.randomUUID();
  await put(`physics-exam/${s2LegacyId}`, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), { contentType: "image/png" });
  await put(
    `physics-exam/${s2LegacyId}.json`,
    JSON.stringify({ id: s2LegacyId, name: "s2-work.png", mime: "image/png", size: 8 }),
    { contentType: "application/json" },
  );
  await saveExamDraft("s2", ready.paper.id, {
    answers: { q1: { file: { id: s2LegacyId, name: "s2-work.png", mime: "image/png", size: 8 } } },
  });

  // s1 cannot attach either the orphaned PDF or s2's legacy draft file.
  for (const fileId of [orphanId, s2LegacyId]) {
    const res = await call(physicsExam.POST, {
      as: "s1",
      json: {
        action: "submit",
        paperId: ready.paper.id,
        name: "Sam Student",
        selfPractice: true,
        answers: [{ questionId: "q1", mode: "handwritten", text: "", steps: {}, fileId }],
      },
    });
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /Attached file not found/);
  }
});

test("mustChangePassword blocks portal APIs until completed, and teacher password reset re-locks and revokes sessions", async () => {
  setAccounts([
    ...accounts.map((a) =>
      a.id === "s1" ? { ...a, publicMetadata: { ...a.publicMetadata, mustChangePassword: true } } : a,
    ),
    ...secondTeacher,
  ]);

  // Blocked on portal APIs while temporary password is active (including checklist).
  assert.equal((await call(assignments.GET, { as: "s1" })).status, 403);
  assert.equal((await call(physicsExam.GET, { as: "s1" })).status, 401);
  assert.equal((await call(checklist.GET, { as: "s1", query: "level=igcse" })).status, 401);
  assert.equal((await call(checklist.POST, { as: "s1", json: { level: "igcse", objectiveId: "1.1.1" } })).status, 401);
  // Role-less user is also refused on checklist.
  assert.equal((await call(checklist.GET, { as: "x", query: "level=igcse" })).status, 403);

  // Allowed to complete the forced password change.
  const changed = await call(passwordRoute.POST, { as: "s1", json: { password: "new-strong-password" } });
  assert.equal(changed.status, 200);
  assert.equal(clerkUpdates()[0].params.signOutOfOtherSessions, true);

  // Now portal APIs allow access.
  assert.equal((await call(assignments.GET, { as: "s1" })).status, 200);
  assert.equal((await call(checklist.GET, { as: "s1", query: "level=igcse" })).status, 200);

  // Teacher resets s1's password: revokes sessions and immediately blocks portal APIs again.
  const reset = await call(adminUsers.PATCH, {
    as: "t1",
    method: "PATCH",
    json: { studentId: "s1", password: "temp-reset-password" },
  });
  assert.equal(reset.status, 200);
  assert.equal(clerkUpdates().at(-1)?.params.signOutOfOtherSessions, true);
  assert.equal((await call(assignments.GET, { as: "s1" })).status, 403);

  // Assigned-students GET refuses non-teachers and teachers still on temporary password.
  const paperId = await mcqAssignment();
  assert.equal((await call(assigned.GET, { as: "s2", params: { id: paperId } })).status, 403);
  assert.equal((await call(assigned.GET, { as: "t1", params: { id: paperId } })).status, 200);
});

test("homework upload pathname validation and Blob store-host scoping", () => {
  const uuid = "1b4e28ba-2fa1-4d3b-a3f5-ef19f2c3a0b1";
  assert.equal(isValidHomeworkUploadPathname(`homework/${uuid}/Stage 8 Book (2026).pdf`), true);
  assert.equal(isValidHomeworkUploadPathname(`homework/${uuid}/Stage 8..9 Workbook.PDF`), true);
  for (const bad of [
    `assignments/${uuid}/mark-scheme.pdf`,
    `submissions/${uuid}/s1/drawing-1.png`,
    `physics-exam/${uuid}`,
    `homework/${uuid}/../mark-scheme.pdf`,
    `homework/not-a-uuid/book.pdf`,
    `homework/${uuid}/book.png`,
    `homework/${uuid}/sub/book.pdf`,
    "",
  ]) {
    assert.equal(isValidHomeworkUploadPathname(bad), false, `should reject: ${bad}`);
  }

  const token = "vercel_blob_rw_mystore99_secretvalue";
  assert.equal(
    storePathname(`https://mystore99.private.blob.vercel-storage.com/homework/${uuid}/book.pdf`, token, undefined),
    `homework/${uuid}/book.pdf`,
  );
  assert.equal(
    storePathname(`https://mystore99.private.blob.vercel-storage.com/homework/%2e%2e/assignments/x.pdf`, token, undefined),
    null,
    "percent-encoded dot traversal must be refused",
  );
  assert.equal(
    storePathname(`https://otherstore.private.blob.vercel-storage.com/homework/${uuid}/book.pdf`, token, undefined),
    null,
    "different Vercel Blob store must be refused",
  );
  assert.equal(
    storePathname(`https://connected77.private.blob.vercel-storage.com/homework/${uuid}/book.pdf`, token, "store_connected77"),
    `homework/${uuid}/book.pdf`,
    "connected BLOB_STORE_ID takes precedence over stale token",
  );
});
