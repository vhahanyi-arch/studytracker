import { NextResponse } from 'next/server';
import { z } from 'zod';
import { currentViewer } from '@/lib/session';
import { displayName } from '@/lib/students';
import { sql, ensureSchema } from '@/lib/db';
import {
  papersForTeacher, papersForStudent, getPaperWithOwner, insertPaper, updatePaper,
  submissionsForStudent, submissionsForTeacher, getSubmissionWithOwner, insertSubmission, updateSubmission,
  teacherFor, insertExtractionJob, extractionJobsForTeacher, getExtractionJob, claimExtractionJob,
  getExamDraft, saveExamDraft, deleteExamDraft, recordExamCheck, checkedExamQuestions, setOutdatedPaperCrops,
  submissionsForPaper, deletePaper,
} from '@/lib/physics-exam-repository';
import { addCurrentScreenshots } from '@/lib/exam-paper-screenshots';
import { approvePaper, makeSubmission, overrideGrade, SubmitSchema, checkAnswer, CheckSchema } from '@/lib/physics-exam-workflows';
import { renderPdf, startExtractionFromImages, checkExtraction, cancelExtraction } from '@/lib/physics-exam-extraction';
import { stepTimer } from '@/lib/step-timer';
import { getFile, getFileMeta, storeFile, deleteFiles } from '@/lib/physics-exam-storage';
import { extractPdfPages } from '@/lib/server-pdf';
import { multipleChoicePaper, questionCrops, CROPS_VERSION } from '@/lib/exam-paper-layout';
import { structuredPaper } from '@/lib/structured-paper';
import {
  studentView,
  filesOfPaper,
  paperHasFile,
  submissionHasFile,
  draftHasFile,
  canStudentAttachFile,
} from '@/lib/exam-paper-access';
import { ExamDraftSchema, MAX_DRAFT_BYTES } from '@/lib/exam-drafts';
import type { Paper, Answer, StoredFile, Submission } from '@/lib/physics-extraction-schema';

export const runtime = 'nodejs';
export const maxDuration = 300;

const MAX_EXTRACTION_MS = 30 * 60 * 1000;

// Screenshot positions for extracted questions. Best effort: without them the
// paper still works, showing each question's whole pages instead.
async function screenshotsFor(files: Paper['files'], questions: Paper['questions']) {
  try {
    const source = files.find((f) => f.role !== 'scheme');
    if (!source) return undefined;
    const pages = await extractPdfPages(new Uint8Array((await getFile(source.file.id)).bytes));
    return questionCrops(pages, questions);
  } catch {
    return undefined;
  }
}

// Papers saved before screenshots existed, or with older ones, get current
// ones on first load.
const withScreenshots = (papers: Paper[]) =>
  addCurrentScreenshots(papers, CROPS_VERSION, (paper) => screenshotsFor(paper.files, paper.questions), setOutdatedPaperCrops);

export async function GET() {
  const session = await currentViewer();
  if (!session) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const { userId, user } = session;
  await ensureSchema();
  try {
    if (user.publicMetadata.role === 'teacher') {
      const [papers, submissions, jobs] = await Promise.all([papersForTeacher(userId).then(withScreenshots), submissionsForTeacher(userId), extractionJobsForTeacher(userId)]);
      return NextResponse.json({
        papers, submissions, config: { vision: !!process.env.OPENAI_API_KEY },
        jobs: jobs.map(({ id, title, createdAt }) => ({ id, title, createdAt })),
      });
    }
    if (user.publicMetadata.role !== 'student')
      return NextResponse.json({ error: 'Access denied.' }, { status: 403 });
    const teacherId = await teacherFor(userId);
    const [papers, submissions] = await Promise.all([papersForStudent(teacherId).then(withScreenshots), submissionsForStudent(userId)]);
    // Students get each paper without its answers; see lib/exam-paper-access.ts.
    return NextResponse.json({ papers: papers.map(studentView), submissions, config: { vision: !!process.env.OPENAI_API_KEY } });
  } catch {
    return NextResponse.json({ error: 'Cannot read storage. Check the database connection and migrations.' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const arrived = Date.now();
  const session = await currentViewer();
  if (!session) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const { userId, user } = session;
  const role = user.publicMetadata.role;
  await ensureSchema();
  try {
    // Compare the browser's own Origin and Host headers directly, rather than
    // against new URL(request.url).origin -- that value is reconstructed
    // internally by Next.js and does not reliably reflect the hostname the
    // browser actually connected to.
    const origin = request.headers.get('origin');
    const host = request.headers.get('host');
    if (origin && host && new URL(origin).host !== host) throw Error('Cross-origin write rejected.');

    if ((request.headers.get('content-type') || '').includes('multipart/form-data')) {
      // Uploads are timed step by step (see lib/step-timer.ts): each step has
      // its own deadline, so a hang is reported by name, and the durations are
      // in the production logs.
      const timer = stepTimer('upload ' + crypto.randomUUID().slice(0, 8));
      console.info(`[upload] sign-in and schema check: ${Date.now() - arrived} ms, body ${request.headers.get('content-length') ?? '?'} bytes`);
      const form = await timer.step('Receiving the files', request.formData(), 120_000);
      const action = form.get('action');

      if (action === 'attachment') {
        if (role !== 'student') return NextResponse.json({ error: 'Student access is required.' }, { status: 403 });
        if (!(await teacherFor(userId)))
          return NextResponse.json({ error: 'You are not linked to a teacher yet.' }, { status: 403 });
        const file = form.get('file');
        if (!(file instanceof File)) throw Error('Choose an answer file.');
        return NextResponse.json({ file: await storeFile(file, 'answer', userId) });
      }

      if (action !== 'extract') throw Error('Unknown upload action.');
      if (role !== 'teacher') return NextResponse.json({ error: 'Teacher access is required.' }, { status: 403 });
      const multipleChoice = form.get('kind') === 'multiple_choice';
      // Structured papers are read from their text unless AI is asked for; see
      // lib/structured-paper.ts. AI remains for scans, while it is configured.
      const withAi = !multipleChoice && form.get('reader') === 'ai';
      if (withAi && !process.env.OPENAI_API_KEY) throw Error('Reading with AI is not set up on this site. Read the paper from its PDF instead.');
      const combined = form.get('combined') === 'true';
      const question = form.get('questions'), scheme = form.get('scheme');
      if (!(question instanceof File) || (!combined && !(scheme instanceof File)))
        throw Error('Select both PDFs, or choose a combined PDF.');
      const title = String(form.get('title') || question.name).slice(0, 200);
      // The bytes are already here; reading them back from storage only cost time.
      const bytesOf = async (file: File) => new Uint8Array(await file.arrayBuffer());
      const saveFiles = async (): Promise<Paper['files']> => {
        const [q, m] = await timer.step('Saving the PDFs', Promise.all([
          storeFile(question, 'pdf', userId),
          !combined ? storeFile(scheme as File, 'pdf', userId) : Promise.resolve(null),
        ]), 60_000);
        return [{ role: combined ? 'combined' : 'questions', file: q }, ...(m ? [{ role: 'scheme' as const, file: m }] : [])];
      };
      // Read straight from the PDFs' text, in seconds, so the draft is saved at
      // once. Read before saving, so a scan or a wrong scheme is refused
      // without leaving files behind.
      if (!withAi) {
        const paperPages = await timer.step('Reading the question paper', async () => extractPdfPages(await bytesOf(question)), 60_000);
        const schemePages = !combined ? await timer.step('Reading the mark scheme', async () => extractPdfPages(await bytesOf(scheme as File)), 60_000) : paperPages;
        const { extraction, crops, schemeCrops } = await timer.step('Finding the questions and answers', async () =>
          multipleChoice ? { ...multipleChoicePaper(paperPages, schemePages), schemeCrops: undefined } : structuredPaper(paperPages, schemePages), 60_000);
        const files = await saveFiles();
        const paper: Paper = {
          ...extraction, id: crypto.randomUUID(), title, status: 'draft', files, revision: 0, createdAt: new Date().toISOString(),
          crops, ...(multipleChoice ? { kind: 'multiple_choice' as const } : { kind: 'structured' as const, reader: 'text' as const, cropsVersion: CROPS_VERSION, schemeCrops }),
        };
        await timer.step('Saving the paper', insertPaper(userId, paper), 30_000);
        timer.done();
        return NextResponse.json({ paper });
      }
      const files = await saveFiles();
      // Only starts the extraction: the model's reading of a whole paper runs
      // past this function's time limit, so the page polls extraction-status.
      const documents = [{ role: files[0].role, bytes: await bytesOf(question) }, ...(!combined ? [{ role: 'scheme' as const, bytes: await bytesOf(scheme as File) }] : [])];
      const rendered = await timer.step('Turning the pages into images', async () => {
        const out = [];
        for (const d of documents) out.push({ role: d.role, images: await renderPdf(d.bytes) });
        return out;
      }, 120_000);
      const started = await timer.step('Starting the AI extraction', startExtractionFromImages(rendered), 120_000);
      const job = { id: crypto.randomUUID(), teacherId: userId, title, responseId: started.responseId, files, pages: started.pages };
      await timer.step('Saving the job', insertExtractionJob(job), 30_000);
      timer.done();
      return NextResponse.json({ job: { id: job.id, title: job.title, createdAt: new Date().toISOString() } }, { status: 202 });
    }

    const body = await request.json();

    if (body.action === 'extraction-status') {
      if (role !== 'teacher') return NextResponse.json({ error: 'Teacher access is required.' }, { status: 403 });
      const job = await getExtractionJob(String(body.jobId || ''));
      // Already collected, by an earlier check or another open tab.
      if (!job || job.teacherId !== userId) return NextResponse.json({ status: 'gone' });
      try {
        if (Date.now() - Date.parse(job.createdAt) > MAX_EXTRACTION_MS) {
          await cancelExtraction(job.responseId);
          throw Error('The extraction took longer than 30 minutes and was stopped. Upload fewer pages at a time.');
        }
        const state = await checkExtraction(job.responseId, job.pages);
        if (state.state === 'running') return NextResponse.json({ status: 'running' });
        if (!(await claimExtractionJob(job.id))) return NextResponse.json({ status: 'gone' });
        const paper: Paper = { ...state.extraction, id: crypto.randomUUID(), title: job.title, status: 'draft', files: job.files, revision: 0, createdAt: new Date().toISOString(), kind: 'structured', reader: 'ai' };
        const crops = await screenshotsFor(job.files, state.extraction.questions);
        if (crops) Object.assign(paper, { crops, cropsVersion: CROPS_VERSION });
        await insertPaper(userId, paper);
        return NextResponse.json({ status: 'done', paper });
      } catch (e) {
        // A failed job is reported once and then removed, so it is not retried forever.
        await claimExtractionJob(job.id);
        throw e;
      }
    }

    if (body.action === 'delete-paper') {
      if (role !== 'teacher') return NextResponse.json({ error: 'Teacher access is required.' }, { status: 403 });
      // submissions: how many the teacher was warned about. If students have
      // submitted since, nothing is deleted, so no work goes unannounced.
      const input = z.object({ paperId: z.string().uuid(), submissions: z.number().int().min(0) }).parse(body);
      const owner = await getPaperWithOwner(input.paperId);
      if (!owner || owner.teacherId !== userId) throw Error('Paper not found.');
      const submissions = await submissionsForPaper(input.paperId);
      if (submissions.length !== input.submissions)
        throw Error(`This paper now has ${submissions.length} submission${submissions.length === 1 ? '' : 's'}. Reload the page and try again.`);
      await deletePaper(input.paperId);
      await deleteFiles(filesOfPaper(owner.paper, submissions));
      console.info(`[papers] deleted ${input.paperId} with ${submissions.length} submission(s)`);
      return NextResponse.json({ deleted: input.paperId });
    }

    if (body.action === 'approve') {
      if (role !== 'teacher') return NextResponse.json({ error: 'Teacher access is required.' }, { status: 403 });
      const input = z.object({ paperId: z.string(), revision: z.number().int(), extraction: z.unknown() }).parse(body);
      const owner = await getPaperWithOwner(input.paperId);
      if (!owner || owner.teacherId !== userId) throw Error('Paper not found.');
      if (owner.paper.revision !== input.revision) throw Error('This paper changed. Reload before saving.');
      const existingSubmissions = await sql`SELECT 1 FROM physics_exam_submissions WHERE paper_id=${input.paperId} LIMIT 1`;
      if (existingSubmissions.length) throw Error('This paper already has submissions. Upload a new revision to preserve grading history.');
      const paper = approvePaper(owner.paper, input.extraction);
      await updatePaper(paper);
      return NextResponse.json({ paper });
    }

    if (body.action === 'check') {
      if (role !== 'student') return NextResponse.json({ error: 'Student access is required.' }, { status: 403 });
      const input = CheckSchema.parse(body);
      const owner = await getPaperWithOwner(input.paperId);
      if (!owner || owner.paper.status !== 'ready' || owner.teacherId !== (await teacherFor(userId))) throw Error('Paper not found.');
      const grade = checkAnswer(owner.paper, input);
      await recordExamCheck(userId, input.paperId, input.questionId);
      return NextResponse.json({ grade });
    }

    if (body.action === 'draft-load' || body.action === 'draft-save') {
      if (role !== 'student') return NextResponse.json({ error: 'Student access is required.' }, { status: 403 });
      const paperId = z.string().uuid().parse(body.paperId);
      const owner = await getPaperWithOwner(paperId);
      if (!owner || owner.paper.status !== 'ready' || owner.teacherId !== (await teacherFor(userId))) throw Error('Paper not found.');
      if (body.action === 'draft-load') return NextResponse.json({ draft: await getExamDraft(userId, paperId) });
      if (JSON.stringify(body.draft ?? null).length > MAX_DRAFT_BYTES) throw Error('This draft is too large to save.');
      await saveExamDraft(userId, paperId, ExamDraftSchema.parse(body.draft));
      return NextResponse.json({ saved: true });
    }

    if (body.action === 'submit') {
      if (role !== 'student') return NextResponse.json({ error: 'Student access is required.' }, { status: 403 });
      const input = SubmitSchema.parse(body);
      const owner = await getPaperWithOwner(input.paperId);
      const myTeacherId = await teacherFor(userId);
      if (!owner || owner.paper.status !== 'ready' || !myTeacherId || myTeacherId !== owner.teacherId)
        throw Error('Paper not found.');
      // Answers checked while working were seen with their marks, so the
      // paper counts as practice whatever the student chose.
      const practised = (await checkedExamQuestions(userId, input.paperId)).length > 0;
      const parseJson = <T,>(raw: unknown): T => (typeof raw === 'string' ? JSON.parse(raw) : raw) as T;
      let ownDraftPromise: Promise<unknown | null> | null = null;
      const resolveStudentFile = async (fileId: string): Promise<StoredFile> => {
        const meta = await getFileMeta(fileId);
        let legacyAllowed = false;
        if (!meta.ownerId && !meta.kind) {
          // Legacy upload from before ownerId/kind metadata existed: allow only
          // when referenced in the student's own draft AND absent from every
          // paper, extraction job, and every other student's submission or draft.
          ownDraftPromise ??= getExamDraft(userId, input.paperId);
          const [ownDraft, paperRows, jobRows, otherSubs, otherDrafts] = await Promise.all([
            ownDraftPromise,
            sql`SELECT payload FROM physics_exam_papers WHERE payload::text LIKE ${'%' + fileId + '%'}`,
            sql`SELECT payload FROM physics_exam_jobs WHERE payload::text LIKE ${'%' + fileId + '%'}`,
            sql`SELECT payload FROM physics_exam_submissions WHERE student_id <> ${userId} AND payload::text LIKE ${'%' + fileId + '%'}`,
            sql`SELECT payload FROM physics_exam_drafts WHERE student_id <> ${userId} AND payload::text LIKE ${'%' + fileId + '%'}`,
          ]);
          const inOwnDraft = draftHasFile(ownDraft as Parameters<typeof draftHasFile>[0], fileId);
          const belongsToPaper = paperRows.some((r) => paperHasFile(parseJson<Paper>(r.payload), fileId));
          const belongsToJob = jobRows.some((r) => {
            const p = parseJson<{ files?: Paper['files'] }>(r.payload);
            return (p.files ?? []).some((f) => f.file.id === fileId);
          });
          const belongsToOtherStudent = otherSubs.some((r) => submissionHasFile(parseJson<Submission>(r.payload), fileId));
          const inOtherDraft = otherDrafts.some((r) =>
            draftHasFile(parseJson<Parameters<typeof draftHasFile>[0]>(r.payload), fileId),
          );
          legacyAllowed = inOwnDraft && !belongsToPaper && !belongsToJob && !belongsToOtherStudent && !inOtherDraft;
        }
        if (!canStudentAttachFile(meta, userId, legacyAllowed)) {
          throw Error('Attached file not found.');
        }
        return { id: meta.id, name: meta.name, mime: meta.mime, size: meta.size };
      };
      const answers: Answer[] = await Promise.all(
        input.answers.map(async (a) => ({ ...a, file: a.fileId ? await resolveStudentFile(a.fileId) : null })),
      );
      const wholePaperFiles = input.wholePaperFiles?.length
        ? await Promise.all(input.wholePaperFiles.map((id) => resolveStudentFile(id)))
        : undefined;
      const submission = makeSubmission(owner.paper, displayName(user), input.selfPractice || practised, answers, wholePaperFiles);
      await insertSubmission(userId, submission);
      // Submitted, so the unfinished copy has served its purpose.
      await deleteExamDraft(userId, input.paperId).catch(() => undefined);
      return NextResponse.json({ submission });
    }

    if (body.action === 'review') {
      if (role !== 'teacher') return NextResponse.json({ error: 'Teacher access is required.' }, { status: 403 });
      const input = z.object({ submissionId: z.string(), questionId: z.string(), score: z.number().int(), note: z.string().max(5000) }).parse(body);
      const owner = await getSubmissionWithOwner(input.submissionId);
      if (!owner) throw Error('Submission not found.');
      const paperOwner = await getPaperWithOwner(owner.submission.paperId);
      if (!paperOwner || paperOwner.teacherId !== userId) throw Error('Submission not found.');
      const submission = overrideGrade(owner.submission, input.questionId, input.score, input.note, paperOwner.paper);
      await updateSubmission(submission);
      return NextResponse.json({ submission });
    }

    throw Error('Unknown action.');
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Unable to complete this action.' }, { status: 400 });
  }
}
