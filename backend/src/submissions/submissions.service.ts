import { Readable } from "node:stream";
import { ArchiveSigningService } from "../signing/archive-signing.service";
import {
  PdfStampingService,
  SignatureStyleType,
} from "../reviews/pdf-stamping.service";
import {
  formatDownloadFileName,
  formatStandardDspaceFileName,
} from "../archive/utils/thesis-file-namer.util";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, rename, stat, unlink } from "node:fs/promises";
import * as path from "node:path";
import type { PoolClient } from "pg";
import { DatabaseError } from "pg";
import type { JwtPayload } from "../auth/jwt.strategy";
import { DspaceProvisionerService } from "../archive/dspace-provisioner.service";
import { SubmissionPeriodsService } from "../archive/submission-periods.service";
import { WorkflowMailService } from "../mail/workflow-mail.service";
import { UsersService } from "../users/users.service";
import { createPgPool } from "../users/db-pool";
import { CreateSubmissionDto } from "./dto/create-submission.dto";
import { SaveDraftDto } from "./dto/save-draft.dto";
import {
  mergeThesisMetadata,
  normalizeThesisMetadata,
  THESIS_METADATA_SELECT,
  type NormalizedThesisMetadata,
} from "./submission-metadata";
import { SubmissionFormFieldsService } from "./submission-form-fields.service";
import { GroupsService } from "../workflow/groups.service";
import {
  WorkflowService,
  type WorkflowRole as WorkflowStepRole,
} from "../workflow/workflow.service";
import {
  THESIS_MAX_FILE_SIZE_MB,
  isThesisPdfUpload,
} from "./submission-limits";
import {
  assertStudentSubmissionCapability,
  assertSubmissionOwnership,
  getStudentSubmissionCapabilities,
  type StudentSubmissionAction,
} from "./submission-student-access";
import {
  SubmissionStatus,
  WorkflowEventType,
  WorkflowRole,
} from "../common/constants/workflow.constants";
import { UpdateMetadataDto } from "./dto/update-metadata.dto";
import type { ThesisMetadataFieldsDto } from "./dto/thesis-metadata-fields.dto";
import { isEmail } from "class-validator";

const uploadsRoot = path.join(process.cwd(), "uploads", "submissions");

type UploadedFile = {
  originalname: string;
  mimetype: string;
  path: string;
  filename: string;
};

@Injectable()
export class SubmissionsService {
  private readonly db = createPgPool();
  private readonly logger = new Logger(SubmissionsService.name);

  constructor(
    private readonly usersService: UsersService,
    private readonly submissionPeriodsService: SubmissionPeriodsService,
    private readonly dspaceProvisioner: DspaceProvisionerService,
    private readonly formFieldsService: SubmissionFormFieldsService,
    private readonly workflowMail: WorkflowMailService,
    private readonly workflow: WorkflowService,
    private readonly groups: GroupsService,
    private readonly pdfStampingService: PdfStampingService,
    private readonly archiveSigning: ArchiveSigningService,
  ) {}

  private isAdminActor(actor: JwtPayload): boolean {
    return actor.role === "admin";
  }

  private assertCanSubmitForStudent(actor: JwtPayload, studentId: string) {
    if (this.isAdminActor(actor)) {
      return;
    }
    if (actor.role !== "student") {
      throw new BadRequestException("Only students can submit theses");
    }
    if (actor.sub !== studentId) {
      throw new ForbiddenException("Students can only submit as themselves");
    }
  }

  /**
   * Tuỳ chọn chỉ Admin được dùng khi nộp thay: khoa riêng cho bài nộp (hoặc "Khác" nhập tay),
   * bật/tắt từng bước duyệt, kiểu ký số khi tự lưu chiểu.
   */
  private parseAdminSubmissionOptions(
    actor: JwtPayload,
    dto: {
      facultyId?: string;
      facultyOtherName?: string;
      workflowRoles?: string[];
      signatureStyle?: string;
    },
  ): {
    isAdmin: boolean;
    facultyId: string | null;
    facultyOtherName: string | null;
    workflowRoles: WorkflowStepRole[] | null;
    signatureStyle?: string;
  } {
    const facultyId = dto.facultyId?.trim() || null;
    const facultyOtherName = dto.facultyOtherName?.trim() || null;
    const workflowRoles = Array.isArray(dto.workflowRoles)
      ? (dto.workflowRoles as WorkflowStepRole[])
      : null;
    const isAdmin = this.isAdminActor(actor);
    if (
      facultyId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        facultyId,
      )
    ) {
      throw new BadRequestException("Invalid faculty");
    }
    if (!isAdmin) {
      if (
        facultyId ||
        facultyOtherName ||
        workflowRoles ||
        dto.signatureStyle
      ) {
        throw new ForbiddenException(
          "Only administrators can override faculty, period or workflow steps",
        );
      }
      return {
        isAdmin,
        facultyId: null,
        facultyOtherName: null,
        workflowRoles: null,
      };
    }
    return {
      isAdmin,
      facultyId: facultyOtherName ? null : facultyId,
      facultyOtherName,
      workflowRoles,
      signatureStyle: dto.signatureStyle,
    };
  }

  /**
   * Ghi khoa riêng của bài nộp (Admin chọn). Hồ sơ sinh viên giữ nguyên.
   * - "Khác": tên khoa nhập tay, đánh dấu trong extra_metadata để Admin tự chọn collection khi đẩy DSpace.
   * - Khoa B mà không chọn đợt: lấy tên khoa từ bảng faculties.
   */
  private async applyAdminFacultyOverride(
    adminOptions: {
      isAdmin: boolean;
      facultyId: string | null;
      facultyOtherName: string | null;
    },
    period: { periodId: string | null; facultyId: string; facultyName: string },
    extraMetadata: Record<string, string>,
  ) {
    if (!adminOptions.isAdmin) {
      return;
    }
    if (adminOptions.facultyOtherName) {
      period.facultyId = "";
      period.facultyName = adminOptions.facultyOtherName;
      extraMetadata.facultyOtherName = adminOptions.facultyOtherName;
      return;
    }
    delete extraMetadata.facultyOtherName;
    if (adminOptions.facultyId && !period.periodId) {
      const faculty = await this.db.query<{ name: string }>(
        `SELECT name FROM faculties WHERE id = $1::uuid LIMIT 1`,
        [adminOptions.facultyId],
      );
      if (!faculty.rows[0]) {
        throw new BadRequestException("Faculty not found");
      }
      period.facultyId = adminOptions.facultyId;
      period.facultyName = faculty.rows[0].name;
    }
  }

  /** Student: đợt phải đang mở. Admin: được chọn cả đợt đã đóng / bị ẩn. */
  private resolvePeriodForActor(isAdmin: boolean, periodId: string) {
    return isAdmin
      ? this.submissionPeriodsService.resolvePeriodAnyState(periodId)
      : this.submissionPeriodsService.resolveOpenPeriod(periodId);
  }

  /** Student: đợt phải thuộc khoa của SV. Admin: đợt phải thuộc khoa Admin chọn cho bài nộp. */
  private assertPeriodFacultyForActor(
    adminOptions: { isAdmin: boolean; facultyId: string | null },
    student: { facultyId: string | null },
    periodFacultyId: string,
  ) {
    if (!adminOptions.isAdmin) {
      this.assertPeriodMatchesStudentFaculty(student, periodFacultyId);
      return;
    }
    if (adminOptions.facultyId && adminOptions.facultyId !== periodFacultyId) {
      throw new BadRequestException(
        "The submission period must belong to the selected faculty",
      );
    }
  }

  private assertPeriodMatchesStudentFaculty(
    student: { facultyId: string | null },
    periodFacultyId: string,
    actor?: JwtPayload,
  ) {
    if (actor && this.isAdminActor(actor)) {
      return;
    }
    if (!student.facultyId) {
      throw new BadRequestException(
        "This student is not assigned to a faculty",
      );
    }
    if (
      periodFacultyId.startsWith("a2000001-") ||
      periodFacultyId.startsWith("period-") ||
      periodFacultyId === student.facultyId
    ) {
      return;
    }
    if (periodFacultyId !== student.facultyId) {
      throw new BadRequestException(
        "The submission period must belong to the student's faculty",
      );
    }
  }

  private parseExtraMetadata(raw: unknown): Record<string, string> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === undefined || value === null) {
        continue;
      }
      out[key] = String(value);
    }
    return out;
  }

  private async resolveConfigurableFields(
    dto: Record<string, unknown>,
    options: { required: boolean; existingExtra?: Record<string, string> },
  ) {
    return this.formFieldsService.resolveMetadataValues(dto, options);
  }

  async getThesisUploadLimit(): Promise<{ maxFileSizeMb: number }> {
    return { maxFileSizeMb: await this.thesisMaxFileSizeMb() };
  }

  private async thesisMaxFileSizeMb(): Promise<number> {
    const result = await this.db.query<{ value: string }>(
      `SELECT value FROM system_settings WHERE key = 'thesis_max_file_size_mb' LIMIT 1`,
    );
    const parsed = Number.parseInt(
      String(result.rows[0]?.value ?? "").trim(),
      10,
    );
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return THESIS_MAX_FILE_SIZE_MB;
    }
    return parsed;
  }

  private async assertThesisFileValid(thesisFile: UploadedFile) {
    if (!isThesisPdfUpload(thesisFile)) {
      throw new BadRequestException("Thesis file must be a PDF");
    }
    const maxMb = await this.thesisMaxFileSizeMb();
    const fileStat = await stat(thesisFile.path);
    if (fileStat.size > maxMb * 1024 * 1024) {
      throw new BadRequestException(`Thesis PDF must be at most ${maxMb} MB`);
    }
  }

  /** When a thesis is submitted, remove personal drafts of all listed authors (except the submission itself). */
  private async deleteDraftsForAuthors(
    client: PoolClient,
    authorIds: string[],
    excludeSubmissionId: string,
  ) {
    if (authorIds.length === 0) {
      return;
    }
    const drafts = await client.query<{ id: string }>(
      `SELECT id::text AS id
       FROM submissions
       WHERE status = 'draft'
         AND student_id = ANY($1::text[])
         AND id <> $2::uuid`,
      [authorIds, excludeSubmissionId],
    );
    for (const draft of drafts.rows) {
      const files = await client.query<{ file_url: string }>(
        `SELECT file_url FROM submission_files WHERE submission_id = $1::uuid`,
        [draft.id],
      );
      await client.query(`DELETE FROM submissions WHERE id = $1::uuid`, [
        draft.id,
      ]);
      for (const file of files.rows) {
        await this.deleteFileSilently(file.file_url);
      }
      try {
        await unlink(path.join(uploadsRoot, draft.id));
      } catch {
        // directory may already be gone
      }
    }
  }

  private async loadReviewDecisions(
    client: PoolClient,
    submissionId: string,
  ): Promise<string[]> {
    const result = await client.query<{ decision: string }>(
      `SELECT decision FROM reviews WHERE submission_id = $1::uuid`,
      [submissionId],
    );
    return result.rows.map((row) => row.decision);
  }

  private async assertStudentSubmissionAction(
    client: PoolClient,
    submissionId: string,
    studentId: string,
    action: StudentSubmissionAction,
  ): Promise<{ status: string }> {
    const existing = await client.query<{ student_id: string; status: string }>(
      `SELECT student_id, status FROM submissions WHERE id = $1::uuid LIMIT 1 FOR UPDATE`,
      [submissionId],
    );
    const row = existing.rows[0];
    if (!row) {
      throw new NotFoundException("Submission not found");
    }
    assertSubmissionOwnership(studentId, row.student_id);
    const reviewDecisions = await this.loadReviewDecisions(
      client,
      submissionId,
    );
    const capabilities = getStudentSubmissionCapabilities(
      row.status,
      reviewDecisions,
    );
    assertStudentSubmissionCapability(capabilities, action);
    return { status: row.status };
  }

  private rethrowSubmissionLimitError(error: unknown): never {
    if (error instanceof DatabaseError && error.code === "23505") {
      const constraint = error.constraint || "";
      if (constraint.includes("one_draft")) {
        throw new BadRequestException(
          "You already have a draft. Update your existing draft instead of creating a new one",
        );
      }
      throw new BadRequestException(
        "You already have a submitted thesis. Only one thesis can be in review at a time",
      );
    }
    throw error;
  }

  async createSubmission(
    actor: JwtPayload,
    dto: CreateSubmissionDto,
    thesisFile: UploadedFile | undefined,
  ) {
    this.assertCanSubmitForStudent(actor, dto.studentId);

    const existingDraft = await this.db.query<{ id: string }>(
      `SELECT id FROM submissions
       WHERE student_id = $1 AND status = 'draft'
       ORDER BY created_at DESC
       LIMIT 1`,
      [dto.studentId],
    );
    if (existingDraft.rows[0]?.id) {
      return this.submitSubmission(
        actor,
        existingDraft.rows[0].id,
        dto as unknown as SaveDraftDto,
        thesisFile,
      );
    }

    const pdfNative = await this.usesNative("thesisFile", "file");
    const pdfRequired = pdfNative && (await this.fieldMust("thesisFile", true));
    if (pdfRequired && !thesisFile) {
      throw new BadRequestException("Thesis PDF is required");
    }
    if (thesisFile) {
      await this.assertThesisFileValid(thesisFile);
    }

    const student = await this.usersService.findById(dto.studentId);
    if (!student || student.role !== "student") {
      throw new BadRequestException("Invalid student account");
    }
    const meta = normalizeThesisMetadata(dto, student.username, {
      required: false,
    });
    await this.assertConfiguredMetadata(meta);
    await this.assertConfiguredRouting(actor, dto, student.facultyId);
    const formValues = await this.resolveConfigurableFields(
      { ...(dto.metadata || {}), ...dto, abstract: dto.abstract },
      { required: true },
    );
    const dateIssued = formValues.columns.date_issued ?? meta.dateIssued;
    const publisher = formValues.columns.publisher ?? meta.publisher;
    const documentType = formValues.columns.document_type ?? meta.documentType;
    const language = formValues.columns.language ?? meta.language;
    const description = formValues.columns.description ?? meta.description;
    const abstractText = formValues.columns.abstract ?? dto.abstract ?? "";
    const extraMetadata = formValues.extra;

    const authorsEnabled = await this.fieldActive("authorIds", true);
    const authorsNative = await this.usesNative("authorIds", "select");
    const uniqueAuthorIds =
      authorsEnabled && authorsNative
        ? Array.from(new Set(dto.authorIds ?? []))
        : [];
    if (
      authorsNative &&
      (await this.fieldMust("authorIds", true)) &&
      uniqueAuthorIds.length === 0
    ) {
      throw new BadRequestException("At least one author is required");
    }
    if (!authorsNative && authorsEnabled) {
      const authorText = (dto.authorIds ?? []).join(", ").trim();
      if ((await this.fieldMust("authorIds", true)) && !authorText) {
        throw new BadRequestException("At least one author is required");
      }
      if (authorText) {
        extraMetadata.authorIds = authorText;
      }
    }
    if (!uniqueAuthorIds.includes(dto.studentId)) {
      uniqueAuthorIds.unshift(dto.studentId);
    }

    const authorUsers = [];
    for (const authorId of uniqueAuthorIds) {
      const authorUser = await this.usersService.findById(authorId);
      if (!authorUser || authorUser.role !== "student") {
        throw new BadRequestException("Invalid author account");
      }
      authorUsers.push(authorUser);
    }

    if (!uniqueAuthorIds.includes(dto.studentId)) {
      throw new BadRequestException(
        "Submitting student must be included in authors",
      );
    }

    const authorSnapshot = authorUsers
      .map((user) => user.displayName || user.username)
      .join("; ");

    const adminOptions = this.parseAdminSubmissionOptions(actor, dto);
    // Admin tắt bước Phản biện (theo bài hoặc trên quy trình chung) → không bắt buộc chọn tài khoản phản biện
    const reviewerStepOff =
      adminOptions.workflowRoles !== null
        ? !adminOptions.workflowRoles.includes("reviewer")
        : !(await this.workflow.hasEnabledRole("reviewer"));

    const reviewersEnabled = await this.fieldActive("reviewerIds", true);
    const reviewersNative = await this.usesNative("reviewerIds", "select");
    const uniqueReviewerIds =
      reviewersEnabled && reviewersNative
        ? Array.from(new Set(dto.reviewerIds ?? []))
        : [];
    if (!reviewersNative && reviewersEnabled) {
      const reviewerText = (dto.reviewerIds ?? []).join(", ").trim();
      if (
        !reviewerStepOff &&
        (await this.fieldMust("reviewerIds", true)) &&
        !reviewerText
      ) {
        throw new BadRequestException("At least one reviewer is required");
      }
      if (reviewerText) {
        extraMetadata.reviewerIds = reviewerText;
      }
    } else if (
      !reviewerStepOff &&
      (await this.fieldMust("reviewerIds", true)) &&
      uniqueReviewerIds.length === 0
    ) {
      throw new BadRequestException("At least one reviewer is required");
    }
    await this.groups.assertReviewersAllowed(dto.studentId, uniqueReviewerIds);

    const reviewerUsers = [];
    for (const reviewerId of uniqueReviewerIds) {
      const reviewerUser = await this.usersService.findById(reviewerId);
      if (!reviewerUser || reviewerUser.role !== "reviewer") {
        throw new BadRequestException("Invalid reviewer account");
      }
      reviewerUsers.push(reviewerUser);
    }

    const reviewerSnapshot = reviewerUsers
      .map((user) => user.displayName || user.username)
      .join("; ");

    const periodEnabled = await this.fieldActive("submissionPeriodId", true);
    const periodNative = await this.usesNative("submissionPeriodId", "select");
    if (
      !adminOptions.facultyOtherName &&
      (await this.fieldMust("submissionPeriodId", true)) &&
      !dto.submissionPeriodId?.trim()
    ) {
      throw new BadRequestException("Submission period is required");
    }
    let period: {
      periodId: string | null;
      universityName: string;
      facultyName: string;
      semesterName: string;
      facultyId: string;
    } = {
      periodId: null,
      universityName: "",
      facultyName: "",
      semesterName: "",
      facultyId: student.facultyId || "",
    };
    if (periodEnabled && periodNative && dto.submissionPeriodId) {
      const resolved = await this.resolvePeriodForActor(
        adminOptions.isAdmin,
        dto.submissionPeriodId,
      );
      this.assertPeriodFacultyForActor(
        adminOptions,
        student,
        resolved.facultyId,
      );
      period = resolved;
    } else if (
      periodEnabled &&
      !periodNative &&
      dto.submissionPeriodId?.trim()
    ) {
      extraMetadata.submissionPeriodId = dto.submissionPeriodId.trim();
    }
    await this.applyAdminFacultyOverride(adminOptions, period, extraMetadata);

    const submissionId = randomUUID();
    const targetDirectory = path.join(uploadsRoot, submissionId);
    await mkdir(targetDirectory, { recursive: true });

    const savedFiles = [];
    if (thesisFile) {
      const thesisFilePath = await this.moveUploadedFile(
        thesisFile,
        targetDirectory,
      );
      const standardFileName = formatStandardDspaceFileName({
        submissionId,
        submitterId: dto.studentId,
        submitterName: student.displayName,
        fileType: "thesis",
        originalFileName: thesisFile.originalname,
      });
      savedFiles.push({
        id: randomUUID(),
        submission_id: submissionId,
        file_name: standardFileName || thesisFile.originalname,
        file_url: thesisFilePath,
        file_type: "thesis",
      });
    }

    let placed: { status: string; role: string | null } = {
      status: "reviewing",
      role: "reviewer",
    };
    try {
      const client = await this.db.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO submissions (
             id, title, author, reviewer, abstract, keywords, student_id, status,
             submission_period_id, university_name, faculty_name, semester_name,
             student_email, title_vi, title_en, thesis_advisors, major, thesis_year,
             date_issued, publisher, document_type, language, description, extra_metadata
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'reviewing', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb)`,
          [
            submissionId,
            meta.title,
            authorSnapshot,
            reviewerSnapshot,
            abstractText,
            "",
            dto.studentId,
            period.periodId,
            period.universityName,
            period.facultyName,
            period.semesterName,
            meta.email,
            meta.titleVi,
            meta.titleEn,
            meta.thesisAdvisors,
            meta.major,
            meta.thesisYear,
            dateIssued,
            publisher,
            documentType,
            language,
            description,
            JSON.stringify(extraMetadata),
          ],
        );
        await client.query(
          `INSERT INTO submission_events (id, submission_id, actor_id, actor_role, event_type, payload)
             VALUES ($1, $2, $3, $5, 'submitted', $4::jsonb)`,
          [
            randomUUID(),
            submissionId,
            actor.sub,
            JSON.stringify({
              title: meta.title,
              titleVi: meta.titleVi,
              titleEn: meta.titleEn,
              email: meta.email,
              thesisAdvisors: meta.thesisAdvisors,
              major: meta.major,
              thesisYear: meta.thesisYear,
              dateIssued: meta.dateIssued,
              publisher: meta.publisher,
              documentType: meta.documentType,
              language: meta.language,
              description: meta.description,
              authorIds: uniqueAuthorIds,
              reviewerIds: uniqueReviewerIds,
              submissionPeriodId: period.periodId,
              universityName: period.universityName,
              facultyName: period.facultyName,
              semesterName: period.semesterName,
              submittedOnBehalf: this.isAdminActor(actor)
                ? dto.studentId
                : undefined,
              adminOverrides: adminOptions.isAdmin
                ? {
                    facultyId: adminOptions.facultyId,
                    facultyOtherName: adminOptions.facultyOtherName,
                    workflowRoles: adminOptions.workflowRoles,
                  }
                : undefined,
            }),
            actor.role,
          ],
        );

        let sortOrder = 0;
        for (const authorId of uniqueAuthorIds) {
          await client.query(
            `INSERT INTO submission_authors (submission_id, user_id, sort_order)
             VALUES ($1, $2, $3)`,
            [submissionId, authorId, sortOrder],
          );
          sortOrder += 1;
        }

        // Bước Phản biện bị tắt: chỉ giữ tên phản biện (cột reviewer), không tạo lượt duyệt
        await this.replaceReviewers(
          client,
          submissionId,
          reviewerStepOff ? [] : uniqueReviewerIds,
        );

        await this.deleteDraftsForAuthors(
          client,
          uniqueAuthorIds,
          submissionId,
        );

        for (const file of savedFiles) {
          await client.query(
            `INSERT INTO submission_files (id, submission_id, file_name, file_url, file_type)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              file.id,
              file.submission_id,
              file.file_name,
              file.file_url,
              file.file_type,
            ],
          );
        }
        placed = await this.workflow.snapshot(client, submissionId, {
          enabledRoles: adminOptions.workflowRoles,
          actor,
          signatureStyle: adminOptions.signatureStyle,
        });
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        this.rethrowSubmissionLimitError(error);
      } finally {
        client.release();
      }
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      const message =
        error instanceof DatabaseError
          ? `${error.message} (code=${error.code})`
          : error instanceof Error
            ? error.message
            : "Unknown error";
      throw new InternalServerErrorException(
        `Unable to store submission: ${message}`,
      );
    }

    if (placed.role === "reviewer") {
      this.workflowMail.notifySafely("reviewer_assigned", () =>
        this.workflowMail.notifyReviewersOnSubmit(submissionId),
      );
    }
    this.workflowMail.notifySafely("student_submitted", () =>
      this.workflowMail.notifyStudentOnSubmitted(submissionId, false),
    );

    return {
      id: submissionId,
      status: placed.status,
    };
  }

  async saveDraft(
    actor: JwtPayload,
    dto: SaveDraftDto,
    thesisFile?: UploadedFile,
  ) {
    this.assertCanSubmitForStudent(actor, dto.studentId);

    const existingDraft = await this.db.query<{ id: string }>(
      `SELECT id FROM submissions
       WHERE student_id = $1 AND status = 'draft'
       ORDER BY created_at DESC
       LIMIT 1`,
      [dto.studentId],
    );
    const draftId = existingDraft.rows[0]?.id;
    if (draftId) {
      return this.updateDraft(actor, draftId, dto, thesisFile);
    }

    if (thesisFile) {
      await this.assertThesisFileValid(thesisFile);
    }

    const student = await this.usersService.findById(dto.studentId);
    if (!student || student.role !== "student") {
      throw new BadRequestException("Invalid student account");
    }
    const meta = normalizeThesisMetadata(dto, student.username, {
      required: false,
    });
    const formValues = await this.resolveConfigurableFields(
      { ...(dto.metadata || {}), ...dto, abstract: dto.abstract },
      { required: false },
    );
    const dateIssued = formValues.columns.date_issued ?? meta.dateIssued;
    const publisher = formValues.columns.publisher ?? meta.publisher;
    const documentType = formValues.columns.document_type ?? meta.documentType;
    const language = formValues.columns.language ?? meta.language;
    const description = formValues.columns.description ?? meta.description;
    const abstract = formValues.columns.abstract ?? dto.abstract?.trim() ?? "";
    const extraMetadata = formValues.extra;

    const { authorIds, authorSnapshot, reviewerIds, reviewerSnapshot } =
      await this.resolveAuthorsAndReviewers(
        dto.studentId,
        dto.authorIds,
        dto.reviewerIds,
        { reviewersRequired: false },
      );

    let periodContext: Awaited<
      ReturnType<SubmissionPeriodsService["resolveOpenPeriod"]>
    > | null = null;
    const draftAdminOptions = this.parseAdminSubmissionOptions(actor, dto);
    if (dto.submissionPeriodId) {
      periodContext = await this.resolvePeriodForActor(
        draftAdminOptions.isAdmin,
        dto.submissionPeriodId,
      );
      this.assertPeriodFacultyForActor(
        draftAdminOptions,
        student,
        periodContext.facultyId,
      );
    }

    const submissionId = randomUUID();
    const targetDirectory = path.join(uploadsRoot, submissionId);
    await mkdir(targetDirectory, { recursive: true });

    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO submissions (
           id, title, author, reviewer, abstract, keywords, student_id, status,
           submission_period_id, university_name, faculty_name, semester_name,
           student_email, title_vi, title_en, thesis_advisors, major, thesis_year,
           date_issued, publisher, document_type, language, description, extra_metadata
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb)`,
        [
          submissionId,
          meta.title,
          authorSnapshot,
          reviewerSnapshot,
          abstract,
          "",
          dto.studentId,
          periodContext?.periodId ?? null,
          periodContext?.universityName ?? "",
          periodContext?.facultyName ?? "",
          periodContext?.semesterName ?? "",
          meta.email,
          meta.titleVi,
          meta.titleEn,
          meta.thesisAdvisors,
          meta.major,
          meta.thesisYear,
          dateIssued,
          publisher,
          documentType,
          language,
          description,
          JSON.stringify(extraMetadata),
        ],
      );

      await this.replaceAuthors(client, submissionId, authorIds);
      await this.replaceReviewers(client, submissionId, reviewerIds);

      if (thesisFile) {
        await this.replaceThesisFile(
          client,
          submissionId,
          thesisFile,
          targetDirectory,
        );
      }

      await client.query(
        `INSERT INTO submission_events (id, submission_id, actor_id, actor_role, event_type, payload)
         VALUES ($1, $2, $3, $5, 'draft_saved', $4::jsonb)`,
        [
          randomUUID(),
          submissionId,
          actor.sub,
          JSON.stringify({
            title: meta.title,
            submissionPeriodId: periodContext?.periodId ?? null,
          }),
          actor.role,
        ],
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      this.rethrowSubmissionLimitError(error);
    } finally {
      client.release();
    }

    return { id: submissionId, status: "draft" };
  }

  async updateDraft(
    actor: JwtPayload,
    submissionId: string,
    dto: SaveDraftDto,
    thesisFile?: UploadedFile,
  ) {
    if (actor.role !== "student" && !this.isAdminActor(actor)) {
      throw new ForbiddenException();
    }
    if (thesisFile) {
      await this.assertThesisFileValid(thesisFile);
    }

    const client = await this.db.connect();
    let currentStatus = "draft";
    try {
      await client.query("BEGIN");
      const existing = await client.query<{
        student_id: string;
        status: string;
        submission_period_id: string | null;
        title: string;
        abstract: string;
        student_email: string;
        title_vi: string;
        title_en: string;
        thesis_advisors: string;
        major: string;
        thesis_year: string;
        date_issued: string;
        publisher: string;
        document_type: string;
        language: string;
        description: string;
        extra_metadata: unknown;
      }>(
        `SELECT student_id, status, submission_period_id, title, abstract,
                student_email, title_vi, title_en, thesis_advisors, major, thesis_year,
                date_issued, publisher, document_type, language, description, extra_metadata
         FROM submissions WHERE id = $1::uuid LIMIT 1 FOR UPDATE`,
        [submissionId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new NotFoundException("Submission not found");
      }
      currentStatus = row.status;
      this.assertCanSubmitForStudent(actor, row.student_id);
      if (dto.studentId && dto.studentId !== row.student_id) {
        throw new BadRequestException("Cannot change the submitting student");
      }
      if (!this.isAdminActor(actor)) {
        await this.assertStudentSubmissionAction(
          client,
          submissionId,
          row.student_id,
          "edit",
        );
      }

      const student = await this.usersService.findById(row.student_id);
      if (!student) {
        throw new BadRequestException("Invalid student account");
      }
      const meta = mergeThesisMetadata(
        dto,
        student.username,
        {
          email: row.student_email,
          titleVi: row.title_vi,
          titleEn: row.title_en || row.title,
          title: row.title,
          thesisAdvisors: row.thesis_advisors,
          major: row.major,
          thesisYear: row.thesis_year,
          dateIssued: row.date_issued,
          publisher: row.publisher,
          documentType: row.document_type,
          language: row.language,
          description: row.description,
        },
        { required: false },
      );

      const { authorIds, authorSnapshot, reviewerIds, reviewerSnapshot } =
        await this.resolveAuthorsAndReviewers(
          row.student_id,
          dto.authorIds,
          dto.reviewerIds,
          { reviewersRequired: false },
        );

      let periodContext: Awaited<
        ReturnType<SubmissionPeriodsService["resolveOpenPeriod"]>
      > | null = null;
      const periodId = dto.submissionPeriodId ?? row.submission_period_id;
      const draftAdminOptions = this.parseAdminSubmissionOptions(actor, dto);
      if (periodId) {
        if (row.status === "draft") {
          periodContext = await this.resolvePeriodForActor(
            draftAdminOptions.isAdmin,
            periodId,
          );
        } else {
          const periodCheck = await client.query(
            `SELECT 1 FROM submission_periods WHERE id = $1::uuid LIMIT 1`,
            [periodId],
          );
          if (!periodCheck.rows[0]) {
            throw new BadRequestException("Submission period not found");
          }
          const periodMeta = await this.submissionPeriodsService
            .resolveOpenPeriod(periodId)
            .catch(() => null);
          if (periodMeta) {
            periodContext = periodMeta;
          } else {
            const meta = await client.query<{
              university_name: string;
              faculty_name: string;
              semester_name: string;
              faculty_id: string;
            }>(
              `SELECT 'Trường Đại học Bách khoa TP.HCM' AS university_name, f.id::text AS faculty_id, f.name AS faculty_name, s.name AS semester_name
               FROM submission_periods sp
               JOIN semesters s ON s.id = sp.semester_id
               JOIN faculties f ON f.id = s.faculty_id
               WHERE sp.id = $1::uuid
               LIMIT 1`,
              [periodId],
            );
            const m = meta.rows[0];
            periodContext = m
              ? {
                  periodId,
                  periodName: "",
                  facultyId: m.faculty_id,
                  facultyCode: "",
                  facultyName: m.faculty_name,
                  semesterId: "",
                  semesterCode: "",
                  semesterName: m.semester_name,
                  universityId: "",
                  universityName: m.university_name,
                  allowResubmit: true,
                }
              : null;
          }
        }
      }
      if (periodContext?.facultyId) {
        this.assertPeriodFacultyForActor(
          draftAdminOptions,
          student,
          periodContext.facultyId,
        );
      }

      const formValues = await this.resolveConfigurableFields(
        {
          ...(dto.metadata || {}),
          ...dto,
          abstract: dto.abstract ?? row.abstract,
        },
        {
          required: false,
          existingExtra: this.parseExtraMetadata(row.extra_metadata),
        },
      );
      const dateIssued = formValues.columns.date_issued ?? meta.dateIssued;
      const publisher = formValues.columns.publisher ?? meta.publisher;
      const documentType =
        formValues.columns.document_type ?? meta.documentType;
      const language = formValues.columns.language ?? meta.language;
      const description = formValues.columns.description ?? meta.description;
      const abstract =
        formValues.columns.abstract ??
        dto.abstract?.trim() ??
        row.abstract ??
        "";
      const extraMetadata = formValues.extra;

      await client.query(
        `UPDATE submissions
         SET title = $1,
             author = $2,
             reviewer = $3,
             abstract = $4,
             submission_period_id = COALESCE($5, submission_period_id),
             university_name = COALESCE($6, university_name),
             faculty_name = COALESCE($7, faculty_name),
             semester_name = COALESCE($8, semester_name),
             student_email = $9,
             title_vi = $10,
             title_en = $11,
             thesis_advisors = $12,
             major = $13,
             thesis_year = $14,
             date_issued = $15,
             publisher = $16,
             document_type = $17,
             language = $18,
             description = $19,
             extra_metadata = $20::jsonb
         WHERE id = $21::uuid`,
        [
          meta.title,
          authorSnapshot,
          reviewerSnapshot,
          abstract,
          periodContext?.periodId ?? null,
          periodContext?.universityName ?? null,
          periodContext?.facultyName ?? null,
          periodContext?.semesterName ?? null,
          meta.email,
          meta.titleVi,
          meta.titleEn,
          meta.thesisAdvisors,
          meta.major,
          meta.thesisYear,
          dateIssued,
          publisher,
          documentType,
          language,
          description,
          JSON.stringify(extraMetadata),
          submissionId,
        ],
      );

      await this.replaceAuthors(client, submissionId, authorIds);
      await this.replaceReviewers(client, submissionId, reviewerIds);

      if (thesisFile) {
        const targetDirectory = path.join(uploadsRoot, submissionId);
        await mkdir(targetDirectory, { recursive: true });
        await this.replaceThesisFile(
          client,
          submissionId,
          thesisFile,
          targetDirectory,
        );
      }

      await client.query(
        `INSERT INTO submission_events (id, submission_id, actor_id, actor_role, event_type, payload)
         VALUES ($1, $2, $3, $5, 'draft_updated', $4::jsonb)`,
        [
          randomUUID(),
          submissionId,
          actor.sub,
          JSON.stringify({ title: meta.title }),
          actor.role,
        ],
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return { id: submissionId, status: currentStatus };
  }

  async submitSubmission(
    actor: JwtPayload,
    submissionId: string,
    dto: SaveDraftDto,
    thesisFile?: UploadedFile,
  ) {
    if (actor.role !== "student" && !this.isAdminActor(actor)) {
      throw new ForbiddenException();
    }
    if (thesisFile) {
      await this.assertThesisFileValid(thesisFile);
    }

    let resubmit = false;
    let placed: { status: string; role: string | null } = {
      status: "reviewing",
      role: "reviewer",
    };
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query<{
        student_id: string;
        status: string;
        submission_period_id: string | null;
        title: string;
        abstract: string;
        student_email: string;
        title_vi: string;
        title_en: string;
        thesis_advisors: string;
        major: string;
        thesis_year: string;
        date_issued: string;
        publisher: string;
        document_type: string;
        language: string;
        description: string;
        extra_metadata: unknown;
      }>(
        `SELECT student_id, status, submission_period_id, title, abstract,
                student_email, title_vi, title_en, thesis_advisors, major, thesis_year,
                date_issued, publisher, document_type, language, description, extra_metadata
         FROM submissions WHERE id = $1::uuid LIMIT 1 FOR UPDATE`,
        [submissionId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new NotFoundException("Submission not found");
      }
      this.assertCanSubmitForStudent(actor, row.student_id);
      if (dto.studentId && dto.studentId !== row.student_id) {
        throw new BadRequestException("Cannot change the submitting student");
      }
      resubmit =
        row.status === "rejected" ||
        row.status === "reject" ||
        row.status === "approved" ||
        row.status === "reviewing";
      await this.assertStudentSubmissionAction(
        client,
        submissionId,
        row.student_id,
        "submit",
      );

      const student = await this.usersService.findById(row.student_id);
      if (!student) {
        throw new BadRequestException("Invalid student account");
      }
      const meta = mergeThesisMetadata(
        dto,
        student.username,
        {
          email: row.student_email,
          titleVi: row.title_vi,
          titleEn: row.title_en || row.title,
          title: row.title,
          thesisAdvisors: row.thesis_advisors,
          major: row.major,
          thesisYear: row.thesis_year,
          dateIssued: row.date_issued,
          publisher: row.publisher,
          documentType: row.document_type,
          language: row.language,
          description: row.description,
        },
        { required: false },
      );
      await this.assertConfiguredMetadata(meta);
      await this.assertConfiguredRouting(
        actor,
        dto,
        student.facultyId,
        row.submission_period_id,
      );
      const formValues = await this.resolveConfigurableFields(
        {
          ...(dto.metadata || {}),
          ...dto,
          abstract: dto.abstract ?? row.abstract,
          dateIssued: dto.dateIssued ?? row.date_issued,
          publisher: dto.publisher ?? row.publisher,
          documentType: dto.documentType ?? row.document_type,
          language: dto.language ?? row.language,
          description: dto.description ?? row.description,
        },
        {
          required: true,
          existingExtra: this.parseExtraMetadata(row.extra_metadata),
        },
      );
      const dateIssued = formValues.columns.date_issued ?? meta.dateIssued;
      const publisher = formValues.columns.publisher ?? meta.publisher;
      const documentType =
        formValues.columns.document_type ?? meta.documentType;
      const language = formValues.columns.language ?? meta.language;
      const description = formValues.columns.description ?? meta.description;
      const abstract =
        formValues.columns.abstract ?? (dto.abstract?.trim() || row.abstract);
      const extraMetadata = formValues.extra;
      const adminOptions = this.parseAdminSubmissionOptions(actor, dto);
      const reviewerStepOff =
        adminOptions.workflowRoles !== null
          ? !adminOptions.workflowRoles.includes("reviewer")
          : !(await this.workflow.hasEnabledRole("reviewer"));

      const periodEnabled = await this.fieldActive("submissionPeriodId", true);
      const periodNative = await this.usesNative(
        "submissionPeriodId",
        "select",
      );
      const periodId =
        periodEnabled && periodNative
          ? (dto.submissionPeriodId ?? row.submission_period_id)
          : null;
      if (
        !adminOptions.facultyOtherName &&
        periodNative &&
        (await this.fieldMust("submissionPeriodId", true)) &&
        !periodId
      ) {
        throw new BadRequestException("Submission period is required");
      }
      if (!periodNative && periodEnabled) {
        const periodText = (dto.submissionPeriodId || "").trim();
        if ((await this.fieldMust("submissionPeriodId", true)) && !periodText) {
          throw new BadRequestException("Submission period is required");
        }
        if (periodText) {
          extraMetadata.submissionPeriodId = periodText;
        }
      }

      let periodContext: {
        periodId: string | null;
        facultyId: string;
        facultyName: string;
        semesterName: string;
        universityName: string;
        periodName?: string;
        facultyCode?: string;
        semesterId?: string;
        semesterCode?: string;
        universityId?: string;
        allowResubmit?: boolean;
      } = {
        periodId: periodId || null,
        facultyId: student.facultyId || "",
        facultyName: "",
        semesterName: "",
        universityName: "",
      };
      if (!periodId) {
        // Period field is off or empty and not required.
      } else if (row.status === "draft") {
        periodContext = await this.resolvePeriodForActor(
          adminOptions.isAdmin,
          periodId,
        );
      } else if (
        row.status === "rejected" ||
        row.status === "reject" ||
        row.status === "approved" ||
        row.status === "reviewing"
      ) {
        const meta = await client.query<{
          university_name: string;
          faculty_id: string;
          faculty_name: string;
          semester_name: string;
        }>(
          `SELECT 'Trường Đại học Bách khoa TP.HCM' AS university_name, f.id::text AS faculty_id, f.name AS faculty_name, s.name AS semester_name
           FROM submission_periods sp
           JOIN semesters s ON s.id = sp.semester_id
           JOIN faculties f ON f.id = s.faculty_id
           WHERE sp.id = $1::uuid
           LIMIT 1`,
          [periodId],
        );
        const m = meta.rows[0];
        if (!m) {
          throw new BadRequestException("Submission period not found");
        }
        periodContext = {
          periodId,
          periodName: "",
          facultyId: m.faculty_id,
          facultyCode: "",
          facultyName: m.faculty_name,
          semesterId: "",
          semesterCode: "",
          semesterName: m.semester_name,
          universityId: "",
          universityName: m.university_name,
          allowResubmit: true,
        };
      } else {
        throw new BadRequestException(
          "This thesis cannot be submitted in its current state",
        );
      }
      if (periodId) {
        this.assertPeriodFacultyForActor(
          adminOptions,
          student,
          periodContext.facultyId,
        );
      }
      await this.applyAdminFacultyOverride(
        adminOptions,
        periodContext,
        extraMetadata,
      );

      const authorsEnabled = await this.fieldActive("authorIds", true);
      const authorsNative = await this.usesNative("authorIds", "select");
      const reviewersEnabled = await this.fieldActive("reviewerIds", true);
      const reviewersNative = await this.usesNative("reviewerIds", "select");
      if (
        authorsEnabled &&
        authorsNative &&
        (await this.fieldMust("authorIds", true)) &&
        !(dto.authorIds && dto.authorIds.length > 0)
      ) {
        throw new BadRequestException("At least one author is required");
      }
      if (authorsEnabled && !authorsNative) {
        const authorText = (dto.authorIds ?? []).join(", ").trim();
        if ((await this.fieldMust("authorIds", true)) && !authorText) {
          throw new BadRequestException("At least one author is required");
        }
        if (authorText) {
          extraMetadata.authorIds = authorText;
        }
      }
      if (reviewersEnabled && !reviewersNative) {
        const reviewerText = (dto.reviewerIds ?? []).join(", ").trim();
        if (
          !reviewerStepOff &&
          (await this.fieldMust("reviewerIds", true)) &&
          !reviewerText
        ) {
          throw new BadRequestException("At least one reviewer is required");
        }
        if (reviewerText) {
          extraMetadata.reviewerIds = reviewerText;
        }
      }
      const resolvedPeople = await this.resolveAuthorsAndReviewers(
        row.student_id,
        authorsEnabled && authorsNative ? dto.authorIds : [row.student_id],
        reviewersEnabled && reviewersNative ? dto.reviewerIds : [],
        {
          reviewersRequired:
            !reviewerStepOff &&
            reviewersEnabled &&
            reviewersNative &&
            (await this.fieldMust("reviewerIds", true)),
        },
      );
      const authorIds = resolvedPeople.authorIds;
      const authorSnapshot = resolvedPeople.authorSnapshot;
      let reviewerIds = resolvedPeople.reviewerIds;
      let reviewerSnapshot = resolvedPeople.reviewerSnapshot;
      if (!reviewersEnabled) {
        reviewerIds = [];
        reviewerSnapshot = "";
      }
      await this.groups.assertReviewersAllowed(row.student_id, reviewerIds);

      const thesisExists = await client.query(
        `SELECT 1 FROM submission_files WHERE submission_id = $1::uuid AND file_type = 'thesis' LIMIT 1`,
        [submissionId],
      );
      if (
        (await this.usesNative("thesisFile", "file")) &&
        (await this.fieldMust("thesisFile", true)) &&
        !thesisExists.rows[0] &&
        !thesisFile
      ) {
        throw new BadRequestException("Thesis PDF is required");
      }

      await client.query(
        `UPDATE submissions
         SET title = $1,
             author = $2,
             reviewer = $3,
             abstract = $4,
             status = 'reviewing',
             submission_period_id = $5,
             university_name = $6,
             faculty_name = $7,
             semester_name = $8,
             student_email = $9,
             title_vi = $10,
             title_en = $11,
             thesis_advisors = $12,
             major = $13,
             thesis_year = $14,
             date_issued = $15,
             publisher = $16,
             document_type = $17,
             language = $18,
             description = $19,
             extra_metadata = $20::jsonb
         WHERE id = $21::uuid`,
        [
          meta.title,
          authorSnapshot,
          reviewerSnapshot,
          abstract,
          periodContext.periodId,
          periodContext.universityName,
          periodContext.facultyName,
          periodContext.semesterName,
          meta.email,
          meta.titleVi,
          meta.titleEn,
          meta.thesisAdvisors,
          meta.major,
          meta.thesisYear,
          dateIssued,
          publisher,
          documentType,
          language,
          description,
          JSON.stringify(extraMetadata),
          submissionId,
        ],
      );

      await this.replaceAuthors(client, submissionId, authorIds);
      await this.replaceReviewers(
        client,
        submissionId,
        reviewerStepOff ? [] : reviewerIds,
      );

      await this.deleteDraftsForAuthors(client, authorIds, submissionId);

      if (thesisFile) {
        const targetDirectory = path.join(uploadsRoot, submissionId);
        await mkdir(targetDirectory, { recursive: true });
        await this.replaceThesisFile(
          client,
          submissionId,
          thesisFile,
          targetDirectory,
        );
      }

      await client.query(
        `INSERT INTO submission_events (id, submission_id, actor_id, actor_role, event_type, payload)
         VALUES ($1, $2, $3, $5, 'submitted', $4::jsonb)`,
        [
          randomUUID(),
          submissionId,
          actor.sub,
          JSON.stringify({
            title: meta.title,
            titleVi: meta.titleVi,
            titleEn: meta.titleEn,
            email: meta.email,
            thesisAdvisors: meta.thesisAdvisors,
            major: meta.major,
            thesisYear: meta.thesisYear,
            authorIds,
            reviewerIds,
            submissionPeriodId: periodContext.periodId,
            fromStatus: row.status,
            submittedOnBehalf: this.isAdminActor(actor)
              ? row.student_id
              : undefined,
            adminOverrides: adminOptions.isAdmin
              ? {
                  facultyId: adminOptions.facultyId,
                  facultyOtherName: adminOptions.facultyOtherName,
                  workflowRoles: adminOptions.workflowRoles,
                }
              : undefined,
          }),
          actor.role,
        ],
      );

      placed = await this.workflow.snapshot(client, submissionId, {
        enabledRoles: adminOptions.workflowRoles,
        actor,
        signatureStyle: adminOptions.signatureStyle,
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      this.rethrowSubmissionLimitError(error);
    } finally {
      client.release();
    }

    if (placed.role === "reviewer") {
      this.workflowMail.notifySafely("reviewer_assigned", () =>
        this.workflowMail.notifyReviewersOnSubmit(submissionId),
      );
    }
    this.workflowMail.notifySafely("student_submitted", () =>
      this.workflowMail.notifyStudentOnSubmitted(submissionId, resubmit),
    );

    return { id: submissionId, status: placed.status };
  }

  async deleteSubmission(actor: JwtPayload, submissionId: string) {
    if (this.canStaffDeleteSubmission(actor.role)) {
      return this.deleteSubmissionAsStaff(actor, submissionId);
    }

    if (actor.role !== "student" && !this.isAdminActor(actor)) {
      throw new ForbiddenException();
    }

    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      await this.assertStudentSubmissionAction(
        client,
        submissionId,
        actor.sub,
        "delete",
      );

      const files = await client.query<{ file_url: string }>(
        `SELECT file_url FROM submission_files WHERE submission_id = $1::uuid`,
        [submissionId],
      );
      await client.query(`DELETE FROM submissions WHERE id = $1::uuid`, [
        submissionId,
      ]);
      await client.query("COMMIT");

      for (const file of files.rows) {
        await this.deleteFileSilently(file.file_url);
      }
      try {
        await unlink(path.join(uploadsRoot, submissionId));
      } catch {
        // directory may already be gone
      }
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return { ok: true };
  }

  private canStaffDeleteSubmission(role: string): boolean {
    return role === "admin" || role === "library_staff" || role === "director";
  }

  private async deleteSubmissionAsStaff(
    actor: JwtPayload,
    submissionId: string,
  ) {
    const existing = await this.db.query<{
      dspace_item_id: string | null;
      status: string;
    }>(
      `SELECT dspace_item_id, status FROM submissions WHERE id = $1::uuid LIMIT 1`,
      [submissionId],
    );
    const row = existing.rows[0];
    if (!row) {
      throw new NotFoundException("Submission not found");
    }

    let dspaceDeleted = false;
    let dspaceDeleteWarning = false;
    const dspaceItemId = row.dspace_item_id;
    if (dspaceItemId && !dspaceItemId.startsWith("dev-item-")) {
      try {
        await this.dspaceProvisioner.deleteItem(dspaceItemId);
        dspaceDeleted = true;
      } catch (error) {
        dspaceDeleteWarning = true;
        this.logger.warn(
          `DSpace item ${dspaceItemId} delete failed for submission ${submissionId}: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
    }

    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const files = await client.query<{ file_url: string }>(
        `SELECT file_url FROM submission_files WHERE submission_id = $1::uuid`,
        [submissionId],
      );
      await client.query(`DELETE FROM submissions WHERE id = $1::uuid`, [
        submissionId,
      ]);
      await client.query("COMMIT");

      for (const file of files.rows) {
        await this.deleteFileSilently(file.file_url);
      }
      try {
        await unlink(path.join(uploadsRoot, submissionId));
      } catch {
        // directory may already be gone
      }
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return {
      ok: true,
      dspaceDeleted,
      dspaceDeleteWarning,
      status: row.status,
    };
  }

  async revertSubmissionToDraft(actor: JwtPayload, submissionId: string) {
    if (actor.role !== "student" && !this.isAdminActor(actor)) {
      throw new ForbiddenException();
    }

    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query<{
        student_id: string;
        status: string;
      }>(
        `SELECT student_id, status FROM submissions WHERE id = $1::uuid LIMIT 1 FOR UPDATE`,
        [submissionId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new NotFoundException("Submission not found");
      }
      this.assertCanSubmitForStudent(actor, row.student_id);
      let status = row.status;
      if (!this.isAdminActor(actor)) {
        const actionResult = await this.assertStudentSubmissionAction(
          client,
          submissionId,
          row.student_id,
          "revert_draft",
        );
        status = actionResult.status;
      }

      await client.query(
        `UPDATE submissions SET status = 'draft' WHERE id = $1::uuid`,
        [submissionId],
      );
      await client.query(`DELETE FROM reviews WHERE submission_id = $1::uuid`, [
        submissionId,
      ]);
      await client.query(
        `INSERT INTO submission_events (id, submission_id, actor_id, actor_role, event_type, payload)
         VALUES ($1, $2, $3, $5, 'reverted_to_draft', $4::jsonb)`,
        [
          randomUUID(),
          submissionId,
          actor.sub,
          JSON.stringify({ fromStatus: status }),
          actor.role,
        ],
      );
      await client.query(
        `INSERT INTO submission_events (id, submission_id, actor_id, actor_role, event_type, payload)
         VALUES ($1, $2, $3, 'system', 'status_changed', $4::jsonb)`,
        [
          randomUUID(),
          submissionId,
          actor.sub,
          JSON.stringify({
            from: status,
            to: "draft",
            reason: "student_reverted_to_draft",
          }),
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return { id: submissionId, status: "draft" };
  }

  private async resolveAuthorsAndReviewers(
    studentId: string,
    authorIdsInput: string[] | undefined,
    reviewerIdsInput: string[] | undefined,
    options: { reviewersRequired: boolean },
  ) {
    // Ownership is an internal invariant, even when the author question is optional/hidden.
    // Drafts may be saved before an author question has been completed.
    const uniqueAuthorIds = Array.from(
      new Set(authorIdsInput?.length ? authorIdsInput : [studentId]),
    );

    const authorUsers = [];
    for (const authorId of uniqueAuthorIds) {
      const authorUser = await this.usersService.findById(authorId);
      if (!authorUser || authorUser.role !== "student") {
        throw new BadRequestException("Invalid author account");
      }
      authorUsers.push(authorUser);
    }
    if (!uniqueAuthorIds.includes(studentId)) {
      throw new BadRequestException(
        "Submitting student must be included in authors",
      );
    }

    const uniqueReviewerIds = Array.from(new Set(reviewerIdsInput ?? []));
    if (options.reviewersRequired && uniqueReviewerIds.length === 0) {
      throw new BadRequestException("At least one reviewer is required");
    }

    const reviewerUsers = [];
    for (const reviewerId of uniqueReviewerIds) {
      const reviewerUser = await this.usersService.findById(reviewerId);
      if (!reviewerUser || reviewerUser.role !== "reviewer") {
        throw new BadRequestException("Invalid reviewer account");
      }
      reviewerUsers.push(reviewerUser);
    }

    return {
      authorIds: uniqueAuthorIds,
      authorSnapshot: authorUsers
        .map((user) => user.displayName || user.username)
        .join("; "),
      reviewerIds: uniqueReviewerIds,
      reviewerSnapshot: reviewerUsers
        .map((user) => user.displayName || user.username)
        .join("; "),
    };
  }

  private async replaceAuthors(
    client: { query: (text: string, params?: unknown[]) => Promise<unknown> },
    submissionId: string,
    authorIds: string[],
  ) {
    await client.query(
      `DELETE FROM submission_authors WHERE submission_id = $1::uuid`,
      [submissionId],
    );
    let sortOrder = 0;
    for (const authorId of authorIds) {
      await client.query(
        `INSERT INTO submission_authors (submission_id, user_id, sort_order) VALUES ($1::uuid, $2, $3)`,
        [submissionId, authorId, sortOrder],
      );
      sortOrder += 1;
    }
  }

  private async replaceReviewers(
    client: { query: (text: string, params?: unknown[]) => Promise<unknown> },
    submissionId: string,
    reviewerIds: string[],
  ) {
    await client.query(`DELETE FROM reviews WHERE submission_id = $1::uuid`, [
      submissionId,
    ]);
    let sortOrder = 0;
    for (const reviewerId of reviewerIds) {
      await client.query(
        `INSERT INTO reviews (id, submission_id, reviewer_id, decision, comment, sort_order)
         VALUES ($1::uuid, $2::uuid, $3, 'pending', NULL, $4)`,
        [randomUUID(), submissionId, reviewerId, sortOrder],
      );
      sortOrder += 1;
    }
  }

  private async replaceThesisFile(
    client: {
      query: (
        text: string,
        params?: unknown[],
      ) => Promise<{ rows: { file_url: string }[] }>;
    },
    submissionId: string,
    thesisFile: UploadedFile,
    targetDirectory: string,
  ) {
    const oldThesis = await client.query(
      `SELECT file_url FROM submission_files WHERE submission_id = $1::uuid AND file_type = 'thesis'`,
      [submissionId],
    );
    await client.query(
      `DELETE FROM submission_files WHERE submission_id = $1::uuid AND file_type = 'thesis'`,
      [submissionId],
    );
    for (const file of oldThesis.rows) {
      await this.deleteFileSilently(file.file_url);
    }
    const thesisPath = await this.moveUploadedFile(thesisFile, targetDirectory);
    const subRes = await (client as any).query(
      `SELECT s.student_id, COALESCE(su.display_name, s.author) AS submitter_name
       FROM submissions s
       LEFT JOIN users su ON su.username = s.student_id
       WHERE s.id = $1::uuid
       LIMIT 1`,
      [submissionId],
    );
    const subRow = subRes?.rows?.[0];
    const standardName = subRow
      ? formatStandardDspaceFileName({
          submissionId,
          submitterId: subRow.student_id,
          submitterName: subRow.submitter_name,
          fileType: "thesis",
          originalFileName: thesisFile.originalname,
        })
      : thesisFile.originalname;

    await client.query(
      `INSERT INTO submission_files (id, submission_id, file_name, file_url, file_type)
       VALUES ($1, $2::uuid, $3, $4, 'thesis')`,
      [
        randomUUID(),
        submissionId,
        standardName || thesisFile.originalname,
        thesisPath,
      ],
    );
  }

  async getStudentSubmissions(studentId: string) {
    const result = await this.db.query(
      `SELECT s.id,
              s.title,
              COALESCE((
                SELECT string_agg(u.display_name, '; ' ORDER BY sa.sort_order)
                FROM submission_authors sa
                JOIN users u ON u.username = sa.user_id
                WHERE sa.submission_id = s.id
              ), s.author) AS author,
              COALESCE((
                SELECT string_agg(rv.display_name, '; ' ORDER BY r.sort_order)
                FROM reviews r
                JOIN users rv ON rv.username = r.reviewer_id
                WHERE r.submission_id = s.id
              ), s.reviewer) AS reviewer,
              s.abstract,
              s.keywords,
              s.university_name,
              s.faculty_name,
              s.semester_name,
              s.submission_period_id,
              sem.faculty_id::text AS faculty_id,
              sp.semester_id::text AS semester_id,
              ${THESIS_METADATA_SELECT},
              s.status,
              s.created_at,
              COALESCE((
                SELECT json_agg(sa_vis.user_id::text ORDER BY sa_vis.sort_order)
                FROM submission_authors sa_vis
                WHERE sa_vis.submission_id = s.id
              ), '[]'::json) AS author_user_ids,
              COALESCE((
                SELECT json_agg(r_vis.reviewer_id::text ORDER BY r_vis.sort_order)
                FROM reviews r_vis
                WHERE r_vis.submission_id = s.id
              ), '[]'::json) AS reviewer_user_ids,
              s.student_id AS submitter_id,
              COALESCE(su.display_name, su.username) AS submitter,
              su.username AS submitter_username,
              (
                SELECT COALESCE(
                  json_agg(
                    json_build_object(
                      'reviewerId', r2.reviewer_id,
                      'reviewer', COALESCE(u2.display_name, u2.username),
                      'username', u2.username,
                      'decision', r2.decision,
                      'comment', r2.comment,
                      'decidedAt', r2.decided_at,
                      'sortOrder', r2.sort_order
                    )
                    ORDER BY r2.sort_order, COALESCE(u2.display_name, u2.username)
                  ),
                  '[]'::json
                )
                FROM reviews r2
                JOIN users u2 ON u2.username = r2.reviewer_id
                WHERE r2.submission_id = s.id
              ) AS reviews,
              (
                SELECT COALESCE(
                  json_agg(
                    json_build_object(
                      'id', ev.id,
                      'eventType', ev.event_type,
                      'actorId', ev.actor_id,
                      'actorRole', ev.actor_role,
                      'actorName', COALESCE(u3.display_name, u3.username),
                      'payload', ev.payload,
                      'createdAt', ev.created_at
                    )
                    ORDER BY ev.created_at ASC
                  ),
                  '[]'::json
                )
                FROM submission_events ev
                LEFT JOIN users u3 ON u3.username = ev.actor_id
                WHERE ev.submission_id = s.id
              ) AS workflow_history,
              COALESCE((
                SELECT json_agg(
                  json_build_object(
                    'id', sf.id,
                    'fileName', sf.file_name,
                    'fileUrl', sf.file_url,
                    'fileType', sf.file_type
                  )
                  ORDER BY sf.file_type, sf.file_name
                )
                FROM submission_files sf
                WHERE sf.submission_id = s.id
              ), '[]'::json) AS files
       FROM submissions s
       LEFT JOIN users su ON su.username = s.student_id
       LEFT JOIN submission_periods sp ON sp.id = s.submission_period_id
       LEFT JOIN semesters sem ON sem.id = sp.semester_id
       WHERE s.student_id = $1
          OR EXISTS (
            SELECT 1 FROM submission_authors sa_vis
            WHERE sa_vis.submission_id = s.id AND sa_vis.user_id = $2
          )
       ORDER BY s.created_at DESC`,
      [studentId, studentId],
    );

    return this.workflow.annotate(result.rows);
  }

  async getAllSubmissions() {
    const result = await this.db.query(
      `SELECT s.id,
              s.title,
              COALESCE((
                SELECT string_agg(u.display_name, '; ' ORDER BY sa.sort_order)
                FROM submission_authors sa
                JOIN users u ON u.username = sa.user_id
                WHERE sa.submission_id = s.id
              ), s.author) AS author,
              COALESCE((
                SELECT string_agg(rv.display_name, '; ' ORDER BY r.sort_order)
                FROM reviews r
                JOIN users rv ON rv.username = r.reviewer_id
                WHERE r.submission_id = s.id
              ), s.reviewer) AS reviewer,
              s.abstract,
              s.keywords,
              s.university_name,
              COALESCE(NULLIF(s.faculty_name, ''), f.name) AS faculty_name,
              COALESCE(NULLIF(s.semester_name, ''), sem.name) AS semester_name,
              s.submission_period_id,
              sp.name AS period_name,
              sp.closes_at AS period_closes_at,
              sp.semester_id::text AS semester_id,
              sem.faculty_id::text AS faculty_id,
              ${THESIS_METADATA_SELECT},
              s.status,
              s.created_at,
              s.student_id AS submitter_id,
              COALESCE(su.display_name, su.username) AS submitter,
              su.username AS submitter_username,
              s.author AS author_snapshot,
              s.reviewer AS reviewer_snapshot,
              s.dspace_item_id,
              (
                SELECT COALESCE(
                  json_agg(sa2.user_id::text ORDER BY sa2.sort_order),
                  '[]'::json
                )
                FROM submission_authors sa2
                WHERE sa2.submission_id = s.id
              ) AS author_user_ids,
              (
                SELECT COALESCE(
                  json_agg(r_vis.reviewer_id::text ORDER BY r_vis.sort_order),
                  '[]'::json
                )
                FROM reviews r_vis
                WHERE r_vis.submission_id = s.id
              ) AS reviewer_user_ids,
              (
                SELECT COALESCE(
                  json_agg(
                    json_build_object(
                      'reviewerId', r2.reviewer_id,
                      'reviewer', COALESCE(u2.display_name, u2.username),
                      'username', u2.username,
                      'decision', r2.decision,
                      'comment', r2.comment,
                      'decidedAt', r2.decided_at,
                      'sortOrder', r2.sort_order
                    )
                    ORDER BY r2.sort_order, COALESCE(u2.display_name, u2.username)
                  ),
                  '[]'::json
                )
                FROM reviews r2
                JOIN users u2 ON u2.username = r2.reviewer_id
                WHERE r2.submission_id = s.id
              ) AS reviews,
              (
                SELECT COALESCE(
                  json_agg(
                    json_build_object(
                      'id', ev.id,
                      'eventType', ev.event_type,
                      'actorId', ev.actor_id,
                      'actorRole', ev.actor_role,
                      'actorName', COALESCE(u3.display_name, u3.username),
                      'payload', ev.payload,
                      'createdAt', ev.created_at
                    )
                    ORDER BY ev.created_at ASC
                  ),
                  '[]'::json
                )
                FROM submission_events ev
                LEFT JOIN users u3 ON u3.username = ev.actor_id
                WHERE ev.submission_id = s.id
              ) AS workflow_history,
              COALESCE((
                SELECT json_agg(
                  json_build_object(
                    'id', sf.id,
                    'fileName', sf.file_name,
                    'fileUrl', sf.file_url,
                    'fileType', sf.file_type
                  )
                  ORDER BY sf.file_type, sf.file_name
                )
                FROM submission_files sf
                WHERE sf.submission_id = s.id
              ), '[]'::json) AS files
       FROM submissions s
       LEFT JOIN users su ON su.username = s.student_id
       LEFT JOIN submission_periods sp ON sp.id = s.submission_period_id
       LEFT JOIN semesters sem ON sem.id = sp.semester_id
       LEFT JOIN faculties f ON f.id = sem.faculty_id
       ORDER BY s.created_at DESC`,
    );

    return this.workflow.annotate(result.rows);
  }

  getSignatureStatus(submissionId: string) {
    return this.archiveSigning.status(submissionId);
  }

  async getSubmissionFileStream(
    user: JwtPayload,
    submissionId: string,
    fileId: string,
    style?: string,
  ) {
    const result = await this.db.query<{
      file_name: string;
      file_url: string;
      file_type: string;
      student_id: string | null;
      submitter_name: string | null;
      faculty_name: string | null;
      semester_name: string | null;
      thesis_year: string | null;
      date_issued: string | null;
    }>(
      `SELECT sf.file_name,
              sf.file_url,
              sf.file_type,
              s.student_id,
              COALESCE(su.display_name, s.author) AS submitter_name,
              s.faculty_name,
              s.semester_name,
              s.thesis_year,
              s.date_issued
       FROM submission_files sf
       JOIN submissions s ON s.id = sf.submission_id
       LEFT JOIN users su ON su.username = s.student_id
       WHERE sf.id = $1::uuid AND sf.submission_id = $2::uuid
       LIMIT 1`,
      [fileId, submissionId],
    );

    if (result.rowCount === 0) {
      throw new NotFoundException("File not found");
    }

    const row = result.rows[0];

    if (
      user.role === "library_staff" ||
      user.role === "director" ||
      user.role === "admin"
    ) {
      // allowed
    } else if (user.role === "student") {
      const accessResult = await this.db.query(
        `SELECT 1
         FROM submissions s
         WHERE s.id = $1::uuid
           AND (
             s.student_id = $2
             OR EXISTS (
               SELECT 1
               FROM submission_authors sa
               WHERE sa.submission_id = s.id
                 AND sa.user_id = $2
             )
           )
         LIMIT 1`,
        [submissionId, user.sub],
      );
      if (accessResult.rowCount === 0) {
        throw new ForbiddenException(
          "You are not allowed to access this submission file",
        );
      }
    } else if (user.role === "reviewer") {
      const accessResult = await this.db.query(
        `SELECT 1
         FROM reviews r
         WHERE r.submission_id = $1::uuid AND r.reviewer_id = $2
         LIMIT 1`,
        [submissionId, user.sub],
      );
      if (accessResult.rowCount === 0) {
        throw new ForbiddenException("You are not assigned to this submission");
      }
    } else {
      throw new ForbiddenException();
    }

    this.assertResolvedFilePathUnderSubmission(row.file_url, submissionId);

    try {
      await access(row.file_url, fsConstants.R_OK);
    } catch {
      throw new NotFoundException("File missing on server");
    }

    const downloadFileName =
      formatDownloadFileName({
        submissionId,
        submitterId: row.student_id,
        submitterName: row.submitter_name,
        facultyName: row.faculty_name,
        semesterName: row.semester_name,
        thesisYear: row.thesis_year,
        dateIssued: row.date_issued,
        fileType: row.file_type,
        originalFileName: row.file_name,
      }) || row.file_name;

    // Bản đã lưu chiểu (đã đóng dấu + ký PAdES + dấu thời gian) là file cố định, trả nguyên bản.
    const signedCopy = await this.archiveSigning.latestSignedPath(
      submissionId,
      fileId,
    );
    if (signedCopy) {
      const signedFileName = `[SIGNED]_${downloadFileName}`;
      return {
        stream: createReadStream(signedCopy.filePath),
        contentType: "application/pdf",
        fileName: signedFileName,
      };
    }

    const contentType = this.contentTypeForFileName(row.file_name);

    if (contentType === "application/pdf") {
      const signatureEvent = await this.db.query<{ payload: any }>(
        `SELECT payload FROM submission_events WHERE submission_id = $1::uuid AND event_type = 'digital_signature_signed' ORDER BY created_at DESC LIMIT 1`,
        [submissionId],
      );

      const isSigned = Boolean(
        signatureEvent.rowCount && signatureEvent.rowCount > 0,
      );
      const requestedStyle =
        (style as SignatureStyleType) ||
        (signatureEvent.rows[0]?.payload
          ?.signature_style as SignatureStyleType) ||
        "margin_strips";

      if (isSigned || style) {
        try {
          const certSerial =
            signatureEvent.rows[0]?.payload?.certificate_serial;
          const watermarkPages =
            signatureEvent.rows[0]?.payload?.watermark_pages ||
            (
              await this.db.query<{ value: string }>(
                "SELECT value FROM system_settings WHERE key = 'signature_watermark_pages' LIMIT 1",
              )
            ).rows[0]?.value ||
            "10";
          const stampedBytes = await this.pdfStampingService.stampPdfFile(
            row.file_url,
            requestedStyle,
            {
              serial: certSerial,
              watermarkPages,
              enableLogoWatermark: true,
            },
          );
          const stampedStream = Readable.from(Buffer.from(stampedBytes));
          return {
            stream: stampedStream,
            contentType,
            // Không có bản ký PAdES thật (bản xem trước hoặc bài lưu chiểu từ trước khi có ký số):
            // chỉ là PDF đã đóng dấu hình ảnh, nên không gắn nhãn [SIGNED].
            fileName: downloadFileName,
          };
        } catch (e) {
          // fallback
        }
      }
    }

    const stream = createReadStream(row.file_url);

    return {
      stream,
      contentType,
      fileName: downloadFileName,
    };
  }

  private contentTypeForFileName(fileName: string): string {
    const ext = path.extname(fileName).toLowerCase();
    const map: Record<string, string> = {
      ".pdf": "application/pdf",
      ".doc": "application/msword",
      ".docx":
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ".zip": "application/zip",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
    };
    return map[ext] || "application/octet-stream";
  }

  private assertResolvedFilePathUnderSubmission(
    fileUrl: string,
    submissionId: string,
  ): void {
    const submissionDir = path.resolve(path.join(uploadsRoot, submissionId));
    const resolvedFile = path.resolve(fileUrl);
    const relative = path.relative(submissionDir, resolvedFile);
    if (
      relative === "" ||
      relative.startsWith("..") ||
      path.isAbsolute(relative)
    ) {
      throw new ForbiddenException();
    }
  }

  private async moveUploadedFile(file: UploadedFile, destinationDir: string) {
    const normalizedName = `${Date.now()}-${file.originalname.replace(/\s+/g, "-")}`;
    const destination = path.join(destinationDir, normalizedName);
    await rename(file.path, destination);
    return destination;
  }

  private async deleteFileSilently(filePath: string) {
    try {
      await unlink(filePath);
    } catch {
      // ignore missing file on disk
    }
  }

  private async usesNative(fieldKey: string, nativeType: string) {
    const state = await this.formFieldsService.fieldState(fieldKey);
    if (!state) {
      return true;
    }
    return state.enabled && state.inputType === nativeType;
  }

  private async fieldActive(fieldKey: string, fallback: boolean) {
    const state = await this.formFieldsService.fieldState(fieldKey);
    if (!state) {
      return fallback;
    }
    return state.enabled;
  }

  private async fieldMust(fieldKey: string, fallback: boolean) {
    const state = await this.formFieldsService.fieldState(fieldKey);
    if (!state) {
      return fallback;
    }
    return state.enabled && state.required;
  }

  private async assertConfiguredMetadata(meta: NormalizedThesisMetadata) {
    const checks: Array<[string, string, string]> = [
      ["email", meta.email, "Email is required"],
      ["titleVi", meta.titleVi, "Vietnamese thesis title is required"],
      ["titleEn", meta.titleEn, "English thesis title is required"],
      ["thesisAdvisors", meta.thesisAdvisors, "Advisor(s) is required"],
      ["major", meta.major, "Major is required"],
      ["thesisYear", meta.thesisYear, "Year is required"],
    ];
    for (const [key, value, message] of checks) {
      if ((await this.fieldMust(key, true)) && !value) {
        throw new BadRequestException(message);
      }
    }
    if (
      meta.email &&
      (await this.fieldActive("email", true)) &&
      !isEmail(meta.email)
    ) {
      throw new BadRequestException("Please enter a valid email address");
    }
    if (
      meta.thesisYear &&
      (await this.fieldActive("thesisYear", true)) &&
      !/^\d{4}$/.test(meta.thesisYear)
    ) {
      throw new BadRequestException("Year must be a four-digit number");
    }
  }

  private async assertConfiguredRouting(
    actor: JwtPayload,
    dto: ThesisMetadataFieldsDto & { submissionPeriodId?: string },
    studentFacultyId: string | null,
    existingPeriodId?: string | null,
  ) {
    const adminOptions = this.parseAdminSubmissionOptions(actor, dto);
    const faculty =
      dto.archiveFacultyId ??
      adminOptions.facultyId ??
      adminOptions.facultyOtherName ??
      studentFacultyId;
    if ((await this.fieldMust("archiveFacultyId", true)) && !faculty?.trim()) {
      throw new BadRequestException("Faculty is required");
    }
    if (
      !adminOptions.isAdmin &&
      dto.archiveFacultyId &&
      (await this.fieldActive("archiveFacultyId", true)) &&
      dto.archiveFacultyId !== studentFacultyId
    ) {
      throw new BadRequestException(
        "The faculty must match the student's faculty",
      );
    }
    if (
      !adminOptions.facultyOtherName &&
      (await this.fieldMust("archiveSemesterId", true)) &&
      !(
        dto.archiveSemesterId ??
        dto.submissionPeriodId ??
        existingPeriodId
      )?.trim()
    ) {
      throw new BadRequestException("Semester is required");
    }
  }

  private async assertCanReadSubmission(
    user: JwtPayload,
    submissionId: string,
  ) {
    const result = await this.db.query(
      `SELECT s.student_id,
              EXISTS (SELECT 1 FROM submission_authors a WHERE a.submission_id = s.id AND a.user_id = $2) AS coauthor,
              EXISTS (SELECT 1 FROM reviews r WHERE r.submission_id = s.id AND r.reviewer_id = $2) AS assigned
       FROM submissions s WHERE s.id = $1::uuid`,
      [submissionId, user.sub],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundException("Submission not found");
    if (["library_staff", "director", "admin"].includes(user.role)) return;
    if (
      user.role === "student" &&
      (row.student_id === user.sub || row.coauthor)
    )
      return;
    if (user.role === "reviewer" && row.assigned) return;
    throw new ForbiddenException(
      "You are not allowed to access this submission",
    );
  }

  async getSubmissionHistory(user: JwtPayload, submissionId: string) {
    await this.assertCanReadSubmission(user, submissionId);
    const result = await this.db.query(
      `SELECT se.id, se.created_at AS "createdAt", se.actor_role AS "actorRole",
              se.actor_role AS "role", se.payload->>'comment' AS "comment",
              CASE
                WHEN se.event_type ILIKE '%approved%' THEN 'approved'
                WHEN se.event_type ILIKE '%rejected%' THEN 'rejected'
                WHEN se.event_type = 'SUBMIT' THEN 'submitted'
                WHEN se.event_type = 'RESUBMIT' THEN 'resubmitted'
                ELSE se.event_type
              END AS "action",
              se.event_type AS "eventType", COALESCE(u.display_name, se.actor_id) AS "actorName",
              se.actor_id AS "actorId", se.payload
       FROM submission_events se LEFT JOIN users u ON se.actor_id = u.username
       WHERE se.submission_id = $1::uuid ORDER BY se.created_at ASC, se.id ASC`,
      [submissionId],
    );
    return result.rows;
  }

  async updateMetadata(
    user: JwtPayload,
    submissionId: string,
    dto: UpdateMetadataDto,
  ) {
    if (
      user.role !== WorkflowRole.LIBRARY_STAFF &&
      user.role !== WorkflowRole.DIRECTOR &&
      user.role !== WorkflowRole.ADMIN
    ) {
      throw new ForbiddenException(
        "Only Library Staff, Director, or Admin have permission to compile metadata",
      );
    }
    const fieldMap: Record<string, string> = {
      titleVi: "title_vi",
      titleEn: "title_en",
      abstract: "abstract",
      keywords: "keywords",
      thesisAdvisors: "thesis_advisors",
      major: "major",
      thesisYear: "thesis_year",
      description: "description",
      dateIssued: "date_issued",
      publisher: "publisher",
      documentType: "document_type",
      language: "language",
    };
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT s.*, ss.role AS active_role FROM submissions s
         LEFT JOIN submission_steps ss ON ss.submission_id = s.id AND ss.sort_order = s.current_step
         WHERE s.id = $1::uuid FOR UPDATE OF s`,
        [submissionId],
      );
      const row = result.rows[0];
      if (!row) throw new NotFoundException("Submission not found");
      const isDirector = user.role === WorkflowRole.DIRECTOR;
      const isLibraryStaff = user.role === WorkflowRole.LIBRARY_STAFF;
      // Library staff (Editor) may only edit while the submission sits at the Editor step,
      // not while it is still with the Reviewer or already forwarded to the Final Editor.
      const canEdit =
        (isLibraryStaff &&
          row.status === SubmissionStatus.REVIEWING &&
          row.active_role === WorkflowRole.LIBRARY_STAFF) ||
        (isDirector &&
          (row.status === SubmissionStatus.APPROVED ||
            row.status === SubmissionStatus.REVIEWING)) ||
        user.role === WorkflowRole.ADMIN;
      if (!canEdit) {
        throw new BadRequestException(
          "This submission is not waiting for metadata compilation or director approval",
        );
      }

      const updates: Record<string, string> = {};
      for (const [key, value] of Object.entries(dto)) {
        if (value == null || key === "comment") continue;
        const field = key === "title" ? "titleEn" : key;
        if (!fieldMap[field])
          throw new BadRequestException(`Unsupported metadata field: ${key}`);
        updates[field] = String(value).trim();
      }
      const meta = mergeThesisMetadata(
        updates,
        row.student_id,
        {
          titleVi: row.title_vi,
          titleEn: row.title_en,
          thesisAdvisors: row.thesis_advisors,
          major: row.major,
          thesisYear: row.thesis_year,
          description: row.description,
        },
        { required: false },
      );
      await this.assertConfiguredMetadata(meta);
      if (
        updates.abstract === "" &&
        (await this.fieldMust("abstract", false))
      ) {
        throw new BadRequestException("Abstract is required");
      }
      const changes = Object.entries(updates)
        .filter(([key, value]) => value !== String(row[fieldMap[key]] ?? ""))
        .map(([field, after]) => ({
          field,
          before: String(row[fieldMap[field]] ?? ""),
          after,
        }));
      if (changes.length) {
        const values: unknown[] = changes.map((change) => change.after);
        const assignments = changes.map(
          (change, index) => `${fieldMap[change.field]} = $${index + 1}`,
        );
        if (
          changes.some(
            (change) =>
              change.field === "titleVi" || change.field === "titleEn",
          )
        ) {
          values.push(meta.title);
          assignments.push(`title = $${values.length}`);
        }
        values.push(submissionId);
        await client.query(
          `UPDATE submissions SET ${assignments.join(", ")} WHERE id = $${values.length}::uuid`,
          values,
        );
        await client.query(
          `INSERT INTO submission_events (id, submission_id, actor_id, actor_role, event_type, payload)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            randomUUID(),
            submissionId,
            user.sub,
            user.role,
            WorkflowEventType.METADATA_UPDATED,
            JSON.stringify({
              changes,
              updatedFields: updates,
              comment: dto.comment?.trim() || null,
            }),
          ],
        );
      }
      await client.query("COMMIT");
      return { ok: true, changes };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
